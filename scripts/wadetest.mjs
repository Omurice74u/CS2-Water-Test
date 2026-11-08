// A straight wade in world coordinates (through window.__replay, so any
// camera works), screenshotted from a low near-first-person camera while and
// after the leg moves. For comparing wade styles in the final render.
// usage: node scripts/wadetest.mjs <label> "<url params>" [pointer speed m/s = 3.5]
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
const [label = 'wade', extra = '', speedArg = '3.5'] = process.argv.slice(2);
const speed = Number(speedArg);
const dir = `captures/_wadetest-${label}`;
mkdirSync(dir, { recursive: true });
const b = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
const p = await b.newPage({ viewport: { width: 1280, height: 800 } });
p.on('console', (m) => { if (m.type() === 'error') console.log('[page error]', m.text().slice(0, 200)); });
// Eye 1.2 m up at the pool's near edge, looking along the wade path.
await p.goto(`http://localhost:5173/?drips=0&eye=-2.6,1.2,1.9&aim=0.4,0,0.2${extra ? `&${extra}` : ''}`);
await p.waitForFunction(() => window.__replay, null, { timeout: 60000 });
await p.waitForTimeout(3000);
await p.addStyleTag({ content: '.lil-gui { display: none !important; }' });
// Path: 2.4 m across the view, from (-1.6, 1.2) to (0.8, 0.2).
const a = [-1.6, 1.2], c = [0.8, 0.2], len = Math.hypot(c[0] - a[0], c[1] - a[1]);
const dur = len / speed, events = [[0, 'd', a[0], a[1]]];
for (let t = 1 / 60; t < dur; t += 1 / 60) {
  const f = t / dur;
  events.push([t, 'm', a[0] + (c[0] - a[0]) * f, a[1] + (c[1] - a[1]) * f]);
}
events.push([dur, 'm', c[0], c[1]]);
events.push([dur + 1.5, 'u']);
p.evaluate((ev) => window.__replay(ev), events);
const shots = [0.5, 1.0, 1.5, 2.0, 3.0];
const t0 = Date.now();
for (const s of shots) {
  await p.waitForTimeout(Math.max(0, s * 1000 - (Date.now() - t0)));
  await p.screenshot({ path: `${dir}/t${s.toFixed(1)}.png` });
}
await b.close();
console.log(`saved ${shots.length} to ${dir}`);
