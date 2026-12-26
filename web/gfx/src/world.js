// The circuit's static world: terrain, road surface, kerbs, verges and
// barriers, built from the Rust geometry and dressed with baked PBR
// surfaces in custom standard/physical materials.

import * as THREE from 'three';
import { NOISE, ANTITILE } from './glsl.js';
import { withAtmosphere } from './atmosphere.js';
import { KIND, T, VERTEX_STRIDE } from './layout.js';

// Layer indices in the ground arrays (bake.js GROUND_LAYERS).
const L = { GRASS: 0, DRY: 1, ROCK: 2, SAND: 3, SNOW: 4, GRAVEL: 5, ASPHALT: 6 };

// Typical albedo of each baked layer, so a theme colour can re-tint it.
const REF = {
  grass: [0.15, 0.22, 0.055],
  dry: [0.36, 0.28, 0.14],
  rock: [0.38, 0.36, 0.33],
  sand: [0.7, 0.6, 0.45],
};

export const WORLD_UNIFORMS = {
  tGroundC: { value: null },
  tGroundN: { value: null },
  uGrassTint: { value: new THREE.Vector3(1, 1, 1) },
  uDryTint: { value: new THREE.Vector3(1, 1, 1) },
  uRockTint: { value: new THREE.Vector3(1, 1, 1) },
  uSandTint: { value: new THREE.Vector3(1, 1, 1) },
  uSnowLine: { value: -1 },
  uWater: { value: 0 },
  uLamp: { value: 0 },
  uLampSpacing: { value: 40 },
  uLampLateral: { value: 10 },
  uLampEnd: { value: 1000 },
  uHalfWidth: { value: 6 },
  uWet: { value: 0 },
  uNight: { value: 0 },
  uRain: { value: 0 },
  uLandform: { value: 0 },
  uTrackLength: { value: 1000 },
  uGridStart: { value: 0 },
  uContacts: { value: Array.from({ length: 8 }, () => new THREE.Vector4()) },
  uContactW: { value: new Float32Array(8) },
};

// GLSL shared by the ground and road materials.
const COMMON = /* glsl */ `
${NOISE}
${ANTITILE}
uniform sampler2DArray tGroundC;
uniform sampler2DArray tGroundN;
uniform vec3 uGrassTint, uDryTint, uRockTint, uSandTint;
uniform float uLandform, uSnowLine, uWater, uLamp, uLampSpacing, uLampLateral, uLampEnd, uHalfWidth, uWet, uNight, uRain, uTrackLength, uGridStart;
uniform vec4 uContacts[8];
uniform float uContactW[8];

struct Surf { vec3 albedo; float rough; vec3 n; float ao; float h; };

Surf layerAt(vec2 uv, float layer) {
  vec4 c = texture(tGroundC, vec3(uv, layer));
  vec4 n = texture(tGroundN, vec3(uv, layer));
  Surf s;
  s.albedo = c.rgb * c.rgb;
  s.rough = c.a;
  vec2 nn = n.xy * 2.0 - 1.0;
  s.n = vec3(nn, sqrt(max(1.0 - dot(nn, nn), 0.0)));
  s.ao = n.z;
  s.h = n.w;
  return s;
}

// Same, but two rotated lookups blended to hide tiling.
Surf layerAnti(vec2 uv, float layer) {
  float k = smoothstep(0.35, 0.65, vnoise(uv * 0.13 + layer * 3.1));
  mat2 R = mat2(0.8, -0.6, 0.6, 0.8);
  Surf a = layerAt(uv, layer);
  Surf b = layerAt(R * uv + vec2(0.37, 0.71), layer);
  // Rotate b's tangent normal back into uv space.
  b.n.xy = transpose(R) * b.n.xy;
  Surf s;
  s.albedo = mix(a.albedo, b.albedo, k);
  s.rough = mix(a.rough, b.rough, k);
  s.n = normalize(mix(a.n, b.n, k));
  s.ao = mix(a.ao, b.ao, k);
  s.h = mix(a.h, b.h, k);
  return s;
}

void addSurf(inout Surf acc, Surf s, float w) {
  acc.albedo += s.albedo * w;
  acc.rough += s.rough * w;
  acc.n += s.n * w;
  acc.ao += s.ao * w;
  acc.h += s.h * w;
}

// Warm pools under the street lamps, in road coordinates (s along, u across).
vec3 lampLight(float s, float u, float wide) {
  if (uLamp + uNight <= 0.0) return vec3(0.0);
  float acc = 0.0;
  float k0 = floor(s / uLampSpacing);
  for (int i = 0; i < 2; i++) {
    float k = k0 + float(i);
    float ls = k * uLampSpacing;
    float on = (ls >= 60.0 && ls <= uLampEnd) ? 1.0 : 0.0;
    float side = mod(k, 2.0) < 0.5 ? 1.0 : -1.0;
    vec2 d = vec2(s - ls, u - side * (uLampLateral + wide));
    float r2 = dot(d, d) + 8.2 * 8.2;
    acc += on * 8.2 / (r2 * sqrt(r2)) * 320.0;
  }
  // By night the pools stand apart with dark road between them.
  acc = mix(acc, acc * acc * 0.2 + acc * 0.22, uNight) * uLamp;
  // The start straight has the grandstands' floodlights instead.
  float home = 1.0 - smoothstep(45.0, 85.0, min(s, uTrackLength - 50.0 - s));
  return vec3(1.0, 0.68, 0.38) * acc + vec3(1.0, 0.86, 0.68) * uNight * 1.15 * clamp(home, 0.0, 1.0);
}

// Soft darkening where each bike meets the ground (beyond the shadow map's
// reach of fine detail): a long ellipse under the bike, tight under tyres.
float contactShadow(vec3 wp) {
  float occ = 0.0;
  for (int i = 0; i < 8; i++) {
    float w = uContactW[i];
    if (w <= 0.0) continue;
    vec4 c = uContacts[i];
    vec3 d = wp - c.xyz;
    if (abs(d.y) > 0.6 || dot(d.xz, d.xz) > 4.0) continue;
    vec2 f = vec2(cos(c.w), sin(c.w));
    float along = dot(d.xz, f);
    float across = d.x * -f.y + d.z * f.x;
    float body = exp(-(along * along) / 0.7 - (across * across) / 0.06);
    float fa = along - 0.72;
    float ra = along + 0.70;
    float tyres = exp(-(fa * fa * 0.6 + across * across) / 0.01) + exp(-(ra * ra * 0.6 + across * across) / 0.012);
    // The spots under the tyres stop short of black, so the dark tyre still
    // reads against its own shadow.
    occ = max(occ, clamp(body * 0.6 + tyres * 0.7, 0.0, 1.0) * w * (1.0 - abs(d.y) / 0.6));
  }
  return occ;
}
`;

