// Material helpers shared by props, bikes and riders.

import * as THREE from 'three';
import { withAtmosphere } from './atmosphere.js';

// Cut-out leaves and wires use alpha-to-coverage for smooth edges, which
// needs a multisampled target; the light path has none and cuts hard.
let msaa = true;
export function setMsaa(on) {
  msaa = on;
}
export function cutout(material) {
  material.alphaToCoverage = msaa;
  return material;
}

// Chain an onBeforeCompile patch after any existing one.
export function patch(material, fn, key) {
  const prev = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    if (prev) prev.call(material, shader, renderer);
    fn(shader, renderer);
  };
  const prevKey = material.customProgramCacheKey;
  material.customProgramCacheKey = () => `${prevKey ? prevKey.call(material) : ''}|${key}`;
  return material;
}

// Uses a baked colour/normal pair (bake.js packing) as a PBR surface:
// colour rgb is sqrt(albedo), a roughness; normal rg tangent normal, b AO.
// `tint` multiplies the albedo; `scale` repeats the texture.
export function packed(material, { color, normal, scale = 1, normalScale = 1, ao = 1, roughMul = 1 }) {
  material.map = color;
  if (normal) material.normalMap = normal;
  const u = {
    uPackScale: { value: scale instanceof THREE.Vector2 ? scale : new THREE.Vector2(scale, scale) },
    uPackNormal: { value: normalScale },
    uPackAo: { value: ao },
    uPackRough: { value: roughMul },
  };
  material.userData.packed = u;
  return patch(
    material,
    (shader) => {
      Object.assign(shader.uniforms, u);
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
uniform vec2 uPackScale;
uniform float uPackNormal, uPackAo, uPackRough;
float packedRough = 1.0;
float packedAo = 1.0;`,
        )
        .replace(
          '#include <map_fragment>',
          `{
  vec4 pc = texture2D( map, vMapUv * uPackScale );
  diffuseColor.rgb *= pc.rgb * pc.rgb;
  packedRough = pc.a;
}`,
        )
        .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = clamp( roughness * mix( 1.0, packedRough, uPackRough ), 0.03, 1.0 );')
        .replace(
          '#include <normal_fragment_maps>',
          normal
            ? `{
  vec4 pn = texture2D( normalMap, vNormalMapUv * uPackScale );
  vec3 mapN = vec3( ( pn.xy * 2.0 - 1.0 ) * normalScale * uPackNormal, 0.0 );
  mapN.z = sqrt( max( 1.0 - dot( mapN.xy, mapN.xy ), 0.0 ) );
  normal = normalize( tbn * mapN );
  packedAo = mix( 1.0, pn.b, uPackAo );
}`
            : '',
        )
        .replace(
          '#include <aomap_fragment>',
          `{
  reflectedLight.indirectDiffuse *= packedAo;
  #if defined( USE_ENVMAP ) && defined( STANDARD )
    float dotNVao = saturate( dot( geometryNormal, geometryViewDir ) );
    reflectedLight.indirectSpecular *= computeSpecularOcclusion( dotNVao, packedAo, material.roughness );
  #endif
}`,
        );
    },
    `packed${normal ? 'N' : ''}`,
  );
}

// Standard material wired into the atmosphere (haze).
export function std(params) {
  return withAtmosphere(new THREE.MeshStandardMaterial(params));
}

export function phys(params) {
  return withAtmosphere(new THREE.MeshPhysicalMaterial(params));
}
