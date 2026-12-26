// Instanced scenery with levels of detail.
//
// A Field owns every instance of one model on the circuit. Close to the
// camera it draws the full mesh, gathered each time the camera has moved a
// little into one instanced draw per material; further out it draws flat
// impostors (a picture of the same model baked at load) that turn to face
// the camera. Small things have no far version and simply stop.

import * as THREE from 'three';

const CELL = 48;

export class Field {
  // items: [{matrix: Matrix4, prop: [tint, phase, scale, lamp]}]
  constructor({ geometry, materials, depth = null, items, near = 90, far = null, cast = true, receive = true, behind = 30, name = '' }) {
    this.near = near;
    this.behind = behind;
    this.group = new THREE.Group();
    this.group.name = name;
    const n = items.length;
    this.mat = new Float32Array(n * 16);
    this.prop = new Float32Array(n * 4);
    this.cells = new Map();
    items.forEach((it, i) => {
      this.mat.set(it.matrix.elements, i * 16);
      this.prop.set(it.prop, i * 4);
      const key = this.key(it.matrix.elements[12], it.matrix.elements[14]);
      if (!this.cells.has(key)) this.cells.set(key, []);
      this.cells.get(key).push(i);
    });
    // How many can be close at once: the busiest neighbourhood of cells.
    let cap = 0;
    const reach = Math.ceil(near / CELL);
    for (const key of this.cells.keys()) {
      const [cx, cz] = key.split(',').map(Number);
      let c = 0;
      for (let x = -reach; x <= reach; x++) for (let z = -reach; z <= reach; z++) c += this.cells.get(`${cx + x},${cz + z}`)?.length || 0;
      cap = Math.max(cap, c);
    }
    cap = Math.min(n, Math.ceil(cap * 1.4) + 8);
    const mesh = new THREE.InstancedMesh(geometry, materials, cap);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.attr = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('aProp', this.attr);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = cast;
    mesh.receiveShadow = receive;
    if (depth) mesh.customDepthMaterial = depth;
    this.mesh = mesh;
    this.cap = cap;
    this.group.add(mesh);
    if (far) this.addFar(far, items);
    this.last = new THREE.Vector3(1e9, 0, 0);
    this.lastDir = new THREE.Vector3();
  }

  key(x, z) {
    return `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
  }

  // Impostors: static instanced quads in coarse cells, so whole groves off
  // screen cost nothing. The shader hides those the near mesh covers.
  addFar({ geometry, material, cell = 420 }, items) {
    const buckets = new Map();
    items.forEach((it, i) => {
      const e = it.matrix.elements;
      const key = `${Math.floor(e[12] / cell)},${Math.floor(e[14] / cell)}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(i);
    });
    for (const list of buckets.values()) {
      const g = new THREE.InstancedBufferGeometry();
      g.index = geometry.index;
      for (const [k, a] of Object.entries(geometry.attributes)) g.setAttribute(k, a);
      const pos = new Float32Array(list.length * 4);
      const prop = new Float32Array(list.length * 4);
      const box = new THREE.Box3();
      const p = new THREE.Vector3();
      list.forEach((i, j) => {
        const e = items[i].matrix.elements;
        const s = Math.hypot(e[0], e[1], e[2]);
        pos.set([e[12], e[13], e[14], s], j * 4);
        prop.set(items[i].prop, j * 4);
        box.expandByPoint(p.set(e[12], e[13], e[14]));
      });
      g.setAttribute('iPos', new THREE.InstancedBufferAttribute(pos, 4));
      g.setAttribute('aProp', new THREE.InstancedBufferAttribute(prop, 4));
      g.instanceCount = list.length;
      box.expandByScalar(16);
      g.boundingBox = box;
      g.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
      const m = new THREE.Mesh(g, material);
      m.castShadow = false;
      m.receiveShadow = false;
      m.name = `${this.group.name}-far`;
      this.group.add(m);
    }
  }

  // Re-gathers the near instances if the camera has moved or turned enough.
  update(pos, dir) {
    if (this.last.distanceToSquared(pos) < 9 && this.lastDir.dot(dir) > 0.995) return;
    this.last.copy(pos);
    this.lastDir.copy(dir);
    const R = this.near + 3;
    const R2 = R * R;
    const reach = Math.ceil(R / CELL);
    const cx = Math.floor(pos.x / CELL);
    const cz = Math.floor(pos.z / CELL);
    const out = this.mesh.instanceMatrix.array;
    const pr = this.attr.array;
    let n = 0;
    for (let x = cx - reach; x <= cx + reach; x++) {
      for (let z = cz - reach; z <= cz + reach; z++) {
        const list = this.cells.get(`${x},${z}`);
        if (!list) continue;
        for (const i of list) {
          const dx = this.mat[i * 16 + 12] - pos.x;
          const dz = this.mat[i * 16 + 14] - pos.z;
          const d2 = dx * dx + dz * dz;
          if (d2 > R2 || n >= this.cap) continue;
          // Drop what is well behind or far outside the view cone, keeping a
          // margin so shadows still fall into the frame.
          const along = dx * dir.x + dz * dir.z;
          if (along < -this.behind) continue;
          const across = Math.abs(dx * dir.z - dz * dir.x);
          if (across > 26 + Math.max(along, 0) * 1.75) continue;
          out.set(this.mat.subarray(i * 16, i * 16 + 16), n * 16);
          pr.set(this.prop.subarray(i * 4, i * 4 + 4), n * 4);
          n++;
        }
      }
    }
    this.mesh.count = n;
    this.mesh.visible = n > 0;
    for (const [a, k] of [
      [this.mesh.instanceMatrix, 16],
      [this.attr, 4],
    ]) {
      a.clearUpdateRanges();
      a.addUpdateRange(0, n * k);
      a.needsUpdate = true;
    }
  }

  dispose() {
    this.group.traverse((o) => o.geometry && o.geometry.dispose());
  }
}

