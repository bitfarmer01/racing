// Bakes tileable PBR surface textures on the GPU at load time.
//
// Every surface in the game (asphalt, grass, rock, sand, snow, gravel,
// bark, leaves, leather, tyre rubber...) is generated here from noise, so
// the game ships no texture files and carries no third-party licences.
// Each layer is a height field plus an albedo/roughness rule; the baker
// derives normals from the height by finite differences.
//
// Packing: "colour" textures hold albedo in sqrt space (decode with c*c)
// and roughness in alpha; "normal" textures hold the tangent-space normal
// in rg, ambient occlusion in b and height in a.

import * as THREE from 'three';
import { NOISE } from './glsl.js';

const VERT = /* glsl */ `
out vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

// Shared wrapper: a layer supplies `float H(vec2 uv)` and
// `vec4 C(vec2 uv, float h)` (linear albedo rgb, roughness).
function fragment(body) {
  return /* glsl */ `
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform float uMode;      // 0 colour, 1 normal
uniform float uStrength;  // normal strength
uniform vec2 uTexel;
${NOISE}
${body}
void main() {
  vec2 uv = vUv;
  float h = H(uv);
  if (uMode < 0.5) {
    vec4 c = C(uv, h);
    outColor = vec4(sqrt(clamp(c.rgb, 0.0, 1.0)), clamp(c.a, 0.02, 1.0));
  } else {
    vec2 e = uTexel;
    float hx = H(uv + vec2(e.x, 0.0)) - H(uv - vec2(e.x, 0.0));
    float hy = H(uv + vec2(0.0, e.y)) - H(uv - vec2(0.0, e.y));
    vec3 n = normalize(vec3(-hx * uStrength, -hy * uStrength, 1.0));
    // Cavity AO from the local height relative to a blurred neighbourhood.
    float blur = 0.0;
    for (int i = 0; i < 8; i++) {
      float a = float(i) * 0.785398;
      blur += H(uv + vec2(cos(a), sin(a)) * e * 6.0);
    }
    blur /= 8.0;
    float ao = clamp(1.0 - max(blur - h, 0.0) * 5.0, 0.0, 1.0);
    outColor = vec4(n.xy * 0.5 + 0.5, ao, h);
  }
}`;
}

// ---------------------------------------------------------------- layers --

export const LAYERS = {
  grass: {
    strength: 2.2,
    body: /* glsl */ `
float blades(vec2 uv, float per, float seed) {
  // Short strokes on a jittered grid, each leaning its own way.
  vec2 p = uv * per;
  vec2 i = floor(p);
  float h = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 c = i + vec2(float(x), float(y));
    vec2 cc = mod(c, vec2(per));
    vec3 r = hash32(cc + seed);
    vec2 o = c + r.xy;
    float ang = r.z * 6.2831;
    vec2 dir = vec2(cos(ang), sin(ang));
    vec2 d = p - o;
    float along = dot(d, dir);
    float across = dot(d, vec2(-dir.y, dir.x));
    float len = 0.9 + r.x * 0.9;
    float t = clamp(along / len, 0.0, 1.0);
    float w = 0.09 * (1.0 - t);
    float b = (1.0 - smoothstep(w * 0.3, w, abs(across))) * step(0.0, along) * step(along, len);
    h = max(h, b * (0.4 + 0.6 * t) * (0.5 + 0.5 * r.y));
  }
  return h;
}
float H(vec2 uv) {
  float b = max(blades(uv, 64.0, 0.0), blades(uv + 0.31, 97.0, 7.0) * 0.85);
  b = max(b, blades(uv + 0.67, 141.0, 3.0) * 0.7);
  float clump = pfbm(uv * 6.0, vec2(6.0), 4) * 0.5 + 0.5;
  return clamp(b * (0.55 + 0.6 * clump) + clump * 0.12, 0.0, 1.0);
}
vec4 C(vec2 uv, float h) {
  float v = pfbm(uv * 4.0 + 3.0, vec2(4.0), 4) * 0.5 + 0.5;
  float w = pfbm(uv * 23.0, vec2(23.0), 3) * 0.5 + 0.5;
  vec3 soil = vec3(0.085, 0.065, 0.04);
  vec3 deep = vec3(0.07, 0.11, 0.03);
  vec3 lush = vec3(0.17, 0.27, 0.06);
  vec3 tip = vec3(0.36, 0.38, 0.12);
  vec3 c = mix(deep, lush, smoothstep(0.1, 0.75, h));
  c = mix(c, tip, smoothstep(0.7, 1.0, h) * (0.4 + 0.6 * w));
  c = mix(soil, c, smoothstep(0.03, 0.2, h));
  c *= 0.85 + 0.3 * v;
  return vec4(c, mix(0.95, 0.78, h));
}`,
  },
  dry: {
    strength: 2.0,
    body: /* glsl */ `
