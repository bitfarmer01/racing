import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bestTime, decodeLap, encodeLap, formatGap, ghostKey, loadGhost, saveGhost } from '../ghosts.js';

const store = (over = {}) => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), ...over };
};

test('a lap survives storage bit for bit, even a long one', () => {
  const lap = Float32Array.from({ length: 40000 }, (_, i) => Math.sin(i) * 1234.5);
  assert.deepEqual(decodeLap(encodeLap(lap)), lap);
  const s = store();
  assert.ok(saveGhost(s, 'golden-coast', 1, 71.25, lap));
  assert.deepEqual(loadGhost(s, 'golden-coast', 1), { time: 71.25, lap });
  assert.equal(loadGhost(s, 'golden-coast', 0), null, 'opening laps are kept apart');
  assert.equal(loadGhost(s, 'alpine-lake', 1), null, 'circuits are kept apart');
});

test('the best time is the quicker of the two kinds', () => {
  const s = store();
  assert.equal(bestTime(s, 'x'), null);
  saveGhost(s, 'x', 0, 80, [1]);
  assert.equal(bestTime(s, 'x'), 80);
  saveGhost(s, 'x', 1, 72.5, [1]);
  assert.equal(bestTime(s, 'x'), 72.5);
});

test('damaged or blocked storage reads as no ghost', () => {
  const s = store();
  for (const bad of ['', 'nonsense', '71.2|', '71.2|***', 'x|AAAA', '-3|AAAAAA==']) {
    s.setItem(ghostKey('x', 1), bad);
    assert.equal(loadGhost(s, 'x', 1), null, JSON.stringify(bad));
  }
  const deny = () => { throw new Error('denied'); };
  const blocked = store({ getItem: deny, setItem: deny });
  assert.equal(loadGhost(blocked, 'x', 1), null);
  assert.equal(saveGhost(blocked, 'x', 1, 70, [1]), false);
});

test('gaps carry their sign', () => {
  assert.equal(formatGap(0.417), '+0.42');
  assert.equal(formatGap(-1.3), '−1.30');
  assert.equal(formatGap(-0.001), '+0.00');
});
