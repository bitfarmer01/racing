// Light from headlamps and street lamps, added to every lit material
// through three's own light loop so it shades paint, leather, bark and
// asphalt alike. Costs nothing while it is off: one branch on a uniform.

import * as THREE from 'three';

let done = false;

export function installNightLights() {
  if (done) return;
  done = true;
  THREE.ShaderChunk.lights_pars_begin += /* glsl */ `
#ifdef USE_FOG
#ifndef HAVE_DARK
#define HAVE_DARK
uniform float uDark;
#endif
uniform vec4 uBeamPos[8];
uniform vec3 uBeamDir[8];
#ifdef LAMP_LIT
uniform vec4 uLampPos[8];
#endif
#endif`;
  THREE.ShaderChunk.lights_fragment_begin += /* glsl */ `
#if defined( USE_FOG ) && defined( RE_Direct )
if (uDark > 0.0) {
  for (int i = 0; i < 8; i++) {
    vec4 bp = uBeamPos[i];
    if (bp.w <= 0.0) continue;
    vec3 d = vFogWorld - bp.xyz;
    float r2 = dot(d, d);
    if (r2 > 12000.0) continue;
    float r = sqrt(r2);
    vec3 dir = d / max(r, 0.01);
    float c = dot(dir, uBeamDir[i]);
    if (c < 0.8) continue;
    // Dipped beam: a hot core, a wide spill, and a cut-off along the top.
    float up = dir.y - uBeamDir[i].y;
    float beam = (smoothstep(0.955, 0.998, c) + 0.1 * smoothstep(0.82, 0.96, c)) * (1.0 - 0.9 * smoothstep(0.07, 0.2, up));
    // Falls off slower than nature allows, so the road ahead can be read.
    float e = beam * bp.w * 2300.0 / (60.0 + r2 * 0.55 + r * 9.0) * (0.3 + 0.7 * smoothstep(2.0, 14.0, r));
    if (e < 0.01) continue;
#ifdef LAMP_LIT
    e = min(e, 2.6);
#endif
    // Lit as if from a little higher up: grazing light alone would leave
    // the road black.
    vec3 from = normalize(bp.xyz + vec3(0.0, 2.2 + r * 0.2, 0.0) - vFogWorld);
    directLight.direction = normalize((viewMatrix * vec4(from, 0.0)).xyz);
    directLight.color = vec3(1.0, 0.94, 0.84) * e;
    directLight.visible = true;
    RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
  }
}
#ifdef LAMP_LIT
for (int i = 0; i < 8; i++) {
  vec4 lp = uLampPos[i];
  if (lp.w <= 0.0) continue;
  vec3 d = lp.xyz - vFogWorld;
  float r2 = dot(d, d);
  if (r2 > 1600.0) continue;
  directLight.direction = normalize((viewMatrix * vec4(d, 0.0)).xyz);
  directLight.color = vec3(1.0, 0.68, 0.38) * lp.w * 620.0 / (24.0 + r2) * (1.0 - r2 / 1600.0);
  directLight.visible = true;
  RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
}
#endif
#endif`;
}
