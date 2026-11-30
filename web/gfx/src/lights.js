// The sun: one directional light with a high-resolution soft shadow that
// follows the camera, fading out at its edge so there is no seam where the
// shadowed area ends.

import * as THREE from 'three';
import { ATMO } from './atmosphere.js';

const SHADOW_HALF = 85; // metres either side of the shadow centre
const SHADOW_DEPTH = 600;

let patched = false;

// Fade shadows to nothing over the outer part of the shadow map.
export function installShadowFade() {
  if (patched) return;
  patched = true;
  const chunk = THREE.ShaderChunk.shadowmap_pars_fragment;
  const marker = '\t\t\treturn mix( 1.0, shadow, shadowIntensity );\n\n\t\t}\n\n\t#elif defined( SHADOWMAP_TYPE_VSM )';
  if (!chunk.includes(marker)) return;
  THREE.ShaderChunk.shadowmap_pars_fragment = chunk.replace(
    marker,
    `\t\t\tvec2 edgeD = abs( shadowCoord.xy - 0.5 ) * 2.0;
\t\t\tfloat edgeFade = 1.0 - smoothstep( 0.78, 0.98, max( edgeD.x, edgeD.y ) );
\t\t\treturn mix( 1.0, shadow, shadowIntensity * edgeFade );\n\n\t\t}\n\n\t#elif defined( SHADOWMAP_TYPE_VSM )`,
  );
}

export class Sun {
  constructor(scene, quality) {
    this.light = new THREE.DirectionalLight(0xffffff, 3);
    this.light.castShadow = true;
    const s = this.light.shadow;
    const size = quality >= 2 ? 4096 : 2048;
    s.mapSize.set(size, size);
    s.camera.left = -SHADOW_HALF;
    s.camera.right = SHADOW_HALF;
    s.camera.top = SHADOW_HALF;
    s.camera.bottom = -SHADOW_HALF;
    s.camera.near = 1;
    s.camera.far = SHADOW_DEPTH;
    s.bias = -0.00012;
    s.normalBias = 0.035;
    s.radius = 2.4;
    s.camera.updateProjectionMatrix();
    scene.add(this.light);
    scene.add(this.light.target);
    // A faint fill from the sky's bounce off the ground, opposite the sun:
    // keeps the undersides of bikes and riders from going flat black.
    this.bounce = new THREE.DirectionalLight(0xffffff, 0);
    scene.add(this.bounce);
    scene.add(this.bounce.target);
    this._centre = new THREE.Vector3();
    this._tmp = new THREE.Vector3();
    this._fwd = new THREE.Vector3();
  }

  setTheme(theme) {
    const c = ATMO.uSunColor.value;
    // Sun colour in the theme is HDR radiance; three wants colour * intensity.
    const max = Math.max(c.r, c.g, c.b, 1e-4);
    this.light.color.setRGB(c.r / max, c.g / max, c.b / max);
    this.light.intensity = max;
    const g = ATMO.uGround.value;
    const gm = Math.max(g.r, g.g, g.b, 1e-4);
    this.bounce.color.setRGB(g.r / gm, g.g / gm, g.b / gm);
    this.bounce.intensity = gm * 0.25;
  }

  // Centre the shadow ahead of the camera and snap it to whole texels so
  // the edges of shadows do not crawl as the camera moves.
  update(camera) {
    const dir = ATMO.uSunDir.value;
    camera.getWorldDirection(this._fwd);
    this._fwd.y = 0;
    if (this._fwd.lengthSq() > 1e-6) this._fwd.normalize();
    this._centre.copy(camera.position).addScaledVector(this._fwd, SHADOW_HALF * 0.55);
    const light = this.light;
    // Light-space basis.
    const z = dir;
    const x = this._tmp.set(0, 1, 0).cross(z);
    if (x.lengthSq() < 1e-6) x.set(1, 0, 0);
    x.normalize();
    const y = new THREE.Vector3().crossVectors(z, x);
    const texel = (SHADOW_HALF * 2) / light.shadow.mapSize.x;
    const cx = Math.round(this._centre.dot(x) / texel) * texel;
    const cy = Math.round(this._centre.dot(y) / texel) * texel;
    const cz = this._centre.dot(z);
    const snapped = new THREE.Vector3().addScaledVector(x, cx).addScaledVector(y, cy).addScaledVector(z, cz);
    light.target.position.copy(snapped);
    light.position.copy(snapped).addScaledVector(dir, SHADOW_DEPTH * 0.5);
    light.target.updateMatrixWorld();
    light.updateMatrixWorld();
    this.bounce.position.set(-dir.x, 0.35, -dir.z).normalize().multiplyScalar(10).add(camera.position);
    this.bounce.target.position.copy(camera.position);
    this.bounce.target.updateMatrixWorld();
  }
}
