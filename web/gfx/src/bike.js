// Superbikes and their riders, built procedurally in detail: lofted
// fairings in clear-coated paint with a livery, a twin-spar alloy frame,
// upside-down forks, radial calipers, drilled floating discs, split-spoke
// rims, treaded tyres, a titanium exhaust; riders in leathers with armour,
// gloves, boots and a full-face helmet with an iridescent visor. Arms and
// legs are posed with two-bone IK so hands stay on the bars and feet on
// the pegs through tuck, hang-off, punches, kicks and guard.

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { withAtmosphere } from './atmosphere.js';
import { patch } from './materials.js';
import { B, BIKE_STRIDE, FRAME_HEADER } from './layout.js';
import { WORLD_UNIFORMS } from './world.js';
import { RiderSkin, suitMaterial } from './rider.js';
import { machineGeometry, machineMaterial, screenMaterial } from './machine.js';

const V = (x, y, z) => new THREE.Vector3(x, y, z);

// Rig points (bike space: +x right, +y up, -z forward; models.rs).
const WHEEL_R = 0.325;
const FRONT_AXLE = V(0, WHEEL_R, -0.72);
const REAR_AXLE = V(0, WHEEL_R, 0.7);
const STEER_HEAD = V(0, 0.98, -0.5);
const PIVOT = V(0, 0.47, 0.06);
const SEAT = V(0, 0.92, 0.18);
const HIPS = V(0, 1.0, 0.22);
const RAKE = STEER_HEAD.clone().sub(FRONT_AXLE).normalize();
const SHOULDER = [V(-0.2, 1.3, -0.16), V(0.2, 1.3, -0.16)];
const HIP = [V(-0.13, 1.0, 0.2), V(0.13, 1.0, 0.2)];
const GRIP = [V(-0.33, 0.94, -0.42), V(0.33, 0.94, -0.42)];
// Where the wrists and ankles sit when the hands are round the grips and
// the balls of the feet on the pegs (tools/build_rider.py poses the body
// on the same points).
const WRIST = [V(-0.37, 0.988, -0.345), V(0.37, 0.988, -0.345)];
const ANKLE = [V(-0.205, 0.55, 0.29), V(0.205, 0.55, 0.29)];
const NECK = V(0, 1.36, -0.27);
const UPPER_ARM = 0.285;
const FOREARM = 0.275;
const THIGH = 0.44;
const SHIN = 0.45;

// --------------------------------------------- weapons, built in code --

const SP = (c, w, h, n = 2) => ({ c, w, h, n });

