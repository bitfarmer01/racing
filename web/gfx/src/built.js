// Man-made things by the road: houses and shop fronts in each circuit's
// local style, boards and hoardings, corner markers, fences, poles, arches,
// spectators and one landmark per circuit. All are built here from simple
// solids and share a single material, whose surface is chosen per vertex.

import * as THREE from 'three';
import { LAMP_UNPACK } from './glsl.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { withAtmosphere } from './atmosphere.js';
import { beam, box, cyl, rng, tube } from './shapes.js';
import { region } from './signs.js';
import { cutout, patch } from './materials.js';

const V = (x, y, z) => new THREE.Vector3(x, y, z);

// Surface ids (aMat.x).
export const S = { PLAIN: 0, PLASTER: 1, PLANKS: 2, TILES: 3, GLASS: 4, CORRUGATED: 5, SEATED: 6, PEOPLE: 7, MESH: 8, SIGN: 9, BOARD: 10, HOARDING: 11, ARROW: 12, BRAKE: 13, SHOPSIGN: 14, STONE: 15, SAIL: 16, LAMP: 17 };

// Collects solids with a colour and surface into one geometry.
export class Kit {
  constructor() {
    this.list = [];
  }
  add(g, color, surface = S.PLAIN, rough = 0.7, metal = 0, glow = 0) {
    g = g.index ? g.toNonIndexed() : g;
    for (const k of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].includes(k)) g.deleteAttribute(k);
    const n = g.attributes.position.count;
    if (!g.attributes.uv) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
    const c = new THREE.Color(color);
    const col = new Float32Array(n * 3);
    const mat = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      col.set([c.r, c.g, c.b], i * 3);
      mat.set([surface, rough, metal, glow], i * 4);
    }
    g.setAttribute('aCol', new THREE.BufferAttribute(col, 3));
    g.setAttribute('aMat', new THREE.BufferAttribute(mat, 4));
    this.list.push(g);
    return this;
  }
  build() {
    const g = mergeGeometries(this.list, false);
    g.computeBoundingSphere();
    return g;
  }
}

// A vertical quad facing -z (or +z), x0..x1 by y0..y1, with uv rect.
function quad(x0, x1, y0, y1, z, uv = [0, 0, 1, 1], back = false) {
  const g = new THREE.BufferGeometry();
  const n = back ? 1 : -1;
  const [a, b] = back ? [x0, x1] : [x1, x0];
  g.setAttribute('position', new THREE.Float32BufferAttribute([a, y0, z, b, y0, z, b, y1, z, a, y1, z], 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, n, 0, 0, n, 0, 0, n, 0, 0, n], 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute([uv[0], uv[1], uv[2], uv[1], uv[2], uv[3], uv[0], uv[3]], 2));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  return g;
}

// A gabled roof over [-hx, hx] x [-hz, hz], ridge along x, with eaves.
function gable(cx, cz, y, hx, hz, rise, over = 0.5, thick = 0.14) {
  const out = [];
  const run = hz + over;
  const drop = (rise * over) / hz;
  for (const s of [-1, 1]) {
    const len = Math.hypot(run, rise + drop);
    const g = new THREE.BoxGeometry((hx + over) * 2, thick, len);
    const ang = Math.atan2(rise + drop, run);
    g.rotateX(s * ang);
    g.translate(cx, y + (rise - drop) * 0.5 + thick * 0.4, cz + s * run * 0.5);
    out.push(g);
  }
  return out;
}