float straw(vec2 uv, float per, float seed) {
  vec2 p = uv * per;
  vec2 i = floor(p);
  float h = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 c = i + vec2(float(x), float(y));
    vec3 r = hash32(mod(c, vec2(per)) + seed);
    vec2 o = c + r.xy;
    float ang = r.z * 6.2831;
    vec2 dir = vec2(cos(ang), sin(ang));
    vec2 d = p - o;
    float along = dot(d, dir);
    float across = dot(d, vec2(-dir.y, dir.x));
    float len = 1.2 + r.x;
    float b = (1.0 - smoothstep(0.02, 0.06, abs(across))) * step(-len, along) * step(along, len);
    h = max(h, b * (0.5 + 0.5 * r.y));
  }
  return h;
}
float H(vec2 uv) {
  float s = max(straw(uv, 48.0, 1.0), straw(uv + 0.5, 83.0, 9.0) * 0.8);
  float lumps = pfbm(uv * 8.0, vec2(8.0), 5) * 0.5 + 0.5;
  vec3 v = pvoronoi(uv * 40.0, vec2(40.0), 1.0);
  float pebble = (1.0 - smoothstep(0.0, 0.3, v.x)) * step(0.82, v.z) * 0.6;
  return clamp(s * smoothstep(0.35, 0.6, lumps) + lumps * 0.3 + pebble, 0.0, 1.0);
}
vec4 C(vec2 uv, float h) {
  float v = pfbm(uv * 5.0 + 1.0, vec2(5.0), 4) * 0.5 + 0.5;
  vec3 soil = vec3(0.16, 0.11, 0.07);
  vec3 straw = vec3(0.48, 0.38, 0.19);
  vec3 pale = vec3(0.62, 0.55, 0.36);
  vec3 c = mix(soil, straw, smoothstep(0.3, 0.6, h));
  c = mix(c, pale, smoothstep(0.75, 1.0, h) * v);
  c *= 0.8 + 0.4 * v;
  return vec4(c, 0.9);
}`,
  },
  rock: {
    strength: 3.0,
    body: /* glsl */ `
float H(vec2 uv) {
  // Strata running across, broken by cracks and weathered by ridged noise.
  vec2 w = uv + vec2(pfbm(uv * 3.0, vec2(3.0), 3), pfbm(uv * 3.0 + 7.0, vec2(3.0), 3)) * 0.06;
  float strata = sin(w.y * 6.2831 * 9.0 + pfbm(w * 2.0, vec2(2.0), 3) * 3.0) * 0.5 + 0.5;
  strata = smoothstep(0.1, 0.9, strata);
  float ridges = pridged(w * 5.0, vec2(5.0), 6);
  vec3 v = pvoronoi(w * 7.0, vec2(7.0), 0.9);
  float crack = smoothstep(0.0, 0.05, v.y - v.x);
  float chips = pfbm(w * 40.0, vec2(40.0), 3) * 0.5 + 0.5;
  return clamp(ridges * 0.55 + strata * 0.25 + chips * 0.15 + v.z * 0.08, 0.0, 1.0) * mix(0.55, 1.0, crack);
}
vec4 C(vec2 uv, float h) {
  float v = pfbm(uv * 6.0 + 2.0, vec2(6.0), 5) * 0.5 + 0.5;
  float lichen = smoothstep(0.62, 0.7, pfbm(uv * 11.0 + 5.0, vec2(11.0), 4) * 0.5 + 0.5);
  vec3 a = vec3(0.30, 0.29, 0.27);
  vec3 b = vec3(0.50, 0.48, 0.44);
  vec3 c = mix(a, b, smoothstep(0.2, 0.8, h)) * (0.75 + 0.5 * v);
  c = mix(c, vec3(0.42, 0.44, 0.30), lichen * 0.5);
  c *= mix(0.55, 1.0, smoothstep(0.05, 0.35, h));
  return vec4(c, mix(0.92, 0.7, h));
}`,
  },
  sand: {
    strength: 1.6,
    body: /* glsl */ `
