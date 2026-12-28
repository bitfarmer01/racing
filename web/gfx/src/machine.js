// The superbike's and helmet's geometry (tools/build_bike.py) and the one
// material that draws them: every vertex carries its colour, roughness,
// metalness, baked occlusion and a surface code, so a whole bike is a
// handful of draws. The codes pick out what needs more than that: paint
// with its livery, woven carbon, tyre tread, drilled discs, lamps.

import * as THREE from 'three';
import { withAtmosphere } from './atmosphere.js';
import { patch } from './materials.js';
import { WORLD_UNIFORMS } from './world.js';

let GROUPS = null;

// Fetches the meshes; call once before the first bike.
export async function loadMachine(base) {
  const r = await fetch(new URL('bike.bin', base));
  if (!r.ok) throw new Error(`bike.bin: ${r.status}`);
  const bin = await r.arrayBuffer();
  const n = new DataView(bin).getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(bin, 4, n)));
  const at = 4 + n;
  GROUPS = {};
  for (const [name, levels] of Object.entries(head.groups)) {
    GROUPS[name] = levels.map((l) => {
      const g = new THREE.BufferGeometry();
      const q = new Int16Array(bin, at + l.pos, l.verts * 3);
      const pos = new Float32Array(q.length);
      for (let i = 0; i < pos.length; i++) pos[i] = q[i] / 16000;
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(new Int8Array(bin, at + l.nrm, l.verts * 3), 3, true));
      g.setAttribute('aCol', new THREE.BufferAttribute(new Uint8Array(bin, at + l.col, l.verts * 4), 4, true));
      g.setAttribute('aPrm', new THREE.BufferAttribute(new Uint8Array(bin, at + l.prm, l.verts * 4), 4, true));
      g.setIndex(new THREE.BufferAttribute(new Uint16Array(bin, at + l.idx, l.tris * 3), 1));
      g.computeBoundingSphere();
      return g;
    });
  }
}

export const machineGeometry = (group, level) => GROUPS[group][level];

const VERTEX = /* glsl */ `
attribute vec4 aCol, aPrm;
varying vec4 vCol;
varying vec4 vPrm;
varying vec3 vObj;
varying vec3 vObjN;`;

