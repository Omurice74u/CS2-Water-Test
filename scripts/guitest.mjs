// GUI regression: in headed Edge, checks the Look and camera preset buttons
// (apply + highlight), a reset button, the H-key session settings, folder
// open state kept across a reload, URL overrides, and console errors;
// screenshots to captures/_gui-*.png.
// usage: node scripts/guitest.mjs (dev server running)
import { chromium } from 'playwright-core';
const b = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
const ctx = await b.newContext({ viewport: { width: 1600, height: 900 } });
const p = await ctx.newPage();
const errors = [];
p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
p.on('pageerror', (e) => errors.push(String(e).slice(0, 300)));
await p.goto('http://localhost:5173/?drips=0');
await p.waitForFunction(() => window.__debris, null, { timeout: 60000 });
await p.waitForTimeout(2500);
await p.screenshot({ path: 'captures/_gui-default.png' });

const look = () => p.evaluate(() => [...document.querySelectorAll('.rc-row button.on')].map((b) => b.textContent));
const clickBtn = (t) => p.evaluate((t) => { [...document.querySelectorAll('.rc-row button')].find((b) => b.textContent === t).click(); }, t);
console.log('active buttons at load:', await look());
await clickBtn('Mud'); await p.waitForTimeout(800);
const mud = await p.evaluate(() => [...document.querySelectorAll('.lil-controller')].find((c) => c.textContent.includes('Secchi depth'))?.querySelector('input')?.value);
console.log('after Mud click:', await look(), 'secchi field =', mud);
await p.screenshot({ path: 'captures/_gui-mud.png' });

// Open Light and Scene & camera on the left, click a camera preset.
await p.evaluate(() => { for (const t of ['Light', 'Scene & camera']) [...document.querySelectorAll('.lil-title')].find((e) => e.textContent === t).click(); });
await p.waitForTimeout(300);
await clickBtn('edge'); await p.waitForTimeout(600);
console.log('after edge click:', await look());
await p.screenshot({ path: 'captures/_gui-left.png' });

// Reset: move Secchi via its controller, then the row's reset button.
const resetOk = await p.evaluate(() => {
  const row = [...document.querySelectorAll('.lil-controller')].find((c) => c.textContent.includes('Secchi depth'));
  const input = row.querySelector('input'); const before = input.value;
  input.value = '3'; input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true }));
  const moved = input.value;
  row.querySelector('.rc-reset').click();
  return { before, moved, after: row.querySelector('input').value };
});
console.log('reset:', resetOk);

// H-key session: settings changed include look + preset.
const sess = await p.evaluate(async () => {
  let text = null;
  const orig = navigator.clipboard?.writeText?.bind(navigator.clipboard);
  const a = document.createElement;
  window.__sessCapture = null;
  const origCreate = URL.createObjectURL;
  URL.createObjectURL = (blob) => { blob.text().then((t) => { window.__sessCapture = t; }); return origCreate(blob); };
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h' }));
  await new Promise((r) => setTimeout(r, 800));
  URL.createObjectURL = origCreate;
  return window.__sessCapture ? JSON.parse(window.__sessCapture).settings : 'no capture';
});
console.log('session settings:', JSON.stringify(sess));

// Reload: Light / Scene stay open (remembered), Surface clutter + Water open.
await p.reload();
await p.waitForFunction(() => window.__debris, null, { timeout: 60000 });
await p.waitForTimeout(1500);
const openState = await p.evaluate(() => [...document.querySelectorAll('.lil-gui.lil-root > .lil-children > .lil-gui, .lil-gui.root > .children > .lil-gui')].map((f) => `${f.querySelector('.lil-title').textContent}:${f.classList.contains('lil-closed') || f.classList.contains('closed') ? 'closed' : 'open'}`));
console.log('after reload:', openState.join(', '));
await p.screenshot({ path: 'captures/_gui-reload.png' });

// URL overrides.
await p.goto('http://localhost:5173/?drips=0&look=Mud&secchi=0.1&preset=edge');
await p.waitForFunction(() => window.__debris, null, { timeout: 60000 });
await p.waitForTimeout(1500);
const url = await p.evaluate(() => ({ on: [...document.querySelectorAll('.rc-row button.on')].map((b) => b.textContent),
  secchi: [...document.querySelectorAll('.lil-controller')].find((c) => c.textContent.includes('Secchi depth'))?.querySelector('input')?.value }));
console.log('URL overrides:', JSON.stringify(url));
console.log('errors:', errors.length ? errors : 'none');
await b.close();