const VERT_PARS = /* glsl */ `
attribute vec4 aRaw;
attribute vec4 aMat;
varying vec3 vWPos;
varying vec3 vWNrm;
varying vec4 vRaw;
varying vec4 vMat;
varying vec2 vRoad;
`;

const VERT_MAIN = /* glsl */ `
vWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
vWNrm = normalize(mat3(modelMatrix) * objectNormal);
vRaw = aRaw;
vMat = aMat;
vRoad = uv;
`;

function patchVertex(shader) {
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>\n${VERT_PARS}`)
    .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>\n${VERT_MAIN}`);
}

const FRAG_PARS = /* glsl */ `
varying vec3 vWPos;
varying vec3 vWNrm;
varying vec4 vRaw;
varying vec4 vMat;
varying vec2 vRoad;
${COMMON}
`;

// Ambient occlusion from the surface, applied to indirect light only.
const AO_FRAGMENT = /* glsl */ `
{
  float ambientOcclusion = surfAo;
  reflectedLight.indirectDiffuse *= ambientOcclusion;
  #if defined( USE_ENVMAP ) && defined( STANDARD )
    float dotNV = saturate( dot( geometryNormal, geometryViewDir ) );
    reflectedLight.indirectSpecular *= computeSpecularOcclusion( dotNV, ambientOcclusion, material.roughness );
  #endif
}
`;

// ---------------------------------------------------------------- ground --

