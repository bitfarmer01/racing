// Trackside dressing: trees, cacti, rocks, street lamps, grandstands, the
// start gantry and marshal posts. Each kind is one instanced mesh built
// from procedural geometry, with wind on everything that grows.

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { NOISE } from './glsl.js';
import { ATMO, SKY_GLSL, withAtmosphere } from './atmosphere.js';
import { packed, patch } from './materials.js';
import { PROP, PROP_STRIDE, T } from './layout.js';
import { WORLD_UNIFORMS } from './world.js';

export const PROP_UNIFORMS = {
  uWind: { value: 1 },
  uStartLights: { value: 0 },
  uLampGlow: { value: 0 },
};

// --------------------------------------------------------- tiny helpers --

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 100000) / 100000;
  };
}

// Sets a per-vertex sway weight (0 at the base, 1 at the top).
function sway(g, height, power = 2) {
  const p = g.attributes.position;
  const w = new Float32Array(p.count);
  for (let i = 0; i < p.count; i++) w[i] = Math.pow(Math.min(1, Math.max(0, p.getY(i) / height)), power);
  g.setAttribute('aSway', new THREE.BufferAttribute(w, 1));
  return g;
}

function noSway(g) {
  g.setAttribute('aSway', new THREE.BufferAttribute(new Float32Array(g.attributes.position.count), 1));
  return g;
}

// Normalises a geometry to the attribute set every prop part shares.
function clean(g) {
  g = g.index ? g.toNonIndexed() : g;
  for (const k of Object.keys(g.attributes)) {
    if (!['position', 'normal', 'uv', 'aSway'].includes(k)) g.deleteAttribute(k);
  }
  if (!g.attributes.uv) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(g.attributes.position.count * 2), 2));
  if (!g.attributes.aSway) noSway(g);
  return g;
}

