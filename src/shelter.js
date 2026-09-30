import * as THREE from 'three';

// How much of the breeze reaches the water, 0-1 over the pool, from what
// stands upwind. Evaluated analytically per texel on the CPU and rebuilt only
// when the wind direction or the obstacles change. The breeze setting is the
// wind over open water in this courtyard; this is what nearby obstacles take
// off it.
//
//   Pool edge: air comes over the walkway (a step of height H above the
//   water) and separates. Backward-facing-step flows reattach ~6-7 H
//   downstream, so the wind at the water recovers between 2 H and 7 H from
//   the edge, and the ripples it raises then need fetch to grow: amplitude
//   ~ 1 - exp(-fetch / 0.4 m) for centimetre ripples in light air.
//
//   Pillars: each post's wake in the air. Schlichting's far-wake solution
//   for a 2D bluff body: centreline velocity deficit 0.98 sqrt(Cd D / x),
//   Gaussian across with half-width 0.25 sqrt(Cd D x), D the width the post
//   presents to the wind. Clamped to a full deficit near the pillar, where
//   the far-wake form overshoots. A post only shelters as high as it stands:
//   a stub barely out of the water shelters little (scaled by its height
//   over 1 m, the height the wind over the pool is taken at).
//
// Ripple amplitude is taken to scale with the local wind speed.

const CD = 2.0;              // drag coefficient of a square post (sharp edges: ~2.0-2.2)
const FETCH_GROWTH = 0.4;    // m of fetch for ripples to reach ~63% of their amplitude

export function createShelter(width, height, poolW, poolD) {
  const data = new Float32Array(width * height);
  const texture = new THREE.DataTexture(data, width, height, THREE.RedFormat, THREE.FloatType);
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  let key = '';

  // Distance from (x, z) back along the wind to the pool edge.
  function fetchToEdge(x, z, wx, wz) {
    let t = Infinity;
    if (wx > 1e-6) t = Math.min(t, (x + poolW / 2) / wx);
    if (wx < -1e-6) t = Math.min(t, (x - poolW / 2) / wx);
    if (wz > 1e-6) t = Math.min(t, (z + poolD / 2) / wz);
    if (wz < -1e-6) t = Math.min(t, (z - poolD / 2) / wz);
    return t;
  }

  const smooth = (a, b, v) => {
    const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };

  function update(pillars, windAngleDeg, edgeHeight) {
    const k = `${pillars.length}|${windAngleDeg}|${edgeHeight}`;
    if (k === key) return false;
    key = k;
    const a = THREE.MathUtils.degToRad(windAngleDeg);
    const wx = Math.cos(a);
    const wz = Math.sin(a);
    for (let j = 0; j < height; j++) {
      const z = ((j + 0.5) / height - 0.5) * poolD;
      for (let i = 0; i < width; i++) {
        const x = ((i + 0.5) / width - 0.5) * poolW;
        // Behind the edge: wind recovery, then fetch growth.
        const f = fetchToEdge(x, z, wx, wz);
        const H = edgeHeight;
        let s = smooth(2 * H, 7 * H, f) * (1 - Math.exp(-Math.max(f - 2 * H, 0) / FETCH_GROWTH));
        // Behind each pillar.
        for (const p of pillars) {
          const dx = x - p.x;
          const dz = z - p.z;
          const along = dx * wx + dz * wz;
          // Half extents along and across the wind.
          const c = Math.cos(p.rot);
          const sn = Math.sin(p.rot);
          const ua = Math.abs(wx * c + wz * sn);
          const va = Math.abs(-wx * sn + wz * c);
          const halfAlong = p.hw * ua + p.hd * va;
          const halfAcross = p.hw * va + p.hd * ua;
          if (along <= halfAlong) continue;
          const across = -dx * wz + dz * wx;
          const D = 2 * halfAcross;
          const deficit = Math.min(1, 0.98 * Math.sqrt(CD * D / along)) * Math.min(1, p.top);
          const half = Math.max(halfAcross, 0.25 * Math.sqrt(CD * D * along));
          s *= 1 - deficit * Math.exp(-0.693 * (across / half) ** 2);
        }
        data[j * width + i] = s;
      }
    }
    texture.needsUpdate = true;
    return true;
  }

  return { texture, update };
}
