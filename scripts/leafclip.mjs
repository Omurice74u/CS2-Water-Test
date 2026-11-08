// Leaf clipping check: replays a recorded session and, every 250 ms, tests
// each leaf segment (edge and diagonal midpoints) against the water mesh as
// drawn, reporting how often and how far a leaf dips under it, for the
// vertex-only placement and the half-segment max the shader uses.
// usage: node scripts/leafclip.mjs "Test Sessions/<file>.json" (dev server running)
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
const rec = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const settings = Object.entries(rec.settings).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
const b = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
const p = await b.newPage({ viewport: { width: 1280, height: 800 } });
await p.goto(`http://localhost:5173/?drips=0&preset=topdown&eye=${rec.eye}&aim=${rec.aim}&${settings}`);
await p.waitForFunction(() => window.__debris && window.__sim, null, { timeout: 60000 });
await p.waitForTimeout(3000);
const res = await p.evaluate(async (events) => {
  const sim = window.__sim, { debris, POOL_W, POOL_D } = window.__debris;
  window.__replay(events);
  const W = sim.width, H = sim.height, buf = new Float32Array(W * H * 4);
  const hTex = (u, v) => {
    const x = Math.min(Math.max(u * W - 0.5, 0), W - 1), y = Math.min(Math.max(v * H - 0.5, 0), H - 1);
    const i = Math.min(Math.floor(x), W - 2), j = Math.min(Math.floor(y), H - 2), fx = x - i, fy = y - j;
    const g = (a, c) => buf[(c * W + a) * 4];
    return ((g(i, j) * (1 - fx) + g(i + 1, j) * fx) * (1 - fy) + (g(i, j + 1) * (1 - fx) + g(i + 1, j + 1) * fx) * fy) * sim.amplitude;
  };
  const hTri = (x, z) => {
    const gx = (x / POOL_W + 0.5) * W, gy = (z / POOL_D + 0.5) * H, i = Math.floor(gx), j = Math.floor(gy), fx = gx - i, fy = gy - j;
    const ha = hTex(i / W, j / H), hb = hTex(i / W, (j + 1) / H), hc = hTex((i + 1) / W, (j + 1) / H), hd = hTex((i + 1) / W, j / H);
    return fx + fy <= 1 ? ha + fx * (hd - ha) + fy * (hb - ha) : hc + (1 - fx) * (hb - hc) + (1 - fy) * (hd - hc);
  };
  const stats = { tri: { worst: 0, over: 0 }, max: { worst: 0, over: 0 } }; let total = 0;
  const t0 = performance.now(), dur = (events[events.length - 1][0] - events[0][0]) * 1000 + 2000;
  while (performance.now() - t0 < dur) {
    await new Promise((r) => setTimeout(r, 250));
    sim.renderer.readRenderTargetPixels(sim.read, 0, 0, W, H, buf);
    const d = debris.read(), n = debris.mesh.geometry.instanceCount;
    for (let k = 0; k < n; k++) {
      const s = d[k * 4 + 3]; if (!(s < 0.45)) continue;
      const size = 0.06 + 0.08 * ((s * 7.3) % 1), ex = 1.35 * size, ey = size, cr = Math.cos(d[k * 4 + 2]), sr = Math.sin(d[k * 4 + 2]);
      const lift = 0.001 + 0.001 * ((s * 97) % 1);
      const P = (a, c) => { const lx = (a / 8 - 0.5) * ex, ly = (c / 8 - 0.5) * ey; return [d[k * 4] + lx * cr - ly * sr, d[k * 4 + 1] + lx * sr + ly * cr]; };
      const vert = { tri: [], max: [] };
      for (let a = 0; a <= 8; a++) for (let c = 0; c <= 8; c++) {
        const [x, z] = P(a, c), hx = 0.5 * ex / 8, hy = 0.5 * ey / 8;
        vert.tri.push(hTri(x, z));
        vert.max.push(Math.max(hTri(x, z), hTri(x + hx * cr, z + hx * sr), hTri(x - hx * cr, z - hx * sr), hTri(x - hy * sr, z + hy * cr), hTri(x + hy * sr, z - hy * cr)));
      }
      // Leaf chord vs the drawn water at edge midpoints and diagonal midpoints.
      const test = (a0, c0, a1, c1) => {
        const [x0, z0] = P(a0, c0), [x1, z1] = P(a1, c1), xm = (x0 + x1) / 2, zm = (z0 + z1) / 2, hw = hTri(xm, zm);
        total++;
        for (const m of ['tri', 'max']) {
          const chord = (vert[m][a0 * 9 + c0] + vert[m][a1 * 9 + c1]) / 2 + lift;
          const dip = hw - chord;
          stats[m].worst = Math.max(stats[m].worst, dip); if (dip > 0) stats[m].over++;
        }
      };
      for (let a = 0; a < 8; a++) for (let c = 0; c <= 8; c++) test(a, c, a + 1, c);
      for (let a = 0; a <= 8; a++) for (let c = 0; c < 8; c++) test(a, c, a, c + 1);
      for (let a = 0; a < 8; a++) for (let c = 0; c < 8; c++) test(a, c + 1, a + 1, c);
    }
  }
  const f = (m) => ({ worstMm: +(stats[m].worst * 1000).toFixed(2), pctUnder: +(100 * stats[m].over / total).toFixed(4) });
  return { samples: total, current: f('tri'), maxStencil: f('max') };
}, rec.events);
console.log(JSON.stringify(res));
await b.close();