// A tube along a list of points with radii.
function tube(points, radii, radial = 8, uScale = 1) {
  const pos = [];
  const nrm = [];
  const uv = [];
  const idx = [];
  const n = points.length;
  let len = 0;
  const up = new THREE.Vector3(0, 1, 0);
  for (let i = 0; i < n; i++) {
    const p = points[i];
    const t = new THREE.Vector3().subVectors(points[Math.min(i + 1, n - 1)], points[Math.max(i - 1, 0)]).normalize();
    let a = new THREE.Vector3().crossVectors(t, up);
    if (a.lengthSq() < 1e-4) a.set(1, 0, 0);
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
function card(base, dir, side, len, width, droop, centre, segs = 3) {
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

function box(cx, cy, cz, hx, hy, hz) {
  const g = new THREE.BoxGeometry(hx * 2, hy * 2, hz * 2);
  g.translate(cx, cy, cz);
  return g;
}

function cyl(x, y0, y1, z, r0, r1, seg = 12, open = false) {
  const g = new THREE.CylinderGeometry(r1, r0, y1 - y0, seg, 1, open);
  g.translate(x, (y0 + y1) * 0.5, z);
  return g;
}

function beam(a, b, r, seg = 8) {
  return tube([a, b], [r, r], seg);
}

// Merge parts into one geometry whose groups follow `slots` (a material
// index per part).
function build(parts) {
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

// ------------------------------------------------------------ materials --

const VERT_PARS = /* glsl */ `
attribute float aSway;
attribute vec3 aProp;
uniform float uTime;
uniform float uWind;
varying vec3 vProp;
varying vec3 vPWorld;
varying float vSway;
`;

const VERT_WIND = /* glsl */ `
vProp = aProp;
vSway = aSway;
{
  float t = uTime * 1.6 + aProp.y;
  float gust = 0.6 + 0.4 * sin(uTime * 0.37 + aProp.y * 0.5);
  vec3 off = vec3(sin(t), 0.0, cos(t * 0.83)) * aSway * 0.22 * uWind * gust;
  // Leaf flutter: fast, small, per vertex.
  off += vec3(sin(uTime * 7.0 + position.x * 3.0 + position.y * 2.0), sin(uTime * 6.1 + position.z * 4.0), 0.0) * aSway * 0.025 * uWind;
  #ifdef USE_INSTANCING
  off = (vec4(off, 0.0) * instanceMatrix).xyz; // world -> local (rotation only)
  #endif
  transformed += off;
}
`;

function propPatch(material, key, fragFn) {
  return patch(
    material,
    (shader) => {
      Object.assign(shader.uniforms, PROP_UNIFORMS, WORLD_UNIFORMS);
      shader.uniforms.uTime = ATMO.uTime;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${VERT_PARS}`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>\n${VERT_WIND}`)
        .replace(
          '#include <worldpos_vertex>',
          `#include <worldpos_vertex>
{
  vec4 pw = vec4(transformed, 1.0);
  #ifdef USE_INSTANCING
  pw = instanceMatrix * pw;
  #endif
  vPWorld = (modelMatrix * pw).xyz;
}`,
        );
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <common>',
        `#include <common>
varying vec3 vProp;
varying vec3 vPWorld;
varying float vSway;
uniform float uStartLights;
uniform float uLampGlow;
${NOISE}
#ifndef ATMO_SKY
#define ATMO_SKY
${SKY_GLSL}
#endif`,
      );
      if (fragFn) fragFn(shader);
    },
    key,
  );
}

function foliageMaterial(cardTex, { hueShift = 0.12 } = {}) {
  const m = withAtmosphere(
    new THREE.MeshStandardMaterial({
      map: cardTex,
      alphaTest: 0.45,
      side: THREE.DoubleSide,
      roughness: 0.8,
      metalness: 0,
    }),
  );
  return propPatch(
    m,
    `foliage${hueShift}`,
    (shader) => {
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <map_fragment>',
          `{
  vec4 pc = texture2D(map, vMapUv);
  diffuseColor.rgb *= pc.rgb * pc.rgb;
  diffuseColor.a *= pc.a;
  // Per-tree tint and a little hue shift between trees.
  float t = vProp.x;
  diffuseColor.rgb *= mix(0.75, 1.2, t) * mix(vec3(1.0), vec3(1.15, 1.0, 0.7), ${hueShift.toFixed(3)} * (1.0 - t) * 3.0);
  // Interior of the crown is darker (self-occlusion).
  diffuseColor.rgb *= mix(0.5, 1.0, vSway);
}`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
// Light through the leaves when looking towards the sun.
{
  vec3 vdir = normalize(vPWorld - cameraPosition);
  float back = pow(max(dot(vdir, uSunDir), 0.0), 3.0);
  totalEmissiveRadiance += diffuseColor.rgb * uSunColor * back * 0.22 * (0.4 + 0.6 * vSway);
}`,
        );
    },
  );
}

// Depth material for alpha-tested foliage shadows that sway with the wind.
function foliageDepth(cardTex) {
  const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, map: cardTex, alphaTest: 0.45 });
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = ATMO.uTime;
    shader.uniforms.uWind = PROP_UNIFORMS.uWind;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT_PARS}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${VERT_WIND}`);
  };
  m.customProgramCacheKey = () => 'foliageDepth';
  return m;
}

function windDepth() {
  const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = ATMO.uTime;
    shader.uniforms.uWind = PROP_UNIFORMS.uWind;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT_PARS}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${VERT_WIND}`);
  };
  m.customProgramCacheKey = () => 'windDepth';
  return m;
}

// Rock: tri-planar from the ground's rock layer, re-tinted by the theme.
function rockMaterial() {
  const m = withAtmosphere(new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0 }));
  return propPatch(m, 'rock', (shader) => {
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform sampler2DArray tGroundC;
uniform sampler2DArray tGroundN;
uniform vec3 uRockTint;`,
      )
      .replace(
        '#include <map_fragment>',
        `vec3 rwN;
float rockAo;
float rockRough;
{
  vec3 wn = normalize((vec4(normalize(vNormal), 0.0) * viewMatrix).xyz);
  vec3 bw = pow(abs(wn), vec3(4.0));
  bw /= bw.x + bw.y + bw.z;
  vec3 p = vPWorld / 3.0;
  vec4 cx = texture(tGroundC, vec3(p.zy, 2.0));
  vec4 cy = texture(tGroundC, vec3(p.xz, 2.0));
  vec4 cz = texture(tGroundC, vec3(p.xy, 2.0));
  vec4 nx = texture(tGroundN, vec3(p.zy, 2.0));
  vec4 ny = texture(tGroundN, vec3(p.xz, 2.0));
  vec4 nz = texture(tGroundN, vec3(p.xy, 2.0));
  vec4 c = cx * bw.x + cy * bw.y + cz * bw.z;
  diffuseColor.rgb = c.rgb * c.rgb * uRockTint * mix(0.8, 1.2, vProp.x);
  // Lichen and dust on top faces.
  float top = smoothstep(0.55, 0.9, wn.y) * smoothstep(0.4, 0.7, vnoise(vPWorld.xz * 1.3));
  diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.85, 0.95, 0.6) + vec3(0.02, 0.025, 0.0), top * 0.6);
  rockRough = c.a;
  vec2 gx = nx.xy * 2.0 - 1.0, gy = ny.xy * 2.0 - 1.0, gz = nz.xy * 2.0 - 1.0;
  rwN = normalize(wn + vec3(0.0, gx.y, gx.x) * sign(wn.x) * bw.x * 1.4 + vec3(gy.x, 0.0, gy.y) * sign(wn.y) * bw.y * 1.4 + vec3(gz.x, gz.y, 0.0) * sign(wn.z) * bw.z * 1.4);
  rockAo = nx.b * bw.x + ny.b * bw.y + nz.b * bw.z;
}`,
      )
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = rockRough;')
      .replace('#include <normal_fragment_maps>', 'normal = normalize((viewMatrix * vec4(rwN, 0.0)).xyz);')
      .replace(
        '#include <aomap_fragment>',
        `reflectedLight.indirectDiffuse *= rockAo;
reflectedLight.indirectSpecular *= rockAo;`,
      );
  });
}

