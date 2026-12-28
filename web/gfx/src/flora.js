// Trees, shrubs and grass: geometry only. Each builder returns parts
// [geometry, material slot] where slot 0 is wood and slot 1 is foliage.

import * as THREE from 'three';
import { card, clean, cyl, rng, sway, tube } from './shapes.js';

const V = (x, y, z) => new THREE.Vector3(x, y, z);

// Leaf cards over a set of ellipsoids [cx, cy, cz, rx, ry, rz], their
// normals pointing out of the whole crown so it shades as one volume.
function crown(r, clusters, { density, size, centre, height, flat = 0.6, up = 0, power = 1.5, inner = 0.55 }) {
  const parts = [];
  for (const [cx, cy, cz, sx, sy, sz] of clusters) {
    const area = (sx * sy + sy * sz + sx * sz) * 4.2;
    const n = Math.round(area * density);
    for (let k = 0; k < n; k++) {
      const u = r() * 2 - 1;
      const th = r() * Math.PI * 2;
      const rad = inner + (1 - inner) * Math.sqrt(r());
      const s = Math.sqrt(1 - u * u);
      const p = V(cx + sx * s * Math.cos(th) * rad, cy + sy * u * rad, cz + sz * s * Math.sin(th) * rad);
      const out = V(s * Math.cos(th), u, s * Math.sin(th));
      const dir = out.clone().multiplyScalar(0.8).add(V(r() - 0.5, r() - 0.5 + up, r() - 0.5).multiplyScalar(1.3)).normalize();
      const side = new THREE.Vector3().crossVectors(dir, V(r() - 0.5, 1, r() - 0.5)).normalize();
      const len = size * (0.8 + r() * 0.5);
      const g = card(p.clone().addScaledVector(dir, -len * 0.5), dir, side, len, len, flat * 0.1, centre, 1);
      parts.push([sway(g, height, power), 1]);
    }
  }
  return parts;
}

export function spruce(seed = 7) {
  const r = rng(seed);
  const parts = [[sway(cyl(0, -0.4, 8.2, 0, 0.23, 0.03, 8), 9.6), 0]];
  const tiers = 17;
  for (let t = 0; t < tiers; t++) {
    const f = t / (tiers - 1);
    const y = 0.75 + f * 8.0;
    const reach = 2.25 * Math.pow(1 - f, 0.82) + 0.28;
    const n = Math.round(9 - f * 4);
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2 + t * 0.77 + r() * 0.5;
      const dir = V(Math.cos(a), 0.05 - f * 0.05 + (f > 0.85 ? 0.5 : 0), Math.sin(a)).normalize();
      const tilt = (r() - 0.5) * 0.7;
      const side = V(-Math.sin(a), tilt, Math.cos(a)).normalize();
      const len = reach * (0.82 + r() * 0.32);
      const g = card(V(0, y, 0), dir, side, len, len * 0.92 + 0.25, len * 0.34, V(0, y - 0.7, 0), 3);
      parts.push([sway(g, 9.6, 1.5), 1]);
    }
  }
  for (const side of [V(1, 0, 0), V(0, 0, 1)]) parts.push([sway(card(V(0, 8.2, 0), V(0, 1, 0), side, 1.3, 0.55, 0, V(0, 8, 0), 1), 9.6), 1]);
  return parts;
}

export function broadleaf(seed = 11) {
  const r = rng(seed);
  const parts = [];
  parts.push([sway(tube([V(0, -0.4, 0), V(0.05, 1.3, 0), V(0.12, 2.5, 0.05)], [0.34, 0.25, 0.2], 9, 0.5), 7.6), 0]);
  const limbs = [
    [1.6, 4.4, 0.7],
    [-1.5, 4.6, -0.8],
    [0.3, 5.8, -0.3],
    [-0.4, 4.3, 1.4],
    [0.9, 4.5, -1.4],
  ];
  for (const [x, y, z] of limbs) parts.push([sway(tube([V(0.12, 2.3, 0.05), V(x * 0.45, (2.4 + y) * 0.5, z * 0.45), V(x, y, z)], [0.16, 0.1, 0.04], 6, 0.5), 7.6), 0]);
  parts.push(
    ...crown(
      r,
      [
        [0, 4.9, 0, 2.3, 1.7, 2.3],
        [1.7, 4.2, 0.8, 1.6, 1.2, 1.5],
        [-1.6, 4.4, -0.9, 1.7, 1.3, 1.6],
        [0.3, 6.2, -0.3, 1.6, 1.2, 1.6],
        [-0.5, 4.1, 1.6, 1.5, 1.1, 1.4],
        [1.0, 4.3, -1.6, 1.4, 1.1, 1.3],
      ],
      { density: 1.0, size: 1.45, centre: V(0, 4.4, 0), height: 7.6 },
    ),
  );
  return parts;
}

