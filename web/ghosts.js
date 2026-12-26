// Ghost laps in the browser's own storage: the player's best opening lap
// (from the grid) and best flying lap on each circuit. The wasm records them
// and rides them (crates/runtime/src/ghost.rs); this keeps the float array
// it hands over as "seconds|base64". Pure functions over a Storage-like
// object, so the node tests can drive it.

export const KINDS = Object.freeze(['opening', 'flying']);

export const ghostKey = (slug, kind) => `ghost:${slug}:${KINDS[kind]}`;

export function encodeLap(floats) {
  const bytes = new Uint8Array(Float32Array.from(floats).buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function decodeLap(text) {
  try {
    const s = atob(text);
    if (s.length % 4) return null;
    const bytes = Uint8Array.from(s, (c) => c.charCodeAt(0));
    return new Float32Array(bytes.buffer);
  } catch {
    return null;
  }
}

// { time, lap } or null.
export function loadGhost(store, slug, kind) {
  let raw = null;
  try {
    raw = store.getItem(ghostKey(slug, kind));
  } catch {
    return null;
  }
  const cut = raw ? raw.indexOf('|') : -1;
  if (cut < 0) return null;
  const time = Number(raw.slice(0, cut));
  const lap = decodeLap(raw.slice(cut + 1));
  return time > 0 && lap && lap.length ? { time, lap } : null;
}

// False if the browser refused (private mode, storage full): the ghost then
// lasts until the race is restarted.
export function saveGhost(store, slug, kind, time, floats) {
  try {
    store.setItem(ghostKey(slug, kind), `${time}|${encodeLap(floats)}`);
    return true;
  } catch {
    return false;
  }
}

// The best time on record for a circuit, or null.
export function bestTime(store, slug) {
  const times = KINDS.map((_, kind) => loadGhost(store, slug, kind)?.time).filter((t) => t > 0);
  return times.length ? Math.min(...times) : null;
}

// "+0.42" behind the ghost, "−0.31" ahead of it.
export function formatGap(s) {
  const v = Math.abs(s) < 0.005 ? 0 : s;
  return `${v < 0 ? '−' : '+'}${Math.abs(v).toFixed(2)}`;
}