// The triangular wall ends under a gable.
function gableEnds(cx, cz, y, hx, hz, rise) {
  const pos = [];
  for (const s of [-1, 1]) {
    const x = cx + s * hx;
    const t = [[x, y, cz - hz], [x, y, cz + hz], [x, y + rise, cz]];
    for (const p of s > 0 ? [t[1], t[0], t[2]] : t) pos.push(...p);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

// A window (or glazed door) on the wall facing -z, +z, -x or +x.
function window_(kit, face, at, y, off, w, h, frame, sill = true) {
  const parts = [
    [box(0, 0, 0, w / 2 + 0.09, h / 2 + 0.09, 0.05), frame, S.PLAIN, 0.6, 0],
    [quad(-w / 2, w / 2, -h / 2, h / 2, -0.056, [0, 0, w, h]), 0x1a222c, S.GLASS, 0.08, 0, 1],
    [box(0, 0, -0.07, 0.025, h / 2, 0.02), frame, S.PLAIN, 0.6, 0],
  ];
  if (sill) parts.push([box(0, -h / 2 - 0.12, -0.08, w / 2 + 0.16, 0.05, 0.13), frame, S.PLAIN, 0.7, 0]);
  const m = new THREE.Matrix4();
  if (face === '-z') m.makeTranslation(at, y, off);
  if (face === '+z') m.makeRotationY(Math.PI).setPosition(at, y, off);
  if (face === '-x') m.makeRotationY(Math.PI / 2).setPosition(off, y, at);
  if (face === '+x') m.makeRotationY(-Math.PI / 2).setPosition(off, y, at);
  for (const [g, ...rest] of parts) kit.add(g.applyMatrix4(m), ...rest);
}

function shutters(kit, at, y, z, w, h, color) {
  for (const s of [-1, 1]) kit.add(box(at + s * (w / 2 + 0.32), y, z - 0.03, 0.22, h / 2 + 0.05, 0.03), color, S.PLANKS, 0.7);
}

// --------------------------------------------------------------- houses --

function villa(v) {
  const k = new Kit();
  const r = rng(100 + v);
  const wall = [0xf1e7d6, 0xe9cfa8, 0xf4efe6][v];
  const roof = [0xb4583a, 0xa54a30, 0xc06a45][v];
  const shut = [0x3f7f93, 0x4d7a58, 0x2f5f8f][v];
  const [hx, hz] = [[5.2, 4.2], [6.2, 3.8], [4.4, 4.6]][v];
  const h = v === 1 ? 3.4 : 6.2;
  k.add(box(0, h / 2 - 2.5, 0, hx, h / 2 + 2.5, hz), wall, S.PLASTER, 0.92);
  k.add(gableEnds(0, 0, h, hx, hz, 1.5), wall, S.PLASTER, 0.92);
  for (const g of gable(0, 0, h, hx, hz, 1.5, 0.55)) k.add(g, roof, S.TILES, 0.8);
  // Lower wing and a terrace with an arcade facing the road.
  const wx = hx + 2.4;
  k.add(box(wx, -1.0, 0.6, 2.6, 4.0, hz - 1.0), wall, S.PLASTER, 0.92);
  for (const g of gable(wx, 0.6, 3.0, 2.6, hz - 1.0, 0.9, 0.4)) k.add(g, roof, S.TILES, 0.8);
  k.add(gableEnds(wx, 0.6, 3.0, 2.6, hz - 1.0, 0.9), wall, S.PLASTER, 0.92);
  k.add(box(0, -2.35, -hz - 1.6, hx, 2.5, 1.6), 0xcdbfa6, S.STONE, 0.95);
  for (let i = 0; i <= 4; i++) k.add(cyl(-hx + 0.4 + (i * (hx * 2 - 0.8)) / 4, 0.15, 2.75, -hz - 2.9, 0.15, 0.13, 10), wall, S.PLASTER, 0.9);
  k.add(box(0, 2.85, -hz - 1.6, hx + 0.2, 0.12, 1.65), 0x7a5636, S.PLANKS, 0.8);
  for (let i = -2; i <= 2; i++) {
    const x = (i * hx * 1.6) / 4;
    if (i === 0) window_(k, '-z', x, 1.25, -hz, 1.3, 2.2, 0x6b4a30, false);
    else window_(k, '-z', x, 1.6, -hz, 1.0, 1.3, 0xe8e0d0);
    if (h > 5 && i % 2 === 0) {
      window_(k, '-z', x, 4.6, -hz, 1.0, 1.4, 0xe8e0d0);
      shutters(k, x, 4.6, -hz, 1.0, 1.4, shut);
    }
  }
  for (const z of [-1.6, 1.4]) for (const y of h > 5 ? [1.6, 4.6] : [1.6]) window_(k, '-x', z, y, -hx, 1.0, 1.3, 0xe8e0d0);
  k.add(box(-hx * 0.4, h + 1.6, 0.8, 0.35, 0.9, 0.35), wall, S.PLASTER, 0.9);
  // Garden wall and pots.
  k.add(box(0, -0.75, -hz - 4.6, hx + 4.2, 1.6, 0.16), wall, S.PLASTER, 0.95);
  k.add(box(0, 0.9, -hz - 4.6, hx + 4.3, 0.07, 0.24), roof, S.TILES, 0.8);
  for (let i = 0; i < 4; i++) k.add(cyl(-hx + i * hx * 0.66 + r(), 0.15, 0.7, -hz - 0.5, 0.18, 0.27, 10), 0xb0603c, S.PLAIN, 0.85);
  return k.build();
}

function chalet(v) {
  const k = new Kit();
  const timber = [0x6a4427, 0x7d5430, 0x54361f][v];
  const [hx, hz] = [[4.4, 5.0], [5.4, 4.6], [3.8, 4.2]][v];
  const rot = (g) => g.rotateY(Math.PI / 2);
  // Stone ground floor, timber above, a broad low roof with its gable to
  // the road.
  k.add(box(0, -0.3, 0, hx, 3.0, hz), 0xd9d4c8, S.STONE, 0.95);
  k.add(box(0, 4.0, 0, hx + 0.12, 1.35, hz + 0.12), timber, S.PLANKS, 0.85);
  const rise = hx * 0.55;
  k.add(rot(gableEnds(0, 0, 5.35, hz + 0.12, hx + 0.12, rise)), timber, S.PLANKS, 0.85);
  for (const g of gable(0, 0, 5.35, hz + 0.1, hx + 0.1, rise, 1.25, 0.22)) k.add(rot(g), [0x4a4640, 0x5a3f2c, 0x43484c][v], S.TILES, 0.85);
  // Balcony across the front with flower boxes.
  k.add(box(0, 2.75, -hz - 0.75, hx + 0.1, 0.08, 0.8), timber, S.PLANKS, 0.8);
  k.add(box(0, 3.62, -hz - 1.5, hx + 0.1, 0.05, 0.05), timber, S.PLANKS, 0.8);
  for (let i = 0; i <= 18; i++) k.add(box(-hx + (i * hx * 2) / 18, 3.2, -hz - 1.5, 0.05, 0.42, 0.02), timber, S.PLAIN, 0.8);
  for (let i = -1; i <= 1; i++) k.add(box((i * hx * 2) / 3, 3.32, -hz - 1.62, hx * 0.24, 0.14, 0.12), 0xc92b2b, S.PLAIN, 1);
  for (let i = -1; i <= 1; i++) {
    window_(k, '-z', (i * hx * 2) / 3, 4.1, -hz - 0.12, 0.95, 1.2, 0xefe9dc);
    if (i) window_(k, '-z', (i * hx * 2) / 3, 1.35, -hz, 1.0, 1.1, 0xefe9dc);
    if (i) shutters(k, (i * hx * 2) / 3, 1.35, -hz, 1.0, 1.1, [0x2f6b3f, 0x8a2f24, 0x35586e][v]);
  }
  window_(k, '-z', 0, 1.1, -hz, 1.1, 2.0, 0x5b3a20, false);
  window_(k, '-z', 0, 6.3, -hz - 0.12, 0.8, 0.8, 0xefe9dc);
  for (const z of [-2, 0.4, 2.6]) {
    window_(k, '-x', z, 4.1, -hx - 0.12, 0.9, 1.1, 0xefe9dc);
    window_(k, '+x', z, 4.1, hx + 0.12, 0.9, 1.1, 0xefe9dc);
  }
  k.add(box(hx * 0.4, 5.6 + rise * 0.7, 1.2, 0.4, 1.0, 0.4), 0xa9a398, S.STONE, 0.95);
  // Log pile.
  for (let y = 0; y < 4; y++) for (let i = 0; i < 9; i++) k.add(cyl(0, 0, 0.9, 0, 0.13, 0.13, 7).rotateX(Math.PI / 2).translate(hx + 1.0 + i * 0.27, 0.12 + y * 0.26, -1.5), i % 2 ? 0x8a6238 : 0x74502e, S.PLAIN, 0.95);
  return k.build();
}

function adobe(v) {
  const k = new Kit();
  const wall = [0xc98f63, 0xd9a878, 0xb67a54][v];
  const [hx, hz, h] = [[5.6, 4.0, 3.4], [4.2, 4.2, 3.2], [6.4, 3.6, 3.6]][v];
  k.add(box(0, h / 2 - 2, 0, hx, h / 2 + 2, hz), wall, S.PLASTER, 0.95);
  k.add(box(0, h + 0.18, 0, hx + 0.08, 0.2, hz + 0.08), wall, S.PLASTER, 0.95);
  k.add(box(-hx * 0.4, h + 1.2, 0.6, hx * 0.5, 1.5, hz * 0.62), wall, S.PLASTER, 0.95);
  // Roof beams poking through, and a porch on posts.
  for (let i = 0; i < 9; i++) k.add(cyl(0, 0, 0.7, 0, 0.09, 0.09, 7).rotateX(Math.PI / 2).translate(-hx + 0.6 + (i * (hx * 2 - 1.2)) / 8, h - 0.35, -hz - 0.6), 0x5d3b22, S.PLAIN, 0.9);
  k.add(box(0, 2.6, -hz - 1.5, hx, 0.09, 1.5), 0x6b4529, S.PLANKS, 0.85);
  for (let i = 0; i <= 4; i++) k.add(box(-hx + 0.2 + (i * (hx * 2 - 0.4)) / 4, 1.0, -hz - 2.8, 0.1, 1.6, 0.1), 0x5d3b22, S.PLAIN, 0.9);
  k.add(box(0, -0.6, -hz - 1.5, hx + 0.2, 0.75, 1.6), 0x9a6d4c, S.STONE, 0.95);
  window_(k, '-z', 0, 1.1, -hz, 1.1, 2.0, 0x2e6f7a, false);
  for (const x of [-hx * 0.62, hx * 0.62]) window_(k, '-z', x, 1.5, -hz, 1.2, 1.1, 0x2e6f7a);
  for (const z of [-1.4, 1.5]) window_(k, '-x', z, 1.6, -hx, 0.9, 0.9, 0x2e6f7a);
  // Water tank and a satellite dish's worth of clutter on the roof.
  k.add(cyl(hx * 0.6, h + 0.3, h + 1.6, 0.8, 0.62, 0.62, 14), 0x8d8f92, S.CORRUGATED, 0.5, 0.6);
  return k.build();
}

export const house = (landform, v) => [villa, chalet, adobe][landform](v);

// Shop fronts, 11 m wide; the front stands at z = -4.
export function shop(v) {
  const k = new Kit();
  const wall = [0xc47f55, 0xe0c39a, 0x8f4a36, 0xd8d2c4][v];
  const h = [4.6, 7.2, 5.2, 6.6][v];
  k.add(box(0, h / 2 - 1.5, 0.4, 5.4, h / 2 + 1.5, 4.4), wall, v === 2 ? S.STONE : S.PLASTER, 0.93);
  // False front with a stepped parapet.
  k.add(box(0, h + 0.5, -3.9, 5.4, 0.55, 0.16), wall, S.PLASTER, 0.93);
  k.add(box(0, h + 1.2, -3.9, 2.9, 0.5, 0.16), wall, S.PLASTER, 0.93);
  k.add(box(0, h + 1.0, -3.9, 5.5, 0.07, 0.26), 0x5a3a28, S.PLAIN, 0.8);
  // Boardwalk canopy.
  const awn = [0x9c2b20, 0x2f5d6b, 0xb8862d, 0x3f5b3a][v];
  const canopy = new THREE.BoxGeometry(10.6, 0.08, 2.5);
  canopy.rotateX(-0.2);
  canopy.translate(0, 3.0, -5.2);
  k.add(canopy, awn, v % 2 ? S.PLANKS : S.CORRUGATED, 0.7, v % 2 ? 0 : 0.35);
  for (const x of [-5, -1.7, 1.7, 5]) k.add(box(x, 1.25, -6.3, 0.07, 1.5, 0.07), 0x4a3020, S.PLAIN, 0.85);
  k.add(box(0, -0.45, -5.2, 5.4, 0.6, 1.3), 0x7b5a3e, S.PLANKS, 0.9);
  k.add(quad(-3.6, 3.6, 3.35, 4.45, -4.08, region(1024, 1280, 512, 96)), 0xffffff, S.SHOPSIGN, 0.6, 0, 1);
  for (const x of [-3.2, 3.2]) window_(k, '-z', x, 1.55, -4.0, 2.6, 1.7, 0x3b2a1e);
  window_(k, '-z', 0, 1.3, -4.0, 1.4, 2.3, 0x3b2a1e, false);
  if (h > 6) for (const x of [-3.4, 0, 3.4]) window_(k, '-z', x, 5.6, -4.0, 1.1, 1.4, 0x3b2a1e);
  for (const z of [-1.5, 2]) window_(k, '-x', z, 1.8, -5.4, 1.0, 1.1, 0x3b2a1e);
  for (const z of [-1.5, 2]) window_(k, '+x', z, 1.8, 5.4, 1.0, 1.1, 0x3b2a1e);
  k.add(box(3.4, h + 0.6, 2.4, 0.8, 0.6, 0.6), 0x9a9c9e, S.CORRUGATED, 0.5, 0.6);
  // Barrels and crates on the walk.
  k.add(cyl(-4.6, 0.15, 1.05, -5.0, 0.3, 0.3, 12), 0x6b4a2a, S.PLANKS, 0.9);
  k.add(box(4.5, 0.5, -4.8, 0.4, 0.35, 0.4), 0x8b6a44, S.PLANKS, 0.9);
  return k.build();
}

// ------------------------------------------------------------- signage --

export function board() {
  const k = new Kit();
  k.add(quad(-2.98, 2.98, 0.42, 1.32, -0.03, region(0, 0, 1024, 128)), 0xffffff, S.BOARD, 0.5, 0, 0.5);
  k.add(box(0, 0.87, 0.02, 3.0, 0.47, 0.03), 0xb8bbc0, S.PLAIN, 0.5, 0.5);
  for (const x of [-2.4, 0, 2.4]) k.add(box(x, 0.5, 0.12, 0.04, 0.85, 0.05), 0x4a4c50, S.PLAIN, 0.6, 0.6);
  return k.build();
}

export function chevron() {
  const k = new Kit();
  k.add(quad(-0.75, 0.75, 1.05, 2.45, -0.04, region(1024, 1024, 256, 256)), 0xffffff, S.ARROW, 0.4, 0, 0.6);
  k.add(box(0, 1.75, 0, 0.78, 0.73, 0.03), 0x8a8d92, S.PLAIN, 0.5, 0.6);
  for (const x of [-0.5, 0.5]) k.add(box(x, 0.8, 0.06, 0.04, 1.1, 0.04), 0x5a5d62, S.PLAIN, 0.5, 0.7);
  return k.build();
}

export function brakeBoard() {
  const k = new Kit();
  // Turned to face the riders coming up the road (local +x is forwards).
  const g = quad(-0.55, 0.55, 0.75, 2.95, 0, region(1536, 1024, 128, 256));
  const m = new THREE.Matrix4().makeRotationY(Math.PI / 2);
  k.add(g.applyMatrix4(m), 0xffffff, S.BRAKE, 0.5, 0, 0.6);
  k.add(box(0.05, 1.85, 0, 0.03, 1.12, 0.57), 0x9a9da2, S.PLAIN, 0.5, 0.5);
  k.add(box(0.1, 0.6, 0, 0.05, 1.0, 0.05), 0x5a5d62, S.PLAIN, 0.5, 0.7);
  return k.build();
}

export function hoarding() {
  const k = new Kit();
  k.add(quad(-4.4, 4.4, 2.6, 7.0, -0.16, region(1024, 0, 512, 256)), 0xffffff, S.HOARDING, 0.55, 0, 1);
  k.add(box(0, 4.8, 0, 4.55, 2.35, 0.12), 0x3c3f44, S.PLAIN, 0.6, 0.5);
  for (const x of [-3, 3]) {
    k.add(box(x, 0.8, 0.25, 0.14, 3.4, 0.14), 0x3c3f44, S.PLAIN, 0.6, 0.5);
    k.add(beam(V(x, 0, 2.4), V(x, 5.4, 0.3), 0.07, 6), 0x3c3f44, S.PLAIN, 0.6, 0.5);
  }
  k.add(box(0, 2.35, -0.55, 4.5, 0.04, 0.35), 0x55585e, S.PLAIN, 0.6, 0.6);
  // Lights on arms over the top edge.
  for (const x of [-2.9, 0, 2.9]) {
    k.add(beam(V(x, 7.1, 0), V(x, 7.5, -1.1), 0.03, 5), 0x3c3f44, S.PLAIN, 0.6, 0.5);
    k.add(box(x, 7.46, -1.15, 0.28, 0.05, 0.1), 0xfff0d0, S.LAMP, 0.4, 0, 1);
  }
  return k.build();
}

// A sponsor arch over the road: local x runs along the road, z across.
export function arch(hw) {
  const k = new Kit();
  const w = hw + 9.6;
  const col = 0xd63a22;
  for (const s of [-1, 1]) {
    k.add(tube([V(0, -1, s * w), V(0, 4.5, s * w), V(0, 7.0, s * (w - 0.9)), V(0, 8.2, s * (w - 3.4))], [0.75, 0.75, 0.75, 0.75], 18), col, S.PLAIN, 0.45);
    k.add(box(0, 0.2, s * w, 1.2, 0.5, 1.2), 0x2a2c30, S.PLAIN, 0.8);
  }
  k.add(tube([V(0, 8.2, -(w - 3.4)), V(0, 8.45, 0), V(0, 8.2, w - 3.4)], [0.75, 0.75, 0.75], 18), col, S.PLAIN, 0.45);
  const uv = region(0, 0, 1024, 128);
  for (const s of [-1, 1]) {
    const g = quad(-7.2, 7.2, 7.75, 9.15, 0, uv);
    g.applyMatrix4(new THREE.Matrix4().makeRotationY(s < 0 ? Math.PI / 2 : -Math.PI / 2).setPosition(s * 0.8, 0, 0));
    k.add(g, 0xffffff, S.BOARD, 0.5, 0, 1);
  }
  return k.build();
}

// ------------------------------------------------------------ roadside --

export function pole() {
  const k = new Kit();
  k.add(cyl(0, -0.6, 9.0, 0, 0.17, 0.11, 9), 0x5d4632, S.PLANKS, 0.95);
  for (const [y, half] of [[8.5, 1.15], [7.8, 0.85]]) {
    k.add(box(0, y, 0, 0.06, 0.07, half), 0x4d3a2a, S.PLANKS, 0.95);
    for (const s of [-1, 1]) k.add(cyl(0, y + 0.07, y + 0.24, s * (half - 0.12), 0.045, 0.03, 7), 0xbfd0c8, S.PLAIN, 0.2);
  }
  k.add(cyl(0.3, 6.2, 7.2, 0, 0.24, 0.24, 12), 0x7c8186, S.PLAIN, 0.5, 0.5);
  return k.build();
}

// Wire attachment points on the pole above, in its own frame.
export const POLE_WIRES = [[0, 8.74, -1.03], [0, 8.74, 1.03], [0, 8.04, -0.73], [0, 8.04, 0.73]];

export function marker() {
  const k = new Kit();
  k.add(box(0, 0.45, 0, 0.055, 0.5, 0.04), 0xf0eee6, S.PLAIN, 0.6);
  k.add(box(0, 0.88, 0, 0.058, 0.07, 0.043), 0x111214, S.PLAIN, 0.6);
  for (const s of [-1, 1]) k.add(box(s * 0.03, 0.72, -0.028, 0.022, 0.06, 0.016), s < 0 ? 0xff6a1a : 0xff6a1a, S.LAMP, 0.3, 0, 0.12);
  return k.build();
}

export function catchFence() {
  const k = new Kit();
  k.add(quad(-2, 2, 0.6, 3.3, 0, [0, 0.6, 4, 3.3]), 0x9aa0a6, S.MESH, 0.4, 0.8);
  k.add(box(-2, 1.5, 0, 0.045, 1.9, 0.045), 0x6a6e74, S.PLAIN, 0.45, 0.8);
  k.add(beam(V(-2, 3.35, 0), V(-2, 3.75, -0.45), 0.035, 5), 0x6a6e74, S.PLAIN, 0.45, 0.8);
  for (const y of [1.3, 2.3, 3.3]) k.add(beam(V(-2, y, 0), V(2, y, 0), 0.012, 4), 0x8a8e94, S.PLAIN, 0.4, 0.9);
  return k.build();
}

export function railFence() {
  const k = new Kit();
  for (const x of [-2, 0]) k.add(box(x, 0.45, 0, 0.08, 0.75, 0.07), 0x6d5236, S.PLANKS, 0.95);
  for (const [y, t] of [[0.4, 0.02], [0.78, -0.02], [1.12, 0.015]]) k.add(beam(V(-2.1, y, 0.06), V(2.1, y + t, 0.06), 0.055, 6), 0x7d6140, S.PLANKS, 0.95);
  return k.build();
}

export function tyreStacks() {
  const k = new Kit();
  for (let i = 0; i < 6; i++) {
    for (let y = 0; y < 3; y++) {
      const g = new THREE.TorusGeometry(0.21, 0.12, 6, 12);
      g.rotateX(Math.PI / 2);
      g.translate(-1.67 + i * 0.665, 0.14 + y * 0.235, 0);
      k.add(g, (i + (y === 1 ? 1 : 0)) % 2 ? 0xd8d6cf : y === 1 ? 0xc22a1e : 0x1c1c1e, S.PLAIN, 0.85);
    }
  }
  return k.build();
}

export function people() {
  const k = new Kit();
  // Three ranks, each a little further back and shifted along.
  for (let i = 0; i < 3; i++) {
    const z = i * 0.75;
    k.add(quad(-3, 3, 0, 2.2, z, [i * 17.3, 0, i * 17.3 + 6, 2.2]), 0xffffff, S.PEOPLE, 0.9);
  }
  return k.build();
}

export function grandstand() {
  const k = new Kit();
  const half = 16;
  const steps = 7;
  for (let i = 0; i < steps; i++) {
    const z = i * 1.25;
    const y = 1.1 + i * 0.72;
    k.add(box(0, y * 0.5 - 0.6, z, half, y * 0.5 + 0.6, 0.63), 0xb9b4ad, S.STONE, 0.95);
    k.add(box(0, y + 0.36, z + 0.25, half, 0.05, 0.2), 0x1d4f9a, S.PLAIN, 0.5);
    k.add(quad(-half, half, y + 0.02, y + 1.45, z + 0.1, [i * 41.7, 0, i * 41.7 + half * 2, 1.43]), 0xffffff, S.SEATED, 0.9);
  }
  const back = steps * 1.25;
  k.add(box(0, 4.6, back, half, 5.2, 0.2), 0xa9a49c, S.CORRUGATED, 0.6, 0.3);
  for (const x of [-half - 0.15, half + 0.15]) k.add(box(x, 2.6, back / 2 - 0.3, 0.15, 3.2, back / 2 + 0.3), 0x8c8880, S.STONE, 0.95);
  // Cantilevered roof on raking steel.
  const roof = new THREE.BoxGeometry(half * 2 + 1.4, 0.14, back + 2.6);
  roof.rotateX(-0.07);
  roof.translate(0, 9.9, back / 2 - 1.0);
  k.add(roof, 0xd6d9de, S.CORRUGATED, 0.4, 0.6);
  k.add(box(0, 10.25, -2.35, half + 0.7, 0.42, 0.06), 0xc22a1e, S.PLAIN, 0.5);
  for (let i = 0; i <= 6; i++) {
    const x = -half + (i * half * 2) / 6;
    k.add(beam(V(x, 0, back + 0.3), V(x, 9.7, back + 0.3), 0.14, 8), 0x3a3d42, S.PLAIN, 0.5, 0.6);
    k.add(beam(V(x, 9.6, back + 0.3), V(x, 10.1, -2.2), 0.09, 6), 0x3a3d42, S.PLAIN, 0.5, 0.6);
    k.add(beam(V(x, 7.4, back + 0.2), V(x, 9.7, back - 3.6), 0.07, 6), 0x3a3d42, S.PLAIN, 0.5, 0.6);
  }
  for (let i = 0; i < 5; i++) k.add(box(-half + 3.2 + i * 6.4, 9.55, -1.6, 0.6, 0.05, 0.12), 0xfff3dc, S.LAMP, 0.4, 0, 1);
  for (let i = 0; i < 5; i++) {
    const uv = region(0, ((i * 3) % 14) * 128, 1024, 128);
    k.add(quad(-half + i * 6.4, -half + i * 6.4 + 6.3, 0.35, 1.3, -0.72, uv), 0xffffff, S.SIGN, 0.5, 0, 0.6);
  }
  // Flags along the roof.
  for (let i = 0; i <= 8; i++) k.add(beam(V(-half + i * 4, 10.6, -2.2), V(-half + i * 4, 12.4, -2.2), 0.03, 5), 0xd0d2d6, S.PLAIN, 0.3, 0.9);
  for (let i = 0; i <= 8; i++) k.add(quad(-half + i * 4 + 0.04, -half + i * 4 + 1.2, 11.7, 12.35, -2.2), [0xd63a22, 0xf0b429, 0x1d4f9a][i % 3], S.SAIL, 0.8);
  return k.build();
}

export function boat() {
  const k = new Kit();
  const hull = new THREE.SphereGeometry(1, 16, 8, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2);
  hull.scale(4.2, 1.1, 1.25);
  hull.translate(0, 0.75, 0);
  k.add(hull, 0xf4f3ee, S.PLAIN, 0.35);
  k.add(box(0, 0.78, 0, 3.4, 0.05, 1.0), 0x9a7348, S.PLANKS, 0.7);
  k.add(box(0.5, 1.05, 0, 1.1, 0.28, 0.6), 0xeeece4, S.PLAIN, 0.5);
  k.add(cyl(0.6, 0.8, 10.4, 0, 0.07, 0.05, 6), 0xd9dadb, S.PLAIN, 0.4, 0.6);
  const sail = (pts) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts.flat(), 3));
    g.computeVertexNormals();
    return g;
  };
  k.add(sail([[0.5, 1.7, 0], [-3.4, 1.8, 0.25], [0.55, 10.0, 0]]), 0xfaf8f0, S.SAIL, 0.9);
  k.add(sail([[0.75, 1.5, 0], [0.7, 9.2, 0], [3.9, 1.2, 0.2]]), 0xf3efe2, S.SAIL, 0.9);
  return k.build();
}

