// Sea and lake water: a planar reflection of the world (rendered at reduced
// resolution from a mirrored camera), the sky where nothing is reflected,
// layered scrolling wave normals, Fresnel, a tight sun glint, and depth
// colour that lets the shallows show the bed through.

import * as THREE from 'three';
import { NOISE } from './glsl.js';
import { ATMO, SKY_GLSL } from './atmosphere.js';

const VERT = /* glsl */ `
uniform mat4 uTexMatrix;
varying vec4 vReflUv;
varying vec3 vWorld;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  vReflUv = uTexMatrix * wp;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const FRAG = /* glsl */ `
uniform sampler2D tRefl;
uniform sampler2D tWaves;
uniform vec3 uWaterColor;
uniform float uHasRefl;
uniform float uExposureCorr;
varying vec4 vReflUv;
varying vec3 vWorld;
${NOISE}
${SKY_GLSL}

vec3 waveNormal(vec2 p, float fade) {
  float t = uTime;
  vec2 a = texture2D(tWaves, p / 38.0 + vec2(t * 0.011, t * 0.006)).xy * 2.0 - 1.0;
  vec2 b = texture2D(tWaves, p / 13.0 + vec2(-t * 0.017, t * 0.013)).xy * 2.0 - 1.0;
  vec2 c = texture2D(tWaves, p / 4.3 + vec2(t * 0.03, -t * 0.021)).xy * 2.0 - 1.0;
  vec2 d = texture2D(tWaves, p / 140.0 + vec2(t * 0.004, t * 0.003)).xy * 2.0 - 1.0;
  vec2 g = (a * 0.5 + b * 0.35 + c * 0.25 * fade + d * 0.6) * mix(0.25, 1.0, fade);
  return normalize(vec3(g.x, 1.0, g.y) * vec3(0.55, 1.0, 0.55));
}

