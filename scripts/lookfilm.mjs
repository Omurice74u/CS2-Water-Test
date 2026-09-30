// Per look: the algae film the look lays down, at load and after switching
// to it with the look buttons (mean and max concentration over the pool).
// Only Swamp should have any.
// usage: node scripts/lookfilm.mjs (dev server running)
import { chromium } from 'playwright-core';
const b = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
const p = await b.newPage({ viewport: { width: 1000, height: 600 } });
const film = () => p.evaluate(() => {
  const s = window.__sim, W = s.width, H = s.height, buf = new Float32Array(W * H * 4);
  s.renderer.readRenderTargetPixels(s.transportRead, 0, 0, W, H, buf);
  let m = 0, mx = 0;
  for (let i = 0; i < W * H; i++) { m += buf[i * 4 + 2]; mx = Math.max(mx, buf[i * 4 + 2]); }
  return `mean ${(m / (W * H)).toFixed(3)} max ${mx.toFixed(2)}`;
});
await p.goto('http://localhost:5173/?drips=0');
await p.waitForFunction(() => window.__sim, null, { timeout: 60000 });
await p.waitForTimeout(1500);
console.log('load (Canal):', await film());
for (const look of ['Swamp', 'Mud', 'Iron mud', 'Clean', 'Canal']) {
  await p.evaluate((t) => [...document.querySelectorAll('.rc-row button')].find((x) => x.textContent === t).click(), look);
  await p.waitForTimeout(800);
  console.log(`switched to ${look}:`, await film());
}
await b.close();
