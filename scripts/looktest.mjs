// Regression: wade in Canal, switch to Clean via the menu, check silt and oil are cleared.
// usage: node scripts/looktest.mjs (dev server running)
import { chromium } from 'playwright-core';
const b = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
const p = await b.newPage({ viewport: { width: 1280, height: 800 } });
await p.goto('http://localhost:5173/?drips=0&preset=topdown&eye=0,6,0.01&aim=0,0,0');
await p.waitForFunction(() => window.__sim, null, { timeout: 60000 });
await p.waitForTimeout(3000);
const read = () => p.evaluate(() => { const s = window.__sim.measureSilt(); return `silt mean ${s.mean.toFixed(2)} max ${s.max.toFixed(1)}  oil mean ${s.oil.toFixed(1)} nm`; });
console.log('canal start:', await read());
await p.mouse.move(400, 400); await p.mouse.down();
for (let i = 0; i < 60; i++) { await p.mouse.move(400 + 500 * Math.abs(Math.sin(i / 6)), 400 + 60 * Math.sin(i / 3), { steps: 2 }); }
await p.mouse.up(); await p.waitForTimeout(500);
console.log('after wade:', await read());
const ok = await p.evaluate(() => {
  const sel = [...document.querySelectorAll('.lil-gui select')].find((s) => [...s.options].some((o) => o.textContent === 'Clean'));
  if (!sel) return false;
  sel.value = [...sel.options].find((o) => o.textContent === 'Clean').value;
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
});
await p.waitForTimeout(1000);
console.log('switched', ok, 'clean:', await read());
await p.screenshot({ path: 'captures/_looktest.png' });
await b.close();
