// The post stack: ground-truth-style ambient occlusion (N8AO), camera
// motion blur reconstructed from depth, the boost smear and lens fringe,
// physically-thresholded bloom, AgX tone mapping with a per-track grade,
// optional ink outlines, speed lines, impact frames, vignette and grain.

import * as THREE from 'three';
import {
  BlendFunction,
  BloomEffect,
  Effect,
  EffectAttribute,
  EffectComposer,
  EffectPass,
  RenderPass,
  SMAAEffect,
  SMAAPreset,
} from 'postprocessing';
import { N8AOPostPass } from 'n8ao';

const srgb = (r, g, b) => new THREE.Color().setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);

// The design system's colours (crates/render/src/style.rs).
const PAPER = srgb(0xf4, 0xf1, 0xea);
const HOT = srgb(0xff, 0x4d, 0x2e);
const STYLES = [
  { ink: srgb(0x1f, 0x16, 0x1c), inkStrength: 0.75, shadow: [0.93, 0.98, 1.05], high: [1.04, 1.0, 0.95], grain: 0.035 },
  { ink: srgb(0x12, 0x1a, 0x26), inkStrength: 0.7, shadow: [0.95, 0.99, 1.06], high: [1.02, 1.0, 0.98], grain: 0.03 },
  { ink: srgb(0x22, 0x10, 0x1e), inkStrength: 0.8, shadow: [1.0, 0.94, 1.08], high: [1.05, 0.99, 0.92], grain: 0.04 },
];

// Camera motion blur and the speed smear. Each pixel's world position is
// rebuilt from depth and projected with last frame's camera; the pixel is
// then smeared along the difference. Things within a few metres of the
// camera (the player's own bike, which moves with the camera) are left
// sharp.
const MOTION = /* glsl */ `
uniform mat4 uPrevViewProj;
uniform mat4 uInvProj;
uniform mat4 uCamWorld;
uniform float uShutter;
uniform float uBoost;

void mainImage(const in vec4 inputColor, const in vec2 uv, const in float depth, out vec4 outputColor) {
  vec4 ndc = vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  vec4 view = uInvProj * ndc;
  view /= view.w;
  vec4 world = uCamWorld * vec4(view.xyz, 1.0);
  vec4 prev = uPrevViewProj * world;
  vec2 prevUv = prev.xy / prev.w * 0.5 + 0.5;
  vec2 vel = (uv - prevUv) * uShutter;
  float near = smoothstep(4.0, 9.0, -view.z);
  vel *= near;
  float len = length(vel);
  float maxLen = 0.035;
  if (len > maxLen) vel *= maxLen / len;

  vec2 c = uv - 0.5;
  float r = length(c);
  // Lens fringe, stronger under boost.
  vec2 ca = c * (0.001 + uBoost * 0.005) * r;
  vec3 col = vec3(texture2D(inputBuffer, uv - ca).r, inputColor.g, texture2D(inputBuffer, uv + ca).b);
  float w = 1.0;
  // Interleaved-gradient jitter so 8 taps read as a smooth streak.
  float j = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  if (length(vel) * resolution.x > 1.0) {
    for (int i = 0; i < 8; i++) {
      float t = (float(i) + j) / 8.0 - 0.5;
      vec2 suv = uv + vel * t;
      // Don't pull the sharp near field into the blur.
      float sd = readDepth(suv);
      float sz = -getViewZ(sd);
      float sw = smoothstep(3.0, 7.0, sz);
      col += texture2D(inputBuffer, suv).rgb * sw;
      w += sw;
    }
    col /= w;
  }
  // Boost: a short radial smear towards the frame edges.
  if (uBoost > 0.01) {
    vec3 acc = col;
    for (int i = 1; i <= 4; i++) acc += texture2D(inputBuffer, uv - c * float(i) * 0.012 * uBoost * r).rgb;
    col = mix(col, acc / 5.0, smoothstep(0.15, 0.6, r));
  }
  // Firefly clamp: single-pixel sun glints off chrome can be thousands of
  // times brighter than the scene; keep them bright but bounded so the
  // bloom does not turn them into discs.
  float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col *= min(1.0, 24.0 / max(lum, 1e-4));
  outputColor = vec4(col, inputColor.a);
}`;

