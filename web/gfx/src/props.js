// Trackside dressing: which model each prop on the circuit gets, the
// materials for everything that grows, and the grass on the verges. The
// models are in flora.js (plants) and built.js (everything man-made);
// fields.js draws them with levels of detail.

import * as THREE from 'three';
import { LAMP_UNPACK, NOISE } from './glsl.js';
import { ATMO, SKY_GLSL, withAtmosphere } from './atmosphere.js';
import * as built from './built.js';
import { Field, albedoMaterial, bakeImpostor, impostorQuad } from './fields.js';
import * as flora from './flora.js';
import { cutout, packed, patch } from './materials.js';
import { PROP, PROP_STRIDE, T, TUFT_STRIDE } from './layout.js';
import { beam, box, build, cyl, sway, tube } from './shapes.js';
import { paintSigns } from './signs.js';
import { floodlights } from './weather.js';
import { WORLD_UNIFORMS } from './world.js';

export const PROP_UNIFORMS = {
  uWind: { value: 1 },
  uStartLights: { value: 0 },
  uLampGlow: { value: 0 },
  uNight: WORLD_UNIFORMS.uNight,
  uLeaf: { value: new THREE.Vector3(1, 1, 1) },
};

// Foliage colour by circuit: sea-bleached on the coast, deep in the
// mountains, autumn cottonwoods in the canyon.
export const LEAF = [[1.12, 1.02, 0.86], [0.95, 1.05, 0.95], [2.0, 1.22, 0.42]];

// ------------------------------------------------------------ materials --

const VERT_PARS = /* glsl */ `
attribute float aSway;
attribute vec4 aProp;
${LAMP_UNPACK}
uniform float uTime;
uniform float uWind;
varying vec4 vProp;
varying vec3 vPWorld;
varying float vSway;
`;