// Grandstand crowd: people drawn into the slanted strip on each step,
// cut out with alpha so the concrete shows between them.
function crowdMaterial() {
  const m = withAtmosphere(new THREE.MeshStandardMaterial({ roughness: 0.9, metalness: 0, alphaTest: 0.5, side: THREE.DoubleSide }));
  return propPatch(m, 'crowd', (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vCrowdUv;')
      .replace('#include <uv_vertex>', '#include <uv_vertex>\nvCrowdUv = uv;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vCrowdUv;')
      .replace(
        '#include <map_fragment>',
        `{
  // u: metres along the stand, v: 0 at the step to 1 at head height.
  float u = vCrowdUv.x;
  float v = vCrowdUv.y;
  float seat = floor(u / 0.55);
  vec3 h = hash32(vec2(seat, vProp.x * 91.0));
  float present = step(0.18, h.z);
  float x = fract(u / 0.55) - 0.5;
  // Little bounce when the race is on.
  float bob = sin(uTime * (3.0 + h.x * 4.0) + h.y * 20.0) * 0.03 * step(0.6, h.x);
  float vy = v - bob;
  float body = step(abs(x), 0.2 - 0.04 * vy) * step(vy, 0.62);
  float head = step(length(vec2(x * 1.2, vy - 0.76)), 0.13);
  float arm = step(0.85, h.y) * step(abs(x - 0.18), 0.05) * step(0.5, vy) * step(vy, 0.98);
  float a = present * max(max(body, head), arm);
  vec3 shirt = hash32(vec2(seat * 1.7, 3.0 + vProp.x));
  shirt = mix(vec3(dot(shirt, vec3(0.33))), shirt, 0.6);
  shirt = shirt * shirt * 0.7 + 0.03;
  vec3 skin = mix(vec3(0.38, 0.22, 0.14), vec3(0.75, 0.55, 0.42), h.y);
  diffuseColor.rgb = head > 0.5 ? skin * skin : shirt;
  diffuseColor.a = a;
}`,
      );
  });
}

function startLightMaterial() {
  const m = withAtmosphere(new THREE.MeshStandardMaterial({ color: 0x050505, roughness: 0.2 }));
  return propPatch(m, 'startlight', (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <emissivemap_fragment>',
      `#include <emissivemap_fragment>
{
  // uv.x carries the pod index (0..4).
  float idx = vMapUv.x * 0.0 + vSway;
  vec3 lc = vec3(0.0);
  if (uStartLights >= 5.5) lc = vec3(0.1, 1.0, 0.25);
  else if (idx < uStartLights - 0.5) lc = vec3(1.0, 0.04, 0.02);
  totalEmissiveRadiance += lc * 60.0;
}`,
    );
    shader.fragmentShader = shader.fragmentShader.replace('vMapUv.x * 0.0 + ', '');
  });
}

function lampGlowMaterial() {
  const m = withAtmosphere(new THREE.MeshStandardMaterial({ color: 0xfff3e0, roughness: 0.1 }));
  return propPatch(m, 'lampglow', (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <emissivemap_fragment>',
      `#include <emissivemap_fragment>
totalEmissiveRadiance += vec3(1.0, 0.72, 0.42) * (2.0 + uLampGlow * 60.0);`,
    );
  });
}

function checkerMaterial() {
  const m = withAtmosphere(new THREE.MeshStandardMaterial({ roughness: 0.6, side: THREE.DoubleSide }));
  return propPatch(m, 'checker', (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vCkUv;')
      .replace('#include <uv_vertex>', '#include <uv_vertex>\nvCkUv = uv;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vCkUv;')
      .replace(
        '#include <map_fragment>',
        `{
  float ch = mod(floor(vCkUv.x * 22.0) + floor(vCkUv.y * 2.0), 2.0);
  diffuseColor.rgb = ch < 0.5 ? vec3(0.8) : vec3(0.015);
  // Flapping cloth folds.
  diffuseColor.rgb *= 0.85 + 0.15 * sin(vCkUv.x * 40.0 + uTime * 3.0);
}`,
      );
  });
}

function flagMaterial() {
  const m = withAtmosphere(new THREE.MeshStandardMaterial({ roughness: 0.75, side: THREE.DoubleSide }));
  return propPatch(m, 'flag', (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <map_fragment>',
      `diffuseColor.rgb = mix(vec3(1.0, 0.75, 0.02), vec3(0.05, 0.45, 0.08), step(0.5, vProp.x));
diffuseColor.rgb *= 0.8 + 0.2 * sin(vPWorld.x * 6.0 + uTime * 9.0);`,
    );
  });
}