function lighthouse() {
  const k = new Kit();
  const bands = 6;
  const R = (t) => 2.9 - 1.15 * t;
  for (let i = 0; i < bands; i++) k.add(cyl(0, -3 + (i * 25) / bands, -3 + ((i + 1) * 25) / bands, 0, R(i / bands), R((i + 1) / bands), 28), i % 2 ? 0xc62b22 : 0xf4f1ea, S.PLASTER, 0.85);
  k.add(cyl(0, 22, 22.35, 0, 2.6, 2.6, 28), 0x2a2c30, S.PLAIN, 0.6, 0.4);
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2;
    k.add(cyl(Math.cos(a) * 2.45, 22.3, 23.3, Math.sin(a) * 2.45, 0.035, 0.035, 5), 0x2a2c30, S.PLAIN, 0.6, 0.4);
  }
  k.add(new THREE.TorusGeometry(2.45, 0.05, 5, 28).rotateX(Math.PI / 2).translate(0, 23.3, 0), 0x2a2c30, S.PLAIN, 0.6, 0.4);
  k.add(cyl(0, 22.3, 24.9, 0, 1.45, 1.45, 16), 0xfff1c4, S.LAMP, 0.1, 0, 1);
  k.add(cyl(0, 24.9, 26.6, 0, 1.75, 0.1, 20), 0xc62b22, S.PLAIN, 0.5, 0.2);
  // Keeper's cottage.
  k.add(box(6, 0, 1, 3.2, 2.9, 2.4), 0xf1ece0, S.PLASTER, 0.9);
  for (const g of gable(6, 1, 2.9, 3.2, 2.4, 1.3)) k.add(g, 0xa54a30, S.TILES, 0.8);
  k.add(gableEnds(6, 1, 2.9, 3.2, 2.4, 1.3), 0xf1ece0, S.PLASTER, 0.9);
  for (const x of [4.6, 7.4]) window_(k, '-z', x, 1.5, -1.4, 0.9, 1.1, 0x3f7f93);
  return k.build();
}