const COMMON = /* glsl */ `
varying vec4 vCol;
varying vec4 vPrm;
varying vec3 vObj;
varying vec3 vObjN;
uniform vec3 uPaint, uAccent;
uniform float uBrake, uNumber, uWet, uNight, uSpin;
float bkRough, bkMetal, bkCoat, bkAo;
vec3 bkGlow;
float bkBump;

float seg7(vec2 p, int d) {
  // One race digit, slanted, in a 1 x 1.7 cell.
  p.x -= (p.y - 0.85) * 0.18;
  float w = 0.13;
  bvec4 a = bvec4(d != 1 && d != 4, d != 5 && d != 6, d != 2, d != 1 && d != 4 && d != 7);
  bvec3 b = bvec3(d == 0 || d == 2 || d == 6 || d == 8, d != 1 && d != 2 && d != 3 && d != 7, d != 0 && d != 1 && d != 7);
  float on = 0.0;
  float inx = step(0.12, p.x) * step(p.x, 0.88);
  float lo = step(0.0, p.y) * step(p.y, 0.98), hi = step(0.72, p.y) * step(p.y, 1.7);
  float R = step(0.88 - 2.0 * w, p.x) * step(p.x, 0.88), L = step(0.12, p.x) * step(p.x, 0.12 + 2.0 * w);
  if (a.x) on = max(on, inx * step(1.7 - 2.0 * w, p.y) * step(p.y, 1.7));
  if (a.y) on = max(on, R * hi);
  if (a.z) on = max(on, R * lo);
  if (a.w) on = max(on, inx * step(0.0, p.y) * step(p.y, 2.0 * w));
  if (b.x) on = max(on, L * lo);
  if (b.y) on = max(on, L * hi);
  if (b.z) on = max(on, inx * step(abs(p.y - 0.85), w));
  return on;
}
float raceNumber(vec2 p) {
  int n = int(uNumber + 0.5);
  if (n < 10) return seg7(p + vec2(0.5, 0.85), n);
  return max(seg7(p + vec2(1.02, 0.85), n / 10), seg7(p + vec2(-0.02, 0.85), n % 10));
}
float edge(float d) {
  float w = max(fwidth(d), 1e-5);
  return clamp(0.5 - d / w, 0.0, 1.0);
}
float hash1(vec2 p) { return fract(sin(dot(p, vec2(41.3, 289.1))) * 43758.5453); }

// Paint scheme in bike space: base colour, a second colour that sweeps back
// from the nose along the flank and up over the tail, a black lower edge,
// white keylines and number boards.
vec3 livery(vec3 q, vec3 n) {
  vec3 dark = vec3(0.012, 0.012, 0.015);
  vec3 c = uPaint;
  float z = q.z, y = q.y, ax = abs(q.x);
  if (z < 0.2 && y < 0.93 && !(z > -0.48 && y > 0.86)) {
    // Fairing and nose: a blade of the second colour, widest at the gill.
    float s = y - (0.66 - 0.3 * (z + 0.3) + 0.9 * max(-0.55 - z, 0.0) * 0.55);
    float w = 0.012 + 0.09 * smoothstep(-0.95, -0.35, z) * (1.0 - 0.5 * smoothstep(-0.25, 0.1, z));
    float blade = abs(s) - w;
    c = mix(c, uAccent, edge(blade));
    c = mix(c, dark, edge(abs(blade - 0.009) - 0.0045));
    float low = y - (0.37 - 0.42 * (z + 0.2));
    c = mix(c, dark, edge(low));
    c = mix(c, uAccent, edge(abs(low - 0.014) - 0.005));
    // A second flash cut across the belly.
    float cutl = abs((z + 0.02) * 0.8 + (y - 0.25) * 0.6) - 0.022;
    c = mix(c, uPaint, edge(max(cutl, low)));
  }
  if (z < -0.7 && y > 0.8) c = mix(c, dark, edge(ax - 0.028 - 0.25 * (z + 0.93)) * step(0.35, n.y));
  if (z > -0.5 && y > 0.86 && z < 0.06) {
    // Tank: a dark spine and a wedge on each flank.
    c = mix(c, dark, edge(ax - (0.05 + 0.05 * (z + 0.3))) * step(0.6, n.y));
    float wd = max(0.9 + 0.35 * (z + 0.45) - y, y - 0.985 - 0.16 * (z + 0.3));
    c = mix(c, uAccent, edge(max(wd, 0.35 - abs(n.x))));
  }
  if (z > 0.25 && y > 0.82) {
    // Tail: second colour underneath, keyline, number panel on top.
    float t = y - (0.945 + 0.17 * (z - 0.35));
    c = mix(c, uAccent, edge(t));
    c = mix(c, dark, edge(abs(t - 0.004) - 0.004));
  }
  if (z < -0.5 && y < 0.7 && ax < 0.1 && y > 0.4) {
    // Front mudguard.
    c = mix(c, uAccent, edge(0.045 - ax));
    c = mix(c, dark, edge(abs(ax - 0.045) - 0.003));
  }
  // Boards: on the belly each side, and across the tail.
  if (ax > 0.1 && z > -0.42 && z < -0.02 && y < 0.62) {
    vec2 p = vec2((z + 0.33) * sign(q.x) * -1.0, y - 0.6) / 0.05;
    c = mix(c, vec3(0.9), raceNumber(p * vec2(1.0, 1.0)) * 0.0);
  }
  if (z > 0.4 && n.y > 0.55) {
    vec2 p = vec2(q.x, 0.56 - z) / 0.052;
    float plate = max(abs(q.x) - 0.062, abs(z - 0.56) - 0.066);
    c = mix(c, vec3(0.82), edge(plate));
    c = mix(c, dark, raceNumber(p * 1.0) * edge(plate));
  }
  return c;
}

vec3 helmetArt(vec3 q) {
  vec3 dark = vec3(0.014, 0.014, 0.017);
  vec3 n = normalize(q * vec3(1.15, 1.0, 0.9));
  float az = atan(abs(n.x), -n.z);
  vec3 c = vec3(0.86);
  // Two blades that rise from the chin and wrap round to the back.
  float s = n.y - (-0.75 + 0.62 * az);
  c = mix(c, uPaint, edge(max(s - 0.0, -0.62 - s)));
  c = mix(c, dark, edge(abs(s - 0.03) - 0.022));
  c = mix(c, dark, edge(abs(s + 0.68) - 0.035));
  c = mix(c, uAccent, edge(abs(s + 0.98) - 0.16));
  float crown = abs(q.x) - 0.021 - 0.05 * (q.z + 0.1);
  c = mix(c, dark, edge(crown) * step(0.06, q.y));
  c = mix(c, uPaint, edge(crown + 0.008) * step(0.06, q.y));
  return c;
}

vec2 polar(vec3 q, out float r) {
  // About whichever axle is nearer.
  float cz = q.z < 0.0 ? -0.72 : 0.7;
  vec2 d = vec2(q.y - 0.325, q.z - cz);
  r = length(d);
  return vec2(atan(d.y, d.x), r);
}

// Height of the tread pattern: long swept grooves over the shoulders, a bare
// centre line, wear bars.
float tread(vec3 q, out float groove) {
  float r;
  float a = polar(q, r).x;
  float w = q.z < 0.0 ? 0.061 : 0.096;
  float u = q.x / w;
  float au = abs(u);
  float n = q.z < 0.0 ? 15.0 : 13.0;
  float s = sign(u);
  float t = a / 6.2831853 * n + (s > 0.0 ? 0.5 : 0.0);
  float curve = 0.9 * pow(au, 1.4);
  float f = fract(t - curve) - 0.5;
  float pitch = 6.2831853 * r / n;
  float g = abs(f) * pitch * 0.7 - 0.0034 * smoothstep(0.1, 0.3, au) * (1.0 - smoothstep(0.78, 0.9, au));
  float f2 = fract(t - curve * 0.6 + 0.42) - 0.5;
  float g2 = abs(f2) * pitch * 0.8 - 0.0026 * smoothstep(0.42, 0.5, au) * (1.0 - smoothstep(0.7, 0.8, au));
  groove = min(g, g2);
  return groove;
}

vec3 bumpNormal(vec3 n, float h) {
  vec3 dx = dFdx(-vViewPosition), dy = dFdy(-vViewPosition);
  vec3 r1 = cross(dy, n), r2 = cross(n, dx);
  float det = dot(dx, r1);
  vec3 g = sign(det) * (dFdx(h) * r1 + dFdy(h) * r2);
  return normalize(abs(det) * n - g);
}
`;