class MotionEffect extends Effect {
  constructor() {
    super('MotionEffect', MOTION, {
      attributes: EffectAttribute.DEPTH | EffectAttribute.CONVOLUTION,
      blendFunction: BlendFunction.SET,
      uniforms: new Map([
        ['uPrevViewProj', new THREE.Uniform(new THREE.Matrix4())],
        ['uInvProj', new THREE.Uniform(new THREE.Matrix4())],
        ['uCamWorld', new THREE.Uniform(new THREE.Matrix4())],
        ['uShutter', new THREE.Uniform(0.5)],
        ['uBoost', new THREE.Uniform(0)],
      ]),
    });
    this.prev = new THREE.Matrix4();
    this.have = false;
  }

  track(camera, dt, boost, enabled) {
    const u = this.uniforms;
    const vp = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    u.get('uPrevViewProj').value.copy(this.have ? this.prev : vp);
    u.get('uInvProj').value.copy(camera.projectionMatrixInverse);
    u.get('uCamWorld').value.copy(camera.matrixWorld);
    // A 180-degree shutter at 60 fps whatever the actual frame time, so
    // the blur length depends on speed, not on frame rate.
    u.get('uShutter').value = enabled ? 0.5 * Math.min(1, 1 / 60 / Math.max(dt, 1 / 240)) : 0;
    u.get('uBoost').value = boost;
    this.prev.copy(vp);
    this.have = true;
  }

  cut() {
    this.have = false;
  }
}

// Wet asphalt mirrors the scene: a short march through the depth buffer
// from every pixel the road marked as wet (alpha above one), smeared
// upright the way rough water smears a lamp.
const MIRROR = /* glsl */ `
uniform mat4 uInvProj;
uniform mat4 uProj;
uniform mat4 uCamWorld;
uniform float uTime;
uniform float uStrength;

vec3 viewAt(vec2 uv, float d) {
  vec4 v = uInvProj * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  return v.xyz / v.w;
}

void mainImage(const in vec4 inputColor, const in vec2 uv, const in float depth, out vec4 outputColor) {
  float wet = inputColor.a - 1.0;
  outputColor = vec4(inputColor.rgb, 1.0);
  if (wet < 0.03 || depth >= 1.0) return;
  vec3 P = viewAt(uv, depth);
  float dist = length(P);
  if (dist > 260.0) return;
  // The road's own slope from its neighbours, taking the side that lies on
  // the same surface; straight up far away, where depth is too coarse.
  vec3 xr = viewAt(uv + vec2(texelSize.x * 2.0, 0.0), readDepth(uv + vec2(texelSize.x * 2.0, 0.0))) - P;
  vec3 xl = P - viewAt(uv - vec2(texelSize.x * 2.0, 0.0), readDepth(uv - vec2(texelSize.x * 2.0, 0.0)));
  vec3 yu = viewAt(uv + vec2(0.0, texelSize.y * 2.0), readDepth(uv + vec2(0.0, texelSize.y * 2.0))) - P;
  vec3 yd = P - viewAt(uv - vec2(0.0, texelSize.y * 2.0), readDepth(uv - vec2(0.0, texelSize.y * 2.0)));
  vec3 dx = abs(xr.z) < abs(xl.z) ? xr : xl;
  vec3 dy = abs(yu.z) < abs(yd.z) ? yu : yd;
  vec3 up = (vec4(0.0, 1.0, 0.0, 0.0) * uCamWorld).xyz;
  vec3 N = normalize(cross(dx, dy));
  if (dot(N, up) < 0.94) N = up;
  N = normalize(mix(N, up, smoothstep(20.0, 60.0, dist)));
  // Water is never quite still.
  vec3 w = (uCamWorld * vec4(P, 1.0)).xyz;
  vec2 r = sin(w.xz * vec2(7.1, 8.3) + uTime * vec2(2.3, -1.9)) + sin(w.zx * vec2(17.0, 13.7) - uTime * 3.1);
  N = normalize(N + (vec4(r.x, 0.0, r.y, 0.0) * uCamWorld).xyz * 0.0035);

  vec3 V = P / dist;
  vec3 R = reflect(V, N);
  float F = 0.03 + 0.97 * pow(1.0 - clamp(dot(-V, N), 0.0, 1.0), 4.0);
  float j = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  float t = 0.12 + dist * 0.01;
  float last = 0.0;
  float hit = 0.0;
  vec2 at = vec2(0.0);
  float reach = 0.0;
  t *= 0.85 + 0.3 * j;
  for (int i = 0; i < 26; i++) {
    vec3 q = P + R * t;
    vec4 c = uProj * vec4(q, 1.0);
    if (c.w <= 0.0) break;
    vec2 s = c.xy / c.w * 0.5 + 0.5;
    if (s.x < 0.0 || s.x > 1.0 || s.y < 0.0 || s.y > 1.0) break;
    float sz = getViewZ(readDepth(s));
    float gap = sz - q.z;
    if (gap > 0.0 && gap < 0.25 + (t - last) * 1.6) {
      // Home in on the surface.
      float a = last, b = t;
      for (int k = 0; k < 5; k++) {
        float m = 0.5 * (a + b);
        vec4 e = uProj * vec4(P + R * m, 1.0);
        s = e.xy / e.w * 0.5 + 0.5;
        if (getViewZ(readDepth(s)) - (P + R * m).z > 0.0) b = m;
        else a = m;
      }
      at = s;
      reach = b;
      hit = 1.0;
      break;
    }
    last = t;
    t *= 1.24;
    t += 0.05;
  }
  if (hit < 0.5) return;
  // Taller smear for rougher, less wet road and longer reach.
  float smear = (0.004 + 0.02 * (1.0 - wet)) * clamp(reach / 6.0, 0.15, 1.6) / max(dist / 12.0, 0.6);
  vec3 sum = vec3(0.0);
  float n = 0.0;
  for (int k = 0; k < 7; k++) {
    float o = (float(k) - 3.0 + j - 0.5) / 3.0;
    vec3 c = texture2D(inputBuffer, clamp(at + vec2(o * smear * 0.12, o * smear), 0.0, 1.0)).rgb;
    float g = 1.0 - 0.7 * abs(o);
    sum += min(c, vec3(30.0)) * g;
    n += g;
  }
  sum /= n;
  vec2 e = smoothstep(vec2(0.0), vec2(0.07, 0.03), at) * smoothstep(vec2(0.0), vec2(0.07, 0.03), 1.0 - at);
  float k = clamp(F * (0.35 + 0.9 * wet) * uStrength, 0.0, 0.92) * e.x * e.y * (1.0 - smoothstep(120.0, 260.0, dist));
  outputColor = vec4(mix(inputColor.rgb, sum, k), 1.0);
}`;

