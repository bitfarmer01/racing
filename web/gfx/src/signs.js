// Everything with lettering on it, painted once into one canvas atlas:
// sponsor boards, hoardings, corner arrows, braking boards, shop signs.
// Every name is made up for the game.

import * as THREE from 'three';

export const ATLAS = 2048;
// Regions in pixels: [x, y, w, h].
export const BOARDS = 14; // rows of 1024 x 128
export const HOARDINGS = 7; // tiles of 512 x 256
export const SHOPS = 8; // tiles of 256 x 64

const BRANDS = [
  ['VARKO TYRES', '#101114', '#f4c414', '#f4c414'],
  ['HALDENE OIL', '#c8201c', '#ffffff', '#ffd23a'],
  ['NOVIK CLUTCH', '#f2f2ee', '#12357c', '#d02a22'],
  ['RIVETTO TOOLS', '#e4661a', '#141414', '#ffffff'],
  ['ORBYN FUEL', '#0b4fa8', '#ffffff', '#45d0ff'],
  ['SALTVIND', '#0e6e6a', '#eafff6', '#ffd06a'],
  ['TORRANO', '#f3efe4', '#b3161b', '#1b1b1d'],
  ['LUMIVA LIGHTS', '#1a1330', '#ffe27a', '#ff7bd0'],
  ['PIKARD BRAKES', '#1a1b1f', '#f04a2a', '#f4f4f4'],
  ['ASTERRA', '#223a70', '#f6f0d8', '#f0b429'],
  ['GRAVELLO', '#0f5a2c', '#ffffff', '#b7e34a'],
  ['OKTAVI COFFEE', '#4a2a18', '#f5dfb8', '#e08a3c'],
  ['DUNEFYR', '#e9b949', '#3a160c', '#b8321a'],
  ['PEAKLYN', '#d9e6ee', '#133a52', '#e2483a'],
];

function fitText(g, text, w, size, weight = 900, style = 'italic') {
  let s = size;
  do {
    g.font = `${style} ${weight} ${s}px "Arial Black", "Segoe UI", Inter, Arial, sans-serif`;
    s -= 2;
  } while (g.measureText(text).width > w && s > 8);
}