function loft(sections, radial = 24, { caps = true, side = V(1, 0, 0), u0 = 0, u1 = 1 } = {}) {
  const pos = [];
  const uv = [];
  const idx = [];
  const n = sections.length;
  let len = 0;
  for (let i = 0; i < n; i++) {
    const s = sections[i];
    const t = sections[Math.min(i + 1, n - 1)].c.clone().sub(sections[Math.max(i - 1, 0)].c).normalize();
    const right = side.clone().addScaledVector(t, -side.dot(t)).normalize();
    const up = new THREE.Vector3().crossVectors(t, right).normalize();
    if (i > 0) len += s.c.distanceTo(sections[i - 1].c);
    const e = 2 / (s.n || 2);
    for (let k = 0; k <= radial; k++) {
      const a = u0 * Math.PI * 2 + ((u1 - u0) * Math.PI * 2 * k) / radial;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const x = Math.sign(ca) * Math.pow(Math.abs(ca), e) * s.w;
      const y = Math.sign(sa) * Math.pow(Math.abs(sa), e) * s.h;
      const p = s.c.clone().addScaledVector(right, x).addScaledVector(up, -y);
      pos.push(p.x, p.y, p.z);
      uv.push(k / radial, len);
    }
  }
  const ring = radial + 1;
  for (let i = 0; i < n - 1; i++) {
    for (let k = 0; k < radial; k++) {
      const a = i * ring + k;
      const b = a + ring;
      idx.push(a, a + 1, b, a + 1, b + 1, b);
    }
  }
  if (caps) {
    for (const [i, flip] of [
      [0, true],
      [n - 1, false],
    ]) {
      const c = sections[i].c;
      const ci = pos.length / 3;
      pos.push(c.x, c.y, c.z);
      uv.push(0.5, i === 0 ? 0 : len);
      for (let k = 0; k < radial; k++) {
        const a = i * ring + k;
        if (flip) idx.push(ci, a + 1, a);
        else idx.push(ci, a, a + 1);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

function rod(a, b, r0, r1 = r0, seg = 12, caps = true) {
  return loft([SP(a, r0, r0, 2), SP(b, r1, r1, 2)], seg, { caps, side: Math.abs(b.x - a.x) > 0.9 * a.distanceTo(b) ? V(0, 0, 1) : V(1, 0, 0) });
}

function ball(c, sx, sy = sx, sz = sx, ws = 16, hs = 12) {
  const g = new THREE.SphereGeometry(1, ws, hs);
  g.scale(sx, sy, sz);
  g.translate(c.x, c.y, c.z);
  return g;
}

function clean(g) {
  if (g.index) g = g.toNonIndexed();
  for (const k of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].includes(k)) g.deleteAttribute(k);
  if (!g.attributes.normal) g.computeVertexNormals();
  if (!g.attributes.uv) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(g.attributes.position.count * 2), 2));
  return g;
}

// Collects parts by material slot and merges them into one geometry with
// one group per slot.
class Parts {
  constructor() {
    this.slots = new Map();
  }
  add(slot, g) {
    if (!this.slots.has(slot)) this.slots.set(slot, []);
    this.slots.get(slot).push(clean(g));
    return this;
  }
  build(slotIndex) {
    const geoms = [];
    const mats = [];
    for (const [slot, list] of this.slots) {
      geoms.push(mergeGeometries(list, false));
      mats.push(slotIndex[slot]);
    }
    const g = mergeGeometries(geoms, true);
    g.computeBoundingSphere();
    return { geometry: g, slots: mats };
  }
}

function tubeAlong(points, r, radial = 8) {
  return loft(points.map((c) => SP(c, r, r, 2)), radial, { caps: false, side: V(0, 0, 1) });
}

// Weapons, held in the right or left fist along the glove's +y.
function club() {
  const p = new Parts();
  p.add('tape', rod(V(0, -0.08, 0), V(0, 0.12, 0), 0.022, 0.022, 10));
  p.add('wood', rod(V(0, 0.12, 0), V(0, 0.62, 0), 0.026, 0.042, 14));
  p.add('wood', ball(V(0, 0.62, 0), 0.042, 0.042, 0.042, 12, 8));
  return p;
}

// ------------------------------------------------------------ materials --

function ghostPatch(m, u, key) {
  return patch(
    m,
    (shader) => {
      shader.uniforms.uGhost = u.uGhost;
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uGhost;')
        .replace(
          '#include <clipping_planes_fragment>',
          `#include <clipping_planes_fragment>
if (uGhost > 0.0) {
  vec2 fc = floor(gl_FragCoord.xy);
  float d = fract(sin(dot(fc, vec2(12.9898, 78.233))) * 43758.5453);
  if (d < uGhost * 0.7) discard;
}`,
        );
    },
    `ghost${key}`,
  );
}

// One full set per bike, so each bike's paint, ghosting and brake light
// are its own. Programs are shared between bikes.
function bikeMaterials(tex) {
  const u = {
    uGhost: { value: 0 },
    uAccent: { value: new THREE.Color(1, 1, 1) },
    uPaint: { value: new THREE.Color(1, 0, 0) },
    uBrake: { value: 0 },
    uNumber: { value: 1 },
  };
  const M = {};
  const g = (key, m) => {
    M[key] = ghostPatch(withAtmosphere(m), u, key);
    return M[key];
  };
  g('machine', machineMaterial(u));
  g('screen', screenMaterial());
  // Rider: one suit material, painted by the panel map.
  g('suit', suitMaterial(tex, u));
  g('tape', new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.9 }));
  g('wood', new THREE.MeshStandardMaterial({ color: 0x6b3d1c, roughness: 0.65 }));
  g('steel', new THREE.MeshStandardMaterial({ color: 0xa5a8ae, roughness: 0.25, metalness: 1 }));
  return { M, u };
}

