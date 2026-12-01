// Sky, clouds, aerial perspective and image-based lighting.
//
// One radiance function draws the sky dome, colours the haze that every
// lit material fades into with distance, and is rendered into a cube map
// that PMREM turns into the scene's environment light, so the light on
// a bike, the haze over the mountains and the sky behind them all agree.

import * as THREE from 'three';
import { NOISE } from './glsl.js';

// Shared uniforms: one object per value, referenced by every material.
export const ATMO = {
  uSunDir: { value: new THREE.Vector3(0, 1, 0) },
  uSunColor: { value: new THREE.Color(1, 1, 1) },
  uZenith: { value: new THREE.Color(0.2, 0.3, 0.6) },
  uHorizon: { value: new THREE.Color(0.8, 0.8, 0.9) },
  uGround: { value: new THREE.Color(0.2, 0.2, 0.2) },
  uFogDensity: { value: 0.0008 },
  uCloudCover: { value: 0.4 },
  uWaterLevel: { value: 0 },
  uTime: { value: 0 },
  uSkyBoost: { value: 1 },
};

export const SKY_GLSL = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uGround;
uniform float uFogDensity;
uniform float uCloudCover;
uniform float uWaterLevel;
uniform float uTime;
uniform float uSkyBoost;

// Clear-sky radiance along 'dir' (no clouds, no sun disk).
vec3 skyBase(vec3 dir) {
  float up = max(dir.y, 0.0);
  float h = pow(1.0 - up, 4.0);
  vec3 col = mix(uZenith, uHorizon, h);
  // A brighter, whiter band just above the horizon (multiple scattering).
  col += uHorizon * 0.25 * exp(-up * 18.0);
  if (dir.y < 0.0) {
    col = mix(uHorizon, uGround * 1.6, clamp(-dir.y * 3.0, 0.0, 1.0));
  }
  float mu = dot(dir, uSunDir);
  float m = max(mu, 0.0);
  // Mie glow round the sun, strongest when it is low.
  float low = 1.0 - smoothstep(0.0, 0.6, uSunDir.y);
  col += uSunColor * (pow(m, 8.0) * 0.32 + pow(m, 64.0) * 0.8 + pow(m, 512.0) * 2.0) * (0.12 + 0.18 * h + 0.2 * low);
  return col * uSkyBoost;
}

float cloudDensity(vec2 uv) {
  float n = fbm5(uv);
  float n2 = fbm3(uv * 3.1 + 7.0);
  float c = smoothstep(1.0 - uCloudCover - 0.05, 1.0 - uCloudCover + 0.32, n * 0.82 + n2 * 0.18);
  return c;
}

// Full sky: clouds and the sun disk on top of the base.
vec3 skyFull(vec3 dir, float sunDisk) {
  vec3 col = skyBase(dir);
  float mu = dot(dir, uSunDir);
  if (dir.y > 0.0) {
    vec2 uv = dir.xz / (dir.y + 0.1) * 1.4 + vec2(uTime * 0.004, uTime * 0.0015);
    float d = cloudDensity(uv);
    if (d > 0.001) {
      // Light marched a short way towards the sun across the layer.
      vec2 toSun = normalize(uSunDir.xz + 1e-4) * 0.06;
      float occ = 0.0;
      for (int i = 1; i <= 4; i++) occ += cloudDensity(uv + toSun * float(i));
      float trans = exp(-occ * 0.9);
      float m = max(mu, 0.0);
      float silver = pow(m, 6.0) * 2.5 + pow(m, 40.0) * 4.0;
      vec3 sunLit = uSunColor * (0.06 + 0.12 * trans + silver * trans * 0.15);
      vec3 amb = mix(uHorizon, uZenith, 0.4) * 0.75 + uGround * 0.15;
      vec3 cc = amb * (0.55 + 0.45 * trans) + sunLit;
      float edge = smoothstep(0.0, 0.25, dir.y);
      col = mix(col, cc * uSkyBoost, d * edge * 0.95);
    }
    // High, thin cirrus streaks.
    vec2 cu = dir.xz / (dir.y + 0.05) * vec2(0.35, 1.6) + vec2(uTime * 0.002, 0.0);
    float ci = smoothstep(0.55, 0.85, fbm3(cu)) * smoothstep(0.02, 0.3, dir.y) * 0.25;
    col += (uSunColor * 0.06 + uHorizon * 0.4) * ci * uSkyBoost;
  }
  float disk = smoothstep(0.99955, 0.99988, mu);
  col += uSunColor * disk * 14.0 * sunDisk;
  return col;
}

