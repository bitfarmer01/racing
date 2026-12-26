// Headless Chrome check of the three.js renderer.
//
// Loads the real page in Chrome on every circuit, starts a race, lets it run
// and fails on anything the browser complains about: a shader that doesn't
// compile (three.js logs "THREE.WebGLProgram: Shader Error"), a WebGL error,
// an uncaught exception or any console warning or error. It also checks that
// the frame actually has a picture in it, not a black or flat screen.
//
// It needs a Chrome binary and is skipped without one:
//   CHROME=/path/to/chrome npm run test:shell
// TRACKS=golden-coast,dusk-canyon runs only those.
// Software GL (SwiftShader) is enough, so it runs on machines with no GPU.
// It talks to Chrome over the DevTools protocol with Node's own WebSocket,
// so it adds no dependencies.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHROME = process.env.CHROME;
const WEB = fileURLToPath(new URL('..', import.meta.url));
const TRACKS = process.env.TRACKS?.split(',') ?? ['golden-coast', 'alpine-lake', 'dusk-canyon'];
const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.png': 'image/png',
};
// Lines Chrome prints about the machine, not about the game.
const BENIGN = [/WebGPU/i, /GPU stall due to ReadPixels/i, /Automatic fallback to software WebGL/i];

function serve() {
  const server = createServer(async (req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^([/\\])+/, '');
    try {
      const body = await readFile(join(WEB, path || 'index.html'));
      res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)));
}

async function launch() {
  const profile = await mkdtemp(join(tmpdir(), 'racing-chrome-'));
  const proc = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--window-size=960,540',
    'about:blank',
  ]);
  const ws = await new Promise((ok, fail) => {
    let err = '';
    const timer = setTimeout(() => fail(new Error(`Chrome did not start:\n${err}`)), 30000);
    proc.stderr.on('data', (d) => {
      err += d;
      const m = /DevTools listening on (ws:\S+)/.exec(err);
      if (m) {
        clearTimeout(timer);
        ok(m[1]);
      }
    });
  });
  const port = new URL(ws).port;
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page');
  const cdp = await connect(page.webSocketDebuggerUrl);
  return {
    cdp,
    async close() {
      cdp.close();
      proc.kill();
      await new Promise((ok) => proc.once('exit', ok));
      await rm(profile, { recursive: true, force: true });
    },
  };
}

function connect(url) {
  const sock = new WebSocket(url);
  let id = 0;
  const pending = new Map();
  const listeners = [];
  sock.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      const { ok, fail } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) fail(new Error(msg.error.message));
      else ok(msg.result);
    } else if (msg.method) {
      for (const l of listeners) l(msg);
    }
  };
  return new Promise((ok) => {
    sock.onopen = () =>
      ok({
        send: (method, params = {}) =>
          new Promise((ok2, fail) => {
            pending.set(++id, { ok: ok2, fail });
            sock.send(JSON.stringify({ id, method, params }));
          }),
        on: (fn) => listeners.push(fn),
        close: () => sock.close(),
      });
  });
}

async function evaluate(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

async function until(cdp, expression, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await evaluate(cdp, expression)) return;
    await new Promise((ok) => setTimeout(ok, 500));
  }
  throw new Error(`timed out waiting for ${expression}`);
}

