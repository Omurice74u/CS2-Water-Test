// Captures the fixed camera presets in a real, headed Edge window on the GPU
// (screenshots.md). Each run gets its own folder under captures/.
//
//   npm run capture                          final view, all presets
//   npm run capture -- --views=caustics,fresnel --presets=topdown --label=caustics
//
// Aborts if the WebGL renderer is a software one: those shots can't be used
// to judge the look.

import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE = process.env.CAPTURE_URL || 'http://localhost:5173/';
const ALL_PRESETS = ['grazing', 'waterline', 'topdown', 'shadow', 'edge'];
// Fixed sun and animation time, so runs are comparable.
// t=30: the breeze brings the ripples to their steady state in ~24 s
// (amplitude relaxes over 2 / damping = 13 s).
const FIXED = 'capture=1&sunAzimuth=215&sunElevation=34&t=30';

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const s = a.replace(/^--/, '');
  const i = s.indexOf('=');
  return i < 0 ? [s, 'true'] : [s.slice(0, i), s.slice(i + 1)];
}));
const presets = args.presets ? args.presets.split(',') : ALL_PRESETS;
const views = ['final', ...(args.views ? args.views.split(',').filter((v) => v !== 'final') : [])];
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const dir = join('captures', args.label ? `${stamp}-${args.label}` : stamp);

async function up() {
  try { return (await fetch(BASE, { signal: AbortSignal.timeout(3000) })).ok; } catch { return false; }
}

let server = null;
if (!(await up())) {
  console.log('Starting the dev server...');
  server = spawn('npx', ['vite', '--port', '5173', '--strictPort'], { shell: true, stdio: 'ignore' });
  for (let i = 0; i < 60 && !(await up()); i++) await new Promise((r) => setTimeout(r, 500));
  if (!(await up())) throw new Error(`dev server not reachable at ${BASE}`);
}

mkdirSync(dir, { recursive: true });
const log = [];
const browser = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
let exitCode = 0;

try {
  const [vw, vh] = (args.size || '1280x800').split('x').map(Number);
  const context = await browser.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on('console', (m) => log.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', (e) => log.push(`[pageerror] ${e.message}`));

  const shots = [];
  for (const preset of presets) {
    for (const view of views) {
      // --extra="eye=1,1,4&aim=1,0,1" appends to every URL (ad-hoc cameras).
      const url = `${BASE}?${FIXED}&preset=${preset}&view=${view}${args.extra ? `&${args.extra}` : ''}`;
      log.push(`--- ${preset} / ${view}: ${url}`);
      await page.goto(url);
      await page.waitForFunction(() => window.__captureReady === true, null, { timeout: 60000 });

      if (shots.length === 0) {
        const gpu = await page.evaluate(() => window.__glRenderer);
        log.push(`WebGL renderer: ${gpu}`);
        console.log(`WebGL renderer: ${gpu}`);
        if (/swiftshader|llvmpipe|software/i.test(gpu)) {
          throw new Error(`software renderer (${gpu}): these screenshots can't be used to judge the look`);
        }
      }

      const file = `${preset}-${view}.png`;
      await page.screenshot({ path: join(dir, file) });
      shots.push(file);
      console.log(`  ${file}`);
    }
  }

  // One contact sheet per preset when several views were taken, so a run can
  // be reviewed a preset at a time. Half size, labelled.
  if (views.length > 1) {
    for (const preset of presets) {
      const cells = views.map((v) => `<figure><img src="${preset}-${v}.png"><figcaption>${v}</figcaption></figure>`).join('');
      const html = join(dir, `_sheet-${preset}.html`);
      writeFileSync(html, `<!doctype html><style>body{margin:0;background:#000;display:grid;grid-template-columns:repeat(4,640px);grid-auto-rows:400px}
        figure{margin:0;position:relative}img{width:640px;height:400px;display:block}
        figcaption{position:absolute;left:0;top:0;background:#000c;color:#ff0;font:14px monospace;padding:2px 6px}</style>${cells}`);
      await page.setViewportSize({ width: 640 * Math.min(4, views.length), height: 400 * Math.ceil(views.length / 4) });
      await page.goto(pathToFileURL(resolve(html)).href);
      await page.waitForFunction(() => [...document.images].every((i) => i.complete && i.naturalWidth));
      await page.screenshot({ path: join(dir, `_sheet-${preset}.png`) });
      unlinkSync(html);
    }
  }

  const errors = log.filter((l) => /Shader Error|\[error\]|\[pageerror\]|GL_INVALID/.test(l));
  if (errors.length) {
    console.error(`${errors.length} error line(s) in the page log, see log.txt`);
    exitCode = 1;
  }
  console.log(`Saved ${shots.length} screenshots to ${dir}`);
} catch (err) {
  console.error(String(err.message || err));
  log.push(`[capture] ${err.stack || err}`);
  exitCode = 2;
} finally {
  writeFileSync(join(dir, 'log.txt'), log.join('\n') + '\n');
  await browser.close();
  if (server) server.kill();
}
process.exit(exitCode);
