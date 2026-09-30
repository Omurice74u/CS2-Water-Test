// Regression: click (plant a leg) directly on a floating leaf and track that
// leaf: it should slide off the leg over a few frames, not jump.
// usage: node scripts/leafclick.mjs [hold ms=600] (dev server running)
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
const hold = Number(process.argv[2] || 600);
const dir = 'captures/_leafclick';
mkdirSync(dir, { recursive: true });
const b = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
const p = await b.newPage({ viewport: { width: 1280, height: 800 } });
await p.goto('http://localhost:5173/?drips=0&preset=topdown&eye=0,2.2,0.01&aim=0,0,0');
await p.waitForFunction(() => window.__debris, null, { timeout: 60000 });
await p.waitForTimeout(3000);
await p.addStyleTag({ content: '.lil-gui { display: none !important; }' });
// The largest leaf near the screen centre.
const pick = await p.evaluate(() => {
  const { debris, camera } = window.__debris;
  const d = debris.read();
  let best = null;
  for (let i = 0; i < debris.mesh.geometry.instanceCount; i++) {
    const s = d[i * 4 + 3];
    if (!(s < 0.45)) continue;
    const size = 0.06 + 0.08 * ((s * 7.3) % 1);
    const v = new camera.position.constructor(d[i * 4], 0, d[i * 4 + 1]).project(camera);
    const sx = (v.x + 1) / 2 * innerWidth, sy = (1 - v.y) / 2 * innerHeight;
    const off = Math.hypot(sx - innerWidth / 2, sy - innerHeight / 2);
    if (off > 300) continue;
    const score = size - off * 1e-4;
    if (!best || score > best.score) best = { i, sx, sy, size, score, x: d[i * 4], z: d[i * 4 + 1] };
  }
  return best;
});
console.log('leaf', pick);
// Track the leaf every frame inside the page (screenshots would stall it).
await p.evaluate((i) => {
  window.__leafLog = [];
  const t0 = performance.now();
  const tick = () => {
    const d = window.__debris.debris.read();
    window.__leafLog.push([performance.now() - t0, d[i * 4], d[i * 4 + 1]]);
    if (performance.now() - t0 < 3000) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}, pick.i);
await p.waitForTimeout(300);
await p.screenshot({ path: `${dir}/a-before.png` });
await p.mouse.move(pick.sx, pick.sy);
await p.mouse.down();
for (let k = 0; k < 6; k++) await p.screenshot({ path: `${dir}/b-${k}.png` });
await p.waitForTimeout(Math.max(0, hold - 600));
await p.mouse.up();
await p.waitForTimeout(2200);
const log = await p.evaluate(() => window.__leafLog);
// Print from the first frame the leaf moves by > 2 mm, for 0.6 s.
const d0 = log[0];
let prev = d0, started = -1;
for (const [t, x, z] of log) {
  const step = Math.hypot(x - prev[1], z - prev[2]);
  if (started < 0 && step > 0.002) started = t;
  if (started >= 0 && t - started < 600) console.log(`${(t - started).toFixed(0).padStart(4)} ms  from start ${(Math.hypot(x - d0[1], z - d0[2]) * 100).toFixed(1).padStart(5)} cm  step ${(step * 100).toFixed(2)} cm`);
  prev = [t, x, z];
}
await b.close();