// Cactus skin: ribbed (geometry), waxy, with paler spine rows on the ribs.
function cactusMaterial() {
  const m = withAtmosphere(new THREE.MeshStandardMaterial({ color: 0x3b5a2a, roughness: 0.55 }));
  return propPatch(m, 'cactus', (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vCacUv;')
      .replace('#include <uv_vertex>', '#include <uv_vertex>\nvCacUv = uv;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vCacUv;')
      .replace(
        '#include <map_fragment>',
        `{
  float rib = cos(vCacUv.x * 6.2831 * 14.0);
  vec3 base = vec3(0.07, 0.15, 0.05) * mix(0.8, 1.25, vProp.x);
  base *= 0.8 + 0.3 * smoothstep(-0.2, 1.0, rib);
  // Areoles: small pale dots along the rib crests.
  float row = smoothstep(0.85, 1.0, rib);
  float dots = step(0.7, fract(vCacUv.y * 9.0)) * row;
  base = mix(base, vec3(0.55, 0.5, 0.4), dots * 0.6);
  // Dusty, sun-bleached towards the base.
  base = mix(base, vec3(0.3, 0.26, 0.18), smoothstep(0.5, 0.0, vCacUv.y) * 0.4);
  diffuseColor.rgb = base;
}`,
      )
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = 0.5;');
  });
}

// --------------------------------------------------------------- models --

function pineParts(tex) {
  const r = rng(7);
  const parts = [];
  const trunk = sway(cyl(0, -0.3, 7.6, 0, 0.24, 0.05, 10), 8.6);
  parts.push([trunk, 0]);
  const tiers = 13;
  for (let t = 0; t < tiers; t++) {
    const f = t / (tiers - 1);
    const y = 1.3 + f * 7.2;
    const reach = 2.1 * (1 - f) ** 0.9 + 0.35;
    const n = Math.round(9 - f * 4);
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2 + t * 0.7 + r() * 0.4;
      const dir = new THREE.Vector3(Math.cos(a), 0.12 - f * 0.1, Math.sin(a)).normalize();
      const side = new THREE.Vector3(-Math.sin(a), 0, Math.cos(a));
      const base = new THREE.Vector3(0, y, 0);
      const g = card(base, dir, side, reach * (0.85 + r() * 0.3), reach * 0.75 + 0.3, reach * 0.28, new THREE.Vector3(0, y - 0.5, 0));
      // Branch spray cards point their long axis outward: map u along dir.
      parts.push([sway(g, 8.6, 1.5), 1]);
    }
  }
  // Leader at the top.
  const top = card(new THREE.Vector3(0, 8.0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(1, 0, 0), 1.0, 0.5, 0, new THREE.Vector3(0, 8, 0), 1);
  parts.push([sway(top, 8.6), 1]);
  const top2 = card(new THREE.Vector3(0, 8.0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1), 1.0, 0.5, 0, new THREE.Vector3(0, 8, 0), 1);
  parts.push([sway(top2, 8.6), 1]);
  void tex;
  return parts;
}

function broadleafParts() {
  const r = rng(11);
  const parts = [];
  // Trunk forking into three limbs.
  const trunk = tube(
    [new THREE.Vector3(0, -0.3, 0), new THREE.Vector3(0.05, 1.5, 0), new THREE.Vector3(0.1, 2.8, 0.05)],
    [0.3, 0.24, 0.19],
    10,
    0.5,
  );
  parts.push([sway(trunk, 7), 0]);
  const limbs = [
    [1.4, 4.4, 0.6],
    [-1.2, 4.6, -0.8],
    [0.2, 5.6, -0.2],
    [-0.3, 4.2, 1.1],
  ];
  for (const [x, y, z] of limbs) {
    const g = tube([new THREE.Vector3(0.1, 2.7, 0.05), new THREE.Vector3(x * 0.5, (2.7 + y) * 0.5, z * 0.5), new THREE.Vector3(x, y, z)], [0.16, 0.11, 0.05], 7, 0.5);
    parts.push([sway(g, 7), 0]);
  }
  // Leaf cards scattered over overlapping ellipsoid clusters.
  const clusters = [
    [0, 4.8, 0, 2.4, 1.9, 2.4],
    [1.3, 4.1, 0.6, 1.6, 1.3, 1.6],
    [-1.1, 4.3, -0.8, 1.7, 1.4, 1.6],
    [0.2, 5.9, -0.3, 1.5, 1.2, 1.5],
    [-0.4, 4.0, 1.2, 1.4, 1.1, 1.4],
  ];
  const centre = new THREE.Vector3(0, 4.6, 0);
  for (const [cx, cy, cz, sx, sy, sz] of clusters) {
    const n = Math.round(sx * sy * sz * 4.5);
    for (let k = 0; k < n; k++) {
      // Points biased to the cluster's surface.
      const u = r() * 2 - 1;
      const th = r() * Math.PI * 2;
      const rad = 0.55 + 0.45 * Math.sqrt(r());
      const s = Math.sqrt(1 - u * u);
      const p = new THREE.Vector3(cx + sx * s * Math.cos(th) * rad, cy + sy * u * rad, cz + sz * s * Math.sin(th) * rad);
      const out = p.clone().sub(new THREE.Vector3(cx, cy, cz)).normalize();
      const dir = out.clone().add(new THREE.Vector3(r() - 0.5, r() - 0.5, r() - 0.5).multiplyScalar(1.2)).normalize();
      const side = new THREE.Vector3().crossVectors(dir, new THREE.Vector3(r() - 0.5, 1, r() - 0.5)).normalize();
      const size = 1.1 + r() * 0.6;
      const g = card(p.clone().addScaledVector(dir, -size * 0.5), dir, side, size, size, 0.05, centre, 1);
      parts.push([sway(g, 7, 1.5), 1]);
    }
  }
  return parts;
}

