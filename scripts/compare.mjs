import { chromium } from 'playwright-core';
// Side-by-side crops of screenshots, for A/B checks between capture runs.
// usage: node scripts/compare.mjs out.png x y w h scale "label1=path1.png" "label2=path2.png" ...
// (x, y, w, h in source pixels of a 1280-wide capture; scale enlarges; labels must not contain "=")
import { writeFileSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const [out, x, y, w, h, sc, ...imgs] = process.argv.slice(2);
const cells = imgs.map((a) => { const [l, f] = a.split('='); return `<figure><div style="width:${w*sc}px;height:${h*sc}px;overflow:hidden;position:relative"><img src="${pathToFileURL(resolve(f)).href}" style="position:absolute;left:${-x*sc}px;top:${-y*sc}px;width:${1280*sc}px;image-rendering:pixelated"></div><figcaption>${l}</figcaption></figure>`; }).join('');
const html = resolve('captures/_crop.html');
writeFileSync(html, `<!doctype html><style>body{margin:0;background:#000;display:flex}figure{margin:0;position:relative}figcaption{position:absolute;left:0;top:0;background:#000c;color:#ff0;font:14px monospace;padding:2px 6px}</style>${cells}`);
const b = await chromium.launch({ channel: 'msedge', headless: true });
const p = await b.newPage({ viewport: { width: Math.ceil(w * sc * imgs.length), height: Math.ceil(h * sc) } });
await p.goto(pathToFileURL(html).href);
await p.waitForFunction(() => [...document.images].every((i) => i.complete && i.naturalWidth));
await p.screenshot({ path: out });
await b.close(); unlinkSync(html);
