// Screenshots while the camera moves: mouse-wheel zoom out from a preset,
// a frame grab after every wheel step (mid-motion, the orbit controls damp)
// and once settled. For artifacts that only show while the camera moves.
// usage: node scripts/zoom.mjs [preset] [steps] [extra url params]
// MODE=pan: middle-drag right to left. LIVE=1: running sim and drips (no capture mode), after 10 s to settle.
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const [preset = 'grazing', steps = '8', extra = ''] = process.argv.slice(2);
const BASE = process.env.CAPTURE_URL || 'http://localhost:5173/';
const live = process.env.LIVE === '1';
const url = `${BASE}?${live ? '' : 'capture=1&'}sunAzimuth=215&sunElevation=34&t=30&preset=${preset}${extra ? `&${extra}` : ''}`;
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const dir = join('captures', `${stamp}-zoom-${preset}${process.env.LIVE === '1' ? '-live' : ''}`);
mkdirSync(dir, { recursive: true });

const browser = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(url);
if (live) await page.waitForTimeout(10000);
else await page.waitForFunction(() => window.__captureReady === true, null, { timeout: 60000 });
await page.mouse.move(640, 400);
const frames = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
// MODE=pan: a middle-button drag from right to left instead of zooming.
const pan = process.env.MODE === 'pan';
if (pan) await page.mouse.down({ button: 'middle' });
for (let i = 0; i < Number(steps); i++) {
  if (pan) await page.mouse.move(640 + (process.env.DIR === "right" ? 1 : -1) * (i + 1) * 40, 400, { steps: 4 });
  else await page.mouse.wheel(0, 240);
  await frames();
  await page.screenshot({ path: join(dir, `step${String(i).padStart(2, '0')}-moving.png`) });
}
if (pan) await page.mouse.up({ button: 'middle' });
await page.waitForTimeout(1500);
await page.screenshot({ path: join(dir, 'settled.png') });
await browser.close();
console.log(`${errors.length ? `page errors: ${errors.join('; ')}\n` : ''}Saved to ${dir}`);