function church() {
  const k = new Kit();
  k.add(box(0, 1.0, 2, 3.6, 4.2, 7.0), 0xf2eee4, S.PLASTER, 0.92);
  const rot = (g) => g.rotateY(Math.PI / 2);
  for (const g of gable(-2, 0, 5.2, 7.0, 3.6, 3.4, 0.5, 0.2)) k.add(rot(g), 0x4a423a, S.TILES, 0.85);
  k.add(rot(gableEnds(-2, 0, 5.2, 7.0, 3.6, 3.4)), 0xf2eee4, S.PLASTER, 0.92);
  k.add(box(0, 5.5, -6.4, 1.9, 9.0, 1.9), 0xf2eee4, S.PLASTER, 0.92);
  k.add(box(0, 14.55, -6.4, 2.1, 0.16, 2.1), 0xd8d0c0, S.STONE, 0.9);
  const spire = new THREE.CylinderGeometry(0.03, 2.75, 10.5, 4, 1);
  spire.rotateY(Math.PI / 4);
  spire.translate(0, 19.9, -6.4);
  k.add(spire, 0x7a3426, S.TILES, 0.8);
  k.add(box(0, 25.9, -6.4, 0.06, 0.9, 0.06), 0xd9b23c, S.PLAIN, 0.3, 1);
  k.add(box(0, 26.1, -6.4, 0.36, 0.06, 0.06), 0xd9b23c, S.PLAIN, 0.3, 1);
  for (const [f, off] of [['-z', -8.3], ['+z', -4.5]]) window_(k, f, 0, 12.4, off, 1.1, 2.0, 0x5a4a38);
  const clock = new THREE.CircleGeometry(0.95, 28).rotateY(Math.PI).translate(0, 9.6, -8.34);
  k.add(clock, 0x1b2c4a, S.PLAIN, 0.4, 0, 0.3);
  for (const [w, h, a] of [[0.05, 0.6, 0.6], [0.05, 0.42, 2.2]]) k.add(box(0, h, 0, w, h, 0.02).rotateZ(a).translate(0, 9.6, -8.38), 0xe8c55a, S.PLAIN, 0.3, 0.8);
  window_(k, '-z', 0, 1.4, -8.3, 1.4, 2.6, 0x5a3a22, false);
  for (const z of [-1.6, 1.4, 4.4, 7.4]) for (const [f, x] of [['-x', -3.6], ['+x', 3.6]]) window_(k, f, z, 2.9, x, 0.9, 2.4, 0xc9bfae);
  return k.build();
}