float H(vec2 uv) {
  vec2 w = uv + vec2(pfbm(uv * 2.0, vec2(2.0), 3), pfbm(uv * 2.0 + 4.0, vec2(2.0), 3)) * 0.08;
  float rip = sin((w.x * 0.8 + w.y * 0.6) * 6.2831 * 14.0 + pfbm(w * 4.0, vec2(4.0), 3) * 4.0);
  rip = rip * 0.5 + 0.5;
  rip = pow(rip, 1.6);
  float grain = hash12(floor(uv * 1024.0)) * 0.12;
  vec3 v = pvoronoi(uv * 60.0, vec2(60.0), 1.0);
  float pebble = (1.0 - smoothstep(0.0, 0.25, v.x)) * step(0.93, v.z);
  return clamp(rip * 0.55 + grain + pebble * 0.5 + (pfbm(uv * 8.0, vec2(8.0), 4) * 0.5 + 0.5) * 0.25, 0.0, 1.0);
}
vec4 C(vec2 uv, float h) {
  float v = pfbm(uv * 5.0 + 9.0, vec2(5.0), 4) * 0.5 + 0.5;
  float speck = step(0.985, hash12(floor(uv * 1024.0) + 3.0));
  vec3 c = mix(vec3(0.62, 0.52, 0.38), vec3(0.78, 0.68, 0.52), h) * (0.85 + 0.3 * v);
  c = mix(c, vec3(0.15, 0.13, 0.12), speck * 0.7);
  return vec4(c, 0.93);
}`,
  },
  snow: {
    strength: 1.4,
    body: /* glsl */ `
float H(vec2 uv) {
  float drifts = pfbm(uv * 3.0, vec2(3.0), 5) * 0.5 + 0.5;
  float crust = pfbm(uv * 24.0, vec2(24.0), 3) * 0.5 + 0.5;
  return clamp(drifts * 0.8 + crust * 0.2, 0.0, 1.0);
}
vec4 C(vec2 uv, float h) {
  float sparkle = step(0.992, hash12(floor(uv * 1024.0)));
  vec3 c = mix(vec3(0.58, 0.64, 0.74), vec3(0.82, 0.85, 0.9), smoothstep(0.2, 0.8, h));
  return vec4(c, mix(0.55, 0.12, sparkle));
}`,
  },
  gravel: {
    strength: 3.2,
    body: /* glsl */ `
float stones(vec2 uv, float per, float seed) {
  vec3 v = pvoronoi(uv * per + seed, vec2(per), 1.0);
  float edge = v.y - v.x;
  return smoothstep(0.0, 0.28, edge) * (0.6 + 0.4 * v.z);
}
float H(vec2 uv) {
  float a = stones(uv, 36.0, 0.0);
  float b = stones(uv + 0.37, 61.0, 0.0) * 0.8;
  return clamp(max(a, b), 0.0, 1.0);
}
vec4 C(vec2 uv, float h) {
  vec3 v = pvoronoi(uv * 36.0, vec2(36.0), 1.0);
  vec3 v2 = pvoronoi((uv + 0.37) * 61.0, vec2(61.0), 1.0);
  float id = mix(v.z, v2.z, step(0.5, hash12(floor(uv * 61.0))));
  vec3 c = mix(vec3(0.34, 0.31, 0.27), vec3(0.62, 0.58, 0.52), id);
  c = mix(c, vec3(0.5, 0.38, 0.28), step(0.8, fract(id * 7.3)) * 0.6);
  c *= mix(0.35, 1.0, smoothstep(0.0, 0.3, h));
  return vec4(c, mix(0.95, 0.7, h));
}`,
  },
  asphalt: {
    strength: 2.6,
    body: /* glsl */ `