function palmParts() {
  const parts = [];
  const pts = [];
  const radii = [];
  const lean = 0.1;
  for (let k = 0; k <= 16; k++) {
    const y = (k / 16) * 8.1;
    pts.push(new THREE.Vector3(lean * y * y * 0.12, y, 0));
    // Ringed trunk: slight bulge per segment.
    radii.push((0.2 - k * 0.0045) * (k % 2 === 0 ? 1.06 : 0.97));
  }
  parts.push([sway(tube(pts, radii, 10, 1.2), 8.5), 0]);
  const top = pts[pts.length - 1];
  const fronds = 11;
  for (let k = 0; k < fronds; k++) {
    const a = (k / fronds) * Math.PI * 2 + (k % 2) * 0.2;
    const lift = k % 3 === 0 ? 0.55 : k % 3 === 1 ? 0.15 : -0.1;
    const dir = new THREE.Vector3(Math.cos(a), lift, Math.sin(a)).normalize();
    const side = new THREE.Vector3(-Math.sin(a), 0, Math.cos(a));
    const len = 3.6 + (k % 4) * 0.25;
    const g = card(top.clone(), dir, side, len, 1.1, 1.6 + (0.6 - lift) * 1.4, top.clone().add(new THREE.Vector3(0, -1, 0)), 6);
    parts.push([sway(g, 8.5, 1.2), 1]);
  }
  // Coconuts.
  for (let k = 0; k < 4; k++) {
    const a = k * 1.7;
    const s = new THREE.SphereGeometry(0.13, 8, 6);
    s.translate(top.x + Math.cos(a) * 0.22, top.y - 0.25, top.z + Math.sin(a) * 0.22);
    parts.push([sway(s, 8.5), 0]);
  }
  return parts;
}