const GROUND_SURFACE = /* glsl */ `
vec3 wp = vWPos;
vec3 gn = normalize(vWNrm);
float slope = 1.0 - gn.y;
float near = vRaw.r;
float gravel = vRaw.g;
float camDist = length(cameraPosition - wp);
float nz = fbm3(wp.xz * 0.03);
float nz2 = vnoise(wp.xz * 0.45);

// Layer weights, from the same rules the old renderer used.
float dryW = smoothstep(0.38, 0.72, nz + (wp.y - uWater) * 0.0015);
float rockW = smoothstep(0.22, 0.42, slope + (nz - 0.5) * 0.25);
float beach = 1.0 - smoothstep(1.2, 4.5, wp.y - uWater + (nz - 0.5) * 3.0);
beach *= (1.0 - rockW) * (1.0 - near);
float snow = 0.0;
if (uSnowLine > 0.0) {
  // Snow lies on ledges and in gullies well below where it covers all, and
  // the wind keeps the steepest faces bare whatever their height.
  float ledge = texture(tGroundN, vec3(mat2(0.8, 0.6, -0.6, 0.8) * (abs(gn.x) > abs(gn.z) ? wp.zy : wp.xy) / vec2(61.0, 47.0), ${L.ROCK}.0)).w;
  float reach = wp.y + (nz - 0.5) * 60.0 + (ledge - 0.5) * 90.0;
  float hold = 0.36 + 0.24 * smoothstep(uSnowLine, uSnowLine + 260.0, wp.y) + (ledge - 0.5) * 0.42;
  snow = smoothstep(uSnowLine - 12.0, uSnowLine + 34.0, reach) * (1.0 - smoothstep(hold - 0.07, hold + 0.07, slope));
}

// Texture scales: near detail and a coarse layer far away.
vec2 uvG = wp.xz / 2.6;
Surf grass = layerAnti(uvG, ${L.GRASS}.0);
Surf dry = layerAnti(uvG * 0.8 + 0.3, ${L.DRY}.0);
grass.albedo *= uGrassTint;
dry.albedo *= uDryTint;
// The verge beside the circuit is mown: greener and finer.
grass.albedo = mix(grass.albedo, grass.albedo * vec3(0.85, 1.05, 0.8), near * 0.5);

// Rock: tri-planar, so cliffs are not smeared.
vec3 bw = pow(abs(gn), vec3(4.0));
bw /= (bw.x + bw.y + bw.z);
Surf rx = layerAt(wp.zy / 7.0, ${L.ROCK}.0);
Surf ry = layerAt(wp.xz / 7.0, ${L.ROCK}.0);
Surf rz = layerAt(wp.xy / 7.0, ${L.ROCK}.0);
Surf rock;
rock.albedo = (rx.albedo * bw.x + ry.albedo * bw.y + rz.albedo * bw.z) * uRockTint;
rock.rough = rx.rough * bw.x + ry.rough * bw.y + rz.rough * bw.z;
rock.ao = rx.ao * bw.x + ry.ao * bw.y + rz.ao * bw.z;
rock.h = rx.h * bw.x + ry.h * bw.y + rz.h * bw.z;
// Whiteout-blended tri-planar normals, already in world space.
vec3 tnx = vec3(0.0, rx.n.y, rx.n.x) * sign(gn.x);
vec3 tny = vec3(ry.n.x, 0.0, ry.n.y) * sign(gn.y);
vec3 tnz = vec3(rz.n.x, rz.n.y, 0.0) * sign(gn.z);
vec3 rockN = normalize(gn + tnx * bw.x * 1.2 + tny * bw.y * 1.2 + tnz * bw.z * 1.2);
// The same rock again at cliff scale (buttresses, ledges, gullies): what
// a mountainside shows from a kilometre away, when the fine grain is gone.
float bigW = smoothstep(60.0, 320.0, camDist);
float bigH = 0.5;
if (bigW > 0.0) {
  // Turned and bent, or the rock's own beds would rule the mountain with
  // level lines at every repeat.
  vec2 bend = vec2(vnoise(vec2(wp.x + wp.z, wp.y) * 0.013), vnoise(vec2(wp.y, wp.x - wp.z) * 0.011 + 5.0)) * 1.5;
  const mat2 T1 = mat2(0.86, 0.51, -0.51, 0.86), T2 = mat2(0.6, -0.8, 0.8, 0.6);
  Surf bx = layerAt(T1 * wp.zy / vec2(83.0, 71.0) + bend * 0.5, ${L.ROCK}.0);
  Surf by = layerAt(wp.xz / 90.0, ${L.ROCK}.0);
  Surf bz = layerAt(T1 * wp.xy / vec2(83.0, 71.0) + bend * 0.5, ${L.ROCK}.0);
  Surf cx = layerAt(T2 * wp.zy / 23.0 + bend, ${L.ROCK}.0);
  Surf cz = layerAt(T2 * wp.xy / 23.0 + bend, ${L.ROCK}.0);
  bx.n.xy = bx.n.xy * T1; bz.n.xy = bz.n.xy * T1;
  cx.n.xy = cx.n.xy * T2; cz.n.xy = cz.n.xy * T2;
  bigH = bx.h * bw.x + by.h * bw.y + bz.h * bw.z;
  vec3 b1 = vec3(0.0, bx.n.y, bx.n.x) * sign(gn.x) * bw.x + vec3(by.n.x, 0.0, by.n.y) * bw.y + vec3(bz.n.x, bz.n.y, 0.0) * sign(gn.z) * bw.z;
  vec3 b2 = vec3(0.0, cx.n.y, cx.n.x) * sign(gn.x) * bw.x + vec3(cz.n.x, cz.n.y, 0.0) * sign(gn.z) * bw.z;
  rockN = normalize(rockN + (b1 * 1.0 + b2 * 0.45 * (1.0 - smoothstep(500.0, 1500.0, camDist))) * bigW);
  rock.albedo *= mix(1.0, 0.5 + 0.95 * bigH, bigW);
  rock.ao *= mix(1.0, 0.45 + 0.55 * smoothstep(0.1, 0.5, bigH), bigW);
}
if (uLandform > 1.5) {
  // Canyon walls: beds of cream, rust and maroon, wavering a little, with
  // dark varnish running down from the rims.
  float yy = wp.y + (fbm3(wp.xz * 0.011) - 0.5) * 16.0 + (vnoise(wp.xz * 0.06) - 0.5) * 2.5;
  float bed = vnoise(vec2(yy * 0.11, 3.0)) * 0.6 + vnoise(vec2(yy * 0.37, 9.0)) * 0.4;
  float thin = smoothstep(0.62, 0.7, vnoise(vec2(yy * 1.1, 17.0)));
  vec3 beds = mix(vec3(0.56, 0.6, 0.72), vec3(1.42, 1.5, 1.62), smoothstep(0.3, 0.72, bed));
  beds = mix(beds, vec3(0.72, 0.5, 0.5), thin * 0.55);
  rock.albedo *= beds;
  float varnish = smoothstep(0.52, 0.78, fbm3(vec2((wp.x + wp.z) * 0.09, wp.y * 0.012))) * smoothstep(0.35, 0.7, slope);
  rock.albedo = mix(rock.albedo, vec3(0.09, 0.045, 0.035), varnish * 0.5);
}
rock.n = vec3(0.0, 0.0, 1.0);

Surf sand = layerAt(wp.xz / 3.5, ${L.SAND}.0);
sand.albedo *= uSandTint;
Surf snowS = layerAt(wp.xz / 4.0, ${L.SNOW}.0);
Surf grav = layerAt(wp.xz / 1.8, ${L.GRAVEL}.0);
grav.albedo *= mix(vec3(1.0), uSandTint * 1.3, 0.5);

// Height-aware blending: each layer shows where it stands proud.
float wGrass = (1.0 - dryW);
float wDry = dryW;
float wRock = rockW;
float wSand = beach;
float wSnow = snow;
float wGrav = gravel;
wGrass *= (1.0 - wRock) * (1.0 - wSand) * (1.0 - wSnow) * (1.0 - wGrav);
wDry *= (1.0 - wRock) * (1.0 - wSand) * (1.0 - wSnow) * (1.0 - wGrav);
wRock *= (1.0 - wSnow * 0.85) * (1.0 - wGrav);
wSand *= (1.0 - wSnow) * (1.0 - wGrav);
wSnow *= (1.0 - wGrav);
float sharp = 6.0;
wGrass *= pow(grass.h + 0.25, sharp * 0.5);
wDry *= pow(dry.h + 0.25, sharp * 0.5);
wRock *= pow(rock.h + 0.35, sharp * 0.5);
wSand *= pow(sand.h + 0.3, sharp * 0.5);
wSnow *= pow(snowS.h + 0.45, sharp * 0.5);
wGrav *= pow(grav.h + 0.3, sharp * 0.5);
float wSum = max(wGrass + wDry + wRock + wSand + wSnow + wGrav, 1e-4);

Surf acc;
acc.albedo = vec3(0.0); acc.rough = 0.0; acc.n = vec3(0.0); acc.ao = 0.0; acc.h = 0.0;
addSurf(acc, grass, wGrass / wSum);
addSurf(acc, dry, wDry / wSum);
addSurf(acc, rock, wRock / wSum);
addSurf(acc, sand, wSand / wSum);
addSurf(acc, snowS, wSnow / wSum);
addSurf(acc, grav, wGrav / wSum);

// Planar layers' tangent normals (x along +x, y along +z) onto the surface.
vec3 tn = normalize(acc.n);
float planarDetail = 1.0 - smoothstep(40.0, 260.0, camDist) * 0.6;
vec3 planarN = normalize(gn + vec3(tn.x, 0.0, tn.y) * planarDetail);
vec3 worldN = normalize(mix(planarN, rockN, wRock / wSum));

// Macro variation so the land is not one flat colour from far away.
float macro = 0.78 + 0.44 * fbm3(wp.xz * 0.008 + 3.0);
vec3 albedo = acc.albedo * macro * (0.88 + 0.24 * nz2);
// Woods on the far slopes, where there are no tree models: dark, clumped
// canopy up to the tree line, thinning on steep and high ground.
if (uLandform < 1.5) {
  float wood = smoothstep(260.0, 520.0, camDist) * (1.0 - near);
  float line = uLandform > 0.5 ? uSnowLine + 6.0 : uWater + 150.0;
  wood *= 1.0 - smoothstep(line - 55.0, line, wp.y + (nz - 0.5) * 50.0);
  wood *= smoothstep(uWater + 5.0, uWater + 12.0, wp.y);
  wood *= smoothstep(uLandform > 0.5 ? 0.3 : 0.44, uLandform > 0.5 ? 0.46 : 0.6, fbm3(wp.xz * 0.0065 + 5.0) + (nz2 - 0.5) * 0.12);
  wood *= 1.0 - smoothstep(0.34, 0.5, slope);
  float crowns = vnoise(wp.xz * 0.19) * 0.6 + vnoise(wp.xz * 0.47) * 0.4;
  vec3 canopy = mix(vec3(0.012, 0.028, 0.012), vec3(0.05, 0.085, 0.03), crowns * crowns * 1.5);
  albedo = mix(albedo, canopy, wood * smoothstep(0.2, 0.42, crowns + wood * 0.3));
  worldN = normalize(worldN + vec3(vnoise(wp.xz * 0.19 + 3.0) - 0.5, 0.0, vnoise(wp.xz * 0.19 + 7.0) - 0.5) * wood * 1.1);
  acc.rough = mix(acc.rough, 0.95, wood);
}
// Damp, darker sand at the waterline.
albedo *= mix(0.55, 1.0, max(smoothstep(0.0, 0.9, wp.y - uWater), near));
// Under water: light is absorbed (reds first) on the way down and back.
float under = max(uWater - wp.y, 0.0);
albedo *= exp(-under * vec3(0.9, 0.32, 0.22));
float rough = clamp(acc.rough, 0.04, 1.0);
rough = mix(rough, 0.15, smoothstep(0.0, 0.3, under));
float surfAo = mix(1.0, acc.ao, 0.8);
float contact = contactShadow(wp);
surfAo *= 1.0 - contact * 0.85;
albedo *= 1.0 - contact * 0.6;
`;