// Hot-rolled asphalt: angular aggregate pressed into dark bitumen, worn
// flat on top, with pits and a fine network of hairline cracks.
float aggregate(vec2 uv, float per, float seed, out float id) {
  vec3 v = pvoronoi(uv * per + seed, vec2(per), 1.0);
  id = v.z;
  float edge = v.y - v.x;
  float stone = smoothstep(0.03, 0.2, edge);
  return stone * (0.55 + 0.45 * v.z);
}
float H(vec2 uv) {
  float id1, id2, id3;
  float a = aggregate(uv, 90.0, 0.0, id1);
  float b = aggregate(uv + 0.21, 150.0, 0.0, id2);
  float c = aggregate(uv + 0.53, 260.0, 0.0, id3);
  float stones = max(a, max(b * 0.8, c * 0.55));
  // Worn flat on top.
  stones = min(stones, 0.78) / 0.78;
  float pits = smoothstep(0.75, 0.9, pfbm(uv * 120.0, vec2(120.0), 2) * 0.5 + 0.5);
  vec3 v = pvoronoi(uv * 5.0, vec2(5.0), 1.0);
  float crack = 1.0 - smoothstep(0.0, 0.012, v.y - v.x);
  crack *= smoothstep(0.55, 0.75, pfbm(uv * 9.0, vec2(9.0), 3) * 0.5 + 0.5);
  return clamp(stones * 0.85 + 0.1 - pits * 0.35 - crack * 0.5, 0.0, 1.0);
}
vec4 C(vec2 uv, float h) {
  float id1, id2;
  float a = aggregate(uv, 90.0, 0.0, id1);
  float b = aggregate(uv + 0.21, 150.0, 0.0, id2);
  float id = a > b * 0.8 ? id1 : id2;
  float stone = max(a, b);
  vec3 binder = vec3(0.03, 0.03, 0.032);
  vec3 chip = mix(vec3(0.075, 0.075, 0.08), vec3(0.2, 0.195, 0.19), id);
  chip = mix(chip, vec3(0.2, 0.16, 0.13), step(0.92, fract(id * 13.1)) * 0.4);
  vec3 c = mix(binder, chip, smoothstep(0.15, 0.5, stone));
  float v = pfbm(uv * 3.0, vec2(3.0), 4) * 0.5 + 0.5;
  c *= 0.8 + 0.4 * v;
  // Polished tops of the stones are a touch shinier than the binder.
  float rough = mix(0.9, 0.62, smoothstep(0.4, 0.9, h));
  return vec4(c, rough);
}`,
  },
};

// Order of the layers in the terrain/road texture arrays.
export const GROUND_LAYERS = ['grass', 'dry', 'rock', 'sand', 'snow', 'gravel', 'asphalt'];

// Small single textures for props, bikes and riders.
export const SINGLES = {
  bark: {
    strength: 3.5,
    body: /* glsl */ `
float H(vec2 uv) {
  vec2 p = vec2(uv.x * 6.0, uv.y * 1.0);
  float fiss = pridged(vec2(uv.x * 8.0, uv.y * 2.0) + pfbm(uv * 3.0, vec2(3.0), 3) * 0.3, vec2(8.0, 2.0), 5);
  float plates = pvoronoi(vec2(uv.x * 10.0, uv.y * 3.0), vec2(10.0, 3.0), 0.8).x;
  return clamp(fiss * 0.7 + plates * 0.3, 0.0, 1.0);
}
vec4 C(vec2 uv, float h) {
  float v = pfbm(uv * 4.0, vec2(4.0), 4) * 0.5 + 0.5;
  vec3 c = mix(vec3(0.07, 0.05, 0.035), vec3(0.26, 0.2, 0.15), h) * (0.8 + 0.4 * v);
  return vec4(c, 0.92);
}`,
  },
  leather: {
    strength: 1.2,
    body: /* glsl */ `
float H(vec2 uv) {
  vec3 v = pvoronoi(uv * 48.0, vec2(48.0), 1.0);
  float grain = smoothstep(0.0, 0.18, v.y - v.x);
  return grain * 0.7 + (pfbm(uv * 12.0, vec2(12.0), 3) * 0.5 + 0.5) * 0.3;
}
vec4 C(vec2 uv, float h) { return vec4(vec3(0.8), mix(0.6, 0.42, h)); }`,
  },
  tyre: {
    strength: 6.0,
    body: /* glsl */ `
