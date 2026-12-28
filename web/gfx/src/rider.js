// The rider's body: one skinned mesh of a person in race leathers, built by
// tools/build_rider.py from the MakeHuman base mesh (CC0). bike.js poses
// named joints (torso, upper arm, forearm...) exactly as it always has; the
// skin reads how far each has moved from the pose the body was modelled in
// and bends to follow, so anything that moves the joints moves the body.

import * as THREE from 'three';
import { withAtmosphere } from './atmosphere.js';
import { patch } from './materials.js';
import { WORLD_UNIFORMS } from './world.js';

const ASSETS = { rider: null, panels: null, relief: null };

// Fetches the body and its two maps; call once before the first bike.
export async function loadRider(base) {
  const [bin, panels, relief] = await Promise.all([
    fetch(new URL('rider.bin', base)).then((r) => {
      if (!r.ok) throw new Error(`rider.bin: ${r.status}`);
      return r.arrayBuffer();
    }),
    texture(new URL('rider-panels.webp', base)),
    texture(new URL('rider-relief.webp', base)),
  ]);
  const n = new DataView(bin).getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(bin, 4, n)));
  const at = 4 + n;
  ASSETS.lods = head.lods.map((l) => {
    const g = new THREE.BufferGeometry();
    const pos = new Float32Array(l.verts * 3);
    const q = new Int16Array(bin, at + l.pos, l.verts * 3);
    for (let i = 0; i < pos.length; i++) pos[i] = q[i] / 16000;
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Int8Array(bin, at + l.nrm, l.verts * 3), 3, true));
    g.setAttribute('uv', new THREE.BufferAttribute(new Uint16Array(bin, at + l.uv, l.verts * 2), 2, true));
    g.setAttribute('skinIndex', new THREE.BufferAttribute(new Uint8Array(bin, at + l.bone, l.verts * 4), 4));
    g.setAttribute('skinWeight', new THREE.BufferAttribute(new Uint8Array(bin, at + l.wt, l.verts * 4), 4, true));
    g.setIndex(new THREE.BufferAttribute(new Uint16Array(bin, at + l.idx, l.tris * 3), 1));
    return g;
  });
  ASSETS.bones = head.bones;
  ASSETS.panels = panels;
  ASSETS.relief = relief;
}

async function texture(url) {
  const t = await new THREE.TextureLoader().loadAsync(url.href);
  t.colorSpace = THREE.NoColorSpace;
  t.anisotropy = 8;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  return t;
}