function waterTower() {
  const k = new Kit();
  const steel = 0x5b4a40;
  for (const [x, z] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    k.add(beam(V(x * 3.3, -2, z * 3.3), V(x * 2.2, 14, z * 2.2), 0.17, 8), steel, S.PLAIN, 0.7, 0.4);
    for (const [y0, y1] of [[0, 5], [5, 10], [10, 14]]) {
      const at = (y) => 3.3 - ((y + 2) / 16) * 1.1;
      const [a, b] = [V(x * at(y0), y0, z * at(y0)), V(-z * at(y1), y1, x * at(y1))];
      k.add(beam(a, b, 0.045, 5), steel, S.PLAIN, 0.7, 0.4);
    }
  }
  for (const y of [5, 10]) for (let i = 0; i < 4; i++) {
    const r = 3.3 - ((y + 2) / 16) * 1.1;
    const c = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    const [a, b] = [c[i], c[(i + 1) % 4]];
    k.add(beam(V(a[0] * r, y, a[1] * r), V(b[0] * r, y, b[1] * r), 0.07, 5), steel, S.PLAIN, 0.7, 0.4);
  }
  k.add(cyl(0, 14, 14.3, 0, 4.4, 4.4, 28), 0x4a3020, S.PLANKS, 0.9);
  k.add(cyl(0, 14.3, 20.3, 0, 3.7, 3.55, 28), 0x8f5a38, S.PLANKS, 0.88);
  for (const y of [15.2, 17.2, 19.3]) k.add(new THREE.TorusGeometry(3.7, 0.05, 5, 32).rotateX(Math.PI / 2).translate(0, y, 0), 0x37302b, S.PLAIN, 0.6, 0.6);
  k.add(cyl(0, 20.3, 22.9, 0, 4.0, 0.15, 28), 0x6b4a3a, S.CORRUGATED, 0.6, 0.4);
  k.add(quad(-2.6, 2.6, 16.2, 18.4, -3.85, region(1024, 1280 + 96, 512, 96)), 0xffffff, S.SIGN, 0.7, 0, 0.7);
  k.add(cyl(0, -1, 14, 0, 0.22, 0.22, 10), steel, S.PLAIN, 0.7, 0.4);
  return k.build();
}