// u runs across the tread (0..1 wall to wall), v around the circumference.
float H(vec2 uv) {
  float u = uv.x;
  float v = uv.y * 24.0;
  // Swept sport grooves, mirrored either side of the crown.
  float side = sign(u - 0.5);
  float x = abs(u - 0.5);
  float groove = 0.0;
  float t = fract(v + x * 1.6 * side);
  groove = (1.0 - smoothstep(0.0, 0.03, abs(t - 0.5))) * step(0.16, x) * step(x, 0.42);
  float scuff = pfbm(uv * vec2(4.0, 64.0), vec2(4.0, 64.0), 3) * 0.04;
  return 0.8 - groove * 0.7 + scuff;
}
vec4 C(vec2 uv, float h) {
  // Scrubbed shoulders are greyer and rougher than the crown. Real rubber
  // is not black: dusty and scrubbed it sits around 5 to 9 percent, and any
  // darker the tyres sink into dark asphalt and shade and seem to vanish.
  float x = abs(uv.x - 0.5);
  vec3 c = mix(vec3(0.055), vec3(0.085), smoothstep(0.2, 0.45, x));
  return vec4(c, mix(0.62, 0.85, smoothstep(0.25, 0.45, x)));
}`,
  },
  concrete: {
    strength: 2.0,
    body: /* glsl */ `
float H(vec2 uv) {
  float n = pfbm(uv * 8.0, vec2(8.0), 5) * 0.5 + 0.5;
  vec3 v = pvoronoi(uv * 40.0, vec2(40.0), 1.0);
  float pores = 1.0 - smoothstep(0.0, 0.08, v.x) * 0.0 - (1.0 - smoothstep(0.02, 0.06, v.x)) * step(0.8, v.z) * 0.5;
  return clamp(n * 0.6 + pores * 0.4, 0.0, 1.0);
}
vec4 C(vec2 uv, float h) {
  float stain = pfbm(uv * 2.0 + 5.0, vec2(2.0), 4) * 0.5 + 0.5;
  vec3 c = vec3(0.42, 0.41, 0.39) * (0.75 + 0.35 * h) * mix(1.0, 0.7, smoothstep(0.55, 0.8, stain));
  return vec4(c, mix(0.95, 0.8, h));
}`,
  },
  carbon: {
    strength: 0.6,
    body: /* glsl */ `
float H(vec2 uv) {
  vec2 p = uv * 32.0;
  vec2 c = floor(p);
  vec2 f = fract(p);
  float checker = mod(c.x + c.y, 2.0);
  float weave = checker > 0.5 ? sin(f.x * 3.14159) : sin(f.y * 3.14159);
  return weave;
}
vec4 C(vec2 uv, float h) {
  vec2 c = floor(uv * 32.0);
  float checker = mod(c.x + c.y, 2.0);
  return vec4(vec3(0.02 + 0.025 * checker + 0.015 * h), 0.4);
}`,
  },
  brushed: {
    strength: 0.25,
    body: /* glsl */ `
float H(vec2 uv) {
  return pvnoise(vec2(uv.x * 4.0, uv.y * 512.0), vec2(4.0, 512.0)) * 0.6 + pvnoise(vec2(uv.x * 16.0, uv.y * 1024.0), vec2(16.0, 1024.0)) * 0.4;
}
vec4 C(vec2 uv, float h) { return vec4(vec3(0.9), mix(0.28, 0.42, h)); }`,
  },
  water: {
    strength: 1.2,
    body: /* glsl */ `
float H(vec2 uv) {
  float h = 0.0;
  float a = 0.5;
  vec2 p = uv;
  for (int i = 0; i < 6; i++) {
    float per = 4.0 * pow(2.0, float(i));
    vec2 q = p * per;
    // Sharp-crested gradient waves.
    float n = 1.0 - abs(pgnoise(q, vec2(per)));
    h += n * n * a;
    a *= 0.5;
  }
  return h;
}
vec4 C(vec2 uv, float h) { return vec4(vec3(0.5), 0.05); }`,
  },
};

// Alpha-tested foliage cards: rgb albedo (sqrt), a coverage.
export const CARDS = {
  pine: /* glsl */ `