class MirrorEffect extends Effect {
  constructor() {
    super('MirrorEffect', MIRROR, {
      attributes: EffectAttribute.DEPTH | EffectAttribute.CONVOLUTION,
      blendFunction: BlendFunction.SET,
      uniforms: new Map([
        ['uInvProj', new THREE.Uniform(new THREE.Matrix4())],
        ['uProj', new THREE.Uniform(new THREE.Matrix4())],
        ['uCamWorld', new THREE.Uniform(new THREE.Matrix4())],
        ['uTime', new THREE.Uniform(0)],
        ['uStrength', new THREE.Uniform(1)],
      ]),
    });
  }

  track(camera, time) {
    const u = this.uniforms;
    u.get('uInvProj').value.copy(camera.projectionMatrixInverse);
    u.get('uProj').value.copy(camera.projectionMatrix);
    u.get('uCamWorld').value.copy(camera.matrixWorld);
    u.get('uTime').value = time;
  }
}

const FINISH = /* glsl */ `
uniform float uExposure;
uniform vec3 uGrade;
uniform vec3 uShadowTint;
uniform vec3 uHighTint;
uniform vec4 uInk;
uniform vec3 uPaper;
uniform vec3 uHot;
uniform float uImpact;
uniform float uSpeedLines;
uniform float uGrain;
uniform float uVignette;
uniform float uSeed;

// AgX (Blender's view transform), sigmoid fitted by Benjamin Wrensch.
vec3 agxContrast(vec3 x) {
  vec3 x2 = x * x;
  vec3 x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
vec3 agx(vec3 v) {
  const mat3 m = mat3(0.842479062253094, 0.0423282422610123, 0.0423756549057051,
                      0.0784335999999992, 0.878468636469772, 0.0784336,
                      0.0792237451477643, 0.0791661274605434, 0.879142973793104);
  const mat3 mi = mat3(1.19687900512017, -0.0528968517574562, -0.0529716355144438,
                       -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
                       -0.0990297440797205, -0.0989611768448433, 1.15107367264116);
  const float lo = -12.47393;
  const float hi = 4.026069;
  v = m * max(v, vec3(1e-10));
  v = clamp(log2(v), lo, hi);
  v = (v - lo) / (hi - lo);
  v = agxContrast(v);
  // "Punchy" look: a touch more contrast and saturation.
  float l = dot(v, vec3(0.2126, 0.7152, 0.0722));
  v = pow(max(v, 0.0), vec3(1.25));
  v = l + 1.3 * (v - l);
  v = mi * v;
  return pow(max(v, 0.0), vec3(2.2));
}

float ink(vec2 uv) {
  float c = 1.0 - readDepth(uv);
  float l = 1.0 - readDepth(uv - vec2(texelSize.x, 0.0));
  float r = 1.0 - readDepth(uv + vec2(texelSize.x, 0.0));
  float u = 1.0 - readDepth(uv - vec2(0.0, texelSize.y));
  float d = 1.0 - readDepth(uv + vec2(0.0, texelSize.y));
  float nearD = max(max(l, r), max(max(u, d), c));
  if (nearD <= 1e-6) return 0.0;
  float lap = abs(l + r - 2.0 * c) + abs(u + d - 2.0 * c);
  float e = lap / max(nearD, 1e-7);
  float line = smoothstep(0.025, 0.09, e);
  float dist = cameraNear / max(nearD, 1e-7);
  return line * (1.0 - smoothstep(40.0, 300.0, dist));
}

float speedLines(vec2 uv, float amount) {
  if (amount <= 0.0) return 0.0;
  vec2 q = (uv - 0.5) * vec2(aspect, 1.0);
  float r = length(q);
  float lanes = 220.0;
  float a = (atan(q.y, q.x) / 6.2831853 + 0.5) * lanes;
  float lane = floor(a);
  float beat = floor(uSeed * 12.0);
  float h = fract(sin(lane * 91.7 + beat * 13.1) * 43758.547);
  float h2 = fract(sin(lane * 17.3 + beat * 7.7) * 24634.633);
  float on = step(0.9, h);
  float start = 0.48 + h2 * 0.22;
  float edge = smoothstep(start, start + 0.25, r);
  float w = 0.18 * edge;
  float thin = 1.0 - smoothstep(w * 0.5, w, abs(fract(a) - 0.5));
  return on * edge * thin * amount;
}

void mainImage(const in vec4 inputColor, const in vec2 uv, const in float depth, out vec4 outputColor) {
  vec3 c = inputColor.rgb;
  if (uInk.w > 0.0) c = mix(c, uInk.rgb * 0.25, ink(uv) * uInk.w);
  c = agx(c * uExposure);
  c *= uGrade;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c *= mix(uShadowTint, uHighTint, smoothstep(0.1, 0.8, l));
  c = mix(c, uPaper, speedLines(uv, uSpeedLines) * 0.6);
  vec2 cc = uv - 0.5;
  float r = length(cc * vec2(aspect, 1.0)) / length(vec2(aspect, 1.0)) * 1.41;
  c *= 1.0 - uVignette * smoothstep(0.45, 1.05, r * (1.0 + uSpeedLines * 0.25));
  if (uImpact > 0.5) {
    float li = dot(c, vec3(0.2126, 0.7152, 0.0722));
    vec3 tone = li > 0.62 ? uInk.rgb : (li > 0.3 ? uHot : uPaper);
    c = mix(c, tone, 0.92);
  }
  float g = fract(sin(dot(gl_FragCoord.xy + uSeed * 517.0, vec2(12.9898, 78.233))) * 43758.547) - 0.5;
  l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c += g * uGrain * (1.0 - abs(l * 2.0 - 1.0)) * 0.5;
  outputColor = vec4(max(c, 0.0), inputColor.a);
}`;