export const landmark = (landform) => [lighthouse, church, waterTower][landform]();

// ------------------------------------------------------------ material --

const PARS = /* glsl */ `
varying vec3 vKCol;
varying vec4 vKMat;
varying vec2 vKUv;
varying vec3 vKPos;
varying vec3 vKNrm;
varying float vKTint;
varying float vKLamp;
`;

const SURFACE = /* glsl */ `
float kRough = vKMat.y;
float kMetal = vKMat.z;
float kGlow = 0.0;
vec3 kBump = vec3(0.0); // tilt in the model's own space
{
  int sid = int(vKMat.x + 0.5);
  vec3 c = vKCol;
  vec3 an = abs(vKNrm);
  // Wall coordinates: along the wall and up it, whatever way it faces.
  vec2 w = an.y > 0.75 ? vKPos.xz : (an.x > an.z ? vKPos.zy : vKPos.xy);
  float px = max(length(fwidth(w)), 1e-4);
  float near = 1.0 - smoothstep(0.02, 0.09, px);
  float alpha = 1.0;
  if (sid == 1) {
    // Lime plaster: patchy, stained from the ground up and under the eaves.
    float n = fbm3(w * 0.9 + vKTint * 40.0);
    float g = fbm3(w * vec2(6.0, 2.2));
    c *= 0.82 + 0.3 * n;
    c = mix(c, c * vec3(0.72, 0.66, 0.58), smoothstep(1.3, 0.0, w.y + g * 0.9) * 0.75);
    c *= 1.0 - 0.1 * g * near;
    kBump = vec3(vnoise(w * 22.0) - 0.5, vnoise(w * 22.0 + 9.0) - 0.5, vnoise(w * 22.0 + 5.0) - 0.5) * 0.12 * near;
  } else if (sid == 2) {
    float row = w.y / 0.19;
    float id = floor(row);
    float f = fract(row);
    float tone = hash12(vec2(id, 3.0 + floor(vKTint * 20.0)));
    float grain = vnoise(vec2(w.x * 1.6 + id * 7.0, w.y * 60.0));
    c *= (0.72 + 0.42 * tone) * (0.84 + 0.28 * grain);
    float gap = smoothstep(0.0, 0.07, f) * smoothstep(1.0, 0.95, f);
    c *= mix(1.0, 0.35 + 0.65 * gap, near);
    kBump.y = (0.5 - f) * 0.3 * near;
  } else if (sid == 3) {
    // Overlapping barrel tiles, rows down the slope.
    vec2 q = vec2(vKPos.x, vKPos.z) ;
    if (an.x > an.z) q = q.yx;
    float col = q.x / 0.26;
    float row = q.y / 0.38;
    float id = hash12(vec2(floor(col), floor(row)) + floor(vKTint * 9.0));
    float r = cos(fract(col) * 6.2831853);
    c *= 0.72 + 0.5 * id;
    c *= mix(0.92, 0.72 + 0.28 * r + 0.18 * smoothstep(0.0, 0.25, fract(row)), near);
    c = mix(c, c * vec3(0.7, 0.75, 0.6), smoothstep(0.55, 0.8, fbm3(q * 0.7)) * 0.4);
    kBump = (an.x > an.z ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0)) * sin(fract(col) * 6.2831853) * 0.4 * near;
  } else if (sid == 4) {
    // Glass: dark by day; most rooms lit at night, curtains half drawn.
    vec3 wid = floor(vKPos * vec3(0.7, 0.4, 0.7) + 0.5);
    float h = hash12(wid.xz + wid.y * 7.3 + floor(vKTint * 311.0));
    float curtain = smoothstep(0.12, 0.3, abs(fract(vKUv.x * 0.5 + h) - 0.5));
    c = mix(vec3(0.02, 0.028, 0.035), vec3(0.32, 0.29, 0.24), (1.0 - curtain) * 0.55);
    kRough = 0.06;
    kGlow = step(0.32, h) * (0.45 + 0.55 * fract(h * 7.0)) * mix(0.55, 1.0, curtain);
    c = mix(c, vec3(1.0, 0.62, 0.3), step(0.001, kGlow) * uNight);
  } else if (sid == 5) {
    float r = sin(w.x * 41.0);
    c *= 0.86 + 0.14 * r * near;
    c = mix(c, vec3(0.32, 0.15, 0.07), smoothstep(0.58, 0.8, fbm3(w * vec2(0.8, 0.35) + vKTint * 9.0)) * 0.55);
    kBump.x = cos(w.x * 41.0) * 0.35 * near;
  } else if (sid == 6 || sid == 7) {
    // Spectators: standing (7) or seated behind a rail (6).
    float seat = floor(vKUv.x / 0.52);
    vec3 h = hash32(vec2(seat, 5.0 + floor(vKTint * 97.0)));
    vec3 h2 = hash32(vec2(seat * 3.1, 8.0 + floor(vKTint * 53.0)));
    float x = (fract(vKUv.x / 0.52) - 0.5) * 0.52 + (h.x - 0.5) * 0.08;
    float excited = step(0.55, h2.x);
    float y = vKUv.y - max(0.0, sin(uTime * (5.0 + h.x * 3.0) + h.y * 40.0)) * 0.07 * excited;
    float tall = sid == 7 ? 1.5 + 0.35 * h.y : 0.98 + 0.16 * h.y;
    float hip = sid == 7 ? 0.84 : 0.3;
    float hy = tall - 0.12;
    float head = step(length(vec2(x, (y - hy) * 0.86)), 0.098);
    float sh = hy - 0.17;
    float tw = mix(0.135, 0.195, smoothstep(hip, sh, y)) * (1.0 - 0.7 * smoothstep(sh - 0.05, sh + 0.05, y));
    float torso = step(abs(x), tw) * step(hip, y) * step(y, sh + 0.05);
    float legs = step(abs(abs(x) - 0.075), 0.062) * step(y, hip + 0.02);
    float up = step(0.7, h2.y);
    float swing = sin(uTime * 6.0 + h.z * 30.0) * 0.05;
    float armX = abs(x) - mix(0.215, 0.23 + swing + (y - sh) * 0.12, up);
    float arm = step(abs(armX), 0.042) * (up > 0.5 ? step(sh - 0.12, y) * step(y, sh + 0.52) : step(hip - 0.05, y) * step(y, sh));
    float a = max(max(head, torso), max(legs, arm)) * step(0.14, h.z);
    vec3 shirt = mix(vec3(dot(h2, vec3(0.33))), h2.zxy, 0.75);
    shirt = shirt * shirt * 0.75 + 0.02;
    vec3 skin = mix(vec3(0.1, 0.045, 0.02), vec3(0.55, 0.32, 0.2), h.y);
    c = shirt * (0.8 + 0.4 * smoothstep(hip, sh, y));
    c = mix(c, vec3(0.03, 0.04, 0.075) * (0.6 + h.x * 2.0), legs * (1.0 - torso));
    c = mix(c, up > 0.5 || y < hip + 0.06 ? skin : c, arm * (1.0 - torso));
    c = mix(c, y > hy + 0.02 || abs(x) > 0.085 ? (h2.z > 0.5 ? shirt.zxy : vec3(0.03, 0.02, 0.015)) : skin, head);
    // Shade the edges so flat figures read as round.
    c *= 0.7 + 0.3 * sqrt(max(0.0, 1.0 - pow(abs(x) / 0.24, 2.0)));
    float far_ = smoothstep(0.03, 0.1, fwidth(vKUv.x));
    alpha = mix(a, 0.75 * step(y, tall), far_);
    c = mix(c, shirt * 0.8, far_ * 0.7);
  } else if (sid == 8) {
    // Chain link: thin wires close to, an even veil far off.
    vec2 q = vec2(vKUv.x + vKUv.y, vKUv.x - vKUv.y) / 0.085;
    vec2 d = abs(fract(q) - 0.5);
    float aw = max(fwidth(q.x), 1e-3);
    float wire = max(smoothstep(0.42 - aw, 0.44, d.x), smoothstep(0.42 - aw, 0.44, d.y));
    alpha = mix(wire, 0.24, smoothstep(0.12, 0.45, aw));
    // Wires finer than a pixel would sparkle in the sun.
    c *= mix(0.9, 0.45, smoothstep(0.03, 0.2, aw));
    kRough = mix(kRough, 0.85, smoothstep(0.03, 0.2, aw));
    kMetal *= 1.0 - smoothstep(0.03, 0.2, aw);
  } else if (sid >= 9 && sid <= 14) {
    vec2 uv = vKUv;
    float t = vKTint;
    if (sid == 10) uv.y -= floor(t * 13.999) * 128.0 / 2048.0;
    else if (sid == 11) { float k = floor(t * 6.999); uv += vec2(mod(k, 2.0) * 512.0, -floor(k / 2.0) * 256.0) / 2048.0; }
    else if (sid == 12) uv.x += step(0.5, t) * 256.0 / 2048.0;
    else if (sid == 13) uv.x += floor(t * 2.999) * 128.0 / 2048.0;
    else if (sid == 14) { float k = floor(fract(t * 7.0) * 7.999); uv += vec2(mod(k, 2.0) * 512.0, -floor(k / 2.0) * 96.0) / 2048.0; }
    vec4 s = texture2D(tSigns, uv);
    c = s.rgb;
    // Weathered: a little dust and fade.
    c = mix(c, vec3(dot(c, vec3(0.33))), 0.08) * (0.86 + 0.16 * fbm3(w * 2.0));
    kGlow = vKMat.w * 0.5;
  } else if (sid == 15) {
    vec3 v = pvoronoi(w * vec2(1.9, 3.1), vec2(1e4), 0.75);
    float joint = smoothstep(0.02, 0.09, v.y - v.x);
    c *= (0.68 + 0.5 * v.z) * mix(1.0, 0.55 + 0.45 * joint, near);
    c *= 0.85 + 0.3 * fbm3(w * 5.0);
    c = mix(c, c * vec3(0.66, 0.68, 0.55), smoothstep(0.9, -0.4, w.y) * 0.5);
  } else if (sid == 16) {
    c *= 0.86 + 0.14 * sin(vKPos.y * 1.7 + vKPos.x * 1.3 + uTime * 2.0 + vKTint * 20.0);
    kGlow = 0.0;
  } else if (sid == 17) {
    kGlow = vKMat.w * 14.0;
  } else {
    c *= 0.92 + 0.12 * vnoise(w * 5.0);
  }
  // Rain: anything facing up is darker and shines.
  float soak = uWet * (0.35 + 0.65 * smoothstep(0.1, 0.7, vKNrm.y)) * step(float(sid), 5.5);
  c *= 1.0 - 0.38 * soak;
  kRough = mix(kRough, kRough * 0.4, soak);
  diffuseColor.rgb = c;
  diffuseColor.a = alpha;
}
`;

