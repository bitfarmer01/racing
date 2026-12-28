// The three.js renderer and the game object loader.js drives. The race
// itself (physics, AI, fights, season) is the Rust simulation compiled to
// wasm (web/pkg-three); each frame it hands over a flat array of camera,
// bikes and particles, and once per circuit the static world.
//
// This module mirrors the wasm `Game` API the classic renderer exports, so
// the page drives either one the same way.

import * as THREE from 'three';
import { ATMO, SkyDome, installFogChunks, makeEnvironment, setTheme as setAtmosphere } from './atmosphere.js';
import { Baker, CARDS, GROUND_LAYERS, LAYERS, SINGLES } from './bake.js';
import { Bikes } from './bike.js';
import { F, T, VERTEX_STRIDE } from './layout.js';
import { loadMachine } from './machine.js';
import { loadRider } from './rider.js';
import { Sun, installShadowFade } from './lights.js';
import { setMsaa } from './materials.js';
import { Particles } from './particles.js';
import { Post } from './post.js';
import { PROP_UNIFORMS, PropLibrary, buildProps } from './props.js';
import { Water } from './water.js';
import { installNightLights } from './night.js';
import { CONDITIONS, Weather, conditionTheme } from './weather.js';
import {
  WORLD_UNIFORMS,
  barrierMaterial,
  buildWorld,
  groundMaterial,
  kerbMaterial,
  plainMaterial,
  roadMaterial,
  setWorldTheme,
} from './world.js';

const FAR = 9000;

function pickQuality() {
  const q = new URLSearchParams(globalThis.location?.search || '').get('quality');
  if (q === 'low') return 1;
  if (q === 'high') return 2;
  // Phones and small integrated GPUs get the lighter path.
  const mobile = /Android|iPhone|iPad|Mobile/i.test(globalThis.navigator?.userAgent || '');
  return mobile ? 1 : 2;
}