// Leathers in the rider's colours: the panel map says where the bike's
// paint, black stretch material and white trim go; the rest is the
// rider's own leather. The relief map carries seams, ribs and creases, with
// a fine leather grain over it.
export function suitMaterial(tex, u) {
  const m = new THREE.MeshPhysicalMaterial({
    roughness: 0.5,
    metalness: 0,
    clearcoat: 0.3,
    clearcoatRoughness: 0.42,
    sheen: 0.35,
    sheenRoughness: 0.5,
    sheenColor: 0x555555,
    normalMap: ASSETS.relief,
    normalScale: new THREE.Vector2(1.25, 1.25),
  });
  m.defines.LAMP_LIT = '';
  return patch(
    m,
    (shader) => {
      Object.assign(shader.uniforms, { tPanels: { value: ASSETS.panels }, tGrain: { value: tex.leather.normal }, uPaint: u.uPaint, uLeather: u.uAccent, uWet: WORLD_UNIFORMS.uWet });
      shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\nvarying vec2 vSuitUv;').replace('#include <uv_vertex>', '#include <uv_vertex>\nvSuitUv = uv;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
varying vec2 vSuitUv;
uniform sampler2D tPanels, tGrain;
uniform vec3 uPaint, uLeather;
uniform float uWet;
float suitAo = 1.0;`)
        .replace('#include <map_fragment>', `vec3 pan = texture2D(tPanels, vSuitUv).rgb;
vec4 grain = texture2D(tGrain, vSuitUv * 26.0);
{
  vec3 c = uLeather;
  c = mix(c, vec3(0.018, 0.018, 0.021), pan.g);
  c = mix(c, uPaint, pan.r);
  c = mix(c, vec3(0.78), pan.b);
  suitAo = texture2D(normalMap, vSuitUv).b;
  diffuseColor.rgb = c * (0.86 + 0.2 * grain.a) * (0.45 + 0.55 * suitAo);
}`)
        .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = mix(mix(0.46, 0.62, pan.g) + (0.5 - grain.a) * 0.12, 0.16, uWet * 0.75);')
        .replace('#include <normal_fragment_maps>', `{
  vec4 rel = texture2D(normalMap, vSuitUv);
  vec3 mapN = vec3(rel.xy * 2.0 - 1.0 + (grain.xy * 2.0 - 1.0) * 0.16, 0.0);
  mapN.z = sqrt(max(0.05, 1.0 - dot(mapN.xy, mapN.xy)));
  mapN.xy *= normalScale;
  normal = normalize(tbn * mapN);
}`)
        .replace('#include <aomap_fragment>', 'reflectedLight.indirectDiffuse *= suitAo;\nreflectedLight.indirectSpecular *= suitAo;');
    },
    'suit',
  );
}

const _q = new THREE.Quaternion();
const _id = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Vector3();

export class RiderSkin {
  constructor(bike, material) {
    this.bones = ASSETS.bones.map((name) => {
      const b = new THREE.Bone();
      b.name = name;
      b.matrixAutoUpdate = false;
      return b;
    });
    this.skeleton = new THREE.Skeleton(this.bones, this.bones.map(() => new THREE.Matrix4()));
    // Near and far meshes on the same skeleton.
    this.meshes = ASSETS.lods.map((g, i) => {
      const mesh = new THREE.SkinnedMesh(g, material);
      mesh.bindMode = THREE.DetachedBindMode;
      mesh.bind(this.skeleton, new THREE.Matrix4());
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.name = i ? 'riderFar' : 'rider';
      mesh.visible = i === 0;
      return mesh;
    });
    this.joints = this.bones.map((b) => jointFor(bike, b.name));
    this.inverse = this.joints.map((j) => j.matrix.clone().invert());
    // Wrist and ankle in the modelled pose: hands and feet turn about them.
    this.pivot = this.bones.map((b) => {
      const L = bike.limbs[b.name.endsWith('R') ? 1 : 0];
      if (b.name.startsWith('hand')) return new THREE.Vector3(0, 1, 0).applyMatrix4(L.fore.matrix);
      if (b.name.startsWith('foot')) return new THREE.Vector3(0, 1, 0).applyMatrix4(L.shin.matrix);
      return null;
    });
  }

  // Shows the near or the far body.
  setLod(far) {
    this.meshes[0].visible = !far;
    this.meshes[1].visible = far;
  }

  update() {
    for (let i = 0; i < this.bones.length; i++) {
      const m = this.bones[i].matrixWorld.multiplyMatrices(this.joints[i].matrix, this.inverse[i]);
      const c = this.pivot[i];
      if (!c) continue;
      // Hands stay square to the bar and feet flat on the pegs while the
      // limb shifts a little; in a punch, a kick or a fall they go with it.
      m.decompose(_p, _q, _s);
      const turn = 2 * Math.acos(Math.min(1, Math.abs(_q.w)));
      const k = THREE.MathUtils.smoothstep(turn, 0.3, 0.85);
      _c.copy(c).applyMatrix4(m);
      _q.slerp(_id, 1 - k);
      m.makeRotationFromQuaternion(_q);
      _p.copy(c).applyMatrix4(m);
      m.setPosition(_c.sub(_p));
    }
  }
}

function jointFor(bike, name) {
  if (name === 'pelvis') return bike.pelvis;
  if (name === 'torso') return bike.torso;
  if (name === 'head') return bike.helmet;
  const L = bike.limbs[name.endsWith('R') ? 1 : 0];
  return { upper: L.upper, fore: L.fore, hand: L.glove, thigh: L.thigh, shin: L.shin, foot: L.boot }[name.slice(0, -1)];
}