const SURFACE = /* glsl */ `
{
  int kind = int(vPrm.w * 255.0 + 0.5);
  vec3 c = vCol.rgb * vCol.rgb;
  bkRough = vPrm.x; bkMetal = vPrm.y; bkCoat = vCol.a; bkAo = vPrm.z;
  bkGlow = vec3(0.0); bkBump = 0.0;
  vec3 q = vObj;
  vec3 on = normalize(vObjN);
  float px = length(fwidth(q));
  if (kind == 1) {
    c = livery(q, on);
    // Metal flake under the lacquer.
    vec2 fl = floor((abs(on.y) > 0.6 ? q.xz : q.zy) * 900.0);
    bkRough += (hash1(fl) - 0.5) * 0.12 * (1.0 - smoothstep(0.0006, 0.0025, px));
  } else if (kind == 2) {
    // Twill weave, projected along the dominant axis.
    vec3 an = abs(on);
    vec2 p = (an.x > an.y && an.x > an.z ? q.zy : an.y > an.z ? q.xz : q.xy) * 210.0;
    vec2 id = floor(p);
    float over = step(1.5, mod(id.x + id.y, 4.0));
    vec2 f = fract(p) - 0.5;
    float k = over > 0.5 ? f.x : f.y;
    float fade = 1.0 - smoothstep(0.0012, 0.005, px);
    c *= mix(1.0, (over > 0.5 ? 1.9 : 0.55) * (1.0 - 1.4 * k * k), fade);
    bkRough = mix(0.42, 0.36, over);
  } else if (kind == 3) {
    bkGlow = vec3(1.0, 0.96, 0.9) * (q.y > 0.0 ? mix(9.0, 26.0, uNight) : 0.0);
  } else if (kind == 4) {
    bkGlow = vec3(1.0, 0.02, 0.012) * (0.9 + 1.6 * uNight + uBrake * 14.0);
  } else if (kind == 5) {
    float g;
    tread(q, g);
    float r; polar(q, r);
    float inG = edge(g) ;
    float side = 1.0 - smoothstep(0.262, 0.275, r);
    c *= mix(1.0, 0.35, inG);
    // Scrubbed crown a little lighter and duller, raised lettering ring.
    float au = abs(q.x) / (q.z < 0.0 ? 0.061 : 0.096);
    c *= 1.0 + 0.5 * (1.0 - smoothstep(0.1, 0.75, au)) * (1.0 - inG);
    bkBump = -0.0016 * smoothstep(0.0012, -0.0012, g) * (1.0 - side) * (1.0 - smoothstep(0.002, 0.006, px));
    bkRough = mix(0.78, 0.62, side);
    bkAo *= mix(1.0, 0.6, inG);
    float ring = edge(abs(r - 0.2475) - 0.0011);
    c = mix(c, c * 2.0, ring);
  } else if (kind == 6) {
    float r; float a = polar(q, r).x;
    bool front = q.z < 0.0;
    float ri = front ? 0.12 : 0.075, ro = front ? 0.162 : 0.112;
    float t = (r - ri) / (ro - ri);
    float rows = 3.0;
    float row = floor(clamp(t, 0.0, 0.999) * rows);
    float n = 24.0;
    float fa = fract(a / 6.2831853 * n + row * 0.37) - 0.5;
    vec2 h = vec2(fa * 6.2831853 / n * r, (fract(t * rows) - 0.5) * (ro - ri) / rows);
    float hole = edge(length(h) - 0.0036);
    float fade = 1.0 - smoothstep(0.002, 0.006, px);
    c *= mix(1.0, mix(0.08, 1.0, 1.0 - hole), fade) * mix(0.85, 1.0, fade);
    bkMetal *= 1.0 - hole * fade;
    bkRough = 0.28 + 0.1 * hash1(vec2(floor(r * 2600.0), 1.0));
  } else if (kind == 7) {
    bkBump = 0.0005 * hash1(floor(q.xz * 700.0)) * (1.0 - smoothstep(0.0008, 0.002, px));
  } else if (kind == 8) {
    vec2 p = vec2(q.x / 0.064, (q.z + 0.578) / 0.028);
    float bar = edge(max(abs(p.y + 0.62) - 0.12, abs(p.x) - 0.86)) * step(p.x, 0.4);
    float dg = edge(max(abs(p.x + 0.05) - 0.2, abs(p.y - 0.12) - 0.36)) * step(0.4, fract(p.x * 6.0));
    float info = edge(max(abs(abs(p.x) - 0.65) - 0.16, abs(p.y - 0.2) - 0.3)) * step(0.5, fract(p.y * 3.5));
    bkGlow = vec3(0.35, 0.9, 1.0) * (bar * vec3(0.4, 1.0, 0.5) + dg + info * 0.35) * 1.3;
  } else if (kind == 9) {
    // Heat tint: straw, then violet and blue near the ports, grey at the can.
    float t = clamp((q.z + 0.45) / 0.75, 0.0, 1.0);
    vec3 straw = vec3(0.62, 0.36, 0.13), violet = vec3(0.24, 0.13, 0.36), blue = vec3(0.12, 0.2, 0.44);
    vec3 h = t < 0.25 ? mix(straw, violet, t / 0.25) : t < 0.5 ? mix(violet, blue, (t - 0.25) / 0.25) : mix(blue, c, clamp((t - 0.5) / 0.22, 0.0, 1.0));
    c = h;
    float weld = min(abs(q.z - 0.215), abs(q.z - 0.47));
    c = mix(c, vec3(0.3, 0.2, 0.42), 0.6 * smoothstep(0.03, 0.0, weld));
    bkBump = 0.0009 * smoothstep(0.0035, 0.0, weld) * (0.6 + 0.4 * sin(atan(q.y - 0.36, q.x - 0.18) * 90.0));
    bkRough = 0.26 + 0.12 * hash1(vec2(floor(q.y * 1500.0), 2.0));
  } else if (kind == 10) {
    float f = fract(q.y * 260.0);
    float tubes = step(0.8, fract(q.y * 52.0));
    float fade = 1.0 - smoothstep(0.001, 0.004, px);
    c *= mix(0.7, mix(0.35 + 0.9 * f, 2.2, tubes), fade);
  } else if (kind == 11) {
    float s = q.z * 1.0 + q.y * 0.4;
    float l = abs(fract(s * 63.0) - 0.5);
    float fade = 1.0 - smoothstep(0.003, 0.012, px);
    c *= mix(0.7, 0.3 + 1.4 * smoothstep(0.1, 0.32, l), fade);
  } else if (kind == 13) {
    c = helmetArt(q);
  }
  // Rain beads the paint and darkens rubber and cloth.
  bkRough = mix(bkRough, kind == 5 ? 0.35 : min(bkRough, 0.16), uWet * 0.75);
  diffuseColor.rgb = c;
}`;