void main() {
  vec3 toCam = cameraPosition - vWorld;
  float dist = length(toCam);
  vec3 v = toCam / dist;
  float fade = 1.0 - smoothstep(60.0, 900.0, dist);
  vec3 n = waveNormal(vWorld.xz, fade);
  float ndv = max(dot(n, v), 0.0);
  float fres = 0.02 + 0.98 * pow(1.0 - ndv, 5.0);

  // Reflection: the mirrored world where it was drawn, otherwise the sky.
  vec3 r = reflect(-v, n);
  vec3 sky = skyFull(vec3(r.x, max(r.y, 0.01), r.z), 0.0);
  vec2 ruv = vReflUv.xy / vReflUv.w + n.xz * 0.045 * (0.3 + 0.7 * fade);
  vec4 world = uHasRefl > 0.5 ? texture2D(tRefl, ruv) : vec4(0.0);
  vec3 refl = mix(sky, world.rgb, world.a);

  // Body colour: light scattered back up out of the water column.
  vec3 amb = uZenith * 0.6 + uHorizon * 0.4;
  vec3 deep = uWaterColor * (amb * 1.3 + uSunColor * 0.05 * max(uSunDir.y, 0.0));
  // Wave crests catch more light: subsurface glow facing the sun.
  float crest = pow(max(dot(-v, uSunDir) * 0.5 + 0.5, 0.0), 4.0) * (1.0 - n.y) * 6.0;
  deep += uWaterColor * uSunColor * crest * 0.12;

  vec3 col = mix(deep, refl, fres);
  // Sun glint: a sharp highlight broken up by the waves.
  vec3 h = normalize(uSunDir + v);
  float spec = pow(max(dot(n, h), 0.0), 900.0) * 9.0 + pow(max(dot(n, h), 0.0), 120.0) * 0.4;
  col += uSunColor * spec * step(0.0, uSunDir.y);

  // Haze, as for everything else.
  col = applyHaze(col, vWorld, cameraPosition);
  // Opacity: grazing water is a mirror, looking straight down shows the bed.
  float alpha = mix(0.72, 1.0, fres) * mix(1.0, 0.95, fade);
  gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
}`;

export class Water extends THREE.Mesh {
  constructor(geometry, renderer, wavesNormal) {
    const uniforms = {
      ...ATMO,
      tRefl: { value: null },
      tWaves: { value: wavesNormal },
      uTexMatrix: { value: new THREE.Matrix4() },
      uWaterColor: { value: new THREE.Color(0.02, 0.1, 0.12) },
      uHasRefl: { value: 0 },
      uExposureCorr: { value: 1 },
    };
    const material = new THREE.ShaderMaterial({
      uniforms,
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: true,
    });
    super(geometry, material);
    this.renderOrder = 1;
    this.receiveShadow = false;
    this.castShadow = false;
    this.renderer = renderer;
    this.target = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType,
      samples: 0,
    });
    this.target.texture.generateMipmaps = false;
    this.reflCam = new THREE.PerspectiveCamera();
    this.scale_ = 0.5;
    this.level = 0;
    this._v = {
      plane: new THREE.Plane(),
      clip: new THREE.Vector4(),
      q: new THREE.Vector4(),
      view: new THREE.Vector3(),
      target: new THREE.Vector3(),
      look: new THREE.Vector3(),
      rot: new THREE.Matrix4(),
      normal: new THREE.Vector3(0, 1, 0),
      refl: new THREE.Vector3(),
    };
  }

  setLevel(level) {
    this.level = level;
  }

  setColor(theme, i) {
    this.material.uniforms.uWaterColor.value.setRGB(theme[i], theme[i + 1], theme[i + 2]);
  }

  setSize(w, h) {
    const s = this.scale_;
    this.target.setSize(Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s)));
  }

  // Draws the mirrored world. `hide` lists objects left out of the
  // reflection (the sky dome: the shader draws sky where nothing landed).
  updateReflection(scene, camera, hide = []) {
    const r = this.renderer;
    const u = this.material.uniforms;
    const v = this._v;
    if (camera.position.y < this.level + 0.05) {
      u.uHasRefl.value = 0;
      return;
    }
    const rc = this.reflCam;
    const reflPos = v.refl.set(0, this.level, 0);
    const n = v.normal;
    v.view.subVectors(reflPos, camera.position);
    // Mirror the camera position and look-at point in the water plane.
    const camPos = camera.position;
    v.view.set(camPos.x, 2 * this.level - camPos.y, camPos.z);
    v.rot.extractRotation(camera.matrixWorld);
    v.look.set(0, 0, -1).applyMatrix4(v.rot).add(camPos);
    v.target.set(v.look.x, 2 * this.level - v.look.y, v.look.z);
    rc.position.copy(v.view);
    rc.up.set(0, 1, 0).applyMatrix4(v.rot);
    rc.up.y = -rc.up.y;
    rc.lookAt(v.target);
    rc.far = camera.far;
    rc.near = camera.near;
    rc.updateMatrixWorld();
    rc.projectionMatrix.copy(camera.projectionMatrix);
    rc.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
    rc.projectionMatrix.elements[8] *= -1;
    rc.projectionMatrix.elements[12] *= -1;

    u.uTexMatrix.value.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
    u.uTexMatrix.value.multiply(rc.projectionMatrix).multiply(rc.matrixWorldInverse);

    // Oblique near plane at the water surface (Lengyel), so nothing below
    // the water ends up in the reflection.
    v.plane.setFromNormalAndCoplanarPoint(n, reflPos);
    v.plane.applyMatrix4(rc.matrixWorldInverse);
    v.clip.set(v.plane.normal.x, v.plane.normal.y, v.plane.normal.z, v.plane.constant);
    const p = rc.projectionMatrix.elements;
    v.q.set(
      (Math.sign(v.clip.x) + p[8]) / p[0],
      (Math.sign(v.clip.y) + p[9]) / p[5],
      -1,
      (1 + p[10]) / p[14],
    );
    v.clip.multiplyScalar(2 / v.clip.dot(v.q));
    p[2] = v.clip.x;
    p[6] = v.clip.y;
    p[10] = v.clip.z + 1 - 0.003;
    p[14] = v.clip.w;
    rc.projectionMatrixInverse.copy(rc.projectionMatrix).invert();

    const prevTarget = r.getRenderTarget();
    const prevShadow = r.shadowMap.autoUpdate;
    const prevClear = new THREE.Color();
    r.getClearColor(prevClear);
    const prevAlpha = r.getClearAlpha();
    this.visible = false;
    const hidden = hide.map((o) => [o, o.visible]);
    for (const o of hide) o.visible = false;
    r.shadowMap.autoUpdate = false;
    r.setRenderTarget(this.target);
    r.setClearColor(0x000000, 0);
    r.state.buffers.depth.setMask(true);
    r.clear(true, true, false);
    r.render(scene, rc);
    r.setRenderTarget(prevTarget);
    r.setClearColor(prevClear, prevAlpha);
    r.shadowMap.autoUpdate = prevShadow;
    for (const [o, vis] of hidden) o.visible = vis;
    this.visible = true;
    u.tRefl.value = this.target.texture;
    u.uHasRefl.value = 1;
  }

  dispose() {
    this.target.dispose();
    this.material.dispose();
    this.geometry.dispose();
  }
}