export function groundMaterial() {
  const m = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0 });
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, WORLD_UNIFORMS);
    patchVertex(shader);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_PARS}`)
      .replace('#include <map_fragment>', `${GROUND_SURFACE}\ndiffuseColor.rgb = albedo;`)
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = rough;')
      .replace('#include <normal_fragment_maps>', 'normal = normalize((viewMatrix * vec4(worldN, 0.0)).xyz);')
      .replace('#include <aomap_fragment>', AO_FRAGMENT)
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        if (near > 0.99) totalEmissiveRadiance += albedo * lampLight(vRoad.y, vRoad.x, 0.0);`,
      );
  };
  m.customProgramCacheKey = () => 'ground';
  return withAtmosphere(m);
}

// ------------------------------------------------------------------ road --

const ROAD_SURFACE = /* glsl */ `
vec3 wp = vWPos;
vec3 gn = normalize(vWNrm);
float u = vRoad.x;
float s = vRoad.y;
float hw = vRaw.r * 16.0;
float camDist = length(cameraPosition - wp);

// Asphalt, laid along the road so its grain follows the direction of travel.
vec2 auv = vec2(u, s) / 1.6;
Surf a = layerAnti(auv, ${L.ASPHALT}.0);
// Coarser second scale breaks repetition at a distance.
Surf a2 = layerAt(auv * 0.23 + 0.5, ${L.ASPHALT}.0);
float far = smoothstep(25.0, 140.0, camDist);
vec3 albedo = mix(a.albedo, a2.albedo, far * 0.5);
float rough = mix(a.rough, a2.rough, far * 0.5);
vec3 tn = normalize(mix(a.n, a2.n, far * 0.5));
float ao = a.ao;
float h = a.h;

// Patches of newer, blacker resurfacing and older, greyer seal.
float patches = fbm3(vec2(s * 0.03, u * 0.18));
albedo *= 0.82 + 0.4 * patches;
float fresh = smoothstep(0.7, 0.74, fbm3(vec2(s * 0.012 + 5.0, u * 0.05)));
albedo = mix(albedo, albedo * 0.6, fresh);
rough = mix(rough, rough * 0.92, fresh);

// Rubbered racing line: darker and smoother where tyres run.
float lane = (u - sin(s * 0.011) * hw * 0.35) / (hw * 0.38);
float line = exp(-lane * lane);
albedo *= 1.0 - 0.38 * line;
rough -= 0.12 * line;
// Skid marks: long dark streaks on the approach to corners.
float skid = smoothstep(0.6, 0.85, vnoise(vec2(s * 0.05, u * 2.2))) * smoothstep(0.3, 0.8, vnoise(vec2(s * 0.004, u * 0.3)));
albedo *= 1.0 - 0.45 * skid * line;
// Oil and dust at the edges where nothing drives.
float edgeDust = smoothstep(hw - 1.6, hw, abs(u));
albedo = mix(albedo, albedo * vec3(1.35, 1.25, 1.1), edgeDust * 0.6);

// Paint, antialiased by the screen footprint, worn through where the
// aggregate breaks the surface.
float aa = max(fwidth(u), 0.006);
float wear = smoothstep(0.25, 0.75, h + 0.25 * vnoise(vec2(s * 0.7, u * 3.0)));
float e = abs(u) - (hw - 0.55);
float edgeLine = smoothstep(-aa, aa, e) * (1.0 - smoothstep(0.3 - aa, 0.3 + aa, e));
float dash = step(fract(s / 9.0), 0.45);
float centre = (1.0 - smoothstep(0.07 - aa, 0.07 + aa, abs(u))) * dash;
float divider = (1.0 - smoothstep(0.06 - aa, 0.06 + aa, abs(abs(u) - 3.15))) * step(fract(s / 12.0 + 0.3), 0.3);
float white = clamp(edgeLine + divider, 0.0, 1.0) * wear;
float yellow = centre * wear;
vec3 paintW = vec3(0.78, 0.78, 0.75);
vec3 paintY = vec3(0.78, 0.6, 0.18);
// Start/finish checker band and grid boxes.
float checker = 0.0;
if (s < 3.0) {
  float ch = mod(floor((u + 64.0) / 0.75) + floor(s / 0.75), 2.0);
  checker = 1.0;
  albedo = mix(albedo, ch < 0.5 ? paintW : vec3(0.02), wear * 0.9 + 0.1);
}
float back = uGridStart - s;
if (back > 8.0 && back < 104.0) {
  float row = floor((back - 8.0) / 8.0);
  float side = mod(row, 2.0) < 0.5 ? 1.0 : -1.0;
  float lu = u * side - hw * 0.35;
  float lv = fract((back - 8.0) / 8.0) * 8.0;
  float slot = (1.0 - step(0.2, lv)) * step(abs(lu), 1.2) + step(abs(abs(lu) - 1.2), 0.1) * (1.0 - step(2.2, lv));
  white = max(white, clamp(slot, 0.0, 1.0) * wear);
}
albedo = mix(albedo, paintW, white);
albedo = mix(albedo, paintY, yellow);
float paint = max(white, yellow);
rough = mix(rough, 0.48, paint);
// Thermoplastic paint stands a fraction proud: soften the stone normal.
tn = normalize(mix(tn, vec3(0.0, 0.0, 1.0), paint * 0.7));

// Wet road (by theme): darker, glossy, with puddles that mirror the sky.
float puddle = 0.0;
float wetness = 0.0;
if (uWet > 0.0) {
  float pn = fbm3(wp.xz * 0.09 + 11.0);
  puddle = smoothstep(0.62 - uWet * 0.12, 0.7 - uWet * 0.12, pn - h * 0.18) * uWet;
  float damp = uWet * (0.55 + 0.45 * smoothstep(0.3, 0.6, pn));
  albedo *= 1.0 - 0.45 * damp;
  rough = mix(rough, rough * 0.45, damp);
  rough = mix(rough, 0.03, puddle);
  tn = normalize(mix(tn, vec3(0.0, 0.0, 1.0), puddle));
  wetness = clamp(damp * 0.62 + puddle * 0.55, 0.0, 1.0) * uWet;
}
// Raindrops landing: rings that spread and fade, a glint where each hits.
float splash = 0.0;
if (uRain > 0.0 && camDist < 34.0) {
  float reach = 1.0 - smoothstep(16.0, 34.0, camDist);
  vec2 ring = vec2(0.0);
  for (int k = 0; k < 3; k++) {
    float cell = k == 0 ? 0.34 : k == 1 ? 0.23 : 0.47;
    vec2 g = wp.xz / cell + float(k) * 17.3;
    vec2 id = floor(g);
    vec3 r3 = fract(sin(vec3(dot(id, vec2(127.1, 311.7)), dot(id, vec2(269.5, 183.3)), dot(id, vec2(419.2, 71.9)))) * 43758.5453);
    float t = uTime * (1.5 + r3.z) + r3.x * 9.0;
    float turn = floor(t);
    t = fract(t);
    vec2 jit = fract(sin(vec2(dot(id + turn, vec2(12.9, 78.2)), dot(id - turn, vec2(39.3, 11.1)))) * 43758.5453);
    vec2 d = fract(g) - 0.25 - 0.5 * jit;
    float r = length(d);
    float front = r - t * 0.25;
    float wave = sin(front * 70.0) * exp(-front * front * 900.0) * (1.0 - t);
    ring += d / max(r, 1e-3) * wave;
    splash += smoothstep(0.045, 0.0, r) * step(t, 0.16);
  }
  tn = normalize(tn + vec3(ring * (0.12 + 0.5 * puddle) * reach, 0.0));
  splash *= reach;
}

// Tangent frame: u across (right), s along the road.
vec3 fwdW = normalize(cross(vec3(0.0, 1.0, 0.0), vec3(1.0, 0.0, 0.0)));
vec3 dpdx = dFdx(wp), dpdy = dFdy(wp);
vec2 dux = dFdx(vec2(u, s)), duy = dFdy(vec2(u, s));
vec3 T = dpdx * duy.y - dpdy * dux.y;
vec3 B = dpdy * dux.x - dpdx * duy.x;
float det = max(dot(T, T), dot(B, B));
float inv = det == 0.0 ? 0.0 : inversesqrt(det);
mat3 TBN = mat3(T * inv, B * inv, gn);
float detail = 1.0 - smoothstep(30.0, 180.0, camDist) * 0.7;
vec3 worldN = normalize(TBN * vec3(tn.xy * detail, tn.z));
float surfAo = mix(1.0, ao, 0.7);
float contact = contactShadow(wp);
surfAo *= 1.0 - contact * 0.85;
albedo *= 1.0 - contact * 0.7;
float clearcoatW = puddle;
`;