class FinishEffect extends Effect {
  constructor() {
    super('FinishEffect', FINISH, {
      attributes: EffectAttribute.DEPTH,
      blendFunction: BlendFunction.SET,
      uniforms: new Map([
        ['uExposure', new THREE.Uniform(1)],
        ['uGrade', new THREE.Uniform(new THREE.Vector3(1, 1, 1))],
        ['uShadowTint', new THREE.Uniform(new THREE.Vector3(1, 1, 1))],
        ['uHighTint', new THREE.Uniform(new THREE.Vector3(1, 1, 1))],
        ['uInk', new THREE.Uniform(new THREE.Vector4(0, 0, 0, 0))],
        ['uPaper', new THREE.Uniform(new THREE.Vector3().setFromColor(PAPER))],
        ['uHot', new THREE.Uniform(new THREE.Vector3().setFromColor(HOT))],
        ['uImpact', new THREE.Uniform(0)],
        ['uSpeedLines', new THREE.Uniform(0)],
        ['uGrain', new THREE.Uniform(0.03)],
        ['uVignette', new THREE.Uniform(0.28)],
        ['uSeed', new THREE.Uniform(0)],
      ]),
    });
  }
}

export class Post {
  constructor(renderer, scene, camera, quality) {
    this.renderer = renderer;
    this.quality = quality;
    this.composer = new EffectComposer(renderer, {
      frameBufferType: THREE.HalfFloatType,
      multisampling: quality >= 2 ? 4 : 0,
    });
    this.composer.addPass(new RenderPass(scene, camera));
    this.ao = new N8AOPostPass(scene, camera, 1, 1);
    this.ao.setQualityMode(quality >= 2 ? 'Medium' : 'Performance');
    Object.assign(this.ao.configuration, {
      aoRadius: 2.2,
      distanceFalloff: 1.2,
      intensity: 2.2,
      halfRes: quality < 2,
      depthAwareUpsampling: true,
      gammaCorrection: false,
      screenSpaceRadius: false,
      color: new THREE.Color(0, 0, 0),
    });
    this.composer.addPass(this.ao);
    this.mirror = new MirrorEffect();
    this.mirrorPass = new EffectPass(camera, this.mirror);
    this.mirrorPass.enabled = false;
    this.composer.addPass(this.mirrorPass);
    this.motion = new MotionEffect();
    this.composer.addPass(new EffectPass(camera, this.motion));
    this.bloom = new BloomEffect({
      mipmapBlur: true,
      intensity: 0.9,
      luminanceThreshold: 1.0,
      luminanceSmoothing: 0.35,
      radius: 0.72,
      levels: 7,
    });
    this.finish = new FinishEffect();
    const passes = [this.bloom, this.finish];
    this.composer.addPass(new EffectPass(camera, ...passes));
    if (quality < 2) this.composer.addPass(new EffectPass(camera, new SMAAEffect({ preset: SMAAPreset.MEDIUM })));
    this.ink = true;
    this.flashes = true;
    this.style = STYLES[0];
  }

