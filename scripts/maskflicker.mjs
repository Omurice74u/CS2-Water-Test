// Fleck shadow flicker: tracks isolated flecks (nothing else within 12 cm)
// drifting for 8 s and sums each one's coverage in the light mask every
// frame. Reports the frame-to-frame jump of that sum relative to its mean
// (0 = steady; a fleck blinking in and out of texels shows as large jumps).
// usage: node scripts/maskflicker.mjs [extra url params] (dev server running)
import { chromium } from 'playwright-core';
const extra = process.argv[2] || '';
const b = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
const p = await b.newPage({ viewport: { width: 1280, height: 800 } });
await p.goto(`http://localhost:5173/?drips=0&windSpeed=3${extra ? `&${extra}` : ''}`);
await p.waitForFunction(() => window.__debris, null, { timeout: 60000 });
await p.waitForTimeout(3000);
const r = await p.evaluate(async () => {
  const { debris, POOL_W, POOL_D } = window.__debris;
  const n = debris.mesh.geometry.instanceCount;
  const d0 = debris.read();
  const flecks = [];
  for (let i = 0; i < n; i++) {
    if (d0[i * 4 + 3] < 0.45) continue;
    let alone = true;
    for (let j = 0; j < n && alone; j++) if (j !== i && Math.hypot(d0[j * 4] - d0[i * 4], d0[j * 4 + 1] - d0[i * 4 + 1]) < 0.12) alone = false;
    if (alone) flecks.push(i);
  }
  const series = flecks.map(() => []);
  const moved = flecks.map(() => 0);
  let prev = d0;
  for (let f = 0; f < 480; f++) {
    await new Promise((res) => requestAnimationFrame(res));
    const d = debris.read(), m = debris.readMask();
    flecks.forEach((i, k) => {
      moved[k] += Math.hypot(d[i * 4] - prev[i * 4], d[i * 4 + 1] - prev[i * 4 + 1]);
      const cx = (d[i * 4] / POOL_W + 0.5) * 512, cy = (d[i * 4 + 1] / POOL_D + 0.5) * 384;
      let sum = 0;
      for (let y = Math.floor(cy) - 4; y <= Math.floor(cy) + 4; y++) for (let x = Math.floor(cx) - 4; x <= Math.floor(cx) + 4; x++) {
        if (x < 0 || y < 0 || x >= 512 || y >= 384) continue;
        sum += m[(y * 512 + x) * 4] / 255;
      }
      series[k].push(sum);
    });
    prev = d;
  }
  let jumps = [], blinks = 0, frames = 0;
  series.forEach((s, k) => {
    if (moved[k] < 0.02) return;   // only flecks that actually drifted (> 2 cm)
    const mean = s.reduce((a, v) => a + v, 0) / s.length;
    if (mean <= 0) return;
    for (let t = 1; t < s.length; t++) { jumps.push(Math.abs(s[t] - s[t - 1]) / mean); frames++; if (s[t] === 0 || s[t - 1] === 0) blinks += (s[t] === 0) !== (s[t - 1] === 0) ? 1 : 0; }
  });
  jumps.sort((a, b) => a - b);
  const q = (x) => jumps[Math.floor(x * (jumps.length - 1))];
  return { flecks: flecks.length, drifting: series.filter((_, k) => moved[k] >= 0.02).length, frames,
    jumpMedianPct: +(100 * q(0.5)).toFixed(1), jumpP95Pct: +(100 * q(0.95)).toFixed(1), jumpMaxPct: +(100 * q(1)).toFixed(1), vanishOrAppear: blinks };
});
console.log(JSON.stringify(r));
await b.close();