function meshOf(parts, M, name) {
  const { geometry, slots } = parts.build(M);
  const mesh = new THREE.Mesh(geometry, slots);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.name = name;
  return mesh;
}

// Shared geometry, built once.
let SHARED = null;
function shared() {
  if (SHARED) return SHARED;
  SHARED = {
    club: club(),
  };
  return SHARED;
}

// ------------------------------------------------------------------ IK --

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _m = new THREE.Matrix4();

// Joint position for a two-bone chain from root to target, bending
// towards `pole`.
function solveIK(root, target, l1, l2, pole, out) {
  const d = _a.subVectors(target, root);
  let dist = d.length();
  const maxReach = (l1 + l2) * 0.999;
  if (dist > maxReach) {
    d.multiplyScalar(maxReach / dist);
    dist = maxReach;
  }
  dist = Math.max(dist, Math.abs(l1 - l2) + 1e-3);
  const dir = d.normalize();
  const x = (l1 * l1 - l2 * l2 + dist * dist) / (2 * dist);
  const h = Math.sqrt(Math.max(l1 * l1 - x * x, 0));
  const bend = _b.subVectors(pole, root);
  bend.addScaledVector(dir, -bend.dot(dir));
  if (bend.lengthSq() < 1e-8) bend.set(0, 1, 0);
  bend.normalize();
  out.copy(root).addScaledVector(dir, x).addScaledVector(bend, h);
  return out;
}

// Points a +y-built segment from a to b, twisting so local +z faces `face`.
function segment(mesh, a, b, face, scaleXZ = 1) {
  const y = _a.subVectors(b, a);
  const len = y.length();
  y.divideScalar(len || 1);
  const z = _b.copy(face).addScaledVector(y, -face.dot(y));
  if (z.lengthSq() < 1e-8) z.set(0, 0, 1);
  z.normalize();
  const x = _c.crossVectors(y, z);
  _m.makeBasis(x.multiplyScalar(scaleXZ), y.clone().multiplyScalar(len), z.multiplyScalar(scaleXZ));
  _m.setPosition(a);
  mesh.matrix.copy(_m);
}

// The simulation leans a bike about the line under its wheels. A real tyre
// has width: it rolls over on to its shoulder, which would put the shoulder
// under the road. How far each tyre must rise, by lean in steps of 0.05 rad,
// from its cross-section (build_bike.py, wheels()).
const LIFT = [0.061, 0.096].map((w) =>
  Array.from({ length: 33 }, (_, i) => {
    const lean = i * 0.05;
    let up = 0;
    for (let k = 0; k <= 60; k++) {
      const a = (k / 60) * Math.PI * 0.5;
      const drop = 0.063 * (1 - Math.max(Math.cos(a), 0) ** 0.72);
      up = Math.max(up, w * Math.sin(a) * Math.sin(lean) - drop * Math.cos(lean));
    }
    return up;
  }),
);
function tyreLift(wheel, lean) {
  const t = Math.min(lean, 1.55) / 0.05;
  const i = Math.floor(t);
  return LIFT[wheel][i] + (LIFT[wheel][i + 1] - LIFT[wheel][i]) * (t - i);
}

// ------------------------------------------------------------ the rig --