function ribbed(x, y0, y1, z, r0, r1, ribs = 14, seg = 28, rows = 8, cap = true) {
  const pos = [];
  const uv = [];
  const idx = [];
  for (let j = 0; j <= rows; j++) {
    const t = j / rows;
    const y = y0 + (y1 - y0) * t;
    let r = r0 + (r1 - r0) * t;
    if (cap && t > 0.8) r *= Math.sqrt(Math.max(0, 1 - ((t - 0.8) / 0.2) ** 2)) * 0.9 + 0.1 * (1 - (t - 0.8) / 0.2);
    for (let k = 0; k <= seg; k++) {
      const a = (k / seg) * Math.PI * 2;
      const rr = r * (1 + 0.07 * Math.cos(a * ribs));
      pos.push(x + Math.cos(a) * rr, y, z + Math.sin(a) * rr);
      uv.push(k / seg, t);
    }
  }
  for (let j = 0; j < rows; j++) {
    for (let k = 0; k < seg; k++) {
      const a = j * (seg + 1) + k;
      const b = a + seg + 1;
      idx.push(a, a + 1, b, a + 1, b + 1, b);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

function cactusParts() {
  const parts = [];
  parts.push([ribbed(0, -0.3, 5.2, 0, 0.4, 0.33, 14, 32, 12), 0]);
  for (const [side, h, top] of [
    [1, 2.0, 1.8],
    [-1, 2.9, 1.4],
  ]) {
    const elbow = [new THREE.Vector3(0, h, 0), new THREE.Vector3(side * 0.7, h + 0.05, 0), new THREE.Vector3(side * 1.0, h + 0.4, 0)];
    parts.push([tube(elbow, [0.24, 0.24, 0.24], 14), 0]);
    parts.push([ribbed(side * 1.0, h + 0.3, h + 0.4 + top, 0, 0.25, 0.22, 12, 24, 6), 0]);
  }
  return parts.map(([g, m]) => [sway(g, 40), m]);
}

function rockGeometry() {
  const g = new THREE.IcosahedronGeometry(1, 4);
  const p = g.attributes.position;
  const v = new THREE.Vector3();
  const n3 = (x, y, z) => {
    // Cheap smooth noise from sines (deterministic, no tables).
    return (
      Math.sin(x * 2.1 + y * 1.3) * 0.5 +
      Math.sin(y * 3.7 - z * 2.3 + 1.1) * 0.3 +
      Math.sin(z * 5.3 + x * 4.1 + 2.3) * 0.15 +
      Math.sin(x * 9.7 - y * 8.9 + z * 7.3) * 0.06
    );
  };
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    const d = 1 + n3(v.x, v.y, v.z) * 0.28;
    v.multiplyScalar(d);
    // Facets: flatten into planes a little, like fractured stone.
    v.x = Math.round(v.x * 3) / 3 * 0.35 + v.x * 0.65;
    v.z = Math.round(v.z * 3) / 3 * 0.35 + v.z * 0.65;
    v.set(v.x * 1.2, Math.max(v.y * 0.75, -0.3) + 0.3, v.z * 1.0);
    p.setXYZ(i, v.x, v.y, v.z);
  }
  g.deleteAttribute('normal');
  const merged = g.index ? g.toNonIndexed() : g;
  merged.computeVertexNormals();
  return [[merged, 0]];
}

function lampParts() {
  const parts = [];
  parts.push([cyl(0, 0, 0.35, 0, 0.22, 0.2, 12), 0]);
  parts.push([cyl(0, 0.35, 8.0, 0, 0.11, 0.07, 12), 0]);
  // Arm curving out over the road.
  const arm = [];
  for (let k = 0; k <= 8; k++) {
    const t = k / 8;
    arm.push(new THREE.Vector3(0, 7.9 + Math.sin(t * Math.PI * 0.5) * 0.45, t * 2.2));
  }
  parts.push([tube(arm, arm.map(() => 0.05), 8), 0]);
  // Luminaire: a flattened, bevelled head.
  const head = new THREE.SphereGeometry(1, 16, 8);
  head.scale(0.2, 0.09, 0.42);
  head.translate(0, 8.33, 2.42);
  parts.push([head, 0]);
  const glass = new THREE.PlaneGeometry(0.28, 0.6);
  glass.rotateX(Math.PI / 2);
  glass.translate(0, 8.25, 2.42);
  parts.push([glass, 1]);
  return parts;
}

function grandstandParts(tint) {
  const half = 16;
  const parts = [];
  for (let k = 0; k < 5; k++) {
    const z = k * 1.6;
    const y = k * 0.9;
    parts.push([box(0, y * 0.5 + 0.25, z, half, y * 0.5 + 0.25, 0.8), 0]);
    // Bench seat on each step.
    parts.push([box(0, y + 0.55, z + 0.2, half, 0.04, 0.22), 2]);
    // Crowd strip.
    const q = new THREE.BufferGeometry();
    const p0 = [-half, y + 0.5, z - 0.15];
    const p1 = [half, y + 0.5, z - 0.15];
    const p2 = [half, y + 1.75, z + 0.05];
    const p3 = [-half, y + 1.75, z + 0.05];
    q.setAttribute('position', new THREE.Float32BufferAttribute([...p0, ...p1, ...p2, ...p3], 3));
    q.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0.3, -1, 0, 0.3, -1, 0, 0.3, -1, 0, 0.3, -1], 3));
    q.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 32, 0, 32, 1, 0, 1], 2));
    q.setIndex([0, 2, 1, 0, 3, 2]);
    parts.push([q, 3]);
  }
  parts.push([box(0, 4.8, 7.6, half, 4.8, 0.3), 0]);
  // Side walls.
  for (const x of [-half - 0.2, half + 0.2]) parts.push([box(x, 2.5, 3.6, 0.2, 2.5, 4.2), 0]);
  for (const x of [-half + 0.5, -half / 2, 0, half / 2, half - 0.5]) {
    parts.push([beam(new THREE.Vector3(x, 0, 8.0), new THREE.Vector3(x, 9.2, 8.0), 0.15), 1]);
    // Cantilever braces.
    parts.push([beam(new THREE.Vector3(x, 9.2, 8.0), new THREE.Vector3(x, 9.3, -1.0), 0.08), 1]);
  }
  parts.push([box(0, 9.35, 3.5, half + 0.5, 0.1, 4.8), 1]);
  // Sponsor boards along the front.
  for (let k = 0; k < 4; k++) {
    const x0 = -half + k * 8;
    parts.push([box(x0 + 4, 0.7, -1.0, 3.8, 0.5, 0.04), 4 + ((k + Math.floor(tint * 4)) % 4)]);
  }
  return parts;
}

