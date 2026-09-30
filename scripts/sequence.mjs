// Frame-by-frame capture of a live interaction: a left-drag wade driven
// inside the page in real time (so screenshots don't stall it), a screenshot
// every `every` ms, the film/foam numbers per frame, and a contact sheet.
// For behaviour that only shows over time (build-up, spreading, pulsing).
//
// usage: node scripts/sequence.mjs <label> "<url params>" [passes=4] [speed=2] [every=250] [after=8] [span=5.4]
//   The wade goes back and forth `passes` times across the pool's middle at
//   `speed` m/s (screen path from a top-down camera), then frames continue
//   for `after` s.
//   REPLAY=file.json replays a recorded session instead (the H key in the
//   page copies one: camera, changed settings, the last 2 minutes of input),
//   with the same camera and settings, at its original timing.
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [label = 'seq', extra = '', passes = '4', speed = '2', every = '250', after = '8', span = '5.4'] = process.argv.slice(2);
const BASE = process.env.CAPTURE_URL || 'http://localhost:5173/';
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const dir = join('captures', `${stamp}-seq-${label}`);
mkdirSync(dir, { recursive: true });
const rec = process.env.REPLAY ? JSON.parse(readFileSync(process.env.REPLAY, 'utf8')) : null;
const camera = rec ? `preset=topdown&eye=${rec.eye.join(',')}&aim=${rec.aim.join(',')}`
  : 'preset=topdown&eye=0,6,0.01&aim=0,0,0';   // the preset lifts the tilt limit
const settings = rec ? Object.entries(rec.settings).filter(([k]) => k !== 'value').map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&') : '';
const url = `${BASE}?drips=0&${camera}${settings ? `&${settings}` : ''}${extra ? `&${extra}` : ''}`;

const browser = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
// A shader that fails to compile only logs an error and renders nothing:
// report it, or a whole run is judged on a missing pass.
page.on('console', (m) => { if (m.type() === 'error') console.log(`[page error] ${m.text().slice(0, 400)}`); });
await page.goto(url);
await page.waitForFunction(() => window.__sim, null, { timeout: 60000 });
await page.waitForTimeout(4000);
await page.addStyleTag({ content: '.lil-gui { display: none !important; }' });

// Screen path: the pool's middle row, x from 330 to 950 px (~5.4 m at this
// camera, 115 px/m).
const pxPerM = 115;
const mid = 640;
const x0 = mid - Number(span) * pxPerM / 2, x1 = mid + Number(span) * pxPerM / 2, y = 400;
const passDur = (x1 - x0) / pxPerM / Number(speed);
const total = rec ? rec.events[rec.events.length - 1][0] - rec.events[0][0] : passDur * Number(passes);
if (rec) await page.evaluate((ev) => { window.__replay(ev); }, rec.events);
else await page.evaluate(({ x0, x1, y, passDur, total }) => {
  const el = document.querySelector('canvas');
  const fire = (type, x) => el.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true, pointerId: 1 }));
  const start = performance.now();
  fire('pointerdown', x0);
  const tick = () => {
    const t = (performance.now() - start) / 1000;
    if (t >= total) { fire('pointerup', x0); window.__wadeDone = true; return; }
    const k = t / passDur;
    const f = k % 2 < 1 ? k % 1 : 1 - (k % 1);
    fire('pointermove', x0 + (x1 - x0) * f);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}, { x0, x1, y, passDur, total });

const frames = [];
const t0 = Date.now();
const until = (total + Number(after)) * 1000;
let i = 0;
while (Date.now() - t0 < until) {
  const name = `f${String(i).padStart(3, '0')}.png`;
  const ts = (Date.now() - t0) / 1000;
  await page.screenshot({ path: join(dir, name) });
  const m = await page.evaluate(() => window.__telemetry.sample(performance.now() / 1000));
  frames.push({ ...m, name, t: ts });
  i++;
  const wait = Number(every) - ((Date.now() - t0) % Number(every));
  await page.waitForTimeout(wait);
}
await browser.close();

const log = frames.map((f) => `${f.t.toFixed(2)}s  film mean ${f.film.toFixed(4)} max ${f.filmMax.toFixed(2)} area ${(f.filmArea * 100).toFixed(1)}% piled ${(f.filmPiled * 100).toFixed(1)}%  foam ${f.foam.toFixed(4)}  silt ${f.silt}  flow max ${f.flowMax}`
  + (f.leg ? `  | leg ${f.leg.speed} m/s film ${f.leg.film} q ${f.leg.q}` : '')).join('\n');
writeFileSync(join(dir, 'telemetry.json'), JSON.stringify(frames));
writeFileSync(join(dir, 'log.txt'), `${url}\nwade: ${passes} passes at ${speed} m/s, ${total.toFixed(1)} s\n${log}\n`);
console.log(log);

// Contact sheet: every frame, 6 across, labelled with its time.
const cols = 6;
const w = 320;
const h = 200;
const cells = frames.map((f) => `<figure><img src="${pathToFileURL(resolve(dir, f.name)).href}"><figcaption>${f.t.toFixed(1)}s</figcaption></figure>`).join('');
const html = resolve(dir, '_sheet.html');
writeFileSync(html, `<!doctype html><style>body{margin:0;background:#000;display:grid;grid-template-columns:repeat(${cols},${w}px)}figure{margin:0;position:relative;width:${w}px;height:${h}px}img{width:${w}px;height:${h}px}figcaption{position:absolute;left:0;top:0;background:#000c;color:#ff0;font:12px monospace;padding:1px 4px}</style>${cells}`);
const b2 = await chromium.launch({ channel: 'msedge', headless: true });
const p2 = await b2.newPage({ viewport: { width: cols * w, height: Math.ceil(frames.length / cols) * h } });
await p2.goto(pathToFileURL(html).href);
await p2.waitForFunction(() => [...document.images].every((im) => im.complete && im.naturalWidth));
await p2.screenshot({ path: join(dir, '_sheet.png') });
await b2.close();
console.log(`Saved ${frames.length} frames and _sheet.png to ${dir}`);