export function paintSigns(anisotropy = 8) {
  const c = document.createElement('canvas');
  c.width = c.height = ATLAS;
  const g = c.getContext('2d');
  g.fillStyle = '#888';
  g.fillRect(0, 0, ATLAS, ATLAS);
  g.textBaseline = 'middle';
  // Sponsor boards: left half, one row each.
  BRANDS.forEach(([name, bg, fg, accent], i) => {
    const y = i * 128;
    g.save();
    g.beginPath();
    g.rect(0, y, 1024, 128);
    g.clip();
    g.fillStyle = bg;
    g.fillRect(0, y, 1024, 128);
    g.fillStyle = accent;
    // A device at each end: bars, a disc, a wedge or a wave.
    for (const x0 of [0, 904]) {
      const k = i % 4;
      if (k === 0) for (let b = 0; b < 3; b++) { g.beginPath(); g.moveTo(x0 + 20 + b * 30, y + 112); g.lineTo(x0 + 40 + b * 30, y + 112); g.lineTo(x0 + 60 + b * 30, y + 16); g.lineTo(x0 + 40 + b * 30, y + 16); g.fill(); }
      if (k === 1) { g.beginPath(); g.arc(x0 + 60, y + 64, 40, 0, 7); g.fill(); g.fillStyle = bg; g.beginPath(); g.arc(x0 + 70, y + 56, 24, 0, 7); g.fill(); g.fillStyle = accent; }
      if (k === 2) { g.beginPath(); g.moveTo(x0 + 14, y + 104); g.lineTo(x0 + 60, y + 20); g.lineTo(x0 + 106, y + 104); g.lineTo(x0 + 60, y + 78); g.fill(); }
      if (k === 3) { g.lineWidth = 14; g.strokeStyle = accent; g.beginPath(); for (let x = 0; x <= 90; x += 6) g.lineTo(x0 + 15 + x, y + 64 + Math.sin(x * 0.14) * 26); g.stroke(); }
    }
    g.fillStyle = fg;
    g.textAlign = 'center';
    fitText(g, name, 740, 96);
    g.fillText(name, 512, y + 68);
    g.fillStyle = accent;
    g.fillRect(0, y, 1024, 6);
    g.fillRect(0, y + 122, 1024, 6);
    g.restore();
  });
  // Hoardings: right half, 2 columns.
  const slogans = ['Grip for the last lap', 'Runs hot. Stays smooth.', 'Bite harder', 'Built to be thrown', 'Full tank, no regrets', 'Where the road meets the sea', 'Go further'];
  for (let i = 0; i < HOARDINGS; i++) {
    const x = 1024 + (i % 2) * 512;
    const y = Math.floor(i / 2) * 256;
    const [name, bg, fg, accent] = BRANDS[(i * 2 + (i > 3 ? 1 : 0)) % BRANDS.length];
    g.save();
    g.beginPath();
    g.rect(x, y, 512, 256);
    g.clip();
    const grad = g.createLinearGradient(x, y, x + 512, y + 256);
    grad.addColorStop(0, bg);
    grad.addColorStop(1, accent);
    g.fillStyle = grad;
    g.fillRect(x, y, 512, 256);
    g.globalAlpha = 0.22;
    g.fillStyle = fg;
    for (let b = 0; b < 6; b++) { g.beginPath(); g.moveTo(x + 250 + b * 60, y + 256); g.lineTo(x + 280 + b * 60, y + 256); g.lineTo(x + 420 + b * 60, y); g.lineTo(x + 390 + b * 60, y); g.fill(); }
    g.globalAlpha = 1;
    g.fillStyle = bg;
    g.fillRect(x, y + 176, 512, 80);
    g.fillStyle = fg;
    g.textAlign = 'left';
    fitText(g, name, 440, 72);
    g.shadowColor = 'rgba(0,0,0,0.35)';
    g.shadowOffsetX = g.shadowOffsetY = 4;
    g.fillText(name, x + 28, y + 96);
    g.shadowColor = 'transparent';
    fitText(g, slogans[i], 440, 34, 600, 'normal');
    g.fillText(slogans[i], x + 30, y + 217);
    g.restore();
  }
  // Corner arrows (two 256 tiles) at (1024, 1024): pointing left, right.
  for (const [k, dir] of [[0, -1], [1, 1]]) {
    const x = 1024 + k * 256;
    const y = 1024;
    g.fillStyle = '#0c0c0e';
    g.fillRect(x, y, 256, 256);
    g.fillStyle = '#f5f3ea';
    for (let b = 0; b < 2; b++) {
      const cx = x + 72 + b * 112;
      g.beginPath();
      g.moveTo(cx - dir * 34, y + 28);
      g.lineTo(cx + dir * 6, y + 28);
      g.lineTo(cx + dir * 50, y + 128);
      g.lineTo(cx + dir * 6, y + 228);
      g.lineTo(cx - dir * 34, y + 228);
      g.lineTo(cx + dir * 10, y + 128);
      g.fill();
    }
  }
  // Braking boards at (1536, 1024): 150, 100, 50; 128 x 256 each.
  ['150', '100', '50'].forEach((t, k) => {
    const x = 1536 + k * 128;
    const y = 1024;
    g.fillStyle = '#f7f6f0';
    g.fillRect(x, y, 128, 256);
    g.fillStyle = '#d3201c';
    for (let b = 0; b < 3 - k; b++) { g.save(); g.beginPath(); g.rect(x, y + 130, 128, 126); g.clip(); g.translate(x, y + 150 + b * 36); g.beginPath(); g.moveTo(0, 26); g.lineTo(128, -6); g.lineTo(128, 14); g.lineTo(0, 46); g.fill(); g.restore(); }
    g.fillStyle = '#121214';
    g.textAlign = 'center';
    fitText(g, t, 116, 78, 900, 'normal');
    g.fillText(t, x + 64, y + 72);
  });
  // Shop signs at (1024, 1280): 2 columns of 512 x 96.
  const shops = [['CANTINA ROJA', '#7a1d12', '#ffd9a0'], ['MESA GARAGE', '#1d3a4a', '#f3f0e2'], ['GENERAL STORE', '#e9dcc0', '#5a2413'], ['HOTEL OCOTILLO', '#10141f', '#ff6a8a'], ['LA PALOMA CAFE', '#2c5a4a', '#fff0c8'], ['DUST & CHROME', '#1b1b1d', '#ffb02e'], ['FARMACIA', '#f4f2ea', '#13804a'], ['BARBERIA SOL', '#c2571f', '#fff3dc']];
  shops.forEach(([t, bg, fg], i) => {
    const x = 1024 + (i % 2) * 512;
    const y = 1280 + Math.floor(i / 2) * 96;
    g.fillStyle = bg;
    g.fillRect(x, y, 512, 96);
    g.strokeStyle = fg;
    g.lineWidth = 5;
    g.strokeRect(x + 8, y + 8, 496, 80);
    g.fillStyle = fg;
    g.textAlign = 'center';
    fitText(g, t, 440, 60, 800, 'normal');
    g.fillText(t, x + 256, y + 51);
  });
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = anisotropy;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  return tex;
}

// UV rectangle [u0, v0, u1, v1] of a pixel region (v up).
export function region(x, y, w, h) {
  const e = 1.5;
  return [(x + e) / ATLAS, 1 - (y + h - e) / ATLAS, (x + w - e) / ATLAS, 1 - (y + e) / ATLAS];
}
