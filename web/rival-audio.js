// The rivals' engines, placed around the player.
//
// A few voices are shared between the nearest rivals. Each is an engine
// (two oscillators through a lowpass) plus a band of rushing air, panned to
// the side the rival is on. Pitch follows its revs with a Doppler shift, so
// a bike coming past rises and then drops away, and the rush of air swells
// with how fast it goes by. Bikes behind sound duller than bikes ahead.
//
// Distances and speeds come from the simulation (`Game.heard()`, laid out in
// crates/web/src/export.rs), so what you hear is where the rivals are.

export const HEARD_STRIDE = 8;

// Unpacks Game.heard() into objects.
export function decodeHeard(a) {
  const out = [];
  for (let i = 0; a && i + HEARD_STRIDE <= a.length; i += HEARD_STRIDE) {
    out.push({
      bike: a[i], right: a[i + 1], ahead: a[i + 2], closing: a[i + 3],
      rpm: a[i + 4], throttle: a[i + 5], boosting: a[i + 6] > 0, riding: a[i + 7] > 0,
    });
  }
  return out;
}

const SOUND_SPEED = 343;
// Real Doppler is subtle at these speeds; a little more sells the pass.
const DOPPLER = 1.6;

// Pitch ratio for a source closing at `v` m/s (negative = going away).
export function doppler(v) {
  const c = Math.max(-70, Math.min(70, v)) * DOPPLER;
  return SOUND_SPEED / (SOUND_SPEED - c);
}

// 0..1 loudness by distance: full alongside, a murmur by 40 m.
export function nearness(d) {
  return 1 / (1 + (Math.max(0, d) / 6.5) ** 1.7);
}

// -0.9..0.9 stereo position from metres right and the distance.
export function panOf(right, dist) {
  return Math.max(-0.9, Math.min(0.9, (right / Math.max(dist, 1.6)) * 0.9));
}

// Which rivals get a voice: the nearest `n`, with those already sounding
// given a little preference so voices don't flicker between bikes.
export function pickVoices(rivals, sounding, n) {
  const rank = (r) => Math.hypot(r.right, r.ahead) * (sounding.has(r.bike) ? 0.8 : 1);
  return [...rivals].sort((a, b) => rank(a) - rank(b)).slice(0, n);
}

export class RivalEngines {
  // `coreFreq` maps revs to Hz, shared with the player's engine.
  constructor(ctx, out, coreFreq, voices = 4) {
    this.ctx = ctx;
    this.coreFreq = coreFreq;
    const len = Math.floor(ctx.sampleRate * 1.7);
    const air = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = air.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    this.voices = Array.from({ length: voices }, () => this.voice(out, air));
    this.lastT = null;
  }

  voice(out, air) {
    const { ctx } = this;
    const pan = ctx.createStereoPanner ? ctx.createStereoPanner() : ctx.createGain();
    pan.connect(out);
    const saw = ctx.createOscillator();
    saw.type = 'sawtooth';
    const sub = ctx.createOscillator();
    sub.type = 'triangle';
    const subGain = ctx.createGain();
    subGain.gain.value = 0.8;
    const lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.value = 600;
    const engine = ctx.createGain();
    engine.gain.value = 0;
    saw.connect(lowpass);
    sub.connect(subGain).connect(lowpass);
    lowpass.connect(engine).connect(pan);
    const noise = ctx.createBufferSource();
    noise.buffer = air;
    noise.loop = true;
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 500;
    band.Q.value = 0.8;
    const rush = ctx.createGain();
    rush.gain.value = 0;
    noise.connect(band).connect(rush).connect(pan);
    for (const n of [saw, sub, noise]) n.start();
    return { bike: null, saw, sub, lowpass, engine, band, rush, pan, ahead: 0, right: 0, passing: 0, level: 0, air: 0, freq: 0 };
  }

  // Once a frame. `rivals` from decodeHeard; silent unless `running`.
  update(rivals, running) {
    const t = this.ctx.currentTime;
    const dt = this.lastT === null ? 0 : t - this.lastT;
    this.lastT = t;
    const set = (param, v, tc) => param.setTargetAtTime(v, t, tc);
    const chosen = running ? pickVoices(rivals, new Set(this.voices.map((v) => v.bike)), this.voices.length) : [];
    // A pack all around you shouldn't drown everything else.
    const crowd = chosen.reduce((s, r) => s + nearness(Math.hypot(r.right, r.ahead)), 0);
    const share = Math.min(1, 1.6 / Math.max(crowd, 1e-3));
    const wanted = new Map(chosen.map((r) => [r.bike, r]));
    for (const v of this.voices) if (!wanted.has(v.bike)) v.bike = null;
    for (const v of this.voices) if (v.bike !== null) wanted.delete(v.bike);
    const waiting = [...wanted.values()];
    const by = new Map(chosen.map((r) => [r.bike, r]));
    for (const v of this.voices) {
      let fresh = false;
      if (v.bike === null && waiting.length) {
        v.bike = waiting.shift().bike;
        fresh = true;
      }
      const r = v.bike === null ? null : by.get(v.bike);
      if (!r) {
        v.level = 0;
        v.air = 0;
        v.passing = 0;
        set(v.engine.gain, 0, 0.06);
        set(v.rush.gain, 0, 0.06);
        continue;
      }
      const dist = Math.hypot(r.right, r.ahead);
      const near = nearness(dist);
      // How fast it is going by, from how it moves past.
      const step = fresh || dt <= 0 ? 0 : Math.hypot(r.ahead - v.ahead, r.right - v.right) / dt;
      v.passing += (Math.min(step, 60) - v.passing) * Math.min(1, dt * 12);
      v.ahead = r.ahead;
      v.right = r.right;
      // Every bike is tuned a little differently.
      const tone = 0.9 + 0.045 * ((r.bike * 5) % 7);
      v.freq = this.coreFreq(r.rpm) * tone * doppler(r.closing);
      const load = 0.65 + 0.35 * r.throttle + (r.boosting ? 0.35 : 0);
      v.level = r.riding ? 0.052 * near * load * share : 0.012 * near;
      v.air = 0.11 * near * near * Math.min(1, v.passing / 22);
      const behind = r.ahead < 0 ? 0.72 : 1;
      const glide = fresh ? 0.005 : 0.05;
      set(v.saw.frequency, v.freq, glide);
      set(v.sub.frequency, v.freq * 0.5, glide);
      set(v.lowpass.frequency, (420 + 900 * near + (r.boosting ? 250 : 0)) * behind, 0.08);
      set(v.band.frequency, 350 + 22 * v.passing, 0.08);
      set(v.engine.gain, v.level, 0.07);
      set(v.rush.gain, v.air, 0.05);
      if (v.pan.pan) set(v.pan.pan, panOf(r.right, dist), 0.05);
    }
  }

  // What each voice is doing, for tests and probes.
  diagnostics() {
    return this.voices.map((v) => ({
      bike: v.bike, freq: v.freq, level: v.level, air: v.air,
      pan: v.pan.pan ? v.pan.pan.value : 0,
    }));
  }
}
