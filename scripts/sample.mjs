import { chromium } from 'playwright-core';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
// Mean colour of rectangles in a screenshot (sRGB 0-255, and linear
// luminance), read through the browser (no image libraries needed).
// usage: node scripts/sample.mjs image.png "label=x,y,w,h" ...
const [img, ...boxes] = process.argv.slice(2);
const b = await chromium.launch({ channel: 'msedge', headless: true });
const p = await b.newPage();
await p.goto(pathToFileURL(resolve(img)).href);
const res = await p.evaluate((boxes) => {
  const im = document.images[0];
  const c = document.createElement('canvas');
  c.width = im.naturalWidth; c.height = im.naturalHeight;
  const g = c.getContext('2d');
  g.drawImage(im, 0, 0);
  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  return boxes.map((s) => {
    const [label, r] = s.split('=');
    const [x, y, w, h] = r.split(',').map(Number);
    const d = g.getImageData(x, y, w, h).data;
    let R = 0, G = 0, B = 0, L = 0;
    const n = w * h;
    for (let i = 0; i < n; i++) {
      R += d[i * 4]; G += d[i * 4 + 1]; B += d[i * 4 + 2];
      L += 0.2126 * lin(d[i * 4]) + 0.7152 * lin(d[i * 4 + 1]) + 0.0722 * lin(d[i * 4 + 2]);
    }
    return `${label}: sRGB ${(R / n).toFixed(0)},${(G / n).toFixed(0)},${(B / n).toFixed(0)}  lin lum ${(L / n).toFixed(4)}`;
  });
}, boxes);
console.log(res.join('\n'));
await b.close();