export function roadMaterial() {
  const m = new THREE.MeshPhysicalMaterial({
    roughness: 1,
    metalness: 0,
    clearcoat: 0.0001,
    clearcoatRoughness: 0.04,
  });
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, WORLD_UNIFORMS);
    patchVertex(shader);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_PARS}`)
      .replace('#include <map_fragment>', `${ROAD_SURFACE}\ndiffuseColor.rgb = albedo;`)
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = clamp(rough, 0.03, 1.0);')
      .replace('#include <normal_fragment_maps>', 'normal = normalize((viewMatrix * vec4(worldN, 0.0)).xyz);')
      .replace('#include <clearcoat_normal_fragment_maps>', '')
      .replace(
        'material.clearcoat = clearcoat;',
        'material.clearcoat = clearcoatW;',
      )
      .replace('#include <aomap_fragment>', AO_FRAGMENT)
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        totalEmissiveRadiance += albedo * lampLight(s, u, hw - uHalfWidth) + uHorizon * splash * 0.5;`,
      )
      // How wet it is rides in the alpha above one: post.js mirrors the
      // scene in whatever says it is wet.
      .replace('#include <dithering_fragment>', '#include <dithering_fragment>\ngl_FragColor.a = 1.0 + wetness;');
  };
  m.customProgramCacheKey = () => 'road';
  return withAtmosphere(m);
}

