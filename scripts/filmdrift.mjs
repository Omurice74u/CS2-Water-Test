// How fast the algae scum drifts with nobody wading: after the page settles,
// reads the film's flow-carried texture coordinates (sim.js coordRead) and
// the film concentration, and reports the mean speed at which layer A's
// texture has moved since its last reset, over cells with the given cover.
// usage: node scripts/filmdrift.mjs [extra url params] (dev server running)
import { chromium } from 'playwright-core';
const extra = process.argv[2] || '';
const b = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
const p = await b.newPage({ viewport: { width: 800, height: 500 } });
await p.goto(`http://localhost:5173/?drips=0&scum=0.7${extra ? `&${extra}` : ''}`);
await p.waitForFunction(() => window.__sim, null, { timeout: 60000 });
await p.waitForTimeout(4000);
// Sample 6 s into layer A's 10 s life, when it has moved the most while fresh.
await p.waitForFunction(() => { const t = window.__sim.time % 10; return t > 6 && t < 7; }, null, { timeout: 20000 });
const r = await p.evaluate(() => {
  const sim = window.__sim;
  const W = sim.width, H = sim.height;
  const c = new Float32Array(W * H * 4), tr = new Float32Array(W * H * 4);
  sim.renderer.readRenderTargetPixels(sim.coordRead, 0, 0, W, H, c);
  sim.renderer.readRenderTargetPixels(sim.transportRead, 0, 0, W, H, tr);
  const age = sim.time % 10;
  const bins = { thin: [0, 0], mid: [0, 0], dense: [0, 0] };
  for (let j = 2; j < H - 2; j++) for (let i = 2; i < W - 2; i++) {
    const k = (j * W + i) * 4;
    const x = ((i + 0.5) / W - 0.5) * sim.poolSize.x, z = ((j + 0.5) / H - 0.5) * sim.poolSize.y;
    const d = Math.hypot(c[k] - x, c[k + 1] - z);
    const g = tr[k + 2];
    const bin = g < 0.3 ? 'thin' : g < 0.8 ? 'mid' : 'dense';
    bins[bin][0] += d; bins[bin][1] += 1;
  }
  const out = { ageS: +age.toFixed(1) };
  for (const [n, [s, m]] of Object.entries(bins)) out[`${n}_cm_per_s`] = m ? +((s / m) / age * 100).toFixed(2) : null;
  return out;
});
console.log(JSON.stringify(r));
await b.close();
