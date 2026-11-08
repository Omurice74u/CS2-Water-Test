// How well a wade clears the algae scum: one straight pass at the given speed
// through full-coverage Swamp scum along z = 0, then the scum concentration
// and the turbulence along the path at a few times after. 'torn' is the share
// of path cells below the tear threshold (0.15), i.e. drawn as open water.
// usage: node scripts/filmclear.mjs [speed m/s = 1] [extra url params]
import { chromium } from 'playwright-core';
const speed = Number(process.argv[2] || 1);
const extra = process.argv[3] || '';
const b = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
const p = await b.newPage({ viewport: { width: 1000, height: 600 } });
await p.goto(`http://localhost:5173/?drips=0&look=Swamp&scum=1${extra ? `&${extra}` : ''}`);
await p.waitForFunction(() => window.__replay, null, { timeout: 60000 });
await p.waitForTimeout(2500);
const r = await p.evaluate(async (speed) => {
  const sim = window.__sim, W = sim.width, H = sim.height, tr = new Float32Array(W * H * 4), st = new Float32Array(W * H * 4);
  const x0 = -1.5, x1 = 1.5, dur = (x1 - x0) / speed;
  const ev = [[0, 'd', x0, 0]];
  for (let t = 1 / 120; t < dur; t += 1 / 120) ev.push([t, 'm', x0 + speed * t, 0]);
  ev.push([dur, 'm', x1, 0]);
  ev.push([dur + 0.05, 'u']);
  const read = () => {
    sim.renderer.readRenderTargetPixels(sim.transportRead, 0, 0, W, H, tr);
    sim.renderer.readRenderTargetPixels(sim.read, 0, 0, W, H, st);
    const j = Math.floor(H / 2);
    let torn = 0, n = 0, mean = 0, up = 0;
    for (let i = Math.floor(W * 0.35); i < Math.floor(W * 0.65); i++) {
      for (let dj = -1; dj <= 1; dj++) {
        const k = ((j + dj) * W + i) * 4;
        const g = tr[k + 2]; mean += g; n++; if (g < 0.15) torn++;
        up += Math.sqrt(Math.max(st[k + 2], 0));
      }
    }
    return { c: +(mean / n).toFixed(3), torn: +(torn / n).toFixed(2), uPrime: +(up / n).toFixed(3) };
  };
  const out = { before: read() };
  const start = performance.now();
  window.__replay(ev);
  for (const t of [0.5, 2, 5]) {
    const at = (dur + t) * 1000;
    await new Promise((res) => setTimeout(res, Math.max(0, at - (performance.now() - start))));
    out[`+${t}s`] = read();
  }
  return out;
}, speed);
console.log(`speed ${speed} m/s`, JSON.stringify(r));
await b.close();