const VERT_WIND = /* glsl */ `
vProp = vec4(aProp.xyz, lampOn(aProp.w));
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
varying vec4 vProp;
varying vec3 vPWorld;
varying float vSway;
uniform float uStartLights;
uniform float uLampGlow;
uniform float uWet, uLamp, uNight;
uniform vec3 uLeaf;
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

// How far out trees switch from full models to impostors; both versions
// fade over the last few metres so the change does not pop.
export const TREE_NEAR = 85;

// Leaves and grass seen edge-on would otherwise mirror the whole sky and
// turn white: only rain gives them a shine.
const MATTE = /* glsl */ `#include <lights_physical_fragment>
material.specularColor *= 0.12 + 0.5 * uWet;
material.specularF90 *= 0.05 + 0.12 * uWet;`;

// Lamps, the wet and the sun shining through, for anything that grows.
const LEAF_LIGHT = /* glsl */ `#include <emissivemap_fragment>
{
  vec3 vdir = normalize(vPWorld - cameraPosition);
  float back = pow(max(dot(vdir, uSunDir), 0.0), 3.0);
  totalEmissiveRadiance += diffuseColor.rgb * uSunColor * back * 0.2 * (0.35 + 0.65 * vSway) * leafDay;
  totalEmissiveRadiance += diffuseColor.rgb * vec3(1.0, 0.68, 0.38) * vProp.w * 0.7;
}`;

function foliageMaterial(cardTex, { hueShift = 0.12, tint = 0xffffff, bloom = null, fade = TREE_NEAR } = {}) {
  const m = withAtmosphere(
    new THREE.MeshStandardMaterial({
      map: cardTex,
      color: tint,
      alphaTest: 0.4,
      side: THREE.DoubleSide,
      roughness: 0.72,
      metalness: 0,
    }),
  );
  cutout(m);
  return propPatch(m, `foliage${hueShift}${bloom ? 'b' : ''}${fade}`, (shader) => {
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <map_fragment>',
        `{
  vec4 pc = texture2D(map, vMapUv);
  // Smaller mips average the gaps in: lift them so far leaves stay solid.
  vec2 tx = fwidth(vMapUv) * 512.0;
  float mip = max(0.0, log2(max(max(tx.x, tx.y), 1.0)));
  diffuseColor.rgb *= pc.rgb * pc.rgb / max(pc.a, 0.35);
  diffuseColor.a *= clamp(pc.a * (1.0 + mip * 0.22), 0.0, 1.0);
  float dist = length(vPWorld.xz - cameraPosition.xz);
  diffuseColor.a *= 1.0 - smoothstep(${(fade - 9).toFixed(1)}, ${(fade + 1).toFixed(1)}, dist);
  // Per-tree tint and a little hue shift between trees.
  float t = vProp.x;
  diffuseColor.rgb *= mix(0.72, 1.22, t) * mix(vec3(1.0), vec3(1.15, 1.0, 0.7), ${hueShift.toFixed(3)} * (1.0 - t) * 3.0);
  // Interior of the crown is darker (self-occlusion).
  diffuseColor.rgb *= mix(0.5, 1.0, vSway);
${bloom ? `  // Some shrubs are in flower.
  float fl = step(0.62, fract(t * 7.0)) * step(0.6, vnoise(vPWorld.xz * 9.0 + vPWorld.y * 7.0)) * step(0.3, vSway);
  vec3 fc = fract(t * 13.0) < 0.5 ? vec3(${bloom[0]}) : vec3(${bloom[1]});
  diffuseColor.rgb = mix(diffuseColor.rgb, fc, fl * 0.85);` : ''}
  diffuseColor.rgb *= uLeaf * (1.0 - 0.22 * uWet);
}`,
      )
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = mix(roughness, 0.38, uWet);')
      .replace('#include <lights_physical_fragment>', MATTE)
      .replace('#include <emissivemap_fragment>', LEAF_LIGHT.replace('leafDay', '1.0'));
  });
}

// The far version: a camera-facing quad wearing the tree's photograph.
function impostorMaterial(shot, { hueShift = 0.12, from = TREE_NEAR } = {}) {
  const m = withAtmosphere(new THREE.MeshStandardMaterial({ map: shot.color, alphaTest: 0.35, roughness: 0.85, metalness: 0, side: THREE.DoubleSide }));
  cutout(m);
  return patch(
    m,
    (shader) => {
      Object.assign(shader.uniforms, PROP_UNIFORMS, WORLD_UNIFORMS, { tShotN: { value: shot.normal } });
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>
attribute vec4 iPos;
attribute vec4 aProp;
${LAMP_UNPACK}
varying vec4 vProp;
varying vec3 vPWorld;
varying float vSway;
varying float vFade;
varying vec3 vRight;
varying vec3 vToCam;`)
        .replace('#include <beginnormal_vertex>', 'vec3 objectNormal = vec3(0.0, 1.0, 0.0);')
        .replace('#include <begin_vertex>', `
vec3 toCam = vec3(cameraPosition.x - iPos.x, 0.0, cameraPosition.z - iPos.z);
float dist = length(toCam);
toCam /= max(dist, 0.001);
vRight = vec3(toCam.z, 0.0, -toCam.x);
vToCam = toCam;
vFade = smoothstep(${(from - 9).toFixed(1)}, ${(from + 1).toFixed(1)}, dist);
vec3 transformed = iPos.xyz + (vRight * position.x * ${shot.half.toFixed(3)} + vec3(0.0, position.y * ${shot.height.toFixed(3)}, 0.0)) * iPos.w * step(0.001, vFade);
vProp = vec4(aProp.xyz, lampOn(aProp.w));
vSway = position.y;
vPWorld = transformed;`);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
varying vec4 vProp;
varying vec3 vPWorld;
varying float vSway;
varying float vFade;
varying vec3 vRight;
varying vec3 vToCam;
uniform sampler2D tShotN;
uniform float uWet, uLamp;
uniform vec3 uLeaf;
${NOISE}
#ifndef ATMO_SKY
#define ATMO_SKY
${SKY_GLSL}
#endif`)
        .replace('#include <map_fragment>', `{
  vec4 pc = texture2D(map, vMapUv);
  vec2 tx = fwidth(vMapUv) * 384.0;
  float mip = max(0.0, log2(max(max(tx.x, tx.y), 1.0)));
  diffuseColor.rgb = pc.rgb * pc.rgb / max(pc.a, 0.3);
  diffuseColor.a = clamp(pc.a * (1.0 + mip * 0.3), 0.0, 1.0) * vFade;
  float t = vProp.x;
  diffuseColor.rgb *= mix(0.72, 1.22, t) * mix(vec3(1.0), vec3(1.15, 1.0, 0.7), ${hueShift.toFixed(3)} * (1.0 - t) * 3.0);
  diffuseColor.rgb *= uLeaf * (0.55 + 0.45 * vSway) * (1.0 - 0.22 * uWet);
}`)
        .replace('#include <normal_fragment_maps>', `{
  vec3 sn = texture2D(tShotN, vMapUv).xyz * 2.0 - 1.0;
  vec3 wn = normalize(vRight * sn.x + vec3(0.0, sn.y + 0.25, 0.0) + vToCam * max(sn.z, 0.15));
  normal = normalize((viewMatrix * vec4(wn, 0.0)).xyz);
}`)
        .replace('#include <lights_physical_fragment>', MATTE)
        .replace('#include <emissivemap_fragment>', LEAF_LIGHT.replace('leafDay', '0.8'));
    },
    `impostor${hueShift}${from}${shot.half}${shot.height}`,
  );
}

