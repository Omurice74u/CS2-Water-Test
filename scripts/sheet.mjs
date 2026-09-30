// Contact sheets of image files (e.g. video frames), 3 rows per sheet:
//   node scripts/sheet.mjs <outPrefix> <cols> <thumbW> file...
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
const [prefix, cols, tw, ...files] = process.argv.slice(2);
const per = Number(cols) * 3;
const b = await chromium.launch({ channel: 'msedge', headless: true });
const p = await b.newPage();
for (let s = 0; s < files.length; s += per) {
  const grp = files.slice(s, s + per);
  const imgs = grp.map((f) => `<figure><img src="data:image/png;base64,${readFileSync(f).toString('base64')}"><figcaption>${f.split(/[\/]/).pop()}</figcaption></figure>`).join('');
  await p.setContent(`<style>body{margin:0;background:#000;display:grid;grid-template-columns:repeat(${cols},${tw}px)}figure{margin:0;position:relative}img{width:${tw}px;display:block}figcaption{position:absolute;top:2px;left:4px;color:#ff0;font:12px monospace}</style>${imgs}`);
  await p.waitForTimeout(200);
  await p.screenshot({ path: `${prefix}${String(s / per).padStart(2, '0')}.png`, fullPage: true });
}
await b.close();
