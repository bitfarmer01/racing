// Superbikes and their riders, built procedurally in detail: lofted
// fairings in clear-coated paint with a livery, a twin-spar alloy frame,
// upside-down forks, radial calipers, drilled floating discs, split-spoke
// rims, treaded tyres, a titanium exhaust; riders in leathers with armour,
// gloves, boots and a full-face helmet with an iridescent visor. Arms and
// legs are posed with two-bone IK so hands stay on the bars and feet on
// the pegs through tuck, hang-off, punches, kicks and guard.

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { withAtmosphere } from './atmosphere.js';
import { packed, patch } from './materials.js';
import { scuffPatch } from './damage.js';
import { FallPose, J, fallIndex } from './fall.js';
import { B, BIKE_STRIDE, FRAME_HEADER } from './layout.js';
import { WORLD_UNIFORMS } from './world.js';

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
const PEG = [V(-0.215, 0.45, 0.2), V(0.215, 0.45, 0.2)];
const GRIP = [V(-0.33, 0.94, -0.42), V(0.33, 0.94, -0.42)];
const NECK = V(0, 1.36, -0.27);
const UPPER_ARM = 0.3;
const FOREARM = 0.3;
const THIGH = 0.44;
const SHIN = 0.45;
// Bikes past the racers are ghosts: see-through, and they cast no shadow.
const RACERS = 8;

// ------------------------------------------------------- geometry tools --

// A loft through superelliptic sections {c: Vector3, w, h, n}; rings are
// perpendicular to the path, with `side` as the reference right vector.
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

const S = (z, y, w, h, n = 3, x = 0) => ({ c: V(x, y, z), w, h, n });
const SP = (c, w, h, n = 2) => ({ c, w, h, n });

// A tapered rod from a to b.
function rod(a, b, r0, r1 = r0, seg = 12, caps = true) {
  return loft([SP(a, r0, r0, 2), SP(b, r1, r1, 2)], seg, { caps, side: Math.abs(b.x - a.x) > 0.9 * a.distanceTo(b) ? V(0, 0, 1) : V(1, 0, 0) });
}

function ball(c, sx, sy = sx, sz = sx, ws = 16, hs = 12) {
  const g = new THREE.SphereGeometry(1, ws, hs);
  g.scale(sx, sy, sz);
  g.translate(c.x, c.y, c.z);
  return g;
}

function rbox(c, sx, sy, sz, r = 0.01) {
  const g = new RoundedBoxGeometry(sx * 2, sy * 2, sz * 2, 2, Math.min(r, sx, sy, sz));
  g.translate(c.x, c.y, c.z);
  return g;
}

// A disc across the x axis (lies in the y-z plane) from a 2D shape.
function extrudeX(shape, depth, x, c, bevel = 0) {
  const g = new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: bevel > 0,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 2,
    curveSegments: 32,
  });
  g.translate(0, 0, -depth / 2);
  g.rotateY(Math.PI / 2);
  g.translate(x, c.y, c.z);
  return g;
}

function circle(r, seg = 48, cw = false) {
  const p = new THREE.Path();
  p.absarc(0, 0, r, 0, Math.PI * 2, cw);
  return p;
}