// Depth material for alpha-tested foliage shadows that sway with the wind.
function foliageDepth(cardTex) {
  const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, map: cardTex, alphaTest: 0.4, side: THREE.DoubleSide });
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
  rockRough = mix(c.a, 0.3, uWet * 0.8);
  diffuseColor.rgb *= 1.0 - 0.35 * uWet;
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
totalEmissiveRadiance += vec3(1.0, 0.72, 0.42) * (0.3 + uLampGlow * 42.0);`,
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


function agaveMaterial() {
  const m = withAtmosphere(new THREE.MeshStandardMaterial({ roughness: 0.5, side: THREE.DoubleSide }));
  return propPatch(m, 'agave', (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vCacUv;')
      .replace('#include <uv_vertex>', '#include <uv_vertex>\nvCacUv = uv;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vCacUv;')
      .replace('#include <map_fragment>', `{
  vec3 base = mix(vec3(0.1, 0.17, 0.11), vec3(0.2, 0.25, 0.13), vProp.x);
  base *= 0.55 + 0.6 * vCacUv.y;
  float e = abs(vCacUv.x - 0.5) * 2.0;
  base = mix(base, vec3(0.42, 0.4, 0.18), smoothstep(0.72, 0.95, e) * 0.6);
  base = mix(base, vec3(0.2, 0.08, 0.04), smoothstep(0.93, 1.0, vCacUv.y));
  diffuseColor.rgb = base * (1.0 - 0.2 * uWet);
}`);
  });
}

// --------------------------------------------------------------- models --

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

function rockGeometry(detail = 4) {
  const g = new THREE.IcosahedronGeometry(1, detail);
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

// ---------------------------------------------------------------- grass --

const TUFT_FAR = 72;
const TUFT_CHUNK = 420; // clumps per chunk, about nine metres of road

function grassMaterial(theme) {
  const m = withAtmosphere(new THREE.MeshStandardMaterial({ roughness: 0.7, metalness: 0, side: THREE.DoubleSide }));
  const c = (i) => `vec3(${theme[i].toFixed(4)}, ${theme[i + 1].toFixed(4)}, ${theme[i + 2].toFixed(4)})`;
  // Share of straw among the green: most of it in the canyon.
  const straw = theme[T.LANDFORM] === 2 ? 0.95 : theme[T.LANDFORM] === 0 ? 0.42 : 0.12;
  return patch(
    m,
    (shader) => {
      Object.assign(shader.uniforms, PROP_UNIFORMS, WORLD_UNIFORMS);
      shader.uniforms.uTime = ATMO.uTime;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>
attribute vec3 iAt;
attribute vec2 iLook; // scale, tint
attribute float aSway;
uniform float uTime, uWind;
varying vec3 vBlade; // shade, height, tint
varying vec3 vGWorld;`)
        .replace('#include <begin_vertex>', `
float yaw = iLook.y * 43.0;
float cs = cos(yaw), sn = sin(yaw);
float dist = distance(iAt.xz, cameraPosition.xz);
// Blades sink into the ground with distance, and widen so that they stay
// about a pixel across instead of breaking up.
float keep = 1.0 - smoothstep(${(TUFT_FAR * 0.55).toFixed(1)}, ${TUFT_FAR.toFixed(1)}, dist);
float wide = 1.0 + dist * 0.055;
vec3 p = position;
vec3 transformed = vec3(cs * p.x - sn * p.z, p.y, sn * p.x + cs * p.z);
transformed.xz *= iLook.x * mix(1.0, 1.35, clamp(dist / 40.0, 0.0, 1.0));
transformed.xz += normalize(vec2(cs, sn)) * (fract(uv.x * 91.0) - 0.5) * 0.012 * wide * (1.0 - aSway);
transformed.y *= iLook.x * keep;
float gust = sin(uTime * 1.7 + iAt.x * 0.21 + iAt.z * 0.17) * 0.6 + sin(uTime * 3.9 + iAt.x * 0.9) * 0.25;
transformed.xz += vec2(0.8, 0.6) * gust * aSway * aSway * 0.07 * uWind * iLook.x;
transformed += iAt;
vBlade = vec3(uv.x, aSway, iLook.y);
vGWorld = transformed;`);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
varying vec3 vBlade;
varying vec3 vGWorld;
uniform float uWet;
${NOISE}
#ifndef ATMO_SKY
#define ATMO_SKY
${SKY_GLSL}
#endif`)
        .replace('#include <map_fragment>', `{
  vec3 green = ${c(T.GRASS)};
  vec3 straw = ${c(T.GRASS_DRY)};
  float patch_ = fbm3(vGWorld.xz * 0.05);
  float dry = step(1.0 - ${straw.toFixed(2)} * (0.4 + 1.2 * patch_), fract(vBlade.x * 3.7 + vBlade.z * 5.0));
  vec3 g = mix(green * vec3(1.0, 1.15, 0.9), straw * 1.15, dry);
  g *= 0.75 + 0.6 * vBlade.x;
  g *= mix(0.38, 1.25, vBlade.y); // dark at the root
  diffuseColor.rgb = g * (1.0 - 0.25 * uWet);
}`)
        .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = mix(0.72, 0.35, uWet);')
        .replace('#include <lights_physical_fragment>', MATTE)
        // Lit as the ground is, whichever side of the blade shows.
        .replace('#include <normal_fragment_begin>', 'vec3 normal = normalize(vNormal); vec3 nonPerturbedNormal = normal; float faceDirection = 1.0;')
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
{
  vec3 vdir = normalize(vGWorld - cameraPosition);
  totalEmissiveRadiance += diffuseColor.rgb * uSunColor * pow(max(dot(vdir, uSunDir), 0.0), 3.0) * 0.3 * vBlade.y;
}`);
    },
    `grass${theme[T.LANDFORM]}`,
  );
}

// Verge grass in chunks along the lap; only the chunks near the camera draw.
class Grass {
  constructor(tufts, theme) {
    this.group = new THREE.Group();
    this.group.name = 'grass';
    this.chunks = [];
    const n = tufts.length / TUFT_STRIDE;
    const base = flora.tuftGeometry();
    const material = grassMaterial(theme);
    for (let i0 = 0; i0 < n; i0 += TUFT_CHUNK) {
      const count = Math.min(TUFT_CHUNK, n - i0);
      const at = new Float32Array(count * 3);
      const look = new Float32Array(count * 2);
      const c = new THREE.Vector3();
      for (let i = 0; i < count; i++) {
        const o = (i0 + i) * TUFT_STRIDE;
        at.set([tufts[o], tufts[o + 1], tufts[o + 2]], i * 3);
        look.set([tufts[o + 3], tufts[o + 4]], i * 2);
        c.add(new THREE.Vector3(tufts[o], tufts[o + 1], tufts[o + 2]));
      }
      const g = new THREE.InstancedBufferGeometry();
      g.index = base.index;
      for (const [k, a] of Object.entries(base.attributes)) g.setAttribute(k, a);
      g.setAttribute('iAt', new THREE.InstancedBufferAttribute(at, 3));
      g.setAttribute('iLook', new THREE.InstancedBufferAttribute(look, 2));
      g.instanceCount = count;
      c.divideScalar(count);
      g.boundingSphere = new THREE.Sphere(c, 34);
      const m = new THREE.Mesh(g, material);
      m.receiveShadow = true;
      m.castShadow = false;
      m.visible = false;
      this.group.add(m);
      this.chunks.push(m);
    }
  }

  update(pos) {
    for (const m of this.chunks) m.visible = m.geometry.boundingSphere.center.distanceToSquared(pos) < (TUFT_FAR + 20) ** 2;
  }
}

// ---------------------------------------------------------------- wires --

// Sagging cables between neighbouring poles of one run.
function wires(poles) {
  const pos = [];
  const m = new THREE.Matrix4();
  const at = (p, w) => {
    m.makeRotationY(-p.yaw).setPosition(p.x, p.y, p.z);
    return new THREE.Vector3(...w).applyMatrix4(m);
  };
  for (let i = 1; i < poles.length; i++) {
    const [a, b] = [poles[i - 1], poles[i]];
    if (a.run !== b.run) continue;
    for (const w of built.POLE_WIRES) {
      const [p, q] = [at(a, w), at(b, w)];
      let prev = p;
      for (let k = 1; k <= 7; k++) {
        const t = k / 7;
        const c = p.clone().lerp(q, t);
        c.y -= 4 * t * (1 - t) * 1.1;
        pos.push(prev.x, prev.y, prev.z, c.x, c.y, c.z);
        prev = c;
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  return new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x15161a, transparent: true, opacity: 0.55, fog: false }));
}

// ---------------------------------------------------------------- build --

// Light a street lamp throws on something standing at (x, z); the ground's
// own version is lampLight() in world.js.
function lampField(lamps) {
  const cells = new Map();
  for (const l of lamps) {
    const k = `${Math.floor(l[0] / 40)},${Math.floor(l[1] / 40)}`;
    if (!cells.has(k)) cells.set(k, []);
    cells.get(k).push(l);
  }
  return (x, z) => {
    let e = 0;
    const cx = Math.floor(x / 40);
    const cz = Math.floor(z / 40);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const [lx, lz] of cells.get(`${cx + i},${cz + j}`) || []) {
      const r2 = (x - lx) ** 2 + (z - lz) ** 2 + 45;
      e += 900 / (r2 * Math.sqrt(r2));
    }
    return Math.min(e, 2.5);
  };
}

// Models and textures that do not depend on the circuit, made once.
export class PropLibrary {
  constructor(renderer, tex, quality) {
    this.renderer = renderer;
    this.tex = tex;
    this.quality = quality;
    this.trees = new Map();
    this.signs = paintSigns();
    this.quad = impostorQuad();
    this.kit = built.kitMaterial(this.signs, PROP_UNIFORMS, { ...WORLD_UNIFORMS, uTime: ATMO.uTime }, `${NOISE}\n#ifndef ATMO_SKY\n#define ATMO_SKY\n${SKY_GLSL}\n#endif`);
    this.bark = packed(withAtmosphere(new THREE.MeshStandardMaterial({ roughness: 1 })), { color: tex.bark.color, normal: tex.bark.normal, scale: new THREE.Vector2(1, 0.5) });
    this.palmBark = packed(withAtmosphere(new THREE.MeshStandardMaterial({ roughness: 1, color: 0xc8b49a })), { color: tex.bark.color, normal: tex.bark.normal, scale: new THREE.Vector2(2, 1.5) });
    this.wind = windDepth();
  }

  // Near and far versions of a plant, built the first time it is needed.
  tree(kind) {
    if (this.trees.has(kind)) return this.trees.get(kind);
    const cards = this.tex.cards;
    const def = {
      [PROP.PINE]: { parts: () => flora.spruce(), card: 'pine', half: 2.9, height: 9.8, hue: 0.05 },
      [PROP.BROADLEAF]: { parts: () => flora.broadleaf(), card: 'broadleaf', half: 4.2, height: 8.2, hue: 0.15 },
      [PROP.PALM]: { parts: () => flora.palm(), card: 'palm', half: 4.6, height: 10.6, hue: 0.1, bark: this.palmBark },
      [PROP.CYPRESS]: { parts: () => flora.cypress(), card: 'cypress', half: 1.6, height: 10.8, hue: 0.05 },
      [PROP.STONE_PINE]: { parts: () => flora.stonePine(), card: 'tuft', half: 4.6, height: 9.6, hue: 0.1 },
      [PROP.BUSH]: { parts: () => flora.bush(), card: 'broadleaf', half: 1.5, height: 1.6, hue: 0.2, bloom: ['0.55, 0.06, 0.22', '0.75, 0.42, 0.05'], near: 55 },
      [PROP.CACTUS]: { parts: () => cactusParts(), mats: [cactusMaterial()], half: 1.7, height: 5.6, hue: 0.05 },
    }[kind];
    const geometry = build(def.parts());
    const near = def.near || TREE_NEAR;
    const only = geometry.groups.map((g) => g.materialIndex);
    const albedo = def.mats
      ? [albedoMaterial({ color: 0x2f4a22 })]
      : [albedoMaterial({ color: kind === PROP.PALM ? 0x6b5a48 : 0x4a3a2c }), albedoMaterial({ map: cards[def.card] })];
    const shot = bakeImpostor(this.renderer, geometry, albedo, def.half, def.height, kind === PROP.BUSH ? 192 : 384);
    void only;
    const spec = {
      geometry,
      near,
      materials: def.mats || [def.bark || this.bark, foliageMaterial(cards[def.card], { hueShift: def.hue, bloom: def.bloom, fade: near })],
      depth: def.mats ? this.wind : foliageDepth(cards[def.card]),
      far: { geometry: this.quad, material: impostorMaterial(shot, { hueShift: def.hue, from: near }) },
    };
    this.trees.set(kind, spec);
    return spec;
  }
}

