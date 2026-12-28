// Small geometry builders shared by the scenery models.

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 100000) / 100000;
  };
}

// Sets a per-vertex sway weight (0 at the base, 1 at the top).
export function sway(g, height, power = 2) {
  const p = g.attributes.position;
  const w = new Float32Array(p.count);
  for (let i = 0; i < p.count; i++) w[i] = Math.pow(Math.min(1, Math.max(0, p.getY(i) / height)), power);
  g.setAttribute('aSway', new THREE.BufferAttribute(w, 1));
  return g;
}

export function noSway(g) {
  g.setAttribute('aSway', new THREE.BufferAttribute(new Float32Array(g.attributes.position.count), 1));
  return g;
}

// Normalises a geometry to the attribute set every prop part shares.
export function clean(g) {
  g = g.index ? g.toNonIndexed() : g;
  for (const k of Object.keys(g.attributes)) {
    if (!['position', 'normal', 'uv', 'aSway'].includes(k)) g.deleteAttribute(k);
  }
  if (!g.attributes.uv) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(g.attributes.position.count * 2), 2));
  if (!g.attributes.aSway) noSway(g);
  return g;
}

// A tube along a list of points with radii.
export function tube(points, radii, radial = 8, uScale = 1) {
  const pos = [];
  const nrm = [];
  const uv = [];
  const idx = [];
  const n = points.length;
  let len = 0;
  // Reference for the ring's orientation: the axis the path uses least, so
  // that no bend twists the tube.
  const span = new THREE.Box3().setFromPoints(points).getSize(new THREE.Vector3());
  const up = new THREE.Vector3(span.x <= span.y && span.x <= span.z ? 1 : 0, 0, 0);
  if (!up.x) up.setComponent(span.y <= span.z ? 1 : 2, 1);
  for (let i = 0; i < n; i++) {
    const p = points[i];
    const t = new THREE.Vector3().subVectors(points[Math.min(i + 1, n - 1)], points[Math.max(i - 1, 0)]).normalize();
    let a = new THREE.Vector3().crossVectors(t, up);
    if (a.lengthSq() < 1e-4) a.set(up.y || up.z ? 1 : 0, up.x, 0);
    a.normalize();
    const b = new THREE.Vector3().crossVectors(a, t).normalize();
    if (i > 0) len += p.distanceTo(points[i - 1]);
    for (let k = 0; k <= radial; k++) {
      const ang = (k / radial) * Math.PI * 2;
      const d = a.clone().multiplyScalar(Math.cos(ang)).addScaledVector(b, Math.sin(ang));
      pos.push(p.x + d.x * radii[i], p.y + d.y * radii[i], p.z + d.z * radii[i]);
      nrm.push(d.x, d.y, d.z);
      uv.push(k / radial, len * uScale);
    }
  }
  for (let i = 0; i < n - 1; i++) {
    for (let k = 0; k < radial; k++) {
      const a = i * (radial + 1) + k;
      const b = a + radial + 1;
      idx.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

// A foliage card: a quad from `base` reaching `dir` (length) with a given
// width, bent down by `droop`; normals point away from `centre` so the
// whole crown shades like one soft volume.
export function card(base, dir, side, len, width, droop, centre, segs = 3) {
  const pos = [];
  const nrm = [];
  const uv = [];
  const idx = [];
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const c = base.clone().addScaledVector(dir, len * t);
    c.y -= droop * t * t;
    for (const s of [-1, 1]) {
      const w = width * (0.5 + 0.5 * Math.sin(Math.PI * Math.min(1, t * 1.1 + 0.1)));
      const p = c.clone().addScaledVector(side, s * w * 0.5);
      pos.push(p.x, p.y, p.z);
      const n = p.clone().sub(centre);
      n.y += 0.6 * len;
      n.normalize();
      nrm.push(n.x, n.y, n.z);
      uv.push(t, s < 0 ? 0 : 1);
    }
  }
  for (let i = 0; i < segs; i++) {
    const a = i * 2;
    idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

export function box(cx, cy, cz, hx, hy, hz) {
  const g = new THREE.BoxGeometry(hx * 2, hy * 2, hz * 2);
  g.translate(cx, cy, cz);
  return g;
}

export function cyl(x, y0, y1, z, r0, r1, seg = 12, open = false) {
  const g = new THREE.CylinderGeometry(r1, r0, y1 - y0, seg, 1, open);
  g.translate(x, (y0 + y1) * 0.5, z);
  return g;
}

export function beam(a, b, r, seg = 8) {
  return tube([a, b], [r, r], seg);
}

// Merge parts into one geometry whose groups follow `slots` (a material
// index per part).
export function build(parts) {
  const geoms = parts.map(([g]) => clean(g));
  const merged = mergeGeometries(geoms, true);
  merged.groups.forEach((grp, i) => {
    grp.materialIndex = parts[i][1];
  });
  // Merge consecutive groups using the same material.
  const groups = [];
  for (const g of merged.groups) {
    const last = groups[groups.length - 1];
    if (last && last.materialIndex === g.materialIndex && last.start + last.count === g.start) last.count += g.count;
    else groups.push({ ...g });
  }
  merged.clearGroups();
  // Re-sort so each material is one draw.
  const byMat = new Map();
  for (const g of groups) {
    if (!byMat.has(g.materialIndex)) byMat.set(g.materialIndex, []);
    byMat.get(g.materialIndex).push(g);
  }
  const pos = merged.attributes.position;
  const order = [];
  for (const [, list] of byMat) for (const g of list) for (let i = g.start; i < g.start + g.count; i++) order.push(i);
  const index = new THREE.BufferAttribute(new Uint32Array(order), 1);
  merged.setIndex(index);
  let start = 0;
  for (const [m, list] of byMat) {
    const count = list.reduce((a, g) => a + g.count, 0);
    merged.addGroup(start, count, m);
    start += count;
  }
  merged.computeBoundingSphere();
  void pos;
  return merged;
}