test('three.js renderer runs every circuit in Chrome with a clean console', { skip: !CHROME && 'set CHROME to a Chrome binary to run', timeout: 1800000 }, async () => {
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const chrome = await launch();
  const { cdp } = chrome;
  const problems = [];
  cdp.on((m) => {
    if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning', 'assert'].includes(m.params.type)) {
      const text = m.params.args.map((a) => a.value ?? a.description ?? '').join(' ');
      if (!BENIGN.some((re) => re.test(text))) problems.push(`console.${m.params.type}: ${text.slice(0, 400)}`);
    } else if (m.method === 'Runtime.exceptionThrown') {
      problems.push(`exception: ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`);
    } else if (m.method === 'Log.entryAdded' && ['error', 'warning'].includes(m.params.entry.level)) {
      const text = m.params.entry.text;
      if (!BENIGN.some((re) => re.test(text))) problems.push(`log.${m.params.entry.level}: ${text.slice(0, 400)}`);
    }
  });
  try {
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.enable');
    for (const track of TRACKS) {
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `localStorage.setItem('track', ${JSON.stringify(track)});`,
      });
      await cdp.send('Page.navigate', { url: `${base}/index.html` });
      await until(cdp, 'Boolean(window.__racing)', 600000);
      assert.equal(await evaluate(cdp, 'window.__racing.game.backend()'), 'three.js (WebGL2)', `${track}: wrong renderer`);
      // A real mouse click, so the page counts it as a user gesture (the
      // audio only starts after one).
      const at = await evaluate(cdp, `(() => { const r = document.getElementById('start').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
      for (const type of ['mousePressed', 'mouseReleased']) {
        await cdp.send('Input.dispatchMouseEvent', { type, x: at[0], y: at[1], button: 'left', clickCount: 1 });
      }
      // Let the race run: the countdown, the start and some racing.
      await evaluate(cdp, 'new Promise((ok) => setTimeout(ok, 8000))');
      const frame = await evaluate(
        cdp,
        `(() => {
          const game = window.__racing.game;
          const g = game.gfx;
          // Draw a frame and read it back in the same task, before the
          // browser presents (and clears) the drawing buffer.
          g.render(game.sim.frame_state(), 1 / 60);
          const gl = g.renderer.getContext();
          const err = gl.getError();
          const c = document.createElement('canvas');
          c.width = 64; c.height = 36;
          const x = c.getContext('2d');
          x.drawImage(g.renderer.domElement, 0, 0, 64, 36);
          const px = x.getImageData(0, 0, 64, 36).data;
          let sum = 0, sum2 = 0, n = 0;
          for (let i = 0; i < px.length; i += 4) {
            const l = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
            sum += l; sum2 += l * l; n++;
          }
          const mean = sum / n;
          return { err, mean, spread: Math.sqrt(Math.max(0, sum2 / n - mean * mean)), calls: g.stats[0] };
        })()`,
      );
      // Ride on until someone is on the ground, and draw that: the fallen
      // rider's own pose, scuffed paint, smoke and the rivals' sounds.
      const fall = await evaluate(
        cdp,
        `(() => {
          const { game } = window.__racing;
          let down = 0, secs = 0;
          for (let k = 0; k < 60 * 240 && !down; k++) {
            // From a fresh start, flat out down the straight and then a hard
            // swerve finds a barrier; if not, start over.
            if (k % 720 === 0) game.start_race(${JSON.stringify(track)}, 'hard', 0, 0, 0);
            game.sim.frame(1 / 60, 1, 0, k % 720 > 420 ? 1 : 0, false, false, false, false, false);
            down = game.sim.falls().length;
            secs = k / 60;
          }
          for (let k = 0; k < 20; k++) game.sim.frame(1 / 60, 0, 0, 0, false, false, false, false, false);
          const falls = game.sim.falls();
          game.gfx.render(game.sim.frame_state(), 1 / 60, falls);
          return {
            down, secs, finite: falls.every(Number.isFinite), heard: game.heard().length % 8,
            err: game.gfx.renderer.getContext().getError(),
            refused: game.set_ghost(new Float32Array([1, 2, 3])),
          };
        })()`,
      );
      assert.ok(fall.down > 0, `${track}: nobody fell in four minutes of swerving`);
      assert.ok(fall.finite, `${track}: a fallen rider's joints went astray`);
      assert.equal(fall.err, 0, `${track}: WebGL error ${fall.err} drawing a fall`);
      assert.equal(fall.heard, 0, `${track}: the rivals' sound array has the wrong stride`);
      assert.equal(fall.refused, false, `${track}: took a damaged ghost`);
      assert.equal(frame.err, 0, `${track}: WebGL error ${frame.err}`);
      assert.ok(frame.calls > 50, `${track}: only ${frame.calls} draw calls`);
      assert.ok(frame.mean > 20 && frame.mean < 235, `${track}: frame is blank (mean ${frame.mean.toFixed(1)})`);
      assert.ok(frame.spread > 12, `${track}: frame is flat (spread ${frame.spread.toFixed(1)})`);
    }
    assert.deepEqual(problems, [], 'Chrome reported problems');
  } finally {
    await chrome.close();
    server.close();
  }
});
