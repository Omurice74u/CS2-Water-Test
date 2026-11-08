// Scum texture wobble: wades back and forth in scum, and every frame reads the
// flow-carried texture coordinates (layer A) at cells 20-40 cm beside the
// path. Reports how much they jiggle (rms of the frame-to-frame change with
// the net drift removed, mm) and how far they drift net (mm/s). Jelly-like
// warping shows as a large jiggle.
// usage: node scripts/filmwobble.mjs [extra url params] (dev server running)
import { chromium } from 'playwright-core';
const extra = process.argv[2] || '';
const b = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
const p = await b.newPage({ viewport: { width: 1000, height: 600 } });
await p.goto(`http://localhost:5173/?drips=0&scum=0.8${extra ? `&${extra}` : ''}`);
await p.waitForFunction(() => window.__replay, null, { timeout: 60000 });
await p.waitForTimeout(2500);
const r = await p.evaluate(async () => {
  const sim = window.__sim;
  const W = sim.width, H = sim.height, buf = new Float32Array(W * H * 4);
  // Probe cells beside the path z = 0, x from -1 to 1.
  const probes = [];
  for (const x of [-0.6, 0, 0.6]) for (const z of [0.25, 0.4]) {
    probes.push([Math.floor((x / sim.poolSize.x + 0.5) * W), Math.floor((z / sim.poolSize.y + 0.5) * H)]);
  }
  const ev = [[0, 'd', -1, 0]];
  for (let t = 1 / 60; t < 6; t += 1 / 60) ev.push([t, 'm', Math.sin(t * 1.3), 0]);
  ev.push([6, 'u']);
  window.__replay(ev);
  const series = probes.map(() => []);
  const t0 = performance.now();
  let lastT = -1;
  while (performance.now() - t0 < 6000) {
    await new Promise((res) => requestAnimationFrame(res));
    const st = sim.time;
    if (st === lastT) continue;
    lastT = st;
    sim.renderer.readRenderTargetPixels(sim.coordRead, 0, 0, W, H, buf);
    probes.forEach(([i, j], k) => { const o = (j * W + i) * 4; series[k].push([st, buf[o], buf[o + 1]]); });
  }
  // Split at the 10 s layer resets (a jump), then jiggle = rms of the
  // second difference (acceleration-like), drift = mean speed.
  let jig = 0, nj = 0, drift = 0, nd = 0;
  for (const s of series) {
    for (let k = 2; k < s.length; k++) {
      const a = s[k - 2], m = s[k - 1], c = s[k];
      const d1 = Math.hypot(m[1] - a[1], m[2] - a[2]), d2 = Math.hypot(c[1] - m[1], c[2] - m[2]);
      if (d1 > 0.05 || d2 > 0.05) continue;   // a reset
      const ax = c[1] - 2 * m[1] + a[1], az = c[2] - 2 * m[2] + a[2];
      jig += ax * ax + az * az; nj++;
      drift += d2 / Math.max(c[0] - m[0], 1e-4); nd++;
    }
  }
  return { jiggleMm: +(Math.sqrt(jig / Math.max(nj, 1)) * 1000).toFixed(3), driftMmPerS: +(drift / Math.max(nd, 1) * 1000).toFixed(1), samples: nj };
});
console.log(JSON.stringify(r));
await b.close();