export function buildProps(data, library, theme) {
  const group = new THREE.Group();
  group.name = 'props';
  const land = theme[T.LANDFORM];
  PROP_UNIFORMS.uLeaf.value.set(...LEAF[land]);
  const P = data.props;
  const count = P.length / PROP_STRIDE;
  const lamps = [];
  const floods = [];
  const poles = [];
  for (let i = 0; i < count; i++) {
    const o = i * PROP_STRIDE;
    if (P[o] === PROP.LAMP) lamps.push([P[o + 1], P[o + 3]]);
    if (P[o] === PROP.GANTRY) floods.push(...floodlights(P, o));
    if (P[o] === PROP.POLE) poles.push({ x: P[o + 1], y: P[o + 2], z: P[o + 3], yaw: P[o + 4], run: P[o + 5] });
  }
  // Street lamps and the straight's floodlights, in one number.
  const lampE = lampField(lamps);
  const floodE = lampField(floods);
  const lampAt = (x, z) => 0.5 + lampE(x, z) + 10 * Math.round(Math.min(floodE(x, z) * 5, 1.4) * 20);
  // Instances by model; some kinds come in several shapes, chosen by tint.
  const variants = { [PROP.HOUSE]: 3, [PROP.SHOP]: 4 };
  const buckets = new Map();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  for (let i = 0; i < count; i++) {
    const o = i * PROP_STRIDE;
    const kind = P[o];
    const nv = variants[kind] || 1;
    const v = nv > 1 ? Math.floor(((P[o + 6] * 7.31) % 1) * nv) : 0;
    const key = `${kind}:${v}`;
    if (!buckets.has(key)) buckets.set(key, { kind, v, items: [], first: o });
    // A few kinds use the scale slot for something else.
    const s = kind === PROP.GANTRY || kind === PROP.ARCH || kind === PROP.POLE ? 1 : P[o + 5];
    const matrix = new THREE.Matrix4().compose(new THREE.Vector3(P[o + 1], P[o + 2], P[o + 3]), q.setFromAxisAngle(up, -P[o + 4]), new THREE.Vector3(s, s, s));
    buckets.get(key).items.push({ matrix, prop: [P[o + 6], P[o + 7], s, lampAt(P[o + 1], P[o + 3])], hw: P[o + 5] });
  }

  const painted = withAtmosphere(new THREE.MeshStandardMaterial({ color: 0x2c2e32, roughness: 0.45, metalness: 0.7 }));
  const orange = withAtmosphere(new THREE.MeshStandardMaterial({ color: 0xff5a05, roughness: 0.6 }));
  const white = withAtmosphere(new THREE.MeshStandardMaterial({ color: 0xdedbd3, roughness: 0.7 }));
  const steel = withAtmosphere(new THREE.MeshStandardMaterial({ color: 0x9a9da3, roughness: 0.3, metalness: 1 }));
  const kit = library.kit;
  const low = library.quality < 2;
  // Draw distances: big things to the horizon, small ones while they matter.
  const kits = {
    [PROP.BOARD]: [built.board, 320],
    [PROP.CHEVRON]: [built.chevron, 380],
    [PROP.DISTANCE]: [built.brakeBoard, 300],
    [PROP.BILLBOARD]: [built.hoarding, 700],
    [PROP.HOUSE]: [(b) => built.house(land, b.v), 900],
    [PROP.SHOP]: [(b) => built.shop(b.v), 900],
    [PROP.POLE]: [built.pole, 420],
    [PROP.CROWD]: [built.people, 240],
    [PROP.TYRES]: [built.tyreStacks, 200],
    [PROP.MARKER]: [built.marker, 170],
    [PROP.FENCE]: [built.catchFence, 260],
    [PROP.RAIL]: [built.railFence, 170],
    [PROP.LANDMARK]: [() => built.landmark(land), 5000],
    [PROP.BOAT]: [built.boat, 2500],
    [PROP.GRANDSTAND]: [built.grandstand, 1200],
  };
  const fields = [];
  const add = (spec) => {
    const f = new Field(spec);
    fields.push(f);
    group.add(f.group);
  };
  for (const b of buckets.values()) {
    const { kind, items } = b;
    const name = `props-${kind}`;
    if (kinds.TREES.has(kind)) {
      add({ ...library.tree(kind), geometry: library.tree(kind).geometry.clone(), items, name });
    } else if (kind === PROP.ROCK) {
      const big = items.filter((it) => it.prop[2] > 1.4);
      const small = items.filter((it) => it.prop[2] <= 1.4);
      if (big.length) add({ geometry: build(rockGeometry(low ? 2 : 3)), materials: [rockMaterial()], items: big, near: 420, name });
      if (small.length) add({ geometry: build(rockGeometry(2)), materials: [rockMaterial()], items: small, near: 160, name });
    } else if (kind === PROP.AGAVE) {
      add({ geometry: build(flora.agave()), materials: [agaveMaterial()], items, near: 75, name });
    } else if (kind === PROP.LAMP) {
      add({ geometry: build(lampParts()), materials: [painted, lampGlowMaterial()], items, near: 900, name });
    } else if (kind === PROP.MARSHAL) {
      add({ geometry: build(marshalParts()), materials: [white, orange, steel, flagMaterial()], depth: library.wind, items, near: 500, name });
    } else if (kind === PROP.GANTRY) {
      add({
        geometry: build(gantryParts(items[0].hw)),
        materials: [painted, checkerMaterial(), withAtmosphere(new THREE.MeshStandardMaterial({ color: 0x080808, roughness: 0.4 })), startLightMaterial()],
        items,
        near: 900,
        behind: 60,
        name,
      });
    } else if (kind === PROP.ARCH) {
      // Built to the road's width where each one stands.
      for (const it of items) add({ geometry: built.arch(it.hw), materials: kit, items: [it], near: 900, behind: 60, name });
    } else if (kits[kind]) {
      const [make, near] = kits[kind];
      const small = near < 330;
      add({ geometry: make(b), materials: kit, items, near: low && small ? near * 0.6 : near, behind: small ? 18 : 45, cast: kind !== PROP.MARKER && kind !== PROP.BOAT, name });
    }
  }
  if (poles.length > 1) group.add(wires(poles));
  const grass = new Grass(data.tufts, theme);
  group.add(grass.group);
  const dir = new THREE.Vector3();
  return {
    group,
    fields,
    grass,
    update(camera) {
      camera.getWorldDirection(dir);
      dir.y = 0;
      dir.normalize();
      for (const f of fields) f.update(camera.position, dir);
      grass.update(camera.position);
    },
    dispose() {
      group.traverse((o) => o.geometry && o.geometry.dispose());
    },
  };
}

const kinds = { TREES: new Set([PROP.PINE, PROP.BROADLEAF, PROP.PALM, PROP.CACTUS, PROP.CYPRESS, PROP.STONE_PINE, PROP.BUSH]) };
