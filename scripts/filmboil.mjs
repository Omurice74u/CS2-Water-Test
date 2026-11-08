// Scum "boiling" in still water (no wading): screenshots a close view of the
// Swamp scum every 0.5 s for 12 s and reports the mean per-pixel change
// between frames 0.5 s apart (0-255 units). Detail that morphs as the
// flow-carried texture layers crossfade shows as a large, cyclic change;
// a steady drift only as a small one.
// usage: node scripts/filmboil.mjs [label] [extra url params] (dev server running)
import { chromium } from 'playwright-core';
const [label = 'boil', extra = ''] = process.argv.slice(2);
const b = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
const p = await b.newPage({ viewport: { width: 800, height: 500 } });
await p.goto(`http://localhost:5173/?drips=0&look=Swamp&scum=1&eye=0.6,1.0,1.9&aim=0.1,0,0.9${extra ? `&${extra}` : ''}`);
await p.waitForFunction(() => window.__sim, null, { timeout: 60000 });
await p.waitForTimeout(3000);
await p.addStyleTag({ content: '.lil-gui, #hint { display: none !important; }' });
const shots = [];
for (let i = 0; i < 25; i++) {
  shots.push((await p.screenshot({ clip: { x: 150, y: 150, width: 500, height: 300 } })).toString('base64'));
  await p.waitForTimeout(500);
}
const diffs = await p.evaluate(async (shots) => {
  const load = (s) => new Promise((res) => { const im = new Image(); im.onload = () => res(im); im.src = 'data:image/png;base64,' + s; });
  const c = document.createElement('canvas'); c.width = 500; c.height = 300;
  const g = c.getContext('2d', { willReadFrequently: true });
  const px = [];
  for (const s of shots) { g.drawImage(await load(s), 0, 0); px.push(g.getImageData(0, 0, 500, 300).data); }
  const out = [];
  for (let k = 1; k < px.length; k++) {
    let d = 0; const a = px[k - 1], b = px[k];
    for (let i = 0; i < a.length; i += 4) d += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    out.push(+(d / (a.length / 4) / 3).toFixed(2));
  }
  return out;
}, shots);
const mean = diffs.reduce((s, v) => s + v, 0) / diffs.length;
console.log(`${label}: mean change ${mean.toFixed(2)}, max ${Math.max(...diffs)}; per 0.5 s: ${diffs.join(' ')}`);
await b.close();
