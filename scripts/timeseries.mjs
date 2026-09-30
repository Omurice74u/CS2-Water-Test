// Live (running sim) time series: mean linear luminance of a screen box,
// sampled every `dt` seconds for `n` frames, after `settle` seconds.
// For effects that only show over time (pulsing, drift).
// usage: node scripts/timeseries.mjs "<url params>" x,y,w,h [n=40] [dt=0.25] [settle=8]
import { chromium } from 'playwright-core';

const [extra = '', box = '260,160,760,480', n = '40', dt = '0.25', settle = '8'] = process.argv.slice(2);
const BASE = process.env.CAPTURE_URL || 'http://localhost:5173/';
const [x, y, w, h] = box.split(',').map(Number);
const browser = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto(`${BASE}?${extra}`);
await page.waitForTimeout(Number(settle) * 1000);
const out = [];
for (let i = 0; i < Number(n); i++) {
  const t0 = Date.now();
  const png = await page.screenshot({ clip: { x, y, width: w, height: h } });
  const lum = await page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    let L = 0;
    for (let k = 0; k < d.length; k += 4) L += 0.2126 * lin(d[k]) + 0.7152 * lin(d[k + 1]) + 0.0722 * lin(d[k + 2]);
    return L / (d.length / 4);
  }, png.toString('base64'));
  out.push(lum);
  const wait = Number(dt) * 1000 - (Date.now() - t0);
  if (wait > 0) await page.waitForTimeout(wait);
}
await browser.close();
const mean = out.reduce((a, b) => a + b, 0) / out.length;
console.log(out.map((v, i) => `${(i * Number(dt)).toFixed(2)}s ${v.toFixed(4)}`).join('\n'));
console.log(`mean ${mean.toFixed(4)}, min ${Math.min(...out).toFixed(4)}, max ${Math.max(...out).toFixed(4)}, swing ${((Math.max(...out) - Math.min(...out)) / mean * 100).toFixed(1)}%`);