// ----------------------------------------------------------------- kerbs --

const KERB_SURFACE = /* glsl */ `
vec3 wp = vWPos;
vec3 gn = normalize(vWNrm);
float u = vRoad.x;
float s = vRoad.y;
float ramp = 0.0; // ramps share the kerb material and stripes
float st = step(0.5, fract(s / (ramp > 0.99 ? 1.8 : 2.4)));
vec3 red = ramp > 0.99 ? vec3(0.75, 0.5, 0.02) : vec3(0.62, 0.03, 0.02);
vec3 wht = ramp > 0.99 ? vec3(0.03) : vec3(0.74, 0.74, 0.72);
vec3 albedo = mix(red, wht, st);
Surf c = layerAt(vec2(u, s) / 1.3, ${L.ASPHALT}.0);
float wear = smoothstep(0.55, 0.9, c.h + 0.35 * vnoise(vec2(s * 1.3, u * 4.0)));
albedo = mix(albedo, c.albedo * 1.4, wear * 0.55);
// Grime and rubber from cars and bikes riding over them.
albedo *= 0.78 + 0.22 * vnoise(vec2(s * 0.3, u * 2.0));
float rough = mix(0.42, c.rough, wear);
// Rumble ridges across the strip.
float ridge = sin(s * 6.2831 / 0.6);
vec3 dpdx = dFdx(wp), dpdy = dFdy(wp);
vec2 dux = dFdx(vec2(u, s)), duy = dFdy(vec2(u, s));
vec3 T = dpdx * duy.y - dpdy * dux.y;
vec3 B = dpdy * dux.x - dpdx * duy.x;
float det = max(dot(T, T), dot(B, B));
float inv = det == 0.0 ? 0.0 : inversesqrt(det);
mat3 TBN = mat3(T * inv, B * inv, gn);
vec3 tn = normalize(vec3(c.n.xy * 0.6, 1.0) + vec3(0.0, ridge * 0.35 * (1.0 - ramp), 0.0));
vec3 worldN = normalize(TBN * tn);
float surfAo = mix(1.0, c.ao, 0.6);
`;