class Bike {
  constructor(tex) {
    const S = shared();
    this.levels = [];
    const { M, u } = bikeMaterials(tex);
    this.M = M;
    this.u = u;
    this.root = new THREE.Group();
    this.root.matrixAutoUpdate = false;
    // Unsprung front: wheel, inner fork tubes, calipers, fender (steering).
    this.frontSteer = new THREE.Group();
    this.frontSteer.position.copy(FRONT_AXLE);
    this.root.add(this.frontSteer);
    // Each group of parts has a near and a far mesh; setLod() swaps them.
    const part = (group, name, material = M.machine) => {
      const pair = [0, 1].map((i) => {
        const m = new THREE.Mesh(machineGeometry(group, i), material);
        m.castShadow = group !== 'glass';
        m.receiveShadow = true;
        m.visible = i === 0;
        m.name = name;
        return m;
      });
      this.levels.push(pair);
      const o = new THREE.Group();
      o.add(...pair);
      return o;
    };
    const fl = part('lower', 'forkLower');
    fl.position.copy(FRONT_AXLE).negate();
    this.frontSteer.add(fl);
    this.frontWheel = new THREE.Group();
    this.frontSteer.add(this.frontWheel);
    const fw = part('front', 'frontWheel');
    fw.position.copy(FRONT_AXLE).negate();
    this.frontWheel.add(fw);
    // Rear wheel and swingarm.
    this.rearWheel = new THREE.Group();
    this.rearWheel.position.copy(REAR_AXLE);
    this.root.add(this.rearWheel);
    const rw = part('rear', 'rearWheel');
    rw.position.copy(REAR_AXLE).negate();
    this.rearWheel.add(rw);
    this.arm = new THREE.Group();
    this.arm.position.copy(REAR_AXLE);
    this.root.add(this.arm);
    const sa = part('arm', 'swingarm');
    sa.position.copy(REAR_AXLE).negate();
    this.arm.add(sa);
    // Sprung mass: frame, engine, bodywork, steering head, rider.
    this.sprung = new THREE.Group();
    this.root.add(this.sprung);
    this.sprung.add(part('body', 'body'), part('glass', 'screen', M.screen));
    this.steer = new THREE.Group();
    this.steer.position.copy(FRONT_AXLE);
    this.sprung.add(this.steer);
    const st = part('steer', 'steer');
    st.position.copy(FRONT_AXLE).negate();
    this.steer.add(st);
    // Rider parts are positioned directly in sprung space each frame.
    const free = (parts, name) => {
      const m = meshOf(parts, M, name);
      m.matrixAutoUpdate = false;
      this.sprung.add(m);
      return m;
    };
    // The body is one skinned mesh; these named joints carry no geometry of
    // their own. pose() places them and the skin follows (rider.js).
    const jointOf = (name) => {
      const j = new THREE.Object3D();
      j.name = name;
      j.matrixAutoUpdate = false;
      return j;
    };
    this.pelvis = jointOf('pelvis');
    this.torso = jointOf('torso');
    this.helmet = part('helmet', 'helmet');
    this.helmet.matrixAutoUpdate = false;
    this.sprung.add(this.helmet);
    this.limbs = [0, 1].map((i) => ({
      shoulder: jointOf('shoulder'),
      upper: jointOf('upperArm'),
      fore: jointOf('forearm'),
      glove: jointOf('glove'),
      thigh: jointOf('thigh'),
      shin: jointOf('shin'),
      boot: jointOf('boot'),
      club: free(S.club, 'club'),
      side: i === 0 ? -1 : 1,
    }));
    // Chain weapon: a run of links rebuilt per frame as a tube.
    this.chainPts = Array.from({ length: 10 }, () => new THREE.Vector3());
    this.chainMesh = new THREE.Mesh(new THREE.BufferGeometry(), M.steel);
    this.chainMesh.castShadow = true;
    this.chainMesh.frustumCulled = false;
    this.sprung.add(this.chainMesh);
    this._steerQ = new THREE.Quaternion();
    this._tmp = new THREE.Matrix4();
    this._v = Array.from({ length: 12 }, () => new THREE.Vector3());
    // The pose the body was modelled in: seated, hands and feet in place.
    this.pose(new Float32Array(BIKE_STRIDE), 0, 0);
    this.skin = new RiderSkin(this, M.suit);
    this.sprung.add(...this.skin.meshes);
  }

  // Near or far meshes; shadows and reflections use whichever is up.
  setLod(far) {
    if (far === this.far) return;
    this.far = far;
    for (const [near, away] of this.levels) {
      near.visible = !far;
      away.visible = far;
    }
    this.skin.setLod(far);
  }

  setColors(paint, leathers) {
    this.u.uAccent.value.setRGB(leathers[0], leathers[1], leathers[2]);
    this.u.uPaint.value.setRGB(paint[0], paint[1], paint[2]);
  }

