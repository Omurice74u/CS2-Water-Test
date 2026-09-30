import * as THREE from 'three';

// Tileable flagstones (running bond), multiplied by the demo's stone noise.
// Refraction only reads if the bed has edges for it to bend.
export function makeFlagstoneTexture(stoneImage, { size = 1024, rows = 6, seed = 7 } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  let s = seed;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);

  ctx.fillStyle = '#4a4336';
  ctx.fillRect(0, 0, size, size);

  const rowH = size / rows;
  const grout = size * 0.006;
  for (let r = 0; r < rows; r++) {
    let x = rand() * rowH;
    const start = x;
    while (x < start + size) {
      const w = rowH * (0.9 + rand() * 1.1);
      const tint = 150 + rand() * 45;
      const warm = rand() * 18;
      ctx.fillStyle = `rgb(${tint + warm}, ${tint * 0.93 + warm * 0.5}, ${tint * 0.78})`;
      // Draw twice so stones crossing the right edge wrap to the left.
      for (const dx of [0, -size]) {
        roundRect(ctx, x + dx + grout, r * rowH + grout, Math.min(w, start + size - x) - 2 * grout, rowH - 2 * grout, rowH * 0.08);
      }
      x += w;
    }
  }

  ctx.globalCompositeOperation = 'multiply';
  ctx.drawImage(stoneImage, 0, 0, size, size);
  ctx.globalCompositeOperation = 'source-over';

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

function roundRect(ctx, x, y, w, h, r) {
  if (w <= 0 || h <= 0) return;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.fill();
}

// Poured concrete, pale grey (reference/Pillars): not tiles. One pour per
// texture tile with a faint saw-cut control joint at its edge (every 2.4 m
// at the scene's UV scale, a typical slab spacing), broad tonal blotching
// from the pour and curing, the stone noise as fine mottling, pitting
// (air voids), a few hairline cracks and darker weathering stains. Tileable.
export function makeConcreteTexture(stoneImage, { size = 1024, seed = 11 } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  let s = seed;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  // Draw at (x, y) and at its wrapped copies, so the tile repeats seamlessly.
  const wrapped = (x, y, r, fn) => {
    for (const dx of [-size, 0, size]) {
      for (const dy of [-size, 0, size]) {
        if (x + dx + r < 0 || x + dx - r > size || y + dy + r < 0 || y + dy - r > size) continue;
        fn(x + dx, y + dy);
      }
    }
  };
  const blob = (x, y, r, rgb, a) => wrapped(x, y, r, (cx, cy) => {
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, `rgba(${rgb}, ${a})`);
    g.addColorStop(1, `rgba(${rgb}, 0)`);
    ctx.fillStyle = g;
    ctx.fillRect(cx - r, cy - r, 2 * r, 2 * r);
  });

  ctx.fillStyle = 'rgb(200, 199, 194)';
  ctx.fillRect(0, 0, size, size);

  // Broad tonal variation of the pour: large soft light and dark patches.
  for (let k = 0; k < 18; k++) {
    const light = rand() < 0.5;
    blob(rand() * size, rand() * size, size * (0.12 + rand() * 0.25),
      light ? '222, 221, 216' : '168, 166, 158', 0.25 + rand() * 0.25);
  }

  // Fine mottling from the stone noise, softened toward white.
  ctx.globalAlpha = 0.3;
  ctx.globalCompositeOperation = 'multiply';
  ctx.drawImage(stoneImage, 0, 0, size, size);
  ctx.globalAlpha = 1;

  // Weathering stains.
  for (let k = 0; k < 10; k++) {
    blob(rand() * size, rand() * size, size * (0.02 + rand() * 0.06), '140, 137, 128', 0.2 + rand() * 0.25);
  }
  // Pitting: small dark air voids.
  for (let k = 0; k < 900; k++) {
    const x = rand() * size;
    const y = rand() * size;
    const r = 0.6 + rand() * rand() * 3;
    ctx.fillStyle = `rgba(110, 108, 102, ${0.25 + rand() * 0.4})`;
    wrapped(x, y, r, (cx, cy) => { ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * Math.PI); ctx.fill(); });
  }
  ctx.globalCompositeOperation = 'source-over';

  // Hairline cracks: short wandering polylines.
  ctx.strokeStyle = 'rgba(95, 93, 88, 0.55)';
  ctx.lineWidth = 1.2;
  for (let k = 0; k < 4; k++) {
    let x = rand() * size;
    let y = rand() * size;
    let a = rand() * Math.PI * 2;
    const pts = [[x, y]];
    for (let i = 0; i < 14; i++) {
      a += (rand() - 0.5) * 0.9;
      x += Math.cos(a) * size * 0.012;
      y += Math.sin(a) * size * 0.012;
      pts.push([x, y]);
    }
    wrapped(pts[0][0], pts[0][1], size * 0.2, (cx, cy) => {
      const ox = cx - pts[0][0];
      const oy = cy - pts[0][1];
      ctx.beginPath();
      pts.forEach(([px, py], i) => (i ? ctx.lineTo(px + ox, py + oy) : ctx.moveTo(px + ox, py + oy)));
      ctx.stroke();
    });
  }

  // Saw-cut control joint along the tile edge: thin, a little darker.
  ctx.fillStyle = 'rgba(120, 118, 112, 0.7)';
  const j = size * 0.0025;
  ctx.fillRect(0, 0, size, j);
  ctx.fillRect(0, 0, j, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  return tex;
}