// Ring of radius r0..r1 around the x axis (a cylinder band).
function band(x0, x1, r, c, seg = 48, open = true) {
  const g = new THREE.CylinderGeometry(r, r, x1 - x0, seg, 1, open);
  g.rotateZ(Math.PI / 2);
  g.translate((x0 + x1) / 2, c.y, c.z);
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

// ----------------------------------------------------------- the bike --

function tyre(axle, width, rRim, seg = 64, rows = 18) {
  const pos = [];
  const uv = [];
  const idx = [];
  for (let i = 0; i <= seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    for (let j = 0; j <= rows; j++) {
      const t = j / rows;
      const phi = (t * 2 - 1) * Math.PI * 0.5 * 1.08;
      const x = width * Math.sin(phi) * 1.0;
      const cr = Math.max(0, Math.cos(phi));
      const r = rRim + (WHEEL_R - rRim) * Math.pow(cr, 0.55);
      pos.push(axle.x + x, axle.y + Math.cos(a) * r, axle.z + Math.sin(a) * r);
      uv.push(t, i / seg);
    }
  }
  for (let i = 0; i < seg; i++) {
    for (let j = 0; j < rows; j++) {
      const a = i * (rows + 1) + j;
      const b = a + rows + 1;
      idx.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// Five split spokes from hub to rim, as one extruded shape.
function rimShape(rOuter, rHub) {
  const shape = new THREE.Shape();
  shape.absarc(0, 0, rOuter, 0, Math.PI * 2, false);
  const spokes = 5;
  for (let k = 0; k < spokes; k++) {
    const a0 = (k / spokes) * Math.PI * 2;
    // The window between two spoke pairs, and the slot inside each pair.
    for (const [from, to, rin] of [
      [a0 + 0.2, a0 + (Math.PI * 2) / spokes - 0.2, rHub + 0.02],
      [a0 - 0.07, a0 + 0.07, rHub + 0.07],
    ]) {
      const hole = new THREE.Path();
      const rout = rOuter - 0.022;
      const steps = 10;
      hole.moveTo(Math.cos(from) * rin, Math.sin(from) * rin);
      for (let s = 0; s <= steps; s++) {
        const a = from + ((to - from) * s) / steps;
        hole.lineTo(Math.cos(a) * rout, Math.sin(a) * rout);
      }
      for (let s = steps; s >= 0; s--) {
        const a = from + ((to - from) * s) / steps;
        const rr = rin + (s === 0 || s === steps ? 0 : 0.01);
        hole.lineTo(Math.cos(a) * rr, Math.sin(a) * rr);
      }
      if (to - from > 0.3) shape.holes.push(hole);
      else shape.holes.push(hole);
    }
  }
  return shape;
}

function discShape(rOut, rIn, holes = 3) {
  const s = new THREE.Shape();
  s.absarc(0, 0, rOut, 0, Math.PI * 2, false);
  s.holes.push(circle(rIn, 48, true));
  // Drilled holes in staggered rows.
  for (let k = 0; k < 24; k++) {
    for (let j = 0; j < holes; j++) {
      const a = (k / 24) * Math.PI * 2 + j * 0.09;
      const r = rIn + ((rOut - rIn) * (j + 1)) / (holes + 1);
      const h = new THREE.Path();
      h.absarc(Math.cos(a) * r, Math.sin(a) * r, 0.0042, 0, Math.PI * 2, true);
      s.holes.push(h);
    }
  }
  return s;
}

function carrierShape(rOut, rHub) {
  const s = new THREE.Shape();
  const arms = 6;
  for (let k = 0; k <= arms * 8; k++) {
    const a = (k / (arms * 8)) * Math.PI * 2;
    const f = Math.pow(Math.abs(Math.cos(a * arms * 0.5)), 6);
    const r = rHub + (rOut - rHub) * f;
    if (k === 0) s.moveTo(Math.cos(a) * r, Math.sin(a) * r);
    else s.lineTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  s.holes.push(circle(rHub * 0.45, 24, true));
  return s;
}

function wheel(axle, front) {
  const p = new Parts();
  const width = front ? 0.062 : 0.095;
  const rRim = 0.216;
  p.add('tyre', tyre(axle, width, rRim));
  // Rim: barrel, machined lips and split spokes.
  const half = width * 0.86;
  p.add('rimPaint', band(axle.x - half, axle.x + half, rRim - 0.004, axle, 64));
  p.add('rimLip', band(axle.x - half - 0.004, axle.x - half + 0.004, rRim + 0.002, axle, 64));
  p.add('rimLip', band(axle.x + half - 0.004, axle.x + half + 0.004, rRim + 0.002, axle, 64));
  p.add('rimPaint', extrudeX(rimShape(rRim - 0.004, 0.045), 0.03, axle.x, axle, 0.004));
  p.add('hub', band(axle.x - half * 0.9, axle.x + half * 0.9, 0.045, axle, 24, false));
  p.add('chrome', band(axle.x - half - 0.02, axle.x + half + 0.02, 0.016, axle, 16, false));
  if (front) {
    for (const x of [-0.088, 0.088]) {
      p.add('disc', extrudeX(discShape(0.16, 0.12), 0.005, axle.x + x, axle));
      p.add('carrier', extrudeX(carrierShape(0.122, 0.05), 0.008, axle.x + x * 0.94, axle));
    }
  } else {
    p.add('disc', extrudeX(discShape(0.11, 0.075, 2), 0.005, axle.x + 0.1, axle));
    p.add('carrier', extrudeX(carrierShape(0.077, 0.04), 0.008, axle.x + 0.096, axle));
    // Sprocket with teeth.
    const sp = new THREE.Shape();
    const teeth = 42;
    for (let k = 0; k <= teeth * 2; k++) {
      const a = (k / (teeth * 2)) * Math.PI * 2;
      const r = k % 2 ? 0.104 : 0.112;
      if (k === 0) sp.moveTo(Math.cos(a) * r, Math.sin(a) * r);
      else sp.lineTo(Math.cos(a) * r, Math.sin(a) * r);
    }
    for (let k = 0; k < 6; k++) {
      const h = new THREE.Path();
      const a = (k / 6) * Math.PI * 2;
      h.absarc(Math.cos(a) * 0.07, Math.sin(a) * 0.07, 0.018, 0, Math.PI * 2, true);
      sp.holes.push(h);
    }
    sp.holes.push(circle(0.04, 24, true));
    p.add('sprocket', extrudeX(sp, 0.006, axle.x - 0.085, axle));
  }
  return p;
}

function body() {
  const p = new Parts();
  // Twin alloy spars from the steering head round the engine to the pivot.
  for (const x of [-1, 1]) {
    p.add(
      'alloy',
      loft(
        [
          S(-0.5, 0.92, 0.03, 0.05, 6, 0.06 * x),
          S(-0.4, 0.86, 0.028, 0.075, 6, 0.13 * x),
          S(-0.22, 0.79, 0.028, 0.08, 6, 0.165 * x),
          S(-0.02, 0.68, 0.028, 0.08, 6, 0.165 * x),
          S(0.06, 0.52, 0.03, 0.07, 6, 0.14 * x),
          S(0.08, 0.42, 0.03, 0.05, 6, 0.13 * x),
        ],
        12,
      ),
    );
    // Subframe rails under the seat.
    p.add('dark', rod(V(0.1 * x, 0.72, 0.02), V(0.07 * x, 0.86, 0.6), 0.013));
    p.add('dark', rod(V(0.12 * x, 0.52, 0.08), V(0.07 * x, 0.84, 0.5), 0.011));
    // Rearsets: peg, heel guard and lever.
    p.add('alloy', rbox(V(0.17 * x, 0.47, 0.2), 0.012, 0.05, 0.05, 0.008));
    p.add('knurl', rod(V(0.17 * x, 0.45, 0.2), V(0.25 * x, 0.45, 0.2), 0.011));
    p.add('alloy', rod(V(0.18 * x, 0.44, 0.19), V(0.2 * x, 0.42, 0.06), 0.006));
  }
  // Engine: crankcase, cylinder block, head, covers and a radiator.
  p.add(
    'engine',
    loft(
      [S(-0.34, 0.38, 0.13, 0.1, 5), S(-0.2, 0.36, 0.16, 0.13, 5), S(0.04, 0.4, 0.15, 0.12, 5), S(0.1, 0.44, 0.1, 0.08, 5)],
      20,
    ),
  );
  p.add('engine', rbox(V(0, 0.6, -0.24), 0.135, 0.11, 0.085, 0.02));
  p.add('engine', rbox(V(0, 0.73, -0.27), 0.12, 0.035, 0.07, 0.015));
  for (let k = 0; k < 5; k++) p.add('alloy', rbox(V(0, 0.52 + k * 0.035, -0.33), 0.14, 0.006, 0.012, 0.003));
  for (const x of [-0.165, 0.165]) {
    p.add('cover', extrudeX(new THREE.Shape().absarc(0, 0, 0.085, 0, Math.PI * 2, false), 0.022, x, V(0, 0.37, -0.14), 0.006));
    p.add('alloy', extrudeX(new THREE.Shape().absarc(0, 0, 0.03, 0, Math.PI * 2, false), 0.006, x * 1.1, V(0, 0.37, -0.14), 0.002));
  }
  p.add('radiator', rbox(V(0, 0.6, -0.44), 0.17, 0.15, 0.025, 0.01));
  // Exhaust: four headers sweep under the engine to a collector and a
  // short titanium can with a carbon end cap.
  for (const x of [-0.075, -0.025, 0.025, 0.075]) {
    p.add(
      'header',
      loft(
        [
          SP(V(x, 0.6, -0.37), 0.02, 0.02),
          SP(V(x, 0.44, -0.45), 0.021, 0.021),
          SP(V(x * 1.2, 0.26, -0.38), 0.022, 0.022),
          SP(V(x * 0.6, 0.18, -0.2), 0.023, 0.023),
          SP(V(0.03, 0.2, -0.02), 0.025, 0.025),
        ],
        10,
        { caps: false },
      ),
    );
  }
  p.add(
    'header',
    loft(
      [SP(V(0.03, 0.2, -0.04), 0.04, 0.035), SP(V(0.1, 0.25, 0.12), 0.042, 0.04), SP(V(0.15, 0.32, 0.2), 0.045, 0.045)],
      14,
    ),
  );
  p.add(
    'titanium',
    loft(
      [
        SP(V(0.15, 0.32, 0.2), 0.05, 0.05, 2),
        SP(V(0.19, 0.42, 0.34), 0.072, 0.062, 2.6),
        SP(V(0.21, 0.52, 0.56), 0.067, 0.057, 2.6),
        SP(V(0.215, 0.545, 0.62), 0.06, 0.05, 2.4),
      ],
      24,
      { caps: false },
    ),
  );
  p.add('carbon', loft([SP(V(0.215, 0.545, 0.62), 0.06, 0.05, 2.4), SP(V(0.217, 0.55, 0.66), 0.045, 0.038, 2.2)], 24, { caps: false }));
  p.add('dark', ball(V(0.217, 0.55, 0.662), 0.028, 0.024, 0.006, 16, 8));
  // Heat shield on the can, carbon.
  p.add('carbon', loft([SP(V(0.26, 0.45, 0.34), 0.01, 0.05, 3), SP(V(0.275, 0.53, 0.52), 0.01, 0.05, 3)], 10));

  // Fairing: a sharp nose over the front wheel; side panels drop round the
  // engine once they are clear of the tyre.
  p.add(
    'paint',
    loft(
      [
        S(-0.98, 0.79, 0.02, 0.03, 2.2),
        S(-0.93, 0.79, 0.1, 0.075, 2.8),
        S(-0.82, 0.8, 0.16, 0.12, 3.4),
        S(-0.68, 0.79, 0.19, 0.14, 3.8),
        S(-0.52, 0.73, 0.205, 0.2, 4.2),
        S(-0.38, 0.6, 0.208, 0.31, 4.5),
        S(-0.22, 0.55, 0.195, 0.28, 4.4),
        S(-0.08, 0.53, 0.155, 0.21, 3.8),
        S(0.0, 0.53, 0.09, 0.12, 2.8),
      ],
      40,
    ),
  );
  // Winglets on the nose sides.
  for (const x of [-1, 1]) {
    p.add('carbon', loft([S(-0.78, 0.74, 0.005, 0.03, 2, 0.17 * x), S(-0.7, 0.74, 0.07, 0.022, 2, 0.24 * x), S(-0.62, 0.75, 0.005, 0.02, 2, 0.2 * x)], 8));
    // Side vents: dark louvres let into the panel.
    for (let k = 0; k < 3; k++) {
      p.add('dark', rbox(V(0.2 * x, 0.52 - k * 0.055, -0.34 + k * 0.02), 0.012, 0.012, 0.09, 0.006));
    }
  }
  // Belly pan in carbon.
  p.add('carbon', loft([S(-0.4, 0.24, 0.12, 0.05, 3), S(-0.2, 0.17, 0.15, 0.05, 3), S(0.02, 0.2, 0.12, 0.04, 3)], 20));
  // Intake and headlights.
  p.add('dark', loft([S(-0.985, 0.735, 0.04, 0.018, 3), S(-0.92, 0.725, 0.055, 0.026, 3)], 14));
  for (const x of [-1, 1]) {
    p.add('headlight', loft([S(-0.955, 0.785, 0.01, 0.012, 3, 0.06 * x), S(-0.9, 0.8, 0.045, 0.014, 3, 0.11 * x), S(-0.84, 0.81, 0.01, 0.01, 3, 0.14 * x)], 10));
  }
  // Screen.
  p.add(
    'glass',
    loft(
      [S(-0.86, 0.9, 0.08, 0.008, 2.4), S(-0.76, 0.96, 0.12, 0.01, 2.4), S(-0.64, 1.0, 0.11, 0.01, 2.4), S(-0.56, 0.99, 0.07, 0.008, 2.4)],
      18,
    ),
  );
  // Dash behind the screen.
  p.add('dark', rbox(V(0, 0.96, -0.58), 0.06, 0.02, 0.035, 0.008));
  p.add('lcd', rbox(V(0, 0.982, -0.575), 0.05, 0.003, 0.028, 0.002));
  // Tank, seat and a tail that kicks up.
  p.add(
    'paint',
    loft([S(-0.52, 0.92, 0.1, 0.06, 2.6), S(-0.42, 0.97, 0.17, 0.1, 2.8), S(-0.22, 0.985, 0.19, 0.11, 3.0), S(-0.04, 0.95, 0.16, 0.09, 3.0), S(0.05, 0.9, 0.1, 0.05, 2.6)], 28),
  );
  p.add('alloy', ball(V(0, 1.06, -0.3), 0.035, 0.008, 0.035, 16, 6));
  p.add('seat', loft([S(0.02, 0.9, 0.11, 0.03, 3.5), S(0.2, 0.915, 0.13, 0.035, 3.5), S(0.34, 0.945, 0.11, 0.03, 3.5)], 20));
  p.add(
    'paint',
    loft([S(0.12, 0.84, 0.14, 0.05, 3.0), S(0.34, 0.9, 0.15, 0.06, 3.0), S(0.56, 0.98, 0.1, 0.06, 3.0), S(0.72, 1.03, 0.05, 0.035, 2.6), S(0.77, 1.035, 0.02, 0.02, 2.0)], 24),
  );
  p.add('taillight', loft([S(0.735, 1.0, 0.03, 0.008, 3), S(0.765, 1.025, 0.012, 0.006, 3)], 10));
  // Rear hugger, number plate hanger.
  p.add('carbon', loft([S(0.48, 0.66, 0.06, 0.015, 3), S(0.66, 0.62, 0.09, 0.015, 3), S(0.8, 0.5, 0.08, 0.012, 3)], 14));
  // Rear shock: spring over a damper body.
  const shockA = V(0, 0.5, 0.22);
  const shockB = V(0, 0.84, 0.06);
  p.add('gold', rod(shockA, shockA.clone().lerp(shockB, 0.45), 0.024));
  p.add('chrome', rod(shockA.clone().lerp(shockB, 0.4), shockB, 0.012));
  const coil = [];
  const dir = shockB.clone().sub(shockA);
  for (let k = 0; k <= 80; k++) {
    const t = 0.15 + (k / 80) * 0.7;
    const a = t * 40;
    coil.push(shockA.clone().addScaledVector(dir, t).add(V(Math.cos(a) * 0.04, 0, Math.sin(a) * 0.04)));
  }
  p.add('spring', tubeAlong(coil, 0.006, 6));
  return p;
}

function tubeAlong(points, r, radial = 8) {
  return loft(points.map((c) => SP(c, r, r, 2)), radial, { caps: false, side: V(0, 0, 1) });
}

// Fork tubes, yokes and bars: sprung, steering.
function steerAssembly() {
  const p = new Parts();
  for (const x of [-0.1, 0.1]) {
    const base = FRONT_AXLE.clone().add(V(x, 0, 0));
    // Outer (upper) tube of the upside-down fork, anodised.
    p.add('forkOuter', rod(base.clone().addScaledVector(RAKE, 0.36), base.clone().addScaledVector(RAKE, 0.76), 0.034, 0.033, 20));
    p.add('alloy', rod(base.clone().addScaledVector(RAKE, 0.76), base.clone().addScaledVector(RAKE, 0.79), 0.022, 0.018, 12));
    // Adjuster cap.
    p.add('gold', rod(base.clone().addScaledVector(RAKE, 0.79), base.clone().addScaledVector(RAKE, 0.8), 0.012, 0.012, 8));
  }
  // Yokes.
  for (const t of [0.6, 0.73]) {
    const c = FRONT_AXLE.clone().addScaledVector(RAKE, t);
    const g = new RoundedBoxGeometry(0.27, 0.025, 0.07, 2, 0.01);
    const m = new THREE.Matrix4().lookAt(V(0, 0, 0), RAKE, V(0, 0, 1));
    void m;
    g.translate(c.x, c.y, c.z);
    p.add('alloy', g);
  }
  // Clip-ons, levers, reservoirs and grips.
  for (const x of [-1, 1]) {
    const a = V(0.1 * x, 0.93, -0.5);
    const h = GRIP[x < 0 ? 0 : 1];
    p.add('dark', rod(a, h, 0.012));
    p.add('grip', rod(h, h.clone().add(V(0.08 * x, -0.005, 0.015)), 0.017, 0.017, 14));
    p.add('alloy', rod(h.clone().add(V(0.09 * x, -0.005, 0.017)), h.clone().add(V(0.1 * x, -0.005, 0.019)), 0.019, 0.016, 10));
    // Lever curving out in front of the grip.
    p.add('alloy', tubeAlong([h.clone().add(V(-0.01 * x, 0.0, -0.025)), h.clone().add(V(0.04 * x, -0.01, -0.06)), h.clone().add(V(0.12 * x, -0.015, -0.05))], 0.006, 6));
    p.add('dark', rbox(h.clone().add(V(-0.02 * x, 0.02, -0.02)), 0.02, 0.016, 0.02, 0.006));
    if (x > 0) p.add('reservoir', rod(V(0.2, 0.98, -0.47), V(0.2, 1.03, -0.46), 0.015, 0.015, 12));
  }
  return p;
}

// Inner fork tubes, axle clamps, calipers and fender: unsprung, steering.
function forkLower() {
  const p = new Parts();
  for (const x of [-0.1, 0.1]) {
    const base = FRONT_AXLE.clone().add(V(x, 0, 0));
    p.add('stanchion', rod(base.clone().addScaledVector(RAKE, 0.03), base.clone().addScaledVector(RAKE, 0.5), 0.025, 0.025, 20));
    p.add('forkFoot', rbox(base.clone().add(V(0, 0.0, 0.0)), 0.03, 0.06, 0.04, 0.012));
    // Radial-mount four-piston caliper behind the leg.
    const cal = base.clone().add(V(x > 0 ? -0.012 : 0.012, 0.07, 0.11));
    const g = new RoundedBoxGeometry(0.035, 0.15, 0.05, 2, 0.012);
    g.rotateX(-0.75);
    g.translate(cal.x, cal.y, cal.z);
    p.add('caliper', g);
    p.add('alloy', rod(cal.clone().add(V(0, -0.05, -0.05)), cal.clone().add(V(0, 0.07, -0.08)), 0.006));
  }
  p.add(
    'paint',
    loft([S(-0.96, 0.56, 0.06, 0.01, 2.5), S(-0.86, 0.68, 0.075, 0.012, 2.5), S(-0.72, 0.71, 0.08, 0.012, 2.5), S(-0.58, 0.65, 0.07, 0.01, 2.5)], 16),
  );
  return p;
}

function swingarm() {
  const p = new Parts();
  // Gull-wing on the right so the exhaust tucks in; braced on the left.
  for (const x of [-1, 1]) {
    p.add(
      'alloy',
      loft(
        [
          S(PIVOT.z, PIVOT.y, 0.032, 0.06, 6, 0.11 * x),
          S(0.25, 0.44, 0.03, 0.07, 6, 0.13 * x),
          S(0.45, 0.39, 0.026, 0.055, 6, 0.13 * x),
          S(REAR_AXLE.z, WHEEL_R + 0.005, 0.022, 0.035, 6, 0.125 * x),
        ],
        12,
      ),
    );
    p.add('alloy', rbox(V(0.125 * x, WHEEL_R, REAR_AXLE.z + 0.01), 0.018, 0.04, 0.045, 0.01));
  }
  p.add('alloy', loft([S(0.22, 0.46, 0.13, 0.03, 4), S(0.3, 0.44, 0.13, 0.03, 4)], 12));
  // Chain runs on the left.
  const top = [];
  const bot = [];
  for (let k = 0; k <= 12; k++) {
    const t = k / 12;
    top.push(V(-0.085, 0.42 + (WHEEL_R + 0.108 - 0.42) * t, -0.12 + (REAR_AXLE.z + 0.12) * t));
    bot.push(V(-0.085, 0.33 + (WHEEL_R - 0.104 - 0.33) * t, -0.1 + (REAR_AXLE.z + 0.1) * t));
  }
  p.add('chain', tubeAlong(top, 0.008, 6));
  p.add('chain', tubeAlong(bot, 0.008, 6));
  // Chain guard.
  p.add('carbon', loft([S(0.25, 0.5, 0.008, 0.03, 3, -0.11), S(0.5, 0.45, 0.008, 0.03, 3, -0.11)], 6));
  return p;
}

// ---------------------------------------------------------- the rider --

function torso() {
  const p = new Parts();
  // Pelvis and back in a racing crouch.
  // Pelvis wide enough to swallow the hip joints, so the thighs grow out
  // of it rather than meeting it as separate balls.
  p.add('leather', ball(V(0, 1.01, 0.2), 0.17, 0.1, 0.135, 28, 18));
  p.add(
    'leather',
    loft(
      [
        S(0.27, 1.0, 0.15, 0.1, 2.4),
        S(0.16, 1.07, 0.17, 0.12, 2.4),
        S(0.02, 1.18, 0.185, 0.12, 2.5),
        S(-0.1, 1.27, 0.2, 0.125, 2.6),
        S(-0.2, 1.31, 0.17, 0.1, 2.4),
        S(-0.25, 1.32, 0.08, 0.06, 2.2),
      ],
      28,
    ),
  );
  // Aero hump and back protector panel in the accent colour.
  p.add(
    'accent',
    loft([S(0.16, 1.17, 0.05, 0.03, 2.2), S(0.0, 1.29, 0.095, 0.075, 2.4), S(-0.12, 1.38, 0.085, 0.055, 2.4), S(-0.19, 1.39, 0.03, 0.02, 2.0)], 20),
  );
  // Side panels: stretch inserts down the flanks.
  for (const x of [-1, 1]) {
    p.add('stretch', loft([S(0.18, 1.06, 0.01, 0.05, 3, 0.165 * x), S(-0.05, 1.2, 0.01, 0.06, 3, 0.19 * x), S(-0.16, 1.27, 0.01, 0.04, 3, 0.17 * x)], 8));
  }
  return p;
}

function helmet() {
  // Built around the head centre at the origin, facing -z.
  const p = new Parts();
  p.add('helmet', ball(V(0, 0, 0.0), 0.128, 0.142, 0.162, 48, 32));
  // Fuller lower back of the shell, where it wraps the skull.
  p.add('helmet', ball(V(0, -0.03, 0.035), 0.122, 0.112, 0.13, 32, 20));
  // Chin bar wraps under the visor.
  p.add(
    'helmet',
    loft([SP(V(0, -0.085, -0.03), 0.112, 0.06, 2.4), SP(V(0, -0.082, -0.12), 0.095, 0.055, 2.4), SP(V(0, -0.07, -0.165), 0.055, 0.04, 2.0)], 28),
  );
  // Visor: a wide curved shield over the eye port.
  // Centred on phi = 1.5 pi, which three's sphere puts at -z (forward).
  const phi0 = Math.PI * 1.12;
  const phiL = Math.PI * 0.76;
  const th0 = Math.PI * 0.36;
  const thL = Math.PI * 0.2;
  const visor = new THREE.SphereGeometry(1, 40, 16, phi0, phiL, th0, thL);
  const VS = V(0.136, 0.15, 0.172);
  visor.scale(VS.x, VS.y, VS.z);
  p.add('visor', visor);
  // Rubber gasket round the eye port, just proud of the shell.
  const at = (ph, th, k = 1.0) => V(-Math.cos(ph) * Math.sin(th) * VS.x * k, Math.cos(th) * VS.y * k, Math.sin(ph) * Math.sin(th) * VS.z * k);
  const rim = [];
  const N = 28;
  for (let i = 0; i <= N; i++) rim.push(at(phi0 + (phiL * i) / N, th0 - 0.02, 0.995));
  for (let i = 1; i <= 6; i++) rim.push(at(phi0 + phiL + 0.015, th0 + (thL * i) / 6, 0.995));
  for (let i = N - 1; i >= 0; i--) rim.push(at(phi0 + (phiL * i) / N, th0 + thL + 0.03, 0.995));
  for (let i = 5; i >= 0; i--) rim.push(at(phi0 - 0.015, th0 + (thL * i) / 6, 0.995));
  p.add('dark', tubeAlong(rim, 0.0055, 6));
  // Visor pivot plates.
  for (const x of [-1, 1]) p.add('dark', ball(V(0.128 * x, -0.005, -0.04), 0.009, 0.024, 0.024, 12, 8));
  // Rear spoiler and top vents.
  p.add('dark', loft([SP(V(0, 0.1, 0.1), 0.06, 0.01, 2.4), SP(V(0, 0.085, 0.175), 0.075, 0.013, 2.4)], 16));
  for (const x of [-0.04, 0.04]) p.add('dark', rbox(V(x, 0.132, -0.05), 0.009, 0.004, 0.02, 0.003));
  // Chin vent.
  p.add('dark', rbox(V(0, -0.088, -0.152), 0.022, 0.008, 0.008, 0.004));
  // Neck roll and base trim.
  p.add('dark', ball(V(0, -0.12, 0.04), 0.1, 0.03, 0.11, 24, 8));
  return p;
}

// Limb segments are built along +y from 0 to 1 and stretched to length.
// `profile` lists [y, half-width (x), half-depth (z)] down the limb, so
// thighs, calves and forearms get their muscle shape, not a straight tube.
function limb(r0, r1, slot, extra, profile = null, len = 0.4, joint = 1) {
  const p = new Parts();
  const prof = profile || [
    [0, r0, r0 * 0.92],
    [0.5, (r0 + r1) * 0.52, (r0 + r1) * 0.47],
    [1, r1, r1 * 0.92],
  ];
  p.add(slot, loft(prof.map(([y, w, h]) => SP(V(0, y, 0), w, h, 2.15)), 22, { side: V(1, 0, 0) }));
  // A soft joint cap so elbows and knees stay round when bent.
  // The mesh is stretched to `len` along y, so divide that back out here
  // to keep the joint a sphere once posed.
  const rj = (prof[0][1] + prof[0][2]) * 0.48 * joint;
  p.add(slot, ball(V(0, 0, 0), rj, rj / len, rj, 20, 12));
  if (extra) extra(p);
  return p;
}

function glove() {
  // Fist round a grip, along +y (wrist at 0) with the palm facing -x.
  const p = new Parts();
  p.add('glove', loft([SP(V(0, 0.0, 0), 0.04, 0.032, 2.4), SP(V(0, 0.06, 0.005), 0.048, 0.036, 2.6), SP(V(0, 0.11, 0.0), 0.042, 0.032, 2.6), SP(V(0, 0.14, -0.005), 0.025, 0.022, 2)], 16));
  p.add('carbon', loft([SP(V(0, 0.07, 0.033), 0.035, 0.01, 3), SP(V(0, 0.11, 0.03), 0.032, 0.009, 3)], 10));
  p.add('glove', loft([SP(V(0, -0.06, 0), 0.04, 0.038, 2), SP(V(0, 0.0, 0), 0.042, 0.034, 2)], 14, { caps: false }));
  return p;
}

function boot() {
  // Boot along +y (knee to ankle) with the foot pointing -z at the end.
  const p = new Parts();
  p.add('boot', loft([SP(V(0, 0.45, 0), 0.055, 0.06, 2.2), SP(V(0, 0.8, 0), 0.05, 0.055, 2.2), SP(V(0, 0.98, 0.0), 0.048, 0.05, 2.4)], 16));
  p.add('boot', loft([SP(V(0, 0.96, 0.03), 0.045, 0.05, 2.6), SP(V(0, 1.03, -0.05), 0.042, 0.035, 2.6), SP(V(0, 1.03, -0.15), 0.033, 0.03, 2.4)], 16));
  // Toe slider and shin plate.
  p.add('slider', ball(V(0.036, 1.03, -0.12), 0.012, 0.018, 0.03, 10, 6));
  p.add('bootPlate', loft([SP(V(0, 0.55, -0.045), 0.035, 0.01, 3), SP(V(0, 0.85, -0.045), 0.032, 0.01, 3)], 10));
  return p;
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

const LIVERY = /* glsl */ `
// Bike livery in object space: base paint, an accent sweep along the
// flanks and a white pinstripe edging it.
{
  vec3 q = vObjPos;
  float sweep = q.y - (0.6 - 0.28 * q.z);
  float band = smoothstep(0.0, 0.004, sweep + 0.05) * (1.0 - smoothstep(0.0, 0.004, sweep - 0.05));
  float pin = (1.0 - smoothstep(0.004, 0.008, abs(sweep - 0.062))) + (1.0 - smoothstep(0.004, 0.008, abs(sweep + 0.062)));
  float tankStripe = (1.0 - smoothstep(0.03, 0.034, abs(q.x))) * step(0.86, q.y) * step(q.z, 0.1);
  vec3 col = diffuseColor.rgb;
  col = mix(col, uAccent, max(band, tankStripe));
  col = mix(col, vec3(0.85), clamp(pin, 0.0, 1.0) * step(abs(q.x), 0.4));
  diffuseColor.rgb = col;
}`;

const HELMET_GRAPHIC = /* glsl */ `
{
  vec3 q = normalize(vObjPos);
  // A swoosh round the shell and a stripe over the crown.
  float s = q.y - 0.25 * sin(atan(q.x, q.z) * 1.0) ;
  float band = 1.0 - smoothstep(0.08, 0.1, abs(s - 0.05));
  float crown = (1.0 - smoothstep(0.08, 0.1, abs(q.x))) * step(0.2, q.y);
  diffuseColor.rgb = mix(diffuseColor.rgb, uPaint, max(band, crown));
}`;

// Race-suit panels on the leathers: each rider mesh carries a part id, and
// the panel layout is drawn in that part's own space, so the edges stay
// crisp however coarse the mesh is. Base colour is the rider's leathers,
// with black under the arms, inner legs and belly, and stripes in the
// bike's paint along the tops of the arms and the outsides of the legs.
const SUIT = /* glsl */ `
{
  vec3 tex = diffuseColor.rgb / max(diffuse, vec3(0.002));
  vec3 q = vObjPos;
  float part = floor(vSuitPart + 0.5);
  float blk = 0.0;
  float acc = 0.0;
  float pipe = 0.0;
  if (part == 1.0) {
    // Torso: the back runs from the hips (z 0.27) up to the neck (z -0.25).
    float yc = 1.0 + (0.27 - q.z) * 0.615;
    float dy = q.y - yc;
    blk = 1.0 - smoothstep(-0.05, -0.03, dy);
    float ax = abs(q.x);
    float chev = abs(ax - 0.075 - (q.z + 0.25) * 0.13);
    acc = (1.0 - smoothstep(0.016, 0.02, chev)) * step(-0.02, dy);
    pipe = (1.0 - smoothstep(0.002, 0.004, abs(dy + 0.04)));
    // Seat and hips: a dark panel with a team-colour band across the top,
    // so the rider's backside doesn't read as one big white egg.
    float hip = smoothstep(0.06, 0.11, q.z);
    blk = max(blk, hip * (1.0 - smoothstep(1.085, 1.1, q.y)));
    acc = max(acc * (1.0 - hip), hip * (smoothstep(1.095, 1.1, q.y) - smoothstep(1.125, 1.13, q.y)));
  } else if (part >= 2.0 && part <= 5.0) {
    float top = abs(atan(q.x, q.z));
    if (part < 4.0) {
      blk = smoothstep(1.75, 1.95, top);
      acc = 1.0 - smoothstep(0.34, 0.42, top);
      if (part == 3.0) acc *= 1.0 - smoothstep(0.55, 0.6, q.y);
      pipe = 1.0 - smoothstep(0.03, 0.06, abs(top - 0.47));
    } else if (part == 4.0) {
      blk = smoothstep(1.95, 2.15, top);
      acc = (1.0 - smoothstep(0.42, 0.5, top)) * smoothstep(0.1, 0.14, q.y) * (1.0 - smoothstep(0.84, 0.86, q.y));
      pipe = (1.0 - smoothstep(0.03, 0.06, abs(top - 0.56))) * smoothstep(0.1, 0.14, q.y);
    } else {
      blk = smoothstep(1.95, 2.15, top);
      acc = (1.0 - smoothstep(0.55, 0.65, top)) * (1.0 - smoothstep(0.32, 0.36, q.y));
    }
  }
  // Joint spheres (below the limb's start) stay plain, so knees and
  // elbows read as part of the limb rather than separate balls.
  if (part >= 2.0 && part <= 5.0) {
    float j = smoothstep(-0.01, 0.03, q.y);
    acc *= j;
    pipe *= j;
  }
  vec3 col = mix(diffuse, vec3(0.02), blk);
  col = mix(col, uPaint, acc * (1.0 - blk));
  col = mix(col, vec3(0.85), pipe * (1.0 - blk) * (1.0 - acc) * 0.8);
  diffuseColor.rgb = tex * col;
}`;

function suitPatch(m, u) {
  return patch(
    m,
    (shader) => {
      shader.uniforms.uPaint = u.uPaint;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float suitPart;\nvarying float vSuitPart;\nvarying vec3 vSuitPos;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSuitPart = suitPart;\nvSuitPos = position;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vSuitPart;\nvarying vec3 vSuitPos;\nuniform vec3 uPaint;')
        .replace('#include <alphamap_fragment>', `${SUIT.replace('vec3 q = vObjPos;', 'vec3 q = vSuitPos;')}\n#include <alphamap_fragment>`);
    },
    'suit',
  );
}

function ghostPatch(m, u, key) {
  return patch(
    m,
    (shader) => {
      shader.uniforms.uGhost = u.uGhost;
      shader.uniforms.uSpirit = u.uSpirit;
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uGhost, uSpirit;')
        .replace(
          '#include <opaque_fragment>',
          `#include <opaque_fragment>
// A ghost lap's bike is light, not metal: a cool glow, brightest at its
// edges, so it is never mistaken for a rival.
if (uSpirit > 0.0) {
  float rim = 1.0 - abs(dot(normalize(vViewPosition), normal));
  gl_FragColor.rgb = mix(gl_FragColor.rgb * 0.15, vec3(0.05, 0.42, 1.0) * (0.35 + 2.6 * rim * rim), uSpirit);
}`,
        )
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

function objPosPatch(m, u, key, body) {
  return patch(
    m,
    (shader) => {
      shader.uniforms.uAccent = u.uAccent;
      shader.uniforms.uPaint = u.uPaint;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vObjPos;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvObjPos = position;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vObjPos;\nuniform vec3 uAccent;\nuniform vec3 uPaint;')
        .replace('#include <map_fragment>', `#include <map_fragment>\n${body}`);
    },
    key,
  );
}

// One full set per bike, so each bike's paint, ghosting and brake light
// are its own. Programs are shared between bikes.
function bikeMaterials(tex) {
  const u = {
    uGhost: { value: 0 },
    uWear: { value: 0 },
    uSpirit: { value: 0 },
    uAccent: { value: new THREE.Color(1, 1, 1) },
    uPaint: { value: new THREE.Color(1, 0, 0) },
  };
  const M = {};
  const g = (key, m) => {
    M[key] = ghostPatch(withAtmosphere(m), u, key);
    return M[key];
  };
  const paint = new THREE.MeshPhysicalMaterial({ color: 0xcc2222, roughness: 0.32, metalness: 0.35, clearcoat: 1, clearcoatRoughness: 0.04 });
  g('paint', scuffPatch(objPosPatch(paint, u, 'livery', LIVERY), u));
  g('carbon', scuffPatch(packed(new THREE.MeshPhysicalMaterial({ roughness: 0.5, metalness: 0.1, clearcoat: 1, clearcoatRoughness: 0.06 }), { color: tex.carbon.color, normal: tex.carbon.normal, scale: 4, roughMul: 0.6 }), u));
  // Cast and machined aluminium: clean satin metal, no grain at this scale.
  g('alloy', new THREE.MeshStandardMaterial({ color: 0xaeb2b8, roughness: 0.32, metalness: 1 }));
  g('knurl', new THREE.MeshStandardMaterial({ color: 0x8d9096, roughness: 0.45, metalness: 1 }));
  g('dark', new THREE.MeshStandardMaterial({ color: 0x0d0e10, roughness: 0.5, metalness: 0.2 }));
  g('engine', new THREE.MeshStandardMaterial({ color: 0x17181b, roughness: 0.4, metalness: 0.8 }));
  g('cover', new THREE.MeshPhysicalMaterial({ color: 0x23252a, roughness: 0.3, metalness: 0.9, clearcoat: 0.6 }));
  g('radiator', new THREE.MeshStandardMaterial({ color: 0x15161a, roughness: 0.7, metalness: 0.6 }));
  g('chrome', new THREE.MeshStandardMaterial({ color: 0xeeeeee, roughness: 0.06, metalness: 1 }));
  g('gold', new THREE.MeshStandardMaterial({ color: 0xe3a734, roughness: 0.22, metalness: 1 }));
  g('spring', new THREE.MeshStandardMaterial({ color: 0xd8c040, roughness: 0.35, metalness: 0.5 }));
  g('header', objPosPatch(new THREE.MeshStandardMaterial({ color: 0xb8b3ad, roughness: 0.28, metalness: 1 }), u, 'heat', /* glsl */ `
{
  // Heat tint: straw, then blue-purple near the ports, grey at the can.
  float t = clamp((vObjPos.z + 0.45) / 0.6, 0.0, 1.0);
  vec3 straw = vec3(0.85, 0.62, 0.3), blue = vec3(0.32, 0.3, 0.7), grey = vec3(0.7, 0.68, 0.65);
  diffuseColor.rgb = t < 0.4 ? mix(straw, blue, t / 0.4) : mix(blue, grey, (t - 0.4) / 0.6);
}`));
  g('titanium', packed(new THREE.MeshStandardMaterial({ color: 0xb9b7b5, roughness: 0.55, metalness: 1 }), { color: tex.brushed.color, normal: tex.brushed.normal, scale: new THREE.Vector2(1, 3), normalScale: 0.35 }));
  g('glass', new THREE.MeshPhysicalMaterial({ color: 0x1a1d22, roughness: 0.02, metalness: 0, transparent: true, opacity: 0.55, clearcoat: 1, clearcoatRoughness: 0 }));
  g('seat', packed(new THREE.MeshStandardMaterial({ color: 0x2a2a2a, roughness: 1 }), { color: tex.leather.color, normal: tex.leather.normal, scale: 6 }));
  g('headlight', new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xfff1df, emissiveIntensity: 40, roughness: 0.1 }));
  g('taillight', new THREE.MeshStandardMaterial({ color: 0x300000, emissive: 0xff0a05, emissiveIntensity: 3, roughness: 0.1 }));
  g('lcd', new THREE.MeshStandardMaterial({ color: 0x050505, emissive: 0x4fd3ff, emissiveIntensity: 1.5, roughness: 0.1 }));
  g('tyre', packed(new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, metalness: 0, sheen: 0.7, sheenRoughness: 0.45, sheenColor: 0x7a7a7a }), { color: tex.tyre.color, normal: tex.tyre.normal, normalScale: 1.4 }));
  g('rimPaint', new THREE.MeshPhysicalMaterial({ color: 0x111214, roughness: 0.3, metalness: 0.6, clearcoat: 0.8 }));
  g('rimLip', new THREE.MeshStandardMaterial({ color: 0xd9dadc, roughness: 0.15, metalness: 1 }));
  g('hub', new THREE.MeshStandardMaterial({ color: 0x2b2c30, roughness: 0.35, metalness: 1 }));
  g('disc', packed(new THREE.MeshStandardMaterial({ color: 0xd2d4d8, roughness: 0.6, metalness: 1 }), { color: tex.brushed.color, normal: tex.brushed.normal, scale: new THREE.Vector2(20, 1) }));
  g('carrier', new THREE.MeshStandardMaterial({ color: 0xe0a32c, roughness: 0.3, metalness: 1 }));
  g('sprocket', new THREE.MeshStandardMaterial({ color: 0x2a2b2e, roughness: 0.3, metalness: 1 }));
  g('chain', new THREE.MeshStandardMaterial({ color: 0x55565a, roughness: 0.45, metalness: 1 }));
  g('caliper', new THREE.MeshPhysicalMaterial({ color: 0xd42a1c, roughness: 0.3, metalness: 0.3, clearcoat: 0.8 }));
  g('forkOuter', new THREE.MeshPhysicalMaterial({ color: 0x1d1e22, roughness: 0.25, metalness: 0.8, clearcoat: 0.6 }));
  g('stanchion', new THREE.MeshStandardMaterial({ color: 0xe6b043, roughness: 0.12, metalness: 1 }));
  g('forkFoot', new THREE.MeshStandardMaterial({ color: 0x2a2b2f, roughness: 0.35, metalness: 1 }));
  g('grip', new THREE.MeshStandardMaterial({ color: 0x151515, roughness: 0.85 }));
  g('reservoir', new THREE.MeshPhysicalMaterial({ color: 0x8a6a2a, roughness: 0.1, transparent: true, opacity: 0.8, clearcoat: 1 }));
  // Rider.
  const leather = () =>
    packed(new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.62, metalness: 0, sheen: 0.5, sheenRoughness: 0.45, sheenColor: 0x5a5a5a, clearcoat: 0.25, clearcoatRoughness: 0.35 }), {
      color: tex.leather.color,
      normal: tex.leather.normal,
      scale: 9,
      normalScale: 0.5,
    });
  g('leather', suitPatch(leather(), u));
  g('accent', leather());
  g('stretch', packed(new THREE.MeshStandardMaterial({ color: 0x1a1a1c, roughness: 0.9 }), { color: tex.leather.color, normal: tex.leather.normal, scale: 14 }));
  g('glove', packed(new THREE.MeshPhysicalMaterial({ color: 0x2a2a2c, roughness: 0.7, sheen: 0.4, sheenColor: 0x666666 }), { color: tex.leather.color, normal: tex.leather.normal, scale: 8 }));
  g('boot', new THREE.MeshPhysicalMaterial({ color: 0xe8e8ea, roughness: 0.4, clearcoat: 0.5, clearcoatRoughness: 0.2 }));
  g('bootPlate', new THREE.MeshStandardMaterial({ color: 0x18181a, roughness: 0.4, metalness: 0.4 }));
  g('slider', new THREE.MeshStandardMaterial({ color: 0xdedede, roughness: 0.55 }));
  g('pad', new THREE.MeshPhysicalMaterial({ color: 0x101012, roughness: 0.35, metalness: 0.3, clearcoat: 0.6 }));
  const helmet = new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.18, metalness: 0.1, clearcoat: 1, clearcoatRoughness: 0.03 });
  g('helmet', objPosPatch(helmet, u, 'helmetGfx', HELMET_GRAPHIC));
  g('visor', new THREE.MeshPhysicalMaterial({ color: 0x0b0d12, roughness: 0.03, metalness: 0.85, iridescence: 1, iridescenceIOR: 1.6, iridescenceThicknessMinimum: 220, iridescenceThicknessMaximum: 520, side: THREE.DoubleSide }));
  g('tape', new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.9 }));
  g('wood', new THREE.MeshStandardMaterial({ color: 0x6b3d1c, roughness: 0.65 }));
  g('steel', new THREE.MeshStandardMaterial({ color: 0xa5a8ae, roughness: 0.25, metalness: 1 }));
  return { M, u };
}

