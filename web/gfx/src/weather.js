// Race conditions: a clear run, rain, night, or a rainy night. Looks only;
// the simulation never hears about them, so grip and rivals are unchanged.
//
// setTheme's numbers are rewritten for the hour and the weather, and the
// extras are drawn here: falling rain, mist off the wheels, headlight beams
// and the light they throw (night.js adds that to every material).

import * as THREE from 'three';
import { ATMO } from './atmosphere.js';
import { B, BIKE_STRIDE, F, FRAME_HEADER, PROP, PROP_STRIDE, T } from './layout.js';
import { WORLD_UNIFORMS } from './world.js';

export const CONDITIONS = {
  clear: { rain: 0, night: 0 },
  rain: { rain: 1, night: 0 },
  night: { rain: 0, night: 1 },
  'night-rain': { rain: 1, night: 1 },
};

const mul = (t, i, k) => {
  for (let c = 0; c < 3; c++) t[i + c] *= Array.isArray(k) ? k[c] : k;
};
const put = (t, i, v) => v.forEach((x, c) => (t[i + c] = x));

// The circuit's theme as it looks in these conditions.
export function conditionTheme(theme, { rain, night }) {
  const t = new Float32Array(theme);
  const land = theme[T.LANDFORM];
  if (night) {
    // A high moon behind the sun's place in the sky, so ridges and trees
    // keep their shape; the alpine circuit has no lamps, so more of it.
    t[T.SUN_ELEVATION] = land === 1 ? 0.62 : 0.55;
    put(t, T.SUN_COLOR, land === 1 ? [0.3, 0.39, 0.62] : [0.17, 0.22, 0.36]);
    put(t, T.SKY_ZENITH, [0.0035, 0.006, 0.019]);
    // Towns below the horizon warm the coast and the canyon.
    put(t, T.SKY_HORIZON, land === 1 ? [0.022, 0.034, 0.062] : land === 0 ? [0.05, 0.043, 0.056] : [0.056, 0.036, 0.05]);
    put(t, T.GROUND_BOUNCE, [0.008, 0.009, 0.013]);
    t[T.FOG] *= 0.75;
    t[T.CLOUDS] = 0.24;
    t[T.EXPOSURE] = 1.7;
    mul(t, T.WATER_COLOR, 0.12);
    put(t, T.GRADE, [0.98, 1.0, 1.05]);
  }
  if (rain) {
    t[T.CLOUDS] = 0.98;
    t[T.FOG] *= night ? 2.6 : 3.4;
    mul(t, T.GRASS, 0.8);
    mul(t, T.GRASS_DRY, 0.72);
    mul(t, T.ROCK, 0.72);
    mul(t, T.SAND, 0.68);
    if (night) {
      mul(t, T.SUN_COLOR, 0.35);
      mul(t, T.SKY_HORIZON, 0.9);
      t[T.EXPOSURE] *= 1.1;
    } else {
      // Overcast: the sun is a pale patch, the light comes from everywhere.
      const warm = theme[T.SKY_HORIZON] / Math.max(theme[T.SKY_HORIZON + 2], 1e-3);
      const w = Math.min(1.35, Math.max(0.85, warm ** 0.35));
      put(t, T.SUN_COLOR, [1.15 * w, 1.12, 1.12 / w]);
      put(t, T.SKY_ZENITH, [0.215 * w, 0.232, 0.255 / w]);
      put(t, T.SKY_HORIZON, [0.41 * w, 0.43, 0.455 / w]);
      put(t, T.GROUND_BOUNCE, [0.1, 0.1, 0.1]);
      t[T.SUN_ELEVATION] = Math.max(t[T.SUN_ELEVATION], 0.35);
      t[T.EXPOSURE] = 1.3;
      put(t, T.GRADE, [0.97 * Math.sqrt(w), 1.0, 1.03 / Math.sqrt(w)]);
    }
  }
  return t;
}