export function kerbMaterial() {
  const m = new THREE.MeshStandardMaterial({ roughness: 0.5, metalness: 0 });
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, WORLD_UNIFORMS);
    patchVertex(shader);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_PARS}`)
      .replace('#include <map_fragment>', `${KERB_SURFACE}\ndiffuseColor.rgb = albedo;`)
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = rough;')
      .replace('#include <normal_fragment_maps>', 'normal = normalize((viewMatrix * vec4(worldN, 0.0)).xyz);')
      .replace('#include <aomap_fragment>', AO_FRAGMENT)
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        totalEmissiveRadiance += albedo * lampLight(s, u, 0.0);`,
      );
  };
  m.customProgramCacheKey = () => 'kerb';
  return withAtmosphere(m);
}

// --------------------------------------------------------------- barrier --

const BARRIER_SURFACE = /* glsl */ `
vec3 wp = vWPos;
vec3 gn = normalize(vWNrm);
float across = vRoad.x;
float s = vRoad.y;
// Armco W-beam: two ridges across the rail's height.
float prof = cos(across * 6.2831 * 2.0);
float dprof = -sin(across * 6.2831 * 2.0);
// Galvanised spangle, rust bleeding down from the bolts, road grime below.
float spangle = pvoronoi(vec2(s, across) * vec2(3.0, 6.0), vec2(1e4), 1.0).z;
float rust = smoothstep(0.7, 0.9, vnoise(vec2(s * 0.8, across * 2.0))) * smoothstep(0.6, 0.0, across);
vec3 albedo = vec3(0.56, 0.57, 0.58) * (0.86 + 0.2 * spangle);
albedo = mix(albedo, vec3(0.28, 0.14, 0.07), rust * 0.6);
float grime = (1.0 - smoothstep(0.0, 0.45, across)) * (0.6 + 0.4 * vnoise(vec2(s * 0.5, 0.0)));
albedo *= 1.0 - grime * 0.45;
float metal = 1.0 - rust * 0.8;
float rough = 0.32 + 0.25 * spangle + rust * 0.4 + grime * 0.2;
vec3 up = vec3(0.0, 1.0, 0.0);
vec3 worldN = normalize(gn + up * dprof * 0.55 * step(0.5, abs(gn.y) < 0.5 ? 1.0 : 0.0));
// Bolt heads every 4 m on the centre line.
float bolt = 1.0 - smoothstep(0.03, 0.045, length(vec2((fract(s / 4.0) - 0.5) * 4.0, (across - 0.5) * 0.5)));
albedo = mix(albedo, vec3(0.35), bolt);
float surfAo = 0.7 + 0.3 * (prof * 0.5 + 0.5);
`;

