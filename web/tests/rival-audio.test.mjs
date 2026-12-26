import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RaceAudio } from '../audio.js';
import { HEARD_STRIDE, decodeHeard, doppler, nearness, panOf, pickVoices } from '../rival-audio.js';
import { frame, makeAudio, rms, runFrames } from './helpers/test-util.mjs';

// One rival's block of Game.heard().
const rival = (bike, right, ahead, { closing = 0, rpm = 9000, throttle = 1, boosting = 0, riding = 1 } = {}) => [bike, right, ahead, closing, rpm, throttle, boosting, riding];
const heard = (...r) => new Float32Array(r.flat());
const riding = (rivals) => frame({ speedKmh: 180, rpm: 10000, throttle: 'accelerate', rivals });

test('the packed array decodes by stride', () => {
  assert.equal(rival(1, 0, 0).length, HEARD_STRIDE);
  const [a, b] = decodeHeard(heard(rival(3, -2, 5), rival(6, 1, -4, { riding: 0 })));
  assert.equal(a.bike, 3);
  assert.equal(a.right, -2);
  assert.equal(b.riding, false);
  assert.deepEqual(decodeHeard(null), []);
});

test('a bike coming is higher in pitch than the same bike going', () => {
  assert.equal(doppler(0), 1);
  assert.ok(doppler(25) > 1.08 && doppler(-25) < 0.92);
  assert.ok(Number.isFinite(doppler(1e6)));
});

test('nearer is louder and each side is its own', () => {
  assert.ok(nearness(2) > 2 * nearness(12));
  assert.ok(nearness(45) < 0.05);
  assert.ok(panOf(-1.5, 1.5) < -0.8 && panOf(1.5, 1.5) > 0.8);
  assert.ok(Math.abs(panOf(1.5, 40)) < 0.05, 'far ahead is centred');
});

test('voices go to the nearest and do not flicker between equals', () => {
  const list = decodeHeard(heard(rival(1, 0, 10), rival(2, 0, 9.5), rival(3, 0, 50)));
  assert.deepEqual(pickVoices(list, new Set(), 1).map((r) => r.bike), [2]);
  assert.deepEqual(pickVoices(list, new Set([1]), 1).map((r) => r.bike), [1]);
});

test('a rival rushing past sweeps across, drops in pitch and brings a rush of air', async () => {
  const { audio, ctx } = await makeAudio();
  // From 40 m behind on the left to 40 m ahead at 30 m/s relative.
  const log = [];
  for (let k = 0; k < 160; k++) {
    const ahead = -40 + k * 0.5;
    const d = Math.hypot(1.8, ahead);
    audio.update(riding(heard(rival(4, -1.8, ahead, { closing: (-ahead / d) * 30 }))));
    ctx.currentTime += 1 / 60;
    log.push(audio.diagnostics().rivals.find((v) => v.bike === 4));
  }
  const at = (ahead) => log[Math.round((ahead + 40) / 0.5)];
  assert.ok(at(-20).freq > at(20).freq * 1.15, 'pitch falls as it goes by');
  assert.ok(at(0).level > 3 * at(-30).level, 'loudest alongside');
  assert.ok(at(0).pan < -0.7, 'on the left as it passes');
  assert.ok(Math.abs(at(39).pan) < 0.1, 'centred once well ahead');
  assert.ok(at(0).air > 0.05 && at(-35).air < 0.01, 'air rushes only as it passes');
});

test('rivals fall silent when paused and when they drop out of earshot', async () => {
  const { audio, ctx } = await makeAudio();
  runFrames(audio, ctx, 10, () => riding(heard(rival(1, 1, 0), rival(2, -1, 3))));
  assert.equal(audio.diagnostics().rivals.filter((v) => v.level > 0).length, 2);
  audio.update({ ...riding(heard(rival(1, 1, 0))), paused: true });
  assert.ok(audio.diagnostics().rivals.every((v) => v.level === 0));
  audio.update(riding(heard()));
  assert.ok(audio.diagnostics().rivals.every((v) => v.level === 0));
});

test('a whole pack alongside stays within a loudness ceiling', async () => {
  const { audio, ctx } = await makeAudio();
  const pack = heard(...[1, 2, 3, 4, 5, 6, 7].map((i) => rival(i, i % 2 ? 1.5 : -1.5, i - 4, { boosting: 1, rpm: 9000 + 300 * i })));
  runFrames(audio, ctx, 120, () => riding(pack));
  const loud = rms(ctx.startRendering(0.4));
  runFrames(audio, ctx, 120, () => riding(heard()));
  const alone = rms(ctx.startRendering(0.4));
  assert.ok(loud > alone * 1.3, `the pack adds to the mix: ${loud.toFixed(4)} vs ${alone.toFixed(4)}`);
  assert.ok(loud < 0.09, `pack at ${loud.toFixed(4)} RMS`);
});

test('one-off sounds are placed: side, distance, and the player\'s own dead centre', () => {
  const near = RaceAudio.at(-1, 1.4);
  assert.ok(near.pan < -0.8 && near.gain === 1 && !near.dull);
  const far = RaceAudio.at(0.5, 40);
  assert.ok(far.gain < 0.25 && far.dull);
  assert.deepEqual(RaceAudio.at(0, 0), { pan: 0, gain: 1, dull: false });
});

test('every struck, swung and threatened sound plays from a side without error', async () => {
  const { audio, ctx } = await makeAudio();
  const place = { pan: 0.9, dist: 20 };
  const before = ctx.startedNodes.length;
  for (const blow of ['fist', 'kick', 'club', 'chain']) {
    audio.impact(blow, 0.7, place);
    audio.swoosh(blow, place);
    audio.threat(blow, place);
  }
  audio.crash(place);
  assert.ok(ctx.startedNodes.length >= before + 18);
});