// Aerial perspective: fade towards the haze with distance and height.
vec3 applyHaze(vec3 col, vec3 world, vec3 camPos) {
  vec3 d = world - camPos;
  float dist = length(d);
  vec3 dir = d / max(dist, 0.001);
  float hf = exp(-max(world.y - uWaterLevel, 0.0) * 0.0042);
  float amount = 1.0 - exp(-dist * uFogDensity * (0.35 + 0.65 * hf));
  vec3 haze = skyBase(vec3(dir.x, max(dir.y, 0.02), dir.z));
  float mu = max(dot(dir, uSunDir), 0.0);
  haze += uSunColor * pow(mu, 6.0) * 0.08;
  // In-scattered sunlight is shadowed by nothing out here, but the haze in
  // front of near things is thin: keep the first 30 m nearly clear.
  amount *= smoothstep(0.0, 30.0, dist);
  return mix(col, haze, clamp(amount, 0.0, 1.0));
}
`;

// Replace three's fog chunks with aerial perspective driven by ATMO.
// Materials opt in with `scene.fog` set and `withAtmosphere(material)`.
export function installFogChunks() {
  THREE.ShaderChunk.fog_pars_vertex = /* glsl */ `
#ifdef USE_FOG
varying vec3 vFogWorld;
#endif`;
  THREE.ShaderChunk.fog_vertex = /* glsl */ `
#ifdef USE_FOG
vFogWorld = (vec4(mvPosition.xyz - viewMatrix[3].xyz, 0.0) * viewMatrix).xyz;
#endif`;
  THREE.ShaderChunk.fog_pars_fragment = /* glsl */ `
#ifdef USE_FOG
varying vec3 vFogWorld;
#ifndef ATMO_SKY
#define ATMO_SKY
${NOISE}
${SKY_GLSL}
#endif
#endif`;
  THREE.ShaderChunk.fog_fragment = /* glsl */ `
#ifdef USE_FOG
gl_FragColor.rgb = applyHaze(gl_FragColor.rgb, vFogWorld, cameraPosition);
#endif`;
}

// Hooks ATMO's uniforms into a material that uses the fog chunks.
export function withAtmosphere(material) {
  const prev = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    Object.assign(shader.uniforms, ATMO);
    if (prev) prev.call(material, shader, renderer);
  };
  return material;
}

// Fills ATMO from the circuit's theme.
export function setTheme(theme) {
  const v = (i) => new THREE.Color(theme[i], theme[i + 1], theme[i + 2]);
  const e = theme[1];
  const a = theme[2];
  ATMO.uSunDir.value.set(Math.cos(e) * Math.cos(a), Math.sin(e), Math.cos(e) * Math.sin(a)).normalize();
  ATMO.uSunColor.value.copy(v(3));
  ATMO.uZenith.value.copy(v(6));
  ATMO.uHorizon.value.copy(v(9));
  ATMO.uGround.value.copy(v(12));
  // The sim's fog was tuned for a flat-shaded look; physically lit
  // surfaces read better with the haze thinned a little.
  ATMO.uFogDensity.value = theme[15] * 0.7;
  ATMO.uCloudCover.value = theme[16];
  ATMO.uWaterLevel.value = theme[18];
}

function skyMaterial(sunDisk) {
  return new THREE.ShaderMaterial({
    uniforms: { ...ATMO, uDisk: { value: sunDisk } },
    vertexShader: /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_Position = p.xyww;
}`,
    fragmentShader: /* glsl */ `
uniform float uDisk;
varying vec3 vDir;
${NOISE}
${SKY_GLSL}
void main() {
  vec3 dir = normalize(vDir);
  gl_FragColor = vec4(skyFull(dir, uDisk), 1.0);
}`,
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: true,
  });
}

// The visible sky: a dome that follows the camera.
export class SkyDome extends THREE.Mesh {
  constructor() {
    super(new THREE.SphereGeometry(1, 64, 32), skyMaterial(1));
    this.frustumCulled = false;
    this.renderOrder = -10;
    this.scale.setScalar(5000);
    this.onBeforeRender = (r, s, camera) => {
      this.position.copy(camera.position);
      this.updateMatrixWorld();
    };
  }
}

// Renders the sky (sun disk dimmed, so the cube has no fireflies) and a
// ground hemisphere into a cube map, then pre-filters it for PBR.
export function makeEnvironment(renderer, extras = null) {
  const scene = new THREE.Scene();
  const dome = new THREE.Mesh(new THREE.SphereGeometry(10, 64, 32), skyMaterial(0.04));
  dome.material.depthTest = false;
  scene.add(dome);
  if (extras) scene.add(extras);
  const rt = new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType });
  const cam = new THREE.CubeCamera(0.1, 100, rt);
  cam.update(renderer, scene);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const env = pmrem.fromCubemap(rt.texture);
  pmrem.dispose();
  rt.dispose();
  dome.geometry.dispose();
  dome.material.dispose();
  return env.texture;
}