export function cypress(seed = 23) {
  const r = rng(seed);
  const parts = [[sway(cyl(0, -0.4, 2.2, 0, 0.16, 0.12, 7), 10), 0]];
  const n = 150;
  for (let k = 0; k < n; k++) {
    const f = (k + r()) / n;
    const y = 0.35 + f * 8.6;
    const rad = 0.86 * Math.pow(Math.sin(Math.min(1, f * 0.96 + 0.13) * Math.PI), 0.62) * (0.7 + 0.3 * r());
    const a = k * 2.399 + r() * 0.4;
    const out = V(Math.cos(a), 0, Math.sin(a));
    const dir = V(out.x * 0.16, 1, out.z * 0.16).normalize();
    const side = V(-out.z + (r() - 0.5) * 0.7, 0, out.x + (r() - 0.5) * 0.7).normalize();
    const len = 1.5 + r() * 0.7;
    const g = card(V(out.x * rad, y, out.z * rad), dir, side, len, 0.95, 0, V(0, y - 0.3, 0), 1);
    parts.push([sway(g, 10, 2), 1]);
  }
  return parts;
}

export function stonePine(seed = 31) {
  const r = rng(seed);
  const parts = [];
  parts.push([sway(tube([V(0, -0.4, 0), V(0.25, 2.4, 0.1), V(0.15, 4.8, 0), V(0.5, 6.4, -0.1)], [0.36, 0.27, 0.22, 0.17], 9, 0.5), 9), 0]);
  const heads = [
    [2.1, 7.5, 0.6],
    [-1.5, 7.4, 1.1],
    [0.4, 7.7, -2.0],
    [-1.0, 7.6, -1.2],
    [1.0, 7.9, 1.8],
  ];
  for (const [x, y, z] of heads) parts.push([sway(tube([V(0.42, 6.0, -0.08), V(x * 0.55 + 0.2, 6.8, z * 0.55), V(x, y, z)], [0.13, 0.09, 0.04], 6, 0.5), 9), 0]);
  parts.push(
    ...crown(
      r,
      [
        [0.3, 8.1, 0, 2.7, 0.85, 2.7],
        [2.2, 7.8, 0.8, 1.7, 0.65, 1.6],
        [-1.7, 7.7, 1.1, 1.7, 0.65, 1.6],
        [0.3, 7.9, -2.2, 1.6, 0.6, 1.5],
      ],
      { density: 1.15, size: 1.25, centre: V(0.3, 6.6, 0), height: 9, up: 0.5, inner: 0.45 },
    ),
  );
  return parts;
}

export function palm(seed = 5) {
  const r = rng(seed);
  const parts = [];
  const pts = [];
  const radii = [];
  for (let k = 0; k <= 18; k++) {
    const y = -0.3 + (k / 18) * 8.6;
    pts.push(V(0.011 * y * y, y, 0.02 * Math.sin(y)));
    radii.push((0.21 - k * 0.0042) * (k % 2 === 0 ? 1.07 : 0.96) + (k < 2 ? 0.08 : 0));
  }
  parts.push([sway(tube(pts, radii, 9, 1.2), 9), 0]);
  const top = pts[pts.length - 1];
  const fronds = 24;
  for (let k = 0; k < fronds; k++) {
    const a = k * 2.399 + r() * 0.3;
    // Young fronds stand up in the middle, old ones hang round the trunk.
    const f = k / (fronds - 1);
    const lift = 1.25 - 1.75 * f;
    const len = 2.5 + 1.4 * Math.sin(Math.min(1, f + 0.25) * Math.PI);
    parts.push([frond(top, a, lift, len, 1.1 + 1.5 * f, r), 1]);
  }
  for (let k = 0; k < 5; k++) {
    const s = new THREE.SphereGeometry(0.13, 7, 5);
    s.translate(top.x + Math.cos(k * 1.4) * 0.24, top.y - 0.28, top.z + Math.sin(k * 1.4) * 0.24);
    parts.push([sway(s, 9), 0]);
  }
  return parts;
}