  update(f, o) {
    this.root.matrix.fromArray(f, o + B.MODEL);
    // Set the bike on its tyres: up by the rear's rise, and the narrower
    // front wheel down to the road by the difference.
    const e = this.root.matrix.elements;
    const lean = Math.atan2(Math.hypot(e[1], 0), Math.max(e[5], 0));
    const rear = tyreLift(1, lean);
    const fall = rear - tyreLift(0, lean);
    e[13] += rear;
    // World down, in the bike's own axes.
    this.frontSteer.position.set(FRONT_AXLE.x - e[1] * fall, FRONT_AXLE.y - e[5] * fall, FRONT_AXLE.z - e[9] * fall);
    this.root.matrixWorldNeedsUpdate = true;
    this.setColors([f[o + B.PAINT], f[o + B.PAINT + 1], f[o + B.PAINT + 2]], [f[o + B.LEATHERS], f[o + B.LEATHERS + 1], f[o + B.LEATHERS + 2]]);
    this.u.uGhost.value = f[o + B.GHOST];
    this.u.uBrake.value = f[o + B.BRAKE];
    const steer = f[o + B.STEER];
    const sf = f[o + B.SUSP_FRONT];
    const sr = f[o + B.SUSP_REAR];
    // Steering: about the rake axis through the front axle.
    this._steerQ.setFromAxisAngle(RAKE, -steer);
    this.frontSteer.quaternion.copy(this._steerQ);
    this.steer.quaternion.copy(this._steerQ);
    // The top yoke and outer tubes ride down over the inner tubes.
    this.steer.position.copy(FRONT_AXLE);
    this.frontWheel.rotation.x = -f[o + B.FRONT_SPIN];
    this.rearWheel.rotation.x = -f[o + B.REAR_SPIN];
    // Sprung mass: sinks by the fork at the front, the shock at the back.
    const zf = FRONT_AXLE.z;
    const zr = REAR_AXLE.z;
    const k = (sr - sf) / (zr - zf);
    const sag0 = sf + k * (0 - zf);
    this.sprung.position.y = -sag0;
    this.sprung.rotation.x = k;
    // Swingarm: the pivot rides with the frame; the axle stays put.
    const sagPivot = sf + k * (PIVOT.z - zf);
    this.arm.rotation.x = -sagPivot / (REAR_AXLE.z - PIVOT.z);
    this.pose(f, o, steer);
    this.skin.update(this);
  }