// Which part of the rider a mesh is, for the suit's panel layout.
const SUIT_PART = { torso: 1, upperArm: 2, forearm: 3, thigh: 4, shin: 5, shoulder: 6 };

function meshOf(parts, M, name) {
  const { geometry, slots } = parts.build(M);
  if (!geometry.attributes.suitPart) {
    const id = SUIT_PART[name] || 0;
    geometry.setAttribute('suitPart', new THREE.BufferAttribute(new Float32Array(geometry.attributes.position.count).fill(id), 1));
  }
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
    body: body(),
    steer: steerAssembly(),
    forkLower: forkLower(),
    swingarm: swingarm(),
    front: wheel(FRONT_AXLE, true),
    rear: wheel(REAR_AXLE, false),
    torso: torso(),
    helmet: helmet(),
    // Profiles: [along the limb, half-width, half-depth] in metres.
    upperArm: limb(0.056, 0.047, 'leather', (p) => {
      // Elbow armour on the back of the arm.
      p.add('pad', ball(V(0, 0.95, 0.035), 0.036, 0.07, 0.026, 14, 8));
    }, [[0, 0.06, 0.055], [0.25, 0.058, 0.06], [0.55, 0.055, 0.058], [0.85, 0.046, 0.046], [1, 0.044, 0.043]], UPPER_ARM),
    forearm: limb(0.046, 0.033, 'leather', (p) => {
      p.add('pad', loft([SP(V(0, 0.16, 0.042), 0.026, 0.008, 3), SP(V(0, 0.62, 0.032), 0.022, 0.008, 3)], 10));
    }, [[0, 0.046, 0.045], [0.18, 0.05, 0.048], [0.45, 0.043, 0.04], [0.8, 0.034, 0.031], [1, 0.032, 0.028]], FOREARM),
    thigh: limb(0.09, 0.06, 'leather', (p) => {
      // Accordion stretch panel over the knee.
      p.add('stretch', loft([SP(V(0, 0.86, 0.0), 0.067, 0.064, 2.2), SP(V(0, 0.99, 0), 0.062, 0.058, 2.2)], 20, { caps: false }));
    }, [[0, 0.095, 0.09], [0.18, 0.1, 0.095], [0.45, 0.092, 0.088], [0.75, 0.074, 0.07], [1, 0.06, 0.058]], THIGH, 0.72),
    shin: limb(0.058, 0.045, 'leather', (p) => {
      // Knee slider: a hard puck on the outside of the knee.
      p.add('slider', ball(V(0, 0.07, 0.06), 0.042, 0.09, 0.014, 16, 8));
    }, [[0, 0.06, 0.058], [0.22, 0.058, 0.062], [0.4, 0.054, 0.06], [0.7, 0.045, 0.045], [1, 0.042, 0.04]], SHIN),
    glove: glove(),
    boot: boot(),
    club: club(),
    shoulder: (() => {
      const p = new Parts();
      // A leather shoulder with a low armour cap over its top.
      p.add('leather', ball(V(0, -0.008, 0), 0.054, 0.052, 0.06, 18, 12));
      const cap = new THREE.SphereGeometry(1, 18, 8, 0, Math.PI * 2, 0, Math.PI * 0.42);
      cap.scale(0.066, 0.05, 0.072);
      cap.translate(0, 0.012, 0);
      p.add('accent', cap);
      return p;
    })(),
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

// ------------------------------------------------------------ the rig --

class Bike {
  constructor(tex) {
    const S = shared();
    const { M, u } = bikeMaterials(tex);
    this.M = M;
    this.u = u;
    this.root = new THREE.Group();
    this.root.matrixAutoUpdate = false;
    // Unsprung front: wheel, inner fork tubes, calipers, fender (steering).
    this.frontSteer = new THREE.Group();
    this.frontSteer.position.copy(FRONT_AXLE);
    this.root.add(this.frontSteer);
    const fl = meshOf(S.forkLower, M, 'forkLower');
    fl.position.copy(FRONT_AXLE).negate();
    this.frontSteer.add(fl);
    this.frontWheel = new THREE.Group();
    this.frontSteer.add(this.frontWheel);
    const fw = meshOf(S.front, M, 'frontWheel');
    fw.position.copy(FRONT_AXLE).negate();
    this.frontWheel.add(fw);
    // Rear wheel and swingarm.
    this.rearWheel = new THREE.Group();
    this.rearWheel.position.copy(REAR_AXLE);
    this.root.add(this.rearWheel);
    const rw = meshOf(S.rear, M, 'rearWheel');
    rw.position.copy(REAR_AXLE).negate();
    this.rearWheel.add(rw);
    this.arm = new THREE.Group();
    this.arm.position.copy(REAR_AXLE);
    this.root.add(this.arm);
    const sa = meshOf(S.swingarm, M, 'swingarm');
    sa.position.copy(REAR_AXLE).negate();
    this.arm.add(sa);
    // Sprung mass: frame, engine, bodywork, steering head, rider.
    this.sprung = new THREE.Group();
    this.root.add(this.sprung);
    this.sprung.add(meshOf(S.body, M, 'body'));
    this.steer = new THREE.Group();
    this.steer.position.copy(FRONT_AXLE);
    this.sprung.add(this.steer);
    const st = meshOf(S.steer, M, 'steer');
    st.position.copy(FRONT_AXLE).negate();
    this.steer.add(st);
    // Rider parts are positioned directly in sprung space each frame.
    const free = (parts, name) => {
      const m = meshOf(parts, M, name);
      m.matrixAutoUpdate = false;
      this.sprung.add(m);
      return m;
    };
    this.torso = free(S.torso, 'torso');
    this.helmet = free(S.helmet, 'helmet');
    this.limbs = [0, 1].map((i) => ({
      shoulder: free(S.shoulder, 'shoulder'),
      upper: free(S.upperArm, 'upperArm'),
      fore: free(S.forearm, 'forearm'),
      glove: free(S.glove, 'glove'),
      thigh: free(S.thigh, 'thigh'),
      shin: free(S.shin, 'shin'),
      boot: free(S.boot, 'boot'),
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
    this.fall = new FallPose();
    this._v = Array.from({ length: 12 }, () => new THREE.Vector3());
  }

  setColors(paint, leathers) {
    const M = this.M;
    M.paint.color.setRGB(paint[0], paint[1], paint[2]);
    M.helmet.color.setRGB(0.85, 0.85, 0.85);
    this.u.uAccent.value.setRGB(leathers[0], leathers[1], leathers[2]);
    this.u.uPaint.value.setRGB(paint[0], paint[1], paint[2]);
    M.leather.color.setRGB(leathers[0], leathers[1], leathers[2]);
    M.accent.color.setRGB(paint[0], paint[1], paint[2]);
    M.slider.color.setRGB(paint[0] * 0.8, paint[1] * 0.8, paint[2] * 0.8);
  }

  // `falls` and `at`: where this bike's rider is in the fallen riders'
  // joints, if it is on the ground.
  update(f, o, falls, at) {
    this.root.matrix.fromArray(f, o + B.MODEL);
    this.root.matrixWorldNeedsUpdate = true;
    this.setColors([f[o + B.PAINT], f[o + B.PAINT + 1], f[o + B.PAINT + 2]], [f[o + B.LEATHERS], f[o + B.LEATHERS + 1], f[o + B.LEATHERS + 2]]);
    this.u.uGhost.value = f[o + B.GHOST];
    this.u.uWear.value = f[o + B.WEAR];
    this.M.taillight.emissiveIntensity = 3 + f[o + B.BRAKE] * 40;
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
    if (at === undefined) {
      this.pose(f, o, steer);
    } else {
      this.sprung.updateMatrix();
      const toLocal = this._tmp.multiplyMatrices(this.root.matrix, this.sprung.matrix).invert();
      this.poseFall(this.fall.read(falls, at, toLocal));
    }
  }

  // A rider on the ground: every part goes where its joints are.
  poseFall({ joints: p, torso, head, right, back }) {
    this.torso.matrix.copy(torso);
    this.helmet.matrix.copy(head);
    this.chainMesh.visible = false;
    for (const L of this.limbs) {
      const i = L.side < 0 ? 0 : 1;
      const out = this._v[0].copy(right).multiplyScalar(L.side);
      const [shoulder, elbow, hand] = [p[J.SHOULDER + i], p[J.ELBOW + i], p[J.HAND + i]];
      const [hip, knee, foot] = [p[J.HIP + i], p[J.KNEE + i], p[J.FOOT + i]];
      L.shoulder.matrix.copy(torso).setPosition(shoulder);
      segment(L.upper, shoulder, elbow, back);
      segment(L.fore, elbow, hand, back);
      const reach = this._v[1].subVectors(hand, elbow).normalize().add(hand);
      segment(L.glove, hand, reach, out);
      L.club.visible = false;
      segment(L.thigh, hip, knee, out);
      segment(L.shin, knee, foot, out);
      segment(L.boot, knee, foot, back);
    }
  }

  pose(f, o, steer) {
    const hang = f[o + B.HANG];
    const tuck = f[o + B.TUCK];
    const punch = f[o + B.PUNCH];
    const kick = f[o + B.KICK];
    const block = f[o + B.BLOCK];
    // A strike being wound up: the arm or knee drawn back on that side.
    const windPunch = f[o + B.WIND_PUNCH];
    const windKick = f[o + B.WIND_KICK];
    const wind = windPunch + windKick;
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
    // Winding up, it coils the other way: that shoulder back, body away.
    if (!thrown && wind !== 0) {
      pivot(T, HIPS, new THREE.Matrix4().makeRotationY(-windPunch * 0.34).multiply(new THREE.Matrix4().makeRotationZ(wind * 0.15)));
    }
    this.torso.matrix.copy(T);
    // Head up, eyes on the road: undo most of the torso's pitch.
    const neck = NECK.clone().applyMatrix4(T);
    const H = T.clone().setPosition(0, 0, 0);
    H.multiply(new THREE.Matrix4().makeRotationX(tuck * 0.1 - 0.05 + block * 0.12));
    // Eyes on whoever it is about to hit.
    if (wind !== 0) H.multiply(new THREE.Matrix4().makeRotationY(-wind * 0.75));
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
        hand.copy(GRIP[i]).applyMatrix4(steerM);
        // Guard: fists up in front of the helmet.
        if (block > 0) {
          const guard = v[2].copy(neck).addScaledVector(fwd, 0.22).addScaledVector(up, 0.05).add(V(side * 0.09, 0, 0));
          hand.lerp(guard, block);
        }
        const cock = Math.max(windPunch * side, 0);
        if (cock > 0) {
          // Fist drawn back by the ear, or the weapon up over the shoulder.
          const back = v[2].copy(sh).add(weapon > 0 ? V(side * 0.3, 0.44, 0.16) : V(side * 0.4, 0.2, 0.26));
          hand.lerp(back, cock);
        }
        const ps = Math.max(punch * side, 0);
        if (ps > 0) {
          const jab = v[2].copy(sh).add(V(side * 0.55, 0.02, -0.18));
          hand.lerp(jab, Math.min(1, ps));
        }
      }
      const elbowPole = v[3].copy(sh).add(V(side * 0.35, -0.35, 0.25 - tuck * 0.1));
      const cocked = thrown ? 0 : Math.max(windPunch * side, 0);
      if (cocked > 0) elbowPole.lerp(v[2].copy(sh).add(V(side * 0.6, 0.12, 0.6)), cocked);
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
        foot.copy(PEG[i]);
        foot.y += 0.04;
        const chamber = Math.max(windKick * side, 0);
        if (chamber > 0) foot.lerp(v[2].copy(hip).add(V(side * 0.34, -0.26, -0.16)), chamber);
        const kk = Math.max(kick * side, 0);
        if (kk > 0) foot.lerp(v[2].copy(hip).add(V(side * 0.8, -0.3, -0.2)), Math.min(1, kk));
      }
      const knock = Math.max(hang * side, 0);
      const kneePole = v[3].copy(hip).add(V(side * (0.2 + knock * 0.6 + (thrown ? 0 : Math.max(windKick * side, 0)) * 0.7), -0.1, -0.8));
      const knee = solveIK(hip, foot, THIGH, SHIN, kneePole, v[4]);
      segment(L.thigh, hip, knee, V(side, 0, 0));
      const ankle = v[5].subVectors(foot, knee).normalize().multiplyScalar(SHIN).add(knee);
      segment(L.shin, knee, ankle, V(side, 0, 0));
      // Boot: its +y runs knee -> ankle over [0.45, 1.0]; foot towards -z.
      const kneeToAnkle = v[6].subVectors(ankle, knee);
      const bootStart = v[7].copy(knee);
      segment(L.boot, bootStart, v[8].copy(knee).add(kneeToAnkle), V(0, 0, 1));
      if (!L.boot.visible) L.boot.visible = true;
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

export class Bikes {
  constructor(scene, tex) {
    this.scene = scene;
    this.tex = tex;
    this.list = [];
    this.group = new THREE.Group();
    this.group.name = 'bikes';
    scene.add(this.group);
  }

  update(frame, falls = null) {
    const down = fallIndex(falls);
    const n = frame[18];
    while (this.list.length < n) {
      const b = new Bike(this.tex);
      if (this.list.length >= RACERS) {
        b.root.traverse((m) => (m.castShadow = false));
        b.u.uSpirit.value = 1;
      }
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
      b.update(frame, o, falls, down.get(i));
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
