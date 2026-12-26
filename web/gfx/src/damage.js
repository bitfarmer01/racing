// Scuffs: what sliding down a road does to a bike. One patch that can wrap
// any lit material on the bodywork. It works in object space (+x right,
// +y up, -z forward), so it needs no texture coordinates and follows
// whatever shape the panel is.
//
// `u.uWear` runs 0 (fresh) to 1 (wrecked). Scratches run fore and aft, the
// way a bike slides, and spread from the widest and lowest parts, which
// touch down first: gouges through the paint to grey primer, with bare
// metal in the deepest, and road dirt over the lot.

import { patch } from './materials.js';

const SCUFF = /* glsl */ `
float scuffHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float scuffNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(scuffHash(i), scuffHash(i + vec2(1.0, 0.0)), f.x),
             mix(scuffHash(i + vec2(0.0, 1.0)), scuffHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
// x: how far through the paint, y: bare metal, z: dirt.
vec3 scuffAt(vec3 q) {
  if (uWear <= 0.001) return vec3(0.0);
  float side = step(0.0, q.x) * 7.0;
  float exposed = smoothstep(0.06, 0.2, abs(q.x)) * (1.0 - 0.45 * smoothstep(0.55, 1.05, q.y));
  float patchy = scuffNoise(vec2(q.z * 5.0 + side, q.y * 7.0));
  float zone = smoothstep(1.02 - 0.95 * uWear, 1.25 - 0.95 * uWear, patchy * 0.6 + exposed * 0.62);
  float fine = scuffNoise(vec2(q.z * 9.0 + side, q.y * 260.0 + q.x * 60.0));
  float broad = scuffNoise(vec2(q.z * 4.0 - side, q.y * 70.0));
  float scratch = zone * smoothstep(0.42, 0.7, fine * 0.55 + broad * 0.5 + 0.12 * uWear);
  float metal = scratch * smoothstep(0.62, 0.8, fine);
  float dirt = uWear * 0.55 * smoothstep(0.95, 0.3, q.y) * (0.4 + 0.6 * scuffNoise(q.zy * 14.0));
  return vec3(scratch, metal, dirt);
}`;

export function scuffPatch(m, u) {
  return patch(
    m,
    (shader) => {
      shader.uniforms.uWear = u.uWear;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vScuffPos;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvScuffPos = position;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\nvarying vec3 vScuffPos;\nuniform float uWear;\n${SCUFF}`)
        .replace(
          '#include <metalnessmap_fragment>',
          `#include <metalnessmap_fragment>
vec3 scuff = scuffAt(vScuffPos);
diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.11, 0.105, 0.1), scuff.x * 0.9);
diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.5, 0.5, 0.52), scuff.y * 0.8);
diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.09, 0.075, 0.06), scuff.z);
roughnessFactor = mix(roughnessFactor, 0.75, max(scuff.x, scuff.z));
metalnessFactor = mix(metalnessFactor, scuff.y, max(scuff.x, scuff.z));`,
        )
        .replace(
          '#include <lights_physical_fragment>',
          `#include <lights_physical_fragment>
#ifdef USE_CLEARCOAT
material.clearcoat *= 1.0 - max(scuff.x, scuff.z);
#endif`,
        );
    },
    'scuff',
  );
}
