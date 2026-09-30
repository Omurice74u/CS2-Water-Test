// Leaf/fleck overlaps: counts particle pairs whose contact capsules overlap
// by more than 1 mm (the shapes in debris.js: dCapsule / capsuleOf) right
// after load and every 250 ms while a recorded session replays (with no
// session: 20 s of breeze), and where the last ones were.
// usage: node scripts/leafoverlap.mjs ["Test Sessions/<file>.json"] (dev server running)
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
const file = process.argv[2];
const rec = file ? JSON.parse(readFileSync(file, 'utf8')) : null;
const settings = rec ? Object.entries(rec.settings).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&') : '';
const b = await chromium.launch({ channel: 'msedge', headless: false, args: ['--ignore-gpu-blocklist'] });
const p = await b.newPage({ viewport: { width: 1280, height: 800 } });
p.on('console', (m) => { if (m.type() === 'error') console.log('[page error]', m.text().slice(0, 300)); });
await p.goto(`http://localhost:5173/?drips=0${rec ? `&preset=topdown&eye=${rec.eye}&aim=${rec.aim}&${settings}` : ''}`);
await p.waitForFunction(() => window.__debris, null, { timeout: 60000 });
const res = await p.evaluate(async (events) => {
  const { debris } = window.__debris;
  const fract = (v) => v - Math.floor(v);
  const cap = (x, z, h, s) => {
    const leaf = s < 0.45, size = leaf ? 0.06 + 0.08 * fract(s * 7.3) : 0.008 + 0.012 * fract(s * 5.1), k = fract(s * 13.7);
    const [cx, hl, r] = !leaf ? [0, 0, 0.5] : k < 0.4 ? [-0.05, 0, 0.49] : k < 0.75 ? [0.135, 0.155, 0.33] : [0.135, 0.045, 0.44];
    const dx = Math.cos(h), dz = Math.sin(h);
    return { a: [x + dx * (cx - hl) * size, z + dz * (cx - hl) * size], b: [x + dx * (cx + hl) * size, z + dz * (cx + hl) * size], r: r * size };
  };
  const seg = (p1, q1, p2, q2) => {   // sampled closest distance (fine enough for a count)
    let m = 1e9;
    for (let i = 0; i <= 12; i++) for (let j = 0; j <= 12; j++) {
      const s = i / 12, t = j / 12;
      m = Math.min(m, Math.hypot(p1[0] + (q1[0] - p1[0]) * s - p2[0] - (q2[0] - p2[0]) * t, p1[1] + (q1[1] - p1[1]) * s - p2[1] - (q2[1] - p2[1]) * t));
    }
    return m;
  };
  const count = () => {
    const d = debris.read(), n = debris.mesh.geometry.instanceCount, caps = [];
    for (let i = 0; i < n; i++) caps.push(cap(d[i * 4], d[i * 4 + 1], d[i * 4 + 2], d[i * 4 + 3]));
    let pairs = 0, worst = 0; const where = [];
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      const A = caps[i], B = caps[j];
      if (Math.hypot(A.a[0] - B.a[0], A.a[1] - B.a[1]) > 0.3) continue;
      const o = A.r + B.r - seg(A.a, A.b, B.a, B.b);
      if (o > 0.001) { pairs++; worst = Math.max(worst, o); where.push([+d[i * 4].toFixed(2), +d[i * 4 + 1].toFixed(2), +(o * 1000).toFixed(0)]); }
    }
    window.__lastWhere = where;
    return { pairs, worstMm: +(worst * 1000).toFixed(1) };
  };
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const start = count();
  let maxPairs = 0, worstMm = 0, samples = 0, sumPairs = 0;
  if (events) {
    window.__replay(events);
    const t0 = performance.now(), dur = (events[events.length - 1][0] - events[0][0]) * 1000 + 2000;
    while (performance.now() - t0 < dur) {
      await new Promise((r) => setTimeout(r, 250));
      const c = count(); samples++;
      sumPairs += c.pairs; maxPairs = Math.max(maxPairs, c.pairs); worstMm = Math.max(worstMm, c.worstMm);
    }
  }
  if (!events) {
    const t0 = performance.now();
    while (performance.now() - t0 < 20000) { await new Promise((r) => setTimeout(r, 250)); const c = count(); samples++; sumPairs += c.pairs; maxPairs = Math.max(maxPairs, c.pairs); worstMm = Math.max(worstMm, c.worstMm); }
    return { atStart: start, idle20s: { samples, meanPairs: +(sumPairs / samples).toFixed(2), maxPairs, worstMm }, lastWhere: window.__lastWhere.slice(0, 10) };
  }
  return { lastWhere: window.__lastWhere.slice(0, 10), atStart: start, duringReplay: events ? { samples, meanPairs: +(sumPairs / Math.max(samples, 1)).toFixed(2), maxPairs, worstMm } : null };
}, rec ? rec.events : null);
console.log(JSON.stringify(res));
await b.close();