function gantryParts(hw) {
  const parts = [];
  const w = hw + 1.6;
  for (const z of [-w, w]) {
    parts.push([box(0, 3.8, z, 0.35, 3.8, 0.35), 0]);
    parts.push([box(0, 0.15, z, 0.6, 0.15, 0.6), 0]);
  }
  parts.push([box(0, 7.4, 0, 0.5, 0.6, w + 0.35), 0]);
  // Truss diagonals on the faces.
  for (let k = -Math.floor(w); k < Math.floor(w); k += 2) {
    for (const x of [-0.52, 0.52]) {
      parts.push([beam(new THREE.Vector3(x, 6.85, k), new THREE.Vector3(x, 7.95, k + 2), 0.035, 5), 0]);
    }
  }
  // Checker banners hang below the beam.
  for (const x of [-0.53, 0.53]) {
    const q = new THREE.PlaneGeometry(2 * w, 0.9);
    q.rotateY(Math.PI / 2);
    q.translate(x, 6.3, 0);
    const uv = q.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i), uv.getY(i));
    parts.push([q, 1]);
  }
  // Five pods of start lights facing the grid (local -x).
  for (let k = 0; k < 5; k++) {
    const z = (k - 2) * 1.3;
    parts.push([box(-0.65, 7.0, z, 0.15, 0.4, 0.45), 2]);
    for (const y of [6.8, 7.2]) {
      const s = new THREE.CircleGeometry(0.14, 16);
      s.rotateY(-Math.PI / 2);
      s.translate(-0.81, y, z);
      // The pod index rides in aSway for the light shader.
      s.setAttribute('aSway', new THREE.BufferAttribute(new Float32Array(s.attributes.position.count).fill(k), 1));
      parts.push([s, 3]);
    }
  }
  return parts;
}

function marshalParts() {
  const parts = [];
  parts.push([box(0, 1.2, 0, 1.4, 1.2, 1.0), 0]);
  parts.push([box(0, 2.5, 0, 1.6, 0.1, 1.2), 1]);
  parts.push([beam(new THREE.Vector3(1.2, 0, -1.2), new THREE.Vector3(1.2, 5, -1.2), 0.04), 2]);
  const flag = new THREE.PlaneGeometry(1.4, 0.9, 6, 1);
  flag.translate(1.9, 4.45, -1.2);
  const p = flag.attributes.position;
  const w = new Float32Array(p.count);
  for (let i = 0; i < p.count; i++) w[i] = Math.max(0, (p.getX(i) - 1.2) / 1.4) * 2.5;
  flag.setAttribute('aSway', new THREE.BufferAttribute(w, 1));
  parts.push([flag, 3]);
  return parts;
}

// ---------------------------------------------------------------- build --