vec4 card(vec2 uv) {
  // A drooping spray: a central twig with needles fanning off both sides.
  vec2 p = uv * 2.0 - 1.0;
  p.y += 0.15 * p.x * p.x;
  float stem = (1.0 - smoothstep(0.0, 0.025, abs(p.y))) * step(-0.95, p.x) * step(p.x, 0.9);
  float needles = 0.0;
  for (int i = 0; i < 40; i++) {
    float fi = float(i);
    float x = -0.9 + fi * 0.045;
    float len = 0.42 * (1.0 - abs(x) * 0.6) * (0.8 + 0.4 * hash12(vec2(fi, 1.0)));
    for (int s = 0; s < 2; s++) {
      float side = s == 0 ? 1.0 : -1.0;
      vec2 dir = normalize(vec2(0.55, side));
      vec2 d = p - vec2(x, 0.0);
      float along = dot(d, dir);
      float across = abs(dot(d, vec2(-dir.y, dir.x)));
      needles = max(needles, (1.0 - smoothstep(0.006, 0.016, across)) * step(0.0, along) * step(along, len));
    }
  }
  float a = max(stem, needles);
  float shade = 0.6 + 0.4 * hash12(floor(uv * 64.0));
  vec3 c = mix(vec3(0.03, 0.08, 0.03), vec3(0.09, 0.18, 0.07), shade);
  c = mix(c, vec3(0.12, 0.08, 0.04), stem);
  return vec4(c, a);
}`,
  broadleaf: /* glsl */ `
vec4 card(vec2 uv) {
  // A cluster of overlapping oval leaves on short stalks.
  vec2 p = uv * 2.0 - 1.0;
  float a = 0.0;
  vec3 col = vec3(0.0);
  for (int i = 0; i < 72; i++) {
    float fi = float(i);
    vec3 r = hash32(vec2(fi, 3.0));
    float ang = r.x * 6.2831;
    float dist = sqrt(r.y) * 0.74;
    vec2 c = vec2(cos(ang), sin(ang)) * dist;
    float rot = ang + (r.z - 0.5) * 1.2;
    vec2 d = p - c;
    d = mat2(cos(rot), -sin(rot), sin(rot), cos(rot)) * d;
    float len = 0.085 + r.z * 0.05;
    float e = (d.x / len) * (d.x / len) + (d.y / (len * 0.45)) * (d.y / (len * 0.45));
    float leaf = 1.0 - smoothstep(0.85, 1.0, e);
    float vein = 1.0 - smoothstep(0.0, 0.012, abs(d.y));
    if (leaf > 0.01) {
      // Leaves deeper in the cluster sit in shade and read darker.
      vec3 lc = mix(vec3(0.05, 0.12, 0.03), vec3(0.16, 0.26, 0.06), r.y);
      lc *= 0.7 + 0.3 * fi / 72.0;
      lc *= 0.75 + 0.35 * (d.x / len * 0.5 + 0.5);
      lc = mix(lc, lc * 1.4, vein * 0.5);
      col = mix(col, lc, leaf);
      a = max(a, leaf);
    }
  }
  return vec4(col, a);
}`,
  palm: /* glsl */ `