// One material for everything in this file.
export function kitMaterial(signs, uniforms, shared, noise) {
  const m = withAtmosphere(new THREE.MeshStandardMaterial({ side: THREE.DoubleSide, alphaTest: 0.35, shadowSide: THREE.DoubleSide }));
  cutout(m);
  return patch(
    m,
    (shader) => {
      Object.assign(shader.uniforms, shared, uniforms, { tSigns: { value: signs } });
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\nattribute vec3 aCol;\nattribute vec4 aMat;\nattribute vec4 aProp;\n${LAMP_UNPACK}\n${PARS}`)
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
vKCol = aCol; vKMat = aMat; vKUv = uv; vKPos = position; vKNrm = normal; vKTint = aProp.x;
vKLamp = lampOn(aProp.w) * (1.0 - smoothstep(3.0, 9.0, position.y));`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${PARS}\nuniform sampler2D tSigns;\nuniform float uWet, uNight, uLamp;\n${noise}`)
        .replace('#include <map_fragment>', SURFACE)
        .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = clamp(kRough, 0.04, 1.0);')
        .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = kMetal;')
        .replace(
          '#include <normal_fragment_maps>',
          'normal = normalize(normal + (viewMatrix * vec4(kBump, 0.0)).xyz * faceDirection);',
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
totalEmissiveRadiance += diffuseColor.rgb * kGlow * (0.06 + uNight * 1.7);
totalEmissiveRadiance += diffuseColor.rgb * vec3(1.0, 0.68, 0.38) * vKLamp;`,
        );
    },
    'kit',
  );
}
