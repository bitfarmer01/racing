// Tyre smoke and dust (soft, lit by the sun and sky) and sparks and boost
// flames (additive HDR, stretched along their velocity so they streak).

import * as THREE from 'three';
import { NOISE } from './glsl.js';
import { ATMO, SKY_GLSL } from './atmosphere.js';
import { F, FRAME_HEADER, BIKE_STRIDE, PARTICLE_STRIDE } from './layout.js';

const VERT = /* glsl */ `
attribute vec2 corner;
attribute vec4 iPos;
attribute vec4 iColor;
attribute vec4 iVel;
varying vec2 vUv;
varying vec4 vColor;
varying vec3 vWorld;
varying float vSeed;
void main() {
  vec3 p = iPos.xyz;
  vec3 toCam = normalize(cameraPosition - p);
  vec3 right = normalize(cross(vec3(0.0, 1.0, 0.0), toCam));
  vec3 up = cross(toCam, right);
  vec3 world;
  if (iVel.w > 0.0) {
    vec3 streak = iVel.xyz * iVel.w;
    float len = length(streak);
    vec3 axis = streak / max(len, 1e-4);
    vec3 side = normalize(cross(axis, toCam));
    world = p + side * corner.x * iPos.w + axis * (corner.y * 0.5 - 0.5) * (len + iPos.w);
  } else {
    float a = p.x * 3.7 + p.z * 1.3;
    float c = cos(a), s = sin(a);
    vec3 r2 = right * c + up * s;
    vec3 u2 = up * c - right * s;
    world = p + (r2 * corner.x + u2 * corner.y) * iPos.w;
  }
  vUv = corner;
  vColor = iColor;
  vWorld = world;
  vSeed = fract(p.x * 0.13 + p.z * 0.71);
  gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
}`;

const FRAG_SMOKE = /* glsl */ `
varying vec2 vUv;
varying vec4 vColor;
varying vec3 vWorld;
varying float vSeed;
${NOISE}
${SKY_GLSL}
void main() {
  float r = length(vUv);
  float n = fbm3(vUv * 1.7 + vec2(vSeed * 17.0, uTime * 0.35));
  float a = vColor.a * (1.0 - smoothstep(0.3, 1.0, r + (n - 0.5) * 0.6));
  if (a <= 0.002) discard;
  // Lit from above by the sky, with the sun scattering forward through it.
  vec3 toCam = normalize(cameraPosition - vWorld);
  float fwd = pow(max(dot(-toCam, uSunDir), 0.0), 4.0);
  vec3 lit = uSunColor * (0.06 * max(uSunDir.y + 0.3, 0.1) + 0.08 * fwd) + uZenith * 0.6 + uHorizon * 0.25 * uDark + uGround * 0.2;
  vec3 col = vColor.rgb * lit * (0.85 + 0.3 * n);
  col = applyHaze(col, vWorld, cameraPosition);
  gl_FragColor = vec4(col * a, a);
}`;

const FRAG_GLOW = /* glsl */ `
varying vec2 vUv;
varying vec4 vColor;
varying vec3 vWorld;
void main() {
  float r = length(vUv);
  float core = 1.0 - smoothstep(0.0, 1.0, r);
  float a = vColor.a * core * core;
  if (a <= 0.001) discard;
  // White-hot core, coloured edge.
  vec3 col = mix(vColor.rgb, vec3(max(max(vColor.r, vColor.g), vColor.b)), smoothstep(0.5, 0.0, r) * 0.5);
  gl_FragColor = vec4(col * a, 0.0);
}`;

class Batch {
  constructor(frag, blending) {
    const base = new THREE.PlaneGeometry(2, 2);
    const g = new THREE.InstancedBufferGeometry();
    g.index = base.index;
    g.setAttribute('position', base.attributes.position);
    const pos = base.attributes.position;
    const corner = new Float32Array(pos.count * 2);
    for (let i = 0; i < pos.count; i++) {
      corner[i * 2] = pos.getX(i);
      corner[i * 2 + 1] = pos.getY(i);
    }
    g.setAttribute('corner', new THREE.BufferAttribute(corner, 2));
    this.geometry = g;
    this.cap = 0;
    this.grow(512);
    this.material = new THREE.ShaderMaterial({
      uniforms: { ...ATMO },
      vertexShader: VERT,
      fragmentShader: frag,
      transparent: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: blending === 'add' ? THREE.OneFactor : THREE.OneMinusSrcAlphaFactor,
      blendEquation: THREE.AddEquation,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = blending === 'add' ? 3 : 2;
  }

  grow(n) {
    let cap = this.cap || 512;
    while (cap < n) cap *= 2;
    if (cap === this.cap) return;
    this.cap = cap;
    const g = this.geometry;
    this.pos = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.col = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.vel = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('iPos', this.pos);
    g.setAttribute('iColor', this.col);
    g.setAttribute('iVel', this.vel);
  }
}

export class Particles {
  constructor(scene) {
    this.smoke = new Batch(FRAG_SMOKE, 'alpha');
    this.glow = new Batch(FRAG_GLOW, 'add');
    scene.add(this.smoke.mesh, this.glow.mesh);
  }

  // `spray` is weather.js's pool of wheel mist.
  update(f, spray = null) {
    const extra = spray ? spray.count : 0;
    const nb = f[F.N_BIKES];
    const np = f[F.N_PARTICLES];
    const base = FRAME_HEADER + nb * BIKE_STRIDE;
    let ns = 0;
    let ng = 0;
    for (let i = 0; i < np; i++) f[base + i * PARTICLE_STRIDE] > 0.5 ? ng++ : ns++;
    this.smoke.grow(ns + extra);
    this.glow.grow(ng);
    let is = 0;
    let ig = 0;
    for (let i = 0; i < np; i++) {
      const o = base + i * PARTICLE_STRIDE;
      const glow = f[o] > 0.5;
      const b = glow ? this.glow : this.smoke;
      const k = (glow ? ig++ : is++) * 4;
      b.pos.array.set([f[o + 1], f[o + 2], f[o + 3], f[o + 4]], k);
      b.col.array.set([f[o + 5], f[o + 6], f[o + 7], f[o + 8]], k);
      b.vel.array.set([f[o + 9], f[o + 10], f[o + 11], f[o + 12]], k);
    }
    for (let i = 0; i < extra; i++) {
      const s = spray.out;
      const k = is++ * 4;
      const q = i * 8;
      for (let c = 0; c < 4; c++) {
        this.smoke.pos.array[k + c] = s[q + c];
        this.smoke.col.array[k + c] = s[q + 4 + c];
        this.smoke.vel.array[k + c] = 0;
      }
    }
    for (const [b, n] of [
      [this.smoke, is],
      [this.glow, ig],
    ]) {
      b.geometry.instanceCount = n;
      b.mesh.visible = n > 0;
      if (n > 0) {
        for (const a of [b.pos, b.col, b.vel]) {
          a.clearUpdateRanges();
          a.addUpdateRange(0, n * 4);
          a.needsUpdate = true;
        }
      }
    }
  }
}