// Photographs a model from the side at load: albedo (sqrt) with coverage,
// and its normals, for the far version of a tree. The model spans
// [-half, half] across and [0, height] up.
export function bakeImpostor(renderer, geometry, albedoMats, half, height, size = 384) {
  const scene = new THREE.Scene();
  const cam = new THREE.OrthographicCamera(-half, half, height, 0, 0.1, 100);
  cam.position.set(0, 0, 50);
  cam.lookAt(0, 0, 0);
  const make = () => {
    const t = new THREE.WebGLRenderTarget(size, size, { type: THREE.UnsignedByteType, samples: 4 });
    t.texture.generateMipmaps = true;
    t.texture.minFilter = THREE.LinearMipmapLinearFilter;
    t.texture.anisotropy = 4;
    return t;
  };
  const targets = [make(), make()];
  const prevT = renderer.getRenderTarget();
  const prevC = renderer.getClearColor(new THREE.Color());
  const prevA = renderer.getClearAlpha();
  const auto = renderer.shadowMap.autoUpdate;
  renderer.shadowMap.autoUpdate = false;
  const mesh = new THREE.Mesh(geometry, albedoMats);
  mesh.frustumCulled = false;
  scene.add(mesh);
  targets.forEach((t, k) => {
    for (const m of albedoMats) m.uniforms.uMode.value = k;
    renderer.setRenderTarget(t);
    renderer.setClearColor(k === 0 ? 0x1a2410 : 0x8080ff, 0);
    renderer.clear(true, true, false);
    renderer.render(scene, cam);
  });
  renderer.setRenderTarget(prevT);
  renderer.setClearColor(prevC, prevA);
  renderer.shadowMap.autoUpdate = auto;
  return { color: targets[0].texture, normal: targets[1].texture, half, height, targets };
}

// The unlit material a model wears while it is photographed.
export function albedoMaterial({ map = null, color = 0xffffff, squared = true, cut = 0.4 }) {
  return new THREE.ShaderMaterial({
    uniforms: { map: { value: map }, uColor: { value: new THREE.Color(color) }, uMode: { value: 0 }, uHasMap: { value: map ? 1 : 0 }, uCut: { value: cut }, uSq: { value: squared ? 1 : 0 } },
    vertexShader: /* glsl */ `
attribute float aSway;
varying vec2 vUv2;
varying vec3 vN;
varying float vS;
void main() { vUv2 = uv; vN = normal; vS = aSway; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */ `
uniform sampler2D map;
uniform vec3 uColor;
uniform float uMode, uHasMap, uCut;
varying vec2 vUv2;
varying vec3 vN;
varying float vS;
void main() {
  vec4 t = uHasMap > 0.5 ? texture2D(map, vUv2) : vec4(1.0);
  if (t.a < uCut) discard;
  if (uMode < 0.5) gl_FragColor = vec4(sqrt(t.rgb * t.rgb * uColor * mix(0.5, 1.0, vS)), 1.0);
  else gl_FragColor = vec4(normalize(vN) * 0.5 + 0.5, 1.0);
}`,
    side: THREE.DoubleSide,
  });
}

// One upright quad; the shader turns it to the camera and sizes it.
export function impostorQuad() {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, 0, 0, 1, 0, 0, 1, 1, 0, -1, 1, 0], 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  return g;
}
