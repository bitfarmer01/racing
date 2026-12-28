// GLSL snippets shared by the texture baker and the materials.

// Hashes, value/gradient noise, fbm and Voronoi. The `p*` variants tile
// with an integer period, so baked textures wrap without seams.
export const NOISE = /* glsl */ `
#ifndef NOISE_LIB
#define NOISE_LIB
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
vec2 hash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}
vec3 hash32(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yxz + 33.33);
  return fract((p3.xxy + p3.yzz) * p3.zyx);
}
// Value noise, periodic in 'per' cells.
float pvnoise(vec2 p, vec2 per) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = hash12(mod(i, per));
  float b = hash12(mod(i + vec2(1.0, 0.0), per));
  float c = hash12(mod(i + vec2(0.0, 1.0), per));
  float d = hash12(mod(i + vec2(1.0, 1.0), per));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
// Gradient noise in [-1, 1], periodic.
float pgnoise(vec2 p, vec2 per) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec2 ga = hash22(mod(i, per)) * 2.0 - 1.0;
  vec2 gb = hash22(mod(i + vec2(1.0, 0.0), per)) * 2.0 - 1.0;
  vec2 gc = hash22(mod(i + vec2(0.0, 1.0), per)) * 2.0 - 1.0;
  vec2 gd = hash22(mod(i + vec2(1.0, 1.0), per)) * 2.0 - 1.0;
  float a = dot(ga, f);
  float b = dot(gb, f - vec2(1.0, 0.0));
  float c = dot(gc, f - vec2(0.0, 1.0));
  float d = dot(gd, f - vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y) * 1.4;
}
float pfbm(vec2 p, vec2 per, int oct) {
  float s = 0.0, a = 0.5, n = 0.0;
  for (int i = 0; i < 8; i++) {
    if (i >= oct) break;
    s += pgnoise(p, per) * a;
    n += a;
    p *= 2.0;
    per *= 2.0;
    a *= 0.5;
  }
  return s / n;
}
float pridged(vec2 p, vec2 per, int oct) {
  float s = 0.0, a = 0.5, n = 0.0;
  for (int i = 0; i < 8; i++) {
    if (i >= oct) break;
    float r = 1.0 - abs(pgnoise(p, per));
    s += r * r * a;
    n += a;
    p *= 2.0;
    per *= 2.0;
    a *= 0.5;
  }
  return s / n;
}
// Periodic Voronoi: x = distance to nearest, y = to second, z = cell id.
vec3 pvoronoi(vec2 p, vec2 per, float jitter) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  float d1 = 8.0, d2 = 8.0, id = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 c = mod(i + g, per);
      vec2 o = hash22(c) * jitter + (1.0 - jitter) * 0.5;
      float d = length(g + o - f);
      if (d < d1) { d2 = d1; d1 = d; id = hash12(c * 1.37 + 0.5); }
      else if (d < d2) { d2 = d; }
    }
  }
  return vec3(d1, d2, id);
}
// Non-periodic value noise and fbm for world-space use in materials.
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0));
  float d = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float fbm3(vec2 p) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 3; i++) { s += vnoise(p) * a; p = p * 2.03 + vec2(1.7, 9.2); a *= 0.5; }
  return s / 0.875;
}
float fbm5(vec2 p) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) { s += vnoise(p) * a; p = p * 2.03 + vec2(1.7, 9.2); a *= 0.5; }
  return s / 0.96875;
}
#endif
`;

// Texture sampling that hides tiling: two lookups at rotated, offset
// coordinates blended by a low-frequency noise.
export const ANTITILE = /* glsl */ `
#ifndef ANTITILE_LIB
#define ANTITILE_LIB
vec4 antiTile(sampler2D t, vec2 uv) {
  float k = vnoise(uv * 0.11);
  vec2 uv2 = mat2(0.8, -0.6, 0.6, 0.8) * uv + vec2(0.37, 0.71);
  vec4 a = texture(t, uv);
  vec4 b = texture(t, uv2);
  return mix(a, b, smoothstep(0.35, 0.65, k));
}
vec4 antiTileArr(sampler2DArray t, vec2 uv, float layer) {
  float k = vnoise(uv * 0.11 + layer * 3.1);
  vec2 uv2 = mat2(0.8, -0.6, 0.6, 0.8) * uv + vec2(0.37, 0.71);
  vec4 a = texture(t, vec3(uv, layer));
  vec4 b = texture(t, vec3(uv2, layer));
  return mix(a, b, smoothstep(0.35, 0.65, k));
}
#endif
`;

// Lamp light on a prop, as props.js packs it: the street lamps' share plus
// a half, and ten times the start straight's floodlights in twentieths.
export const LAMP_UNPACK = /* glsl */ `
uniform float uLamp, uNight;
float lampOn(float w) {
  return (mod(w, 10.0) - 0.5) * uLamp + floor(w / 10.0) / 20.0 * uNight;
}`;