class Gfx {
  constructor(canvas) {
    const renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: false,
      powerPreference: 'high-performance',
      stencil: false,
      depth: true,
      alpha: false,
    });
    if (!renderer.capabilities.isWebGL2) throw new Error('WebGL2 is not available');
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.setPixelRatio(1);
    this.renderer = renderer;
    this.quality = pickQuality();
    setMsaa(this.quality >= 2);
    installFogChunks();
    installNightLights();
    installShadowFade();

    const scene = new THREE.Scene();
    // Only switches the fog chunks on: the haze itself is atmosphere.js.
    scene.fog = new THREE.Fog(0x000000, 1, 2);
    this.scene = scene;
    this.camera = new THREE.PerspectiveCamera(60, 1, 0.3, FAR);
    this.sky = new SkyDome();
    scene.add(this.sky);
    this.sun = new Sun(scene, this.quality);

    // Bake every surface texture on the GPU, once.
    const baker = new Baker(renderer);
    const size = this.quality >= 2 ? 1024 : 512;
    const ground = baker.layers(GROUND_LAYERS, LAYERS, size);
    const tex = { cards: {} };
    for (const [name, def] of Object.entries(SINGLES)) tex[name] = baker.single(def, def.size || 512, def.height || def.size || 512);
    for (const [name, body] of Object.entries(CARDS)) tex.cards[name] = baker.card(body, 512);
    this.tex = tex;
    WORLD_UNIFORMS.tGroundC.value = ground.color;
    WORLD_UNIFORMS.tGroundN.value = ground.normal;
    this.materials = {
      ground: groundMaterial(),
      road: roadMaterial(),
      kerb: kerbMaterial(),
      barrier: barrierMaterial(),
      plain: plainMaterial(),
    };

    this.library = new PropLibrary(renderer, tex, this.quality);
    this.bikes = new Bikes(scene, tex);
    this.particles = new Particles(scene);
    this.weather = new Weather(scene, this.quality);
    this.post = new Post(renderer, scene, this.camera, this.quality);

    this.world = null;
    this.props = null;
    this.water = null;
    this.env = null;
    this.version = -1;
    this.width = 1;
    this.height = 1;
    this.scale = 1;
    this.lastCam = new THREE.Vector3();
    this.stats = [0, 0, 0];
  }

  // ------------------------------------------------------------ world --

  loadWorld(w) {
    const data = {
      vertices: w.vertices,
      attrs: w.attrs,
      indices: w.indices,
      ranges: w.ranges,
      props: w.props,
      tufts: w.tufts,
      theme: w.theme,
    };
    w.free();
    if (this.world) {
      this.scene.remove(this.world);
      this.world.traverse((m) => m.geometry && m.geometry.dispose());
    }
    if (this.props) {
      this.scene.remove(this.props.group);
      this.props.dispose();
    }
    if (this.water) {
      this.scene.remove(this.water);
      this.water.dispose();
      this.water = null;
    }
    // The hour and the weather are laid over the circuit's own look.
    this.baseTheme = data.theme;
    const theme = conditionTheme(data.theme, this.weather.now);
    this.theme = theme;
    this.weather.setProps(data.props);
    this.setLight();

    this.world = buildWorld(data, this.materials);
    this.scene.add(this.world);
    this.props = buildProps(data, this.library, theme);
    this.scene.add(this.props.group);

    // Water: the flat sheet the circuit exports at the theme's level.
    const r = data.ranges;
    if (r[5] > 0) {
      const tri = data.indices.subarray(r[4], r[4] + r[5]);
      const pos = new Float32Array(tri.length * 3);
      for (let i = 0; i < tri.length; i++) {
        const o = tri[i] * VERTEX_STRIDE;
        pos[i * 3] = data.vertices[o];
        pos[i * 3 + 1] = theme[T.WATER_LEVEL];
        pos[i * 3 + 2] = data.vertices[o + 2];
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.computeBoundingSphere();
      this.water = new Water(g, this.renderer, this.tex.water.normal);
      this.water.setLevel(theme[T.WATER_LEVEL]);
      this.water.setColor(theme, T.WATER_COLOR);
      this.water.setSize(this.width, this.height);
      this.scene.add(this.water);
    }

    this.setAmbient();
    this.cut = true;
  }

  // Everything the theme drives that needs no new geometry.
  setLight() {
    const theme = this.theme;
    setAtmosphere(theme);
    setWorldTheme(theme);
    this.weather.apply();
    this.sun.setTheme(theme);
    PROP_UNIFORMS.uLampGlow.value = WORLD_UNIFORMS.uLamp.value;
  }

  setAmbient() {
    const theme = this.theme;
    // Image-based light from this circuit's sky.
    if (this.env) this.env.dispose();
    this.env = makeEnvironment(this.renderer);
    this.scene.environment = this.env;
    // The canyon road lies in shade at dusk: lean on the bright sky there.
    const { rain, night } = this.weather.now;
    this.scene.environmentIntensity = night ? 0.95 : rain ? 0.95 : [0.68, 0.62, 1.15][theme[T.LANDFORM]];

    this.post.setTheme([theme[T.GRADE], theme[T.GRADE + 1], theme[T.GRADE + 2]], theme[T.LANDFORM], theme[T.EXPOSURE]);
    this.post.setWet(this.weather.now.rain > 0, this.weather.now.night > 0);
  }

  // 'clear', 'rain', 'night' or 'night-rain'.
  setConditions(name) {
    const w = this.weather;
    if (!CONDITIONS[name] || name === w.name) return;
    w.name = name;
    w.now = CONDITIONS[name];
    if (!this.baseTheme) return;
    this.theme = conditionTheme(this.baseTheme, w.now);
    this.setLight();
    if (this.water) this.water.setColor(this.theme, T.WATER_COLOR);
    this.setAmbient();
  }

  // ------------------------------------------------------------- size --

  resize(w, h) {
    this.width = w;
    this.height = h;
    this.applySize();
  }

  setScale(s) {
    this.scale = Math.min(1, Math.max(0.35, s));
    this.applySize();
  }

  applySize() {
    const w = Math.max(1, Math.round(this.width * this.scale));
    const h = Math.max(1, Math.round(this.height * this.scale));
    this.post.setSize(w, h);
    this.camera.aspect = w / h;
    if (this.water) this.water.setSize(w, h);
  }

  // ------------------------------------------------------------ frame --

  render(f, dt) {
    const cam = this.camera;
    cam.position.set(f[F.CAM_POS], f[F.CAM_POS + 1], f[F.CAM_POS + 2]);
    cam.up.set(f[F.CAM_UP], f[F.CAM_UP + 1], f[F.CAM_UP + 2]);
    cam.lookAt(f[F.CAM_TARGET], f[F.CAM_TARGET + 1], f[F.CAM_TARGET + 2]);
    cam.fov = THREE.MathUtils.radToDeg(f[F.FOV]);
    cam.near = Math.max(0.05, f[F.NEAR]);
    // Lets tests and a future photo mode frame the scene their own way.
    if (this.cameraHook) this.cameraHook(cam, f);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
    const jump = cam.position.distanceTo(this.lastCam) > 25;
    this.lastCam.copy(cam.position);

    const time = f[F.TIME];
    ATMO.uTime.value = time;
    PROP_UNIFORMS.uStartLights.value = f[F.START_LIGHTS];
    this.bikes.update(f);
    this.weather.update(f, cam, dt, this.height * this.scale);
    this.particles.update(f, this.weather.spray);
    this.sun.update(cam);
    this.props.update(cam);

    if (this.water) {
      if (this.quality >= 2) this.water.updateReflection(this.scene, cam, [this.sky, this.particles.smoke.mesh, this.particles.glow.mesh, this.weather.rain]);
      else this.water.material.uniforms.uHasRefl.value = 0;
    }

    const info = this.renderer.info;
    info.autoReset = false;
    info.reset();
    this.post.render(cam, dt, {
      boost: f[F.BOOST],
      impact: f[F.IMPACT],
      time,
      cut: this.cut || jump,
    });
    this.cut = false;
    this.stats = [info.render.calls, info.render.triangles, 0];
  }
}