// The solid parts. `u` holds the bike's own uniforms.
export function machineMaterial(u) {
  const m = withAtmosphere(new THREE.MeshPhysicalMaterial({ roughness: 0.4, metalness: 1, clearcoat: 1, clearcoatRoughness: 0.035 }));
  m.defines.LAMP_LIT = '';
  return patch(
    m,
    (shader) => {
      Object.assign(shader.uniforms, { uPaint: u.uPaint, uAccent: u.uAccent, uBrake: u.uBrake, uNumber: u.uNumber, uWet: WORLD_UNIFORMS.uWet, uNight: WORLD_UNIFORMS.uNight });
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${VERTEX}`)
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvCol = aCol; vPrm = aPrm; vObj = position; vObjN = normal;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <clipping_planes_pars_fragment>', `#include <clipping_planes_pars_fragment>\n${COMMON}`)
        .replace('#include <map_fragment>', SURFACE)
        .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = clamp(bkRough, 0.04, 1.0);')
        .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = bkMetal;')
        .replace('#include <normal_fragment_maps>', 'normal = bumpNormal(normal, bkBump);')
        .replace('#include <emissivemap_fragment>', 'totalEmissiveRadiance += bkGlow;')
        .replace('#include <lights_physical_fragment>', '#include <lights_physical_fragment>\nmaterial.clearcoat *= bkCoat;')
        .replace(
          '#include <aomap_fragment>',
          `{
  reflectedLight.indirectDiffuse *= bkAo;
  float nv = saturate(dot(geometryNormal, geometryViewDir));
  float so = saturate(pow(nv + bkAo, exp2(-16.0 * material.roughness - 1.0)) - 1.0 + bkAo);
  reflectedLight.indirectSpecular *= so;
  #ifdef USE_CLEARCOAT
    clearcoatSpecularIndirect *= mix(1.0, bkAo, 0.8);
  #endif
}`,
        );
    },
    'machine',
  );
}

// The screen: thin smoked perspex.
export function screenMaterial() {
  return withAtmosphere(
    new THREE.MeshPhysicalMaterial({ color: 0x0c0f13, roughness: 0.02, metalness: 0, transparent: true, opacity: 0.42, clearcoat: 1, clearcoatRoughness: 0, depthWrite: false }),
  );
}