export function barrierMaterial() {
  const m = new THREE.MeshStandardMaterial({ roughness: 0.4, metalness: 1 });
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, WORLD_UNIFORMS);
    patchVertex(shader);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_PARS}`)
      .replace('#include <map_fragment>', `${BARRIER_SURFACE}\ndiffuseColor.rgb = albedo;`)
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = rough;')
      .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = metal;')
      .replace('#include <normal_fragment_maps>', 'normal = normalize((viewMatrix * vec4(worldN, 0.0)).xyz);')
      .replace('#include <aomap_fragment>', AO_FRAGMENT);
  };
  m.customProgramCacheKey = () => 'barrier';
  return withAtmosphere(m);
}

// Posts, ramp sides and anything else plain: painted, slightly worn steel.
export function plainMaterial() {
  return withAtmosphere(new THREE.MeshStandardMaterial({ color: 0x2a2b2e, roughness: 0.55, metalness: 0.6 }));
}

// ----------------------------------------------------------------- build --

// Every tile shares one vertex buffer and one attribute buffer on the GPU.
const SHARED_BUFFERS = new WeakMap();
function geometryFrom(data, indices) {
  const g = new THREE.BufferGeometry();
  let shared = SHARED_BUFFERS.get(data);
  if (!shared) {
    shared = { vb: new THREE.InterleavedBuffer(data.vertices, VERTEX_STRIDE), ab: new THREE.InterleavedBuffer(data.attrs, 8) };
    SHARED_BUFFERS.set(data, shared);
  }
  const vb = shared.vb;
  g.setAttribute('position', new THREE.InterleavedBufferAttribute(vb, 3, 0));
  g.setAttribute('normal', new THREE.InterleavedBufferAttribute(vb, 3, 3));
  g.setAttribute('uv', new THREE.InterleavedBufferAttribute(vb, 2, 6));
  const ab = shared.ab;
  g.setAttribute('aRaw', new THREE.InterleavedBufferAttribute(ab, 4, 0, true));
  g.setAttribute('aMat', new THREE.InterleavedBufferAttribute(ab, 4, 4, true));
  g.setIndex(new THREE.BufferAttribute(indices, 1));
  return g;
}

// Splits [first, first+count) of the index buffer into triangles grouped by
// material kind (byte 4 of each vertex's attrs). Returns {kind: Uint32Array}.
function splitByKind(data, first, count) {
  const out = new Map();
  const idx = data.indices;
  for (let t = first; t < first + count; t += 3) {
    const k = data.attrs[idx[t] * 8 + 4];
    let list = out.get(k);
    if (!list) out.set(k, (list = []));
    list.push(idx[t], idx[t + 1], idx[t + 2]);
  }
  return out;
}

// Breaks a large triangle list into spatial tiles so each can be culled.
function tiles(data, tris, size) {
  const buckets = new Map();
  const v = data.vertices;
  for (let t = 0; t < tris.length; t += 3) {
    const i = tris[t] * VERTEX_STRIDE;
    const key = `${Math.floor(v[i] / size)},${Math.floor(v[i + 2] / size)}`;
    let b = buckets.get(key);
    if (!b) buckets.set(key, (b = []));
    b.push(tris[t], tris[t + 1], tris[t + 2]);
  }
  return [...buckets.values()];
}

// The Rust meshes were drawn without back-face culling and wind some
// strips (the road ribbon, kerbs, barriers) clockwise. Turn every triangle
// so it faces the way its vertex normals point.
function fixWinding(data, first, count) {
  const v = data.vertices;
  const idx = data.indices;
  const S = VERTEX_STRIDE;
  for (let t = first; t < first + count; t += 3) {
    const a = idx[t] * S;
    const b = idx[t + 1] * S;
    const c = idx[t + 2] * S;
    const e1x = v[b] - v[a], e1y = v[b + 1] - v[a + 1], e1z = v[b + 2] - v[a + 2];
    const e2x = v[c] - v[a], e2y = v[c + 1] - v[a + 1], e2z = v[c + 2] - v[a + 2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const vx = v[a + 3] + v[b + 3] + v[c + 3];
    const vy = v[a + 4] + v[b + 4] + v[c + 4];
    const vz = v[a + 5] + v[b + 5] + v[c + 5];
    if (nx * vx + ny * vy + nz * vz < 0) {
      const tmp = idx[t + 1];
      idx[t + 1] = idx[t + 2];
      idx[t + 2] = tmp;
    }
  }
}

export function buildWorld(data, materials) {
  fixWinding(data, data.ranges[0], data.ranges[1]);
  fixWinding(data, data.ranges[2], data.ranges[3]);
  const group = new THREE.Group();
  group.name = 'world';
  const add = (tris, material, { cast = false, receive = true, tile = 0 } = {}) => {
    const lists = tile ? tiles(data, tris, tile) : [tris];
    for (const list of lists) {
      const g = geometryFrom(data, new Uint32Array(list));
      // Bounds of the indexed vertices only (three would measure the whole
      // shared buffer).
      const box = new THREE.Box3();
      const v = data.vertices;
      const pt = new THREE.Vector3();
      for (const i of list) box.expandByPoint(pt.set(v[i * VERTEX_STRIDE], v[i * VERTEX_STRIDE + 1], v[i * VERTEX_STRIDE + 2]));
      g.boundingBox = box;
      g.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
      const mesh = new THREE.Mesh(g, material);
      mesh.castShadow = cast;
      mesh.receiveShadow = receive;
      mesh.matrixAutoUpdate = false;
      group.add(mesh);
    }
  };
  const r = data.ranges;
  // Terrain: tiles of ~320 m so off-screen land is culled.
  // The terrain range carries the road surface too, so both ranges are
  // split by material kind.
  for (const [kind, tris] of splitByKind(data, r[0], r[1])) {
    if (kind === KIND.TERRAIN) add(tris, materials.ground, { cast: true, tile: 320 });
    else addKind(kind, tris);
  }
  for (const [kind, tris] of splitByKind(data, r[2], r[3])) addKind(kind, tris);
  // The land beyond the circuit, out to the horizon: a few big tiles.
  add(data.indices.subarray(r[6], r[6] + r[7]), materials.ground, { cast: false, receive: false, tile: 2400 });
  return group;

  function addKind(kind, tris) {
    const mat =
      kind === KIND.ROAD ? materials.road
      : kind === KIND.TERRAIN ? materials.ground
      : kind === KIND.KERB ? materials.kerb
      : kind === KIND.BARRIER ? materials.barrier
      : materials.plain;
    add(tris, mat, { cast: kind !== KIND.ROAD && kind !== KIND.TERRAIN, tile: 260 });
  }
}

// Uniforms that follow the theme.
export function setWorldTheme(theme) {
  const tint = (i, ref) =>
    new THREE.Vector3(theme[i] / ref[0], theme[i + 1] / ref[1], theme[i + 2] / ref[2]);
  WORLD_UNIFORMS.uGrassTint.value.copy(tint(T.GRASS, REF.grass));
  WORLD_UNIFORMS.uDryTint.value.copy(tint(T.GRASS_DRY, REF.dry));
  WORLD_UNIFORMS.uRockTint.value.copy(tint(T.ROCK, REF.rock));
  WORLD_UNIFORMS.uSandTint.value.copy(tint(T.SAND, REF.sand));
  WORLD_UNIFORMS.uLandform.value = theme[T.LANDFORM];
  WORLD_UNIFORMS.uSnowLine.value = theme[T.SNOW_LINE];
  WORLD_UNIFORMS.uWater.value = theme[T.WATER_LEVEL];
  const lamps = theme[T.LAMPS] > 0;
  WORLD_UNIFORMS.uLamp.value = lamps ? Math.min(1, Math.max(0.15, (0.42 - theme[T.SUN_ELEVATION]) * 2.6)) : 0;
  WORLD_UNIFORMS.uLampSpacing.value = theme[T.LAMP_SPACING];
  WORLD_UNIFORMS.uHalfWidth.value = theme[T.HALF_WIDTH];
  WORLD_UNIFORMS.uLampLateral.value = theme[T.HALF_WIDTH] + 1.2 + 3.0;
  WORLD_UNIFORMS.uLampEnd.value = theme[T.LENGTH] - 120;
  WORLD_UNIFORMS.uTrackLength.value = theme[T.LENGTH];
  WORLD_UNIFORMS.uGridStart.value = theme[T.LENGTH];
  // The alpine circuit has just had a shower: damp road, standing water.
  // Damp, not soaked: a soaked road turns the low sun into one blown-out sheet.
  WORLD_UNIFORMS.uWet.value = theme[T.LANDFORM] === 1 ? 0.08 : 0;
}
