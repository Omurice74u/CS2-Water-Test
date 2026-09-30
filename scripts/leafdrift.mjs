// How freely leaves glide: replays a recorded session (H key) and tracks
// every leaf every 50 ms, then reports leaf speeds away from the legs and the
// "glides": runs a leaf keeps moving faster than 0.15 m/s once it's more than
// 0.3 m from any leg (how far and how long it coasts).
// usage: node scripts/leafdrift.mjs "Test Sessions/<file>.json" [extra url params]
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
const [file, extra = ''] = process.argv.slice(2);
const rec = JSON.parse(readFileSync(file, 'utf8'));
const settings = Object.entries(rec.settings).filter(([k]) => k !== 'value').map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
const url = `http://localhost:5173/?drips=0&preset=topdown&eye=${rec.eye.join(',')}&aim=${rec.aim.join(',')}&${settings}${extra ? `&${extra}` : ''}`;
const b = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
const p = await b.newPage({ viewport: { width: 1280, height: 800 } });
await p.goto(url);
await p.waitForFunction(() => window.__debris && window.__sim, null, { timeout: 60000 });
await p.waitForTimeout(3000);
const total = rec.events[rec.events.length - 1][0] - rec.events[0][0] + 5;
const samples = await p.evaluate(async ({ events, total }) => {
  const { debris, POOL_W, POOL_D } = window.__debris;
  const n = debris.mesh.geometry.instanceCount;
  const out = [];
  const t0 = performance.now();
  window.__replay(events);
  await new Promise((done) => {
    let last = -1;
    const tick = () => {
      const t = (performance.now() - t0) / 1000;
      if (t - last >= 0.05) {
        last = t;
        const d = debris.read();
        const xz = new Float32Array(n * 2);
        for (let i = 0; i < n; i++) { xz[i * 2] = d[i * 4]; xz[i * 2 + 1] = d[i * 4 + 1]; }
        const legs = [...window.__sim.pressure.values()].map((s) => [s.pos[0] - POOL_W / 2, s.pos[1] - POOL_D / 2, s.presence]);
        out.push({ t, xz: Array.from(xz), legs });
      }
      if (t < total) requestAnimationFrame(tick); else done();
    };
    requestAnimationFrame(tick);
  });
  return out;
}, { events: rec.events, total });
await b.close();

const n = samples[0].xz.length / 2;
const far = [];            // speeds away from legs
const glides = [];         // [distance m, duration s]
const run = new Array(n).fill(null);
for (let k = 1; k < samples.length; k++) {
  const a = samples[k - 1], c = samples[k];
  const dt = c.t - a.t;
  for (let i = 0; i < n; i++) {
    const x = c.xz[i * 2], z = c.xz[i * 2 + 1];
    const dx = x - a.xz[i * 2], dz = z - a.xz[i * 2 + 1];
    const v = Math.hypot(dx, dz) / dt;
    const nearLeg = [...a.legs, ...c.legs].some((l) => Math.hypot(l[0] - x, l[1] - z) < 0.3);
    if (!nearLeg) far.push(v);
    if (!nearLeg && v > 0.15) {
      run[i] = run[i] || { d: 0, t: 0 };
      run[i].d += v * dt; run[i].t += dt;
    } else if (run[i]) { glides.push(run[i]); run[i] = null; }
  }
}
run.forEach((r) => r && glides.push(r));
far.sort((a, b) => a - b);
const pct = (q) => far[Math.floor(q * (far.length - 1))].toFixed(3);
glides.sort((a, b) => b.d - a.d);
console.log(`${n} leaves, ${samples.length} samples over ${samples[samples.length - 1].t.toFixed(1)} s`);
console.log(`speed away from legs (m/s): median ${pct(0.5)}  p95 ${pct(0.95)}  p99 ${pct(0.99)}  max ${pct(1)}`);
console.log(`glides (> 0.15 m/s, > 0.3 m from a leg): ${glides.length}, total ${glides.reduce((s, g) => s + g.d, 0).toFixed(2)} m`);
console.log('longest:', glides.slice(0, 8).map((g) => `${(g.d * 100).toFixed(0)} cm / ${g.t.toFixed(2)} s`).join(', '));