  pose(f, o, steer) {
    const hang = f[o + B.HANG];
    const tuck = f[o + B.TUCK];
    const punch = f[o + B.PUNCH];
    const kick = f[o + B.KICK];
    const block = f[o + B.BLOCK];
    const weapon = Math.round(f[o + B.WEAPON]);
    const weaponHand = f[o + B.WEAPON_HAND];
    const spin = f[o + B.RIDER_SPIN];
    const off = [f[o + B.RIDER_OFFSET], f[o + B.RIDER_OFFSET + 1], f[o + B.RIDER_OFFSET + 2]];
    const thrown = spin !== 0 || off[0] !== 0 || off[1] !== 0 || off[2] !== 0;

    // Rider frame: thrown tumble ∘ hang-off; torso adds the tuck.
    const pivot = (m, p, rot) => m.multiply(new THREE.Matrix4().makeTranslation(p.x, p.y, p.z)).multiply(rot).multiply(new THREE.Matrix4().makeTranslation(-p.x, -p.y, -p.z));
    const R = new THREE.Matrix4();
    if (thrown) {
      R.makeTranslation(off[0], off[1], off[2]);
      pivot(R, V(0, 1, 0.1), new THREE.Matrix4().makeRotationX(spin).multiply(new THREE.Matrix4().makeRotationZ(spin * 0.37)));
    }
    R.multiply(new THREE.Matrix4().makeTranslation(hang * 0.11, -Math.abs(hang) * 0.03, 0));
    pivot(R, SEAT, new THREE.Matrix4().makeRotationZ(-hang * 0.32));
    const T = R.clone();
    T.multiply(new THREE.Matrix4().makeTranslation(0, -0.025 * tuck, 0));
    pivot(T, HIPS, new THREE.Matrix4().makeRotationX(-tuck * 0.13));
    // Put the body into a strike: the torso leans towards the blow.
    if (!thrown && (punch !== 0 || kick !== 0)) pivot(T, HIPS, new THREE.Matrix4().makeRotationZ(-(punch + kick * 0.5) * 0.16));
    this.pelvis.matrix.copy(R);
    this.torso.matrix.copy(T);
    // Head up, eyes on the road: undo most of the torso's pitch.
    const neck = NECK.clone().applyMatrix4(T);
    const H = T.clone().setPosition(0, 0, 0);
    H.multiply(new THREE.Matrix4().makeRotationX(tuck * 0.1 - 0.05 + block * 0.12));
    H.setPosition(neck.x, neck.y + 0.1, neck.z - 0.07);
    this.helmet.matrix.copy(H);

    // Steering for the grips (sprung space).
    const steerM = new THREE.Matrix4().makeTranslation(FRONT_AXLE.x, FRONT_AXLE.y, FRONT_AXLE.z)
      .multiply(new THREE.Matrix4().makeRotationFromQuaternion(this._steerQ))
      .multiply(new THREE.Matrix4().makeTranslation(-FRONT_AXLE.x, -FRONT_AXLE.y, -FRONT_AXLE.z));
    const fwd = V(0, 0, -1).transformDirection(T);
    const up = V(0, 1, 0).transformDirection(T);
    const v = this._v;
    for (const L of this.limbs) {
      const i = L.side < 0 ? 0 : 1;
      const side = L.side;
      // ---- arm
      const sh = v[0].copy(SHOULDER[i]).applyMatrix4(T);
      L.shoulder.matrix.copy(T).setPosition(sh);
      const hand = v[1];
      if (thrown) {
        hand.copy(sh).add(V(side * 0.45, -0.1, 0.1).transformDirection(T).multiplyScalar(0.5));
      } else {
        hand.copy(WRIST[i]).applyMatrix4(steerM);
        // Guard: fists up in front of the helmet.
        if (block > 0) {
          const guard = v[2].copy(neck).addScaledVector(fwd, 0.22).addScaledVector(up, 0.05).add(V(side * 0.09, 0, 0));
          hand.lerp(guard, block);
        }
        const ps = Math.max(punch * side, 0);
        if (ps > 0) {
          const jab = v[2].copy(sh).add(V(side * 0.55, 0.02, -0.18));
          hand.lerp(jab, Math.min(1, ps));
        }
      }
      const elbowPole = v[3].copy(sh).add(V(side * 0.35, -0.35, 0.25 - tuck * 0.1));
      const elbow = solveIK(sh, hand, UPPER_ARM, FOREARM, elbowPole, v[4]);
      segment(L.upper, sh, elbow, V(0, 0, 1));
      const hand2 = v[5].subVectors(hand, elbow).normalize().multiplyScalar(FOREARM).add(elbow);
      segment(L.fore, elbow, hand2, V(0, 1, 0));
      // Glove: from the wrist along the forearm, knuckles up and out.
      const wristDir = v[6].subVectors(hand2, elbow).normalize();
      const gloveEnd = v[7].copy(hand2).addScaledVector(wristDir, 1);
      segment(L.glove, hand2, gloveEnd, V(side * 0.3, 1, 0));
      L.glove.matrix.scale(V(1, 1 / 1, 1));
      // Weapon in this hand?
      const holds = weapon > 0 && (weaponHand > 0) === side > 0;
      L.club.visible = holds && weapon === 1;
      if (L.club.visible) {
        const dir = V(0.12 * side, 0.62, 0.34).normalize();
        if (Math.max(punch * side, 0) > 0) dir.lerp(V(side, 0.1, -0.3).normalize(), Math.min(1, punch * side)).normalize();
        const tip = v[8].copy(hand2).addScaledVector(wristDir, 0.06).add(dir);
        segment(L.club, v[9].copy(hand2).addScaledVector(wristDir, 0.06), tip, V(0, 0, 1));
      }
      if (holds && weapon === 2) this.updateChain(v[10].copy(hand2).addScaledVector(wristDir, 0.06), side, punch);
      // ---- leg
      const hip = v[0].copy(HIP[i]).applyMatrix4(R);
      let foot = v[1];
      if (thrown) foot.copy(hip).add(V(side * 0.2, -0.75, 0.1).transformDirection(R).multiplyScalar(0.9));
      else {
        foot.copy(ANKLE[i]);
        const kk = Math.max(kick * side, 0);
        if (kk > 0) foot.lerp(v[2].copy(hip).add(V(side * 0.8, -0.3, -0.2)), Math.min(1, kk));
      }
      const knock = Math.max(hang * side, 0);
      const kneePole = v[3].copy(hip).add(V(side * (0.2 + knock * 0.6), -0.1, -0.8));
      const knee = solveIK(hip, foot, THIGH, SHIN, kneePole, v[4]);
      segment(L.thigh, hip, knee, V(side, 0, 0));
      const ankle = v[5].subVectors(foot, knee).normalize().multiplyScalar(SHIN).add(knee);
      segment(L.shin, knee, ankle, V(side, 0, 0));
      // Boot: its +y runs knee -> ankle over [0.45, 1.0]; foot towards -z.
      const kneeToAnkle = v[6].subVectors(ankle, knee);
      const bootStart = v[7].copy(knee);
      segment(L.boot, bootStart, v[8].copy(knee).add(kneeToAnkle), V(0, 0, 1));
    }
    if (!(weapon === 2)) this.chainMesh.visible = false;
  }