  setTheme(theme, landform, exposure) {
    const s = STYLES[landform] || STYLES[0];
    this.style = s;
    const u = this.finish.uniforms;
    u.get('uExposure').value = exposure;
    u.get('uGrade').value.set(theme[0], theme[1], theme[2]);
    u.get('uShadowTint').value.set(...s.shadow);
    u.get('uHighTint').value.set(...s.high);
    u.get('uGrain').value = s.grain;
    this.applyInk();
  }

  // Rain turns the road into a mirror; at night lamps bloom wider.
  setWet(wet, night) {
    this.mirrorPass.enabled = wet;
    this.bloom.intensity = night ? 1.25 : 0.9;
  }

  applyInk() {
    const s = this.style;
    // Line work stays as a light accent over the lit scene.
    this.finish.uniforms.get('uInk').value.set(s.ink.r, s.ink.g, s.ink.b, this.ink ? s.inkStrength * 0.3 : 0);
  }

  setEffects(ink, flashes) {
    this.ink = ink;
    this.flashes = flashes;
    this.applyInk();
  }

  setSize(w, h) {
    this.composer.setSize(w, h, false);
    this.ao.setSize(w, h);
  }

  render(camera, dt, { boost, impact, time, cut }) {
    if (cut) this.motion.cut();
    this.motion.track(camera, dt, boost, this.flashes);
    if (this.mirrorPass.enabled) this.mirror.track(camera, time);
    const u = this.finish.uniforms;
    u.get('uImpact').value = this.flashes ? impact : 0;
    u.get('uSpeedLines').value = this.flashes ? boost : 0;
    u.get('uSeed').value = time % 1;
    this.composer.render(dt);
  }
}