// One frond: two blades meeting at the rib in a shallow V, arching over.
function frond(top, a, lift, len, droop, r) {
  const segs = 6;
  const pos = [];
  const nrm = [];
  const uv = [];
  const idx = [];
  const out = V(Math.cos(a), 0, Math.sin(a));
  const side = V(-Math.sin(a), 0, Math.cos(a));
  const width = 0.62 + r() * 0.14;
  for (const s of [-1, 1]) {
    const base = pos.length / 3;
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      const x = len * t * (1 - 0.18 * t * t);
      const y = lift * len * 0.5 * t - droop * t * t;
      const c = top.clone().addScaledVector(out, x);
      c.y += y;
      const edge = c.clone().addScaledVector(side, s * width * (0.55 + 0.45 * Math.sin(Math.PI * Math.min(1, t + 0.2))));
      edge.y -= 0.24 + 0.16 * t;
      const n = V(out.x * 0.25, 1, out.z * 0.25).addScaledVector(side, s * 0.35).normalize();
      for (const [p, v] of [[c, 0], [edge, 1]]) {
        pos.push(p.x, p.y, p.z);
        nrm.push(n.x, n.y, n.z);
        uv.push(t, v);
      }
    }
    for (let i = 0; i < segs; i++) {
      const b = base + i * 2;
      idx.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return sway(g, 9, 1.2);
}

export function bush(seed = 41) {
  const r = rng(seed);
  return crown(
    r,
    [
      [0, 0.55, 0, 0.95, 0.6, 0.85],
      [0.6, 0.42, 0.25, 0.6, 0.45, 0.55],
      [-0.55, 0.45, -0.2, 0.6, 0.48, 0.6],
    ],
    { density: 3.2, size: 0.62, centre: V(0, 0.1, 0), height: 1.3, inner: 0.6 },
  ).map(([g, m]) => [g, m]);
}

export function agave() {
  const parts = [];
  const blades = 26;
  for (let k = 0; k < blades; k++) {
    const a = k * 2.399;
    const f = k / blades;
    const len = 0.85 + 0.25 * Math.sin(k * 1.7);
    const rise = 1.35 - 1.15 * f;
    const out = V(Math.cos(a), 0, Math.sin(a));
    const side = V(-Math.sin(a), 0, Math.cos(a));
    const pos = [];
    const uv = [];
    const idx = [];
    const rows = 5;
    for (let i = 0; i <= rows; i++) {
      const t = i / rows;
      const w = 0.085 * Math.sin(Math.PI * Math.min(1, t * 0.82 + 0.18)) * (1 - t * 0.4) + 0.002;
      const c = out.clone().multiplyScalar(0.05 + len * t * Math.cos(rise));
      c.y = 0.04 + len * Math.sin(rise) * t - 0.16 * t * t * f;
      for (const [s, dip] of [[-1, 0.045], [0, 0], [1, 0.045]]) {
        pos.push(c.x + side.x * w * s, c.y + dip * (s ? 1 : 0) * (1 - t), c.z + side.z * w * s);
        uv.push(0.5 + s * 0.5, t);
      }
    }
    for (let i = 0; i < rows; i++) for (const c of [0, 1]) { const b = i * 3 + c; idx.push(b, b + 3, b + 1, b + 1, b + 3, b + 4); }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setIndex(idx);
    g.computeVertexNormals();
    parts.push([clean(g), 0]);
  }
  return parts;
}

// A clump of grass: bent, tapering blades of real geometry (no cut-out
// texture, so no overdraw and no shimmer). aSway carries height along the
// blade; uv.x a per-blade shade.
export function tuftGeometry(blades = 13, seed = 3) {
  const r = rng(seed);
  const pos = [];
  const nrm = [];
  const uv = [];
  const sw = [];
  const idx = [];
  for (let k = 0; k < blades; k++) {
    const a = r() * Math.PI * 2;
    const d = Math.sqrt(r()) * 0.34;
    const x0 = Math.cos(a) * d;
    const z0 = Math.sin(a) * d;
    const face = r() * Math.PI * 2;
    const lean = a + (r() - 0.5) * 1.6;
    const h = 0.24 + r() * 0.24;
    const bend = (0.25 + r() * 0.7) * h;
    const w = 0.011 + r() * 0.008;
    const sx = Math.cos(face) * w;
    const sz = Math.sin(face) * w;
    const shade = r();
    const b = pos.length / 3;
    for (const [t, k2] of [[0, 1], [0.55, 0.8], [1, 0]]) {
      const cx = x0 + Math.cos(lean) * bend * t * t;
      const cz = z0 + Math.sin(lean) * bend * t * t;
      const cy = h * t * (1 - 0.22 * t);
      for (const s of k2 ? [-1, 1] : [0]) {
        pos.push(cx + sx * s * k2, cy, cz + sz * s * k2);
        nrm.push(Math.cos(lean) * 0.35, 1, Math.sin(lean) * 0.35);
        uv.push(shade, t);
        sw.push(t);
      }
    }
    idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2, b + 2, b + 3, b + 4);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('aSway', new THREE.Float32BufferAttribute(sw, 1));
  g.setIndex(idx);
  return g;
}