export function buildProps(data, tex, theme) {
  const group = new THREE.Group();
  group.name = 'props';
  const P = data.props;
  const count = P.length / PROP_STRIDE;
  const byKind = new Map();
  for (let i = 0; i < count; i++) {
    const k = P[i * PROP_STRIDE];
    if (!byKind.has(k)) byKind.set(k, []);
    byKind.get(k).push(i);
  }

  const bark = packed(withAtmosphere(new THREE.MeshStandardMaterial({ roughness: 1 })), {
    color: tex.bark.color,
    normal: tex.bark.normal,
    scale: new THREE.Vector2(1, 0.5),
  });
  const palmBark = packed(withAtmosphere(new THREE.MeshStandardMaterial({ roughness: 1, color: 0xc8b49a })), {
    color: tex.bark.color,
    normal: tex.bark.normal,
    scale: new THREE.Vector2(2, 1.5),
  });
  const painted = withAtmosphere(new THREE.MeshStandardMaterial({ color: 0x2c2e32, roughness: 0.45, metalness: 0.7 }));
  const concrete = packed(withAtmosphere(new THREE.MeshStandardMaterial({ color: 0xb9b4ad, roughness: 1 })), {
    color: tex.concrete.color,
    normal: tex.concrete.normal,
    scale: 0.4,
  });
  const roof = withAtmosphere(new THREE.MeshStandardMaterial({ color: 0xc9ccd2, roughness: 0.35, metalness: 0.85 }));
  const seat = withAtmosphere(new THREE.MeshStandardMaterial({ color: 0x1d4f9a, roughness: 0.5 }));
  const sponsor = [0xe0231a, 0x0d40c8, 0xf2bf0d, 0x199950].map((c) =>
    withAtmosphere(new THREE.MeshStandardMaterial({ color: c, roughness: 0.4, emissive: c, emissiveIntensity: 0.6 })),
  );
  const orange = withAtmosphere(new THREE.MeshStandardMaterial({ color: 0xff5a05, roughness: 0.6 }));
  const white = withAtmosphere(new THREE.MeshStandardMaterial({ color: 0xdedbd3, roughness: 0.7 }));
  const steel = withAtmosphere(new THREE.MeshStandardMaterial({ color: 0x9a9da3, roughness: 0.3, metalness: 1 }));

  const windD = windDepth();
  const specs = {
    [PROP.PINE]: { parts: pineParts(), mats: [bark, foliageMaterial(tex.cards.pine, { hueShift: 0.05 })], depth: foliageDepth(tex.cards.pine) },
    [PROP.BROADLEAF]: { parts: broadleafParts(), mats: [bark, foliageMaterial(tex.cards.broadleaf, { hueShift: 0.15 })], depth: foliageDepth(tex.cards.broadleaf) },
    [PROP.PALM]: { parts: palmParts(), mats: [palmBark, foliageMaterial(tex.cards.palm, { hueShift: 0.1 })], depth: foliageDepth(tex.cards.palm) },
    [PROP.CACTUS]: { parts: cactusParts(), mats: [cactusMaterial()], depth: windD },
    [PROP.ROCK]: { parts: rockGeometry(), mats: [rockMaterial()] },
    [PROP.LAMP]: { parts: lampParts(), mats: [painted, lampGlowMaterial()] },
    [PROP.MARSHAL]: { parts: marshalParts(), mats: [white, orange, steel, flagMaterial()], depth: windD },
  };
  for (const [k, list] of byKind) {
    let spec = specs[k];
    if (k === PROP.GRANDSTAND) {
      // Each grandstand gets its own sponsor order from its tint.
      spec = { parts: grandstandParts(P[list[0] * PROP_STRIDE + 6]), mats: [concrete, roof, seat, crowdMaterial(), ...sponsor] };
    } else if (k === PROP.GANTRY) {
      spec = {
        parts: gantryParts(P[list[0] * PROP_STRIDE + 5]),
        mats: [painted, checkerMaterial(), withAtmosphere(new THREE.MeshStandardMaterial({ color: 0x080808, roughness: 0.4 })), startLightMaterial()],
      };
    }
    if (!spec) continue;
    const geom = build(spec.parts);
    const mesh = new THREE.InstancedMesh(geom, spec.mats, list.length);
    const aProp = new Float32Array(list.length * 3);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    const pos = new THREE.Vector3();
    const yAxis = new THREE.Vector3(0, 1, 0);
    list.forEach((pi, j) => {
      const o = pi * PROP_STRIDE;
      pos.set(P[o + 1], P[o + 2], P[o + 3]);
      q.setFromAxisAngle(yAxis, -P[o + 4]);
      const sc = k === PROP.GANTRY ? 1 : P[o + 5];
      s.setScalar(sc);
      m.compose(pos, q, s);
      mesh.setMatrixAt(j, m);
      aProp[j * 3] = P[o + 6];
      aProp[j * 3 + 1] = P[o + 7];
      aProp[j * 3 + 2] = sc;
    });
    geom.setAttribute('aProp', new THREE.InstancedBufferAttribute(aProp, 3));
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    if (spec.depth) mesh.customDepthMaterial = spec.depth;
    mesh.name = `props-${k}`;
    group.add(mesh);
  }
  // Large instanced meshes span the whole map: split them into spatial
  // clusters so frustum culling can skip what is behind the camera.
  return splitClusters(group);
}

// Splits each instanced mesh into ~180 m cells.
function splitClusters(group, cell = 180) {
  const out = new THREE.Group();
  out.name = group.name;
  const m = new THREE.Matrix4();
  const p = new THREE.Vector3();
  for (const mesh of group.children) {
    const n = mesh.count;
    if (n < 64) {
      out.add(mesh);
      continue;
    }
    const cells = new Map();
    for (let i = 0; i < n; i++) {
      mesh.getMatrixAt(i, m);
      p.setFromMatrixPosition(m);
      const key = `${Math.floor(p.x / cell)},${Math.floor(p.z / cell)}`;
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push(i);
    }
    const src = mesh.geometry.getAttribute('aProp');
    for (const list of cells.values()) {
      const g = mesh.geometry.clone();
      const a = new Float32Array(list.length * 3);
      const part = new THREE.InstancedMesh(g, mesh.material, list.length);
      list.forEach((i, j) => {
        mesh.getMatrixAt(i, m);
        part.setMatrixAt(j, m);
        a[j * 3] = src.getX(i);
        a[j * 3 + 1] = src.getY(i);
        a[j * 3 + 2] = src.getZ(i);
      });
      g.setAttribute('aProp', new THREE.InstancedBufferAttribute(a, 3));
      part.instanceMatrix.needsUpdate = true;
      part.computeBoundingSphere();
      part.castShadow = mesh.castShadow;
      part.receiveShadow = mesh.receiveShadow;
      part.customDepthMaterial = mesh.customDepthMaterial;
      part.name = mesh.name;
      out.add(part);
    }
    mesh.geometry.dispose();
  }
  return out;
}

export function setPropTheme(theme) {
  void theme[T.LAMPS];
}