vec4 card(vec2 uv) {
  // A frond: central rib along u with long leaflets either side, drooping.
  float x = uv.x;
  float y = uv.y * 2.0 - 1.0;
  float rib = 1.0 - smoothstep(0.0, 0.03, abs(y));
  float taper = sin(x * 3.14159) * (1.0 - x * 0.35);
  float k = fract(x * 34.0);
  float leaflet = (1.0 - smoothstep(0.25, 0.45, abs(k - 0.5) * 2.0 - abs(y) * 0.6 + 0.1));
  leaflet *= step(abs(y), taper * 0.95);
  float a = max(rib * step(0.02, x), leaflet);
  float tone = 0.7 + 0.3 * hash12(vec2(floor(x * 34.0), step(0.0, y)));
  vec3 c = mix(vec3(0.07, 0.13, 0.03), vec3(0.2, 0.28, 0.07), tone * (0.6 + 0.4 * abs(y)));
  c = mix(c, vec3(0.3, 0.27, 0.12), rib);
  return vec4(c, a);
}`,
};

// ----------------------------------------------------------------- baker --

export class Baker {
  constructor(renderer) {
    this.renderer = renderer;
    this.scene = new THREE.Scene();
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    this.quad = new THREE.Mesh(g);
    this.quad.frustumCulled = false;
    this.scene.add(this.quad);
    this.aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  }

  _material(frag, uniforms) {
    return new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: 'precision highp float;\nin vec3 position;\n' + VERT,
      fragmentShader: frag,
      uniforms,
      depthTest: false,
      depthWrite: false,
    });
  }

  _draw(material, target, layer = 0) {
    const r = this.renderer;
    const prev = r.getRenderTarget();
    const prevAuto = r.autoClear;
    this.quad.material = material;
    r.setRenderTarget(target, layer);
    r.autoClear = false;
    r.render(this.scene, this.camera);
    r.setRenderTarget(prev);
    r.autoClear = prevAuto;
  }

  _finish(tex, mips = true) {
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = mips ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
    tex.generateMipmaps = mips;
    tex.anisotropy = this.aniso;
    tex.colorSpace = THREE.NoColorSpace;
  }

  // Two array textures (colour, normal) with one layer per name.
  layers(names, defs, size) {
    const make = () => {
      const t = new THREE.WebGLArrayRenderTarget(size, size, names.length, {
        type: THREE.UnsignedByteType,
        depthBuffer: false,
      });
      this._finish(t.texture);
      return t;
    };
    const color = make();
    const normal = make();
    names.forEach((name, i) => {
      const def = defs[name];
      const mat = this._material(fragment(def.body), {
        uMode: { value: 0 },
        uStrength: { value: def.strength },
        uTexel: { value: new THREE.Vector2(1 / size, 1 / size) },
      });
      this._draw(mat, color, i);
      mat.uniforms.uMode.value = 1;
      this._draw(mat, normal, i);
      mat.dispose();
    });
    // Mipmaps for the arrays (three only builds them on the last layer
    // pass, so force a rebuild now every layer is written).
    this._mips(color);
    this._mips(normal);
    return { color: color.texture, normal: normal.texture, targets: [color, normal] };
  }

  _mips(target) {
    const r = this.renderer;
    const gl = r.getContext();
    const props = r.properties.get(target.texture);
    if (!props.__webglTexture) return;
    r.state.bindTexture(gl.TEXTURE_2D_ARRAY, props.__webglTexture);
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    r.state.unbindTexture();
  }

  // One colour/normal pair.
  single(def, w, h = w) {
    const opts = { type: THREE.UnsignedByteType, depthBuffer: false };
    const color = new THREE.WebGLRenderTarget(w, h, opts);
    const normal = new THREE.WebGLRenderTarget(w, h, opts);
    this._finish(color.texture);
    this._finish(normal.texture);
    const mat = this._material(fragment(def.body), {
      uMode: { value: 0 },
      uStrength: { value: def.strength },
      uTexel: { value: new THREE.Vector2(1 / w, 1 / h) },
    });
    this._draw(mat, color);
    mat.uniforms.uMode.value = 1;
    this._draw(mat, normal);
    mat.dispose();
    return { color: color.texture, normal: normal.texture };
  }

  // An alpha-tested foliage card (albedo sqrt in rgb, coverage in a).
  card(body, size) {
    const t = new THREE.WebGLRenderTarget(size, size, { type: THREE.UnsignedByteType, depthBuffer: false });
    this._finish(t.texture);
    t.texture.wrapS = t.texture.wrapT = THREE.ClampToEdgeWrapping;
    const mat = this._material(
      `precision highp float;\nin vec2 vUv;\nout vec4 outColor;\n${NOISE}\n${body}\nvoid main(){ vec4 c = card(vUv); outColor = vec4(sqrt(clamp(c.rgb,0.0,1.0)), c.a); }`,
      {},
    );
    this._draw(mat, t);
    mat.dispose();
    return t.texture;
  }

  // Any custom fragment (body defines vec4 shade(vec2 uv)).
  custom(body, w, h, { repeat = true, mips = true } = {}) {
    const t = new THREE.WebGLRenderTarget(w, h, { type: THREE.UnsignedByteType, depthBuffer: false });
    this._finish(t.texture, mips);
    if (!repeat) t.texture.wrapS = t.texture.wrapT = THREE.ClampToEdgeWrapping;
    const mat = this._material(
      `precision highp float;\nin vec2 vUv;\nout vec4 outColor;\n${NOISE}\n${body}\nvoid main(){ outColor = shade(vUv); }`,
      {},
    );
    this._draw(mat, t);
    mat.dispose();
    return t.texture;
  }
}