// Where the start straight's floodlights hang, seen from above: a row down
// each side of the road, before and after the gantry at props[o].
export function floodlights(props, o) {
  const x = props[o + 1], z = props[o + 3], yaw = props[o + 4], hw = props[o + 5];
  const out = [];
  for (let k = -2; k <= 2; k++) {
    const along = k * 38 + 12;
    const side = (k & 1 ? 1 : -1) * (hw + 3);
    // Local +x lies across the road, +z along it.
    out.push([x + Math.cos(yaw) * side - Math.sin(yaw) * along, z + Math.sin(yaw) * side + Math.cos(yaw) * along]);
  }
  return out;
}

// ----------------------------------------------------------- falling rain --

const BOX = new THREE.Vector3(21, 11, 21);

function rainMesh(count) {
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, 0, 0, 1, 0, 0, 1, 1, 0, -1, 1, 0], 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  const seed = new Float32Array(count * 4);
  for (let i = 0; i < seed.length; i++) seed[i] = (Math.sin(i * 127.1 + 11.7) * 43758.5453) % 1;
  for (let i = 0; i < seed.length; i++) seed[i] = Math.abs(seed[i]);
  g.setAttribute('iSeed', new THREE.InstancedBufferAttribute(seed, 4));
  g.instanceCount = count;
  const m = new THREE.ShaderMaterial({
    uniforms: { ...ATMO, uCamVel: { value: new THREE.Vector3() }, uBox: { value: BOX }, uWind: { value: new THREE.Vector3(-1.6, -9.5, 0.9) }, uPixel: { value: 0.001 } },
    vertexShader: /* glsl */ `
attribute vec4 iSeed;
uniform vec3 uCamVel, uBox, uWind;
uniform float uTime, uPixel;
varying float vA;
varying float vX;
varying vec3 vW;
void main() {
  // Drops fill a box that slides along with the camera and wraps round.
  vec3 v = uWind * (0.85 + 0.3 * iSeed.w);
  vec3 p = iSeed.xyz * uBox + v * uTime;
  vec3 c = cameraPosition - uBox * vec3(0.5, 0.45, 0.5);
  p = c + mod(p - c, uBox);
  // Seen for an instant from a moving camera, each is a streak along the
  // difference of the two speeds.
  vec3 rel = v - uCamVel;
  vec3 s = rel * 0.0125;
  float len = length(s);
  s *= min(1.0, 1.1 / len);
  vec3 q = p + s * position.y;
  vec3 view = normalize(q - cameraPosition);
  vec3 side = normalize(cross(rel, view));
  float d = distance(p, cameraPosition);
  // Never thinner than a pixel: fade instead, or it flickers.
  float w = 0.0019 + 0.0011 * iSeed.w;
  float pw = max(w, d * uPixel * 0.7);
  vA = (w / pw) * smoothstep(0.5, 1.8, d) * (1.0 - smoothstep(uBox.x * 0.36, uBox.x * 0.5, d));
  vX = position.x;
  q += side * position.x * pw;
  vW = q;
  gl_Position = projectionMatrix * viewMatrix * vec4(q, 1.0);
}`,
    fragmentShader: /* glsl */ `
varying float vA;
varying float vX;
varying vec3 vW;
uniform vec3 uHorizon, uZenith;
uniform vec4 uBeamPos[8];
uniform vec3 uBeamDir[8];
void main() {
  vec3 l = uHorizon * 0.55 + uZenith * 0.5;
  // Bright where the headlights catch it.
  for (int i = 0; i < 8; i++) {
    if (uBeamPos[i].w <= 0.0) continue;
    vec3 d = vW - uBeamPos[i].xyz;
    float r = length(d);
    float c = dot(d / max(r, 0.01), uBeamDir[i]);
    l += vec3(1.0, 0.93, 0.82) * smoothstep(0.9, 0.99, c) * uBeamPos[i].w * 3.2 / (1.0 + r * r * 0.06);
  }
  gl_FragColor = vec4(l * vA * (1.0 - vX * vX) * 1.25, 0.0);
}`,
    transparent: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(g, m);
  mesh.frustumCulled = false;
  mesh.renderOrder = 5;
  mesh.name = 'rain';
  return mesh;
}

// ------------------------------------------------------- beams in the air --

// Cones of lit air in front of the headlamps and under the street lamps.
function beamMesh(count) {
  const cone = new THREE.CylinderGeometry(0.05, 1, 1, 28, 1, true).translate(0, -0.5, 0);
  const g = new THREE.InstancedBufferGeometry();
  g.index = cone.index;
  g.setAttribute('position', cone.attributes.position);
  g.setAttribute('normal', cone.attributes.normal);
  const at = new THREE.InstancedBufferAttribute(new Float32Array(count * 4), 4).setUsage(THREE.DynamicDrawUsage);
  const dir = new THREE.InstancedBufferAttribute(new Float32Array(count * 4), 4).setUsage(THREE.DynamicDrawUsage);
  const col = new THREE.InstancedBufferAttribute(new Float32Array(count * 4), 4).setUsage(THREE.DynamicDrawUsage);
  g.setAttribute('iAt', at);
  g.setAttribute('iDir', dir);
  g.setAttribute('iCol', col);
  const m = new THREE.ShaderMaterial({
    uniforms: { uTime: ATMO.uTime },
    vertexShader: /* glsl */ `
attribute vec4 iAt, iDir, iCol;
varying float vT;
varying vec3 vN, vV;
varying vec4 vC;
varying vec3 vW;
void main() {
  vec3 d = iDir.xyz;
  vec3 a = normalize(abs(d.y) < 0.9 ? cross(vec3(0.0, 1.0, 0.0), d) : cross(vec3(1.0, 0.0, 0.0), d));
  vec3 b = cross(d, a);
  float t = -position.y;
  vec3 p = iAt.xyz + d * t * iAt.w + (a * position.x + b * position.z) * iDir.w * iAt.w;
  vT = t;
  vN = normalize(a * normal.x + b * normal.z);
  vV = cameraPosition - p;
  vW = p;
  vC = iCol;
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}`,
    fragmentShader: /* glsl */ `
varying float vT;
varying vec3 vN, vV;
varying vec4 vC;
varying vec3 vW;
uniform float uTime;
void main() {
  float d = length(vV);
  float nv = abs(dot(normalize(vN), vV / d));
  // Soft towards the outline, thinning with distance from the lamp, and
  // gone before the camera can enter it.
  float a = nv * nv * pow(1.0 - vT, 1.6) * smoothstep(0.0, 0.03, vT) * smoothstep(0.4, 3.0, d);
  float n = 0.8 + 0.2 * sin(vW.x * 0.9 + uTime) * sin(vW.z * 0.8 - uTime * 0.7 + vW.y);
  gl_FragColor = vec4(vC.rgb * vC.a * a * n, 0.0);
}`,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
  });
  const mesh = new THREE.Mesh(g, m);
  mesh.frustumCulled = false;
  mesh.renderOrder = 4;
  mesh.name = 'beams';
  mesh.userData = { at, dir, col };
  return mesh;
}

// ------------------------------------------------------------------ spray --

// Mist thrown up by the wheels: a pool of soft puffs the particle batch
// draws along with the simulation's own smoke.
const PUFFS = 420;
class Spray {
  constructor() {
    this.p = new Float32Array(PUFFS * 9); // pos3 vel3 age life size
    this.p.fill(0);
    for (let i = 0; i < PUFFS; i++) this.p[i * 9 + 7] = -1;
    this.next = 0;
    this.owed = new Float32Array(16);
    this.seed = 1;
    // What Particles reads: x y z size r g b a per puff.
    this.out = new Float32Array(PUFFS * 8);
    this.count = 0;
  }

  rnd() {
    this.seed = (this.seed * 16807) % 2147483647;
    return this.seed / 2147483647;
  }

  update(f, dt, on, night) {
    const p = this.p;
    if (on && dt > 0) {
      const n = Math.min(f[F.N_BIKES], 16);
      for (let i = 0; i < n; i++) {
        const o = FRAME_HEADER + i * BIKE_STRIDE;
        const v = f[o + B.SPEED];
        const near = Math.hypot(f[o + 12] - f[0], f[o + 14] - f[2]);
        if (v < 7 || f[o + B.CONTACT] < 0.5 || near > 90) continue;
        this.owed[i] += dt * Math.min(46, v * 1.1) * (near > 35 ? 0.5 : 1);
        while (this.owed[i] >= 1) {
          this.owed[i] -= 1;
          const k = this.next * 9;
          this.next = (this.next + 1) % PUFFS;
          // Bike axes from its matrix: z is backwards, x is right.
          const bx = f[o + 8], bz = f[o + 10], rx = f[o], rz = f[o + 2];
          const rear = this.rnd() < 0.72;
          const back = rear ? 0.95 : -0.42;
          const side = (this.rnd() - 0.5) * (rear ? 0.2 : 0.35);
          const drag = v * (0.35 + 0.35 * this.rnd());
          p[k] = f[o + 12] + bx * back + rx * side;
          p[k + 1] = f[o + B.GROUND_Y] + 0.12 + 0.25 * this.rnd();
          p[k + 2] = f[o + 14] + bz * back + rz * side;
          p[k + 3] = -bx * drag + rx * side * 9;
          p[k + 4] = 1.1 + 2.2 * this.rnd() * Math.min(1, v / 40);
          p[k + 5] = -bz * drag + rz * side * 9;
          p[k + 6] = 0;
          p[k + 7] = 0.45 + 0.5 * this.rnd();
          p[k + 8] = (0.16 + 0.2 * this.rnd()) * Math.min(1, 0.4 + v / 45);
        }
      }
    }
    this.count = 0;
    for (let i = 0; i < PUFFS; i++) {
      const k = i * 9;
      if (p[k + 7] < 0) continue;
      p[k + 6] += dt;
      const t = p[k + 6] / p[k + 7];
      if (t >= 1 || !on) {
        p[k + 7] = -1;
        continue;
      }
      const drag = Math.exp(-2.6 * dt);
      p[k + 3] *= drag;
      p[k + 5] *= drag;
      p[k + 4] -= 3.2 * dt;
      for (let c = 0; c < 3; c++) p[k + c] += p[k + 3 + c] * dt;
      const q = this.count++ * 8;
      const a = this.out;
      a[q] = p[k];
      a[q + 1] = p[k + 1];
      a[q + 2] = p[k + 2];
      a[q + 3] = p[k + 8] * (1 + 3.4 * t);
      // At night the tail lamps tint it.
      a[q + 4] = night ? 1.5 : 0.95;
      a[q + 5] = night ? 0.85 : 1.0;
      a[q + 6] = night ? 0.8 : 1.05;
      a[q + 7] = 0.12 * (1 - t) * Math.min(1, t * 9);
    }
  }
}

// ---------------------------------------------------------------- the lot --

const _v = new THREE.Vector3();
// A lamp's head over the road, from its foot: out along the arm, and up.
const LAMP_HEAD = [2.42, 8.2];

export class Weather {
  constructor(scene, quality) {
    this.name = 'clear';
    this.now = CONDITIONS.clear;
    this.rain = rainMesh(quality >= 2 ? 6000 : 3000);
    this.beams = beamMesh(16);
    this.spray = new Spray();
    this.rain.visible = this.beams.visible = false;
    scene.add(this.rain, this.beams);
    this.lamps = [];
    this.floods = [];
    this.last = null;
    this.vel = new THREE.Vector3();
    this.camAt = new THREE.Vector3();
  }

  // Heads of the circuit's street lamps.
  setProps(props) {
    this.lamps = [];
    this.floods = [];
    for (let o = 0; o < props.length; o += PROP_STRIDE) {
      const yaw = props[o + 4];
      // The grandstands light the straight either side of the gantry.
      if (props[o] === PROP.GANTRY) for (const p of floodlights(props, o)) this.floods.push(new THREE.Vector3(p[0], props[o + 2] + 11, p[1]));
      if (props[o] !== PROP.LAMP) continue;
      this.lamps.push(new THREE.Vector3(props[o + 1] - Math.sin(yaw) * LAMP_HEAD[0], props[o + 2] + LAMP_HEAD[1], props[o + 3] + Math.cos(yaw) * LAMP_HEAD[0]));
    }
  }

  apply() {
    const { rain, night } = this.now;
    if (rain) WORLD_UNIFORMS.uWet.value = 1;
    WORLD_UNIFORMS.uRain.value = rain;
    WORLD_UNIFORMS.uNight.value = night;
    if (this.lamps.length) {
      // Lamps come on under heavy cloud too.
      if (night) WORLD_UNIFORMS.uLamp.value = 1;
      else if (rain) WORLD_UNIFORMS.uLamp.value = Math.max(WORLD_UNIFORMS.uLamp.value, 0.35);
    }
    ATMO.uDark.value = night;
    this.rain.visible = rain > 0;
    this.beams.visible = night > 0;
  }

  update(f, cam, dt, height) {
    const { rain, night } = this.now;
    const time = f[F.TIME];
    const step = this.last === null ? 0 : Math.min(0.1, Math.max(0, time - this.last));
    this.last = time;
    if (step > 0) {
      _v.subVectors(cam.position, this.camAt).divideScalar(step);
      if (_v.length() > 140) _v.set(0, 0, 0);
      this.vel.lerp(_v, 1 - Math.exp(-step * 10));
    }
    this.camAt.copy(cam.position);
    this.spray.update(f, step, rain > 0, night > 0);
    if (rain) {
      const u = this.rain.material.uniforms;
      u.uCamVel.value.copy(this.vel);
      u.uPixel.value = (2 * Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2)) / height;
    }

    // Street lamps near the camera light the bikes and riders.
    const near = this.nearest(cam, this.lamps, 8);
    const lit = night ? this.nearest(cam, [...this.lamps, ...this.floods], 8) : near;
    ATMO.uLampPos.value.forEach((l, i) => {
      if (lit[i] && (night || WORLD_UNIFORMS.uLamp.value > 0)) l.set(lit[i].x, lit[i].y, lit[i].z, night || WORLD_UNIFORMS.uLamp.value);
      else l.set(0, 0, 0, 0);
    });

    const n = f[F.N_BIKES];
    const { at, dir, col } = this.beams.userData;
    for (let i = 0; i < 8; i++) {
      const p = ATMO.uBeamPos.value[i];
      const d = ATMO.uBeamDir.value[i];
      const o = FRAME_HEADER + i * BIKE_STRIDE;
      // Rivals run dimmer lamps, so the player's own beam leads the eye.
      const on = night && i < n ? (i === 0 ? 1 : 0.42) * (1 - f[o + B.GHOST] * 0.6) : 0;
      if (on) {
        // The lamps sit in the nose; the beam dips a little.
        const m = (x, y, z, w) => _v.set(f[o] * x + f[o + 4] * y + f[o + 8] * z + f[o + 12] * w, f[o + 1] * x + f[o + 5] * y + f[o + 9] * z + f[o + 13] * w, f[o + 2] * x + f[o + 6] * y + f[o + 10] * z + f[o + 14] * w);
        m(0, 0.81, -0.9, 1);
        p.set(_v.x, _v.y, _v.z, on);
        m(0, -0.045, -1, 0);
        d.copy(_v).normalize();
      } else p.set(0, 0, 0, 0);
      at.setXYZW(i, p.x, p.y, p.z, rain ? 15 : 12);
      dir.setXYZW(i, d.x, d.y, d.z, 0.2);
      col.setXYZW(i, 1.0, 0.93, 0.82, p.w * (rain ? 0.2 : 0.075));
      const l = near[i];
      if (l && night) {
        at.setXYZW(8 + i, l.x, l.y, l.z, 7.6);
        dir.setXYZW(8 + i, 0, -1, 0, 0.62);
        col.setXYZW(8 + i, 1.0, 0.68, 0.38, rain ? 0.16 : 0.06);
      } else col.setXYZW(8 + i, 0, 0, 0, 0);
    }
    if (night) at.needsUpdate = dir.needsUpdate = col.needsUpdate = true;
  }

  // The lamps that matter most to the view: close, and ahead over behind.
  nearest(cam, lamps, count) {
    cam.getWorldDirection(_v);
    const score = (l) => {
      const x = l.x - cam.position.x;
      const z = l.z - cam.position.z;
      const along = x * _v.x + z * _v.z;
      return Math.hypot(x, z) + (along < 0 ? -along * 1.5 : 0);
    };
    return lamps
      .map((l) => [score(l), l])
      .filter(([s]) => s < 260)
      .sort((a, b) => a[0] - b[0])
      .slice(0, count)
      .map(([, l]) => l);
  }
}