// ------------------------------------------------------- the game API --

let wasm = null;

export default async function init() {
  if (wasm) return;
  const url = new URL('../pkg-three/racing_web.js', import.meta.url).href;
  wasm = await import(/* @vite-ignore */ url);
  await wasm.default();
}

export function track_list() {
  return wasm.track_list();
}

export function style_css(slug) {
  return wasm.style_css(slug);
}

export function backend_name() {
  return 'three.js';
}

export class Game {
  static async boot(canvas, slug) {
    if (!wasm) await init();
    const assets = new URL('./assets/', import.meta.url);
    await Promise.all([loadMachine(assets), loadRider(assets)]);
    const g = new Game();
    g.gfx = new Gfx(canvas);
    g.sim = new wasm.Sim(slug || '');
    g.gfx.resize(canvas.width, canvas.height);
    g.syncWorld();
    // Draw one frame so the first visible frame has compiled shaders.
    g.gfx.render(g.sim.frame_state(), 1 / 60);
    return g;
  }

  syncWorld() {
    const v = this.sim.world_version();
    if (v !== this.gfx.version) {
      this.gfx.version = v;
      this.gfx.loadWorld(this.sim.world());
    }
  }

  backend() {
    return 'three.js (WebGL2)';
  }

  adapter() {
    const gl = this.gfx.renderer.getContext();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  }

  hdr_format() {
    return 'RGBA16F';
  }

  track() {
    return this.sim.track();
  }

  show(slug) {
    this.sim.show(slug);
    this.syncWorld();
  }

  start_race(slug, difficulty, engine, handling, armour) {
    this.sim.start_race(slug, difficulty, engine, handling, armour);
    this.syncWorld();
  }

  // How it looks, not how it rides: 'clear', 'rain', 'night', 'night-rain'.
  set_conditions(name) {
    this.gfx.setConditions(name);
  }

  set_paused(p) {
    this.sim.set_paused(p);
  }

  cycle_camera() {
    return this.sim.cycle_camera();
  }

  resize(w, h) {
    this.gfx.resize(w, h);
  }

  set_effects(ink, flashes) {
    this.gfx.post.setEffects(ink, flashes);
  }

  set_render_scale(s) {
    this.gfx.setScale(s);
  }

  frame(dt, throttle, brake, steer, analog, boost, attack, kick, block) {
    const cues = this.sim.frame(dt, throttle, brake, steer, analog, boost, attack, kick, block);
    this.syncWorld();
    this.gfx.render(this.sim.frame_state(), dt);
    return cues;
  }

  hud() {
    return this.sim.hud();
  }

  track_outline() {
    return this.sim.track_outline();
  }

  bike_points() {
    return this.sim.bike_points();
  }

  standings() {
    return this.sim.standings();
  }

  racer_name(i) {
    return this.sim.racer_name(i);
  }

  stats() {
    return new Float32Array(this.gfx.stats);
  }
}