  updateChain(grip, side, punch) {
    const pts = this.chainPts;
    const up = V(0.12 * side, 0.62, 0.34).normalize();
    const hang = V(0.18 * side, 0.35, 0.5).normalize();
    const swing = Math.max(punch * side, 0);
    const out = V(side, 0.05, -0.2).normalize();
    let p = grip.clone();
    for (let k = 0; k < pts.length; k++) {
      const t = k / (pts.length - 1);
      const dir = up.clone().multiplyScalar(1 - t).addScaledVector(hang, t).lerp(out, swing).normalize();
      pts[k].copy(p);
      p = p.clone().addScaledVector(dir, 0.075);
    }
    const g = tubeAlong(pts, 0.012, 6);
    this.chainMesh.geometry.dispose();
    this.chainMesh.geometry = g;
    this.chainMesh.visible = true;
  }
}

// Race numbers down the grid; the player carries 1.
const NUMBERS = [1, 27, 46, 8, 93, 5, 72, 34, 19, 63, 10, 88];

export class Bikes {
  constructor(scene, tex) {
    this.scene = scene;
    this.tex = tex;
    this.list = [];
    this.group = new THREE.Group();
    this.group.name = 'bikes';
    scene.add(this.group);
  }

  update(frame) {
    const n = frame[18];
    while (this.list.length < n) {
      const b = new Bike(this.tex);
      this.list.push(b);
      this.group.add(b.root);
    }
    const contacts = WORLD_UNIFORMS.uContacts.value;
    const cw = WORLD_UNIFORMS.uContactW.value;
    cw.fill(0);
    for (let i = 0; i < this.list.length; i++) {
      const b = this.list[i];
      b.root.visible = i < n;
      if (i >= n) continue;
      const o = FRAME_HEADER + i * BIKE_STRIDE;
      b.u.uNumber.value = i === 0 ? 1 : NUMBERS[i % NUMBERS.length];
      // Full detail within a few bike lengths of the camera.
      const away = Math.hypot(frame[o + 12] - frame[0], frame[o + 13] - frame[1], frame[o + 14] - frame[2]);
      b.setLod(away > (b.far ? 13 : 15));
      b.update(frame, o);
      if (i < 8) {
        const m = frame;
        const x = m[o + 12];
        const z = m[o + 14];
        // Forward is -z in bike space: the matrix's third column.
        const yaw = Math.atan2(-m[o + 10], -m[o + 8]);
        contacts[i].set(x, frame[o + B.GROUND_Y], z, yaw);
        cw[i] = frame[o + B.CONTACT] * (1 - frame[o + B.GHOST]);
      }
    }
  }
}
