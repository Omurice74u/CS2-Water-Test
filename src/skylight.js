import * as THREE from 'three';

// Sky brightness against the sun, from a clear-sky model rather than by eye.
//
//   Open sky: ASHRAE's clear-sky model puts the diffuse irradiance on a
//   horizontal surface at C x the direct normal irradiance, C ~ 0.06-0.14
//   through the year on clear days; haze and thin cloud raise it. The sky dome (sky.frag.glsl) is scaled so its
//   own cosine-weighted integral over the upper hemisphere gives that.
//
//   At the water: the courtyard walls hide part of the sky. The sky view
//   factor (the cosine-weighted share of the hemisphere that is sky) is
//   integrated from the actual wall geometry, and the walls in the rest of
//   the view bounce light of their own (Lambertian stone, part sunlit).
//
// Everything is in the renderer's units: the sun's normal irradiance is the
// directional light's colour x intensity.

const WALL_ALBEDO = 0.35;      // weathered sandstone, as the wall material renders
const LUM = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

// A JavaScript copy of sky.frag.glsl's radiance (before the sun disc), for
// integrating it.
function fract(x) { return x - Math.floor(x); }
function hash(x, y) {
  x = fract(x * 123.34);
  y = fract(y * 456.21);
  const d = x * (x + 45.32) + y * (y + 45.32);
  x += d;
  y += d;
  return fract(x * y);
}
function noise(x, y) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash(ix, iy);
  const b = hash(ix + 1, iy);
  const c = hash(ix, iy + 1);
  const d = hash(ix + 1, iy + 1);
  return (a + (b - a) * ux) + ((c + (d - c) * ux) - (a + (b - a) * ux)) * uy;
}
function fbm(x, y) {
  let a = 0.5;
  let sum = 0;
  for (let i = 0; i < 5; i++) {
    sum += a * noise(x, y);
    x = x * 2.03 + 17.1;
    y = y * 2.03 + 17.1;
    a *= 0.5;
  }
  return sum;
}
const smooth = (a, b, v) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
function skyLum(d, L, u) {
  const zen = LUM(u.uZenith.value);
  const hor = LUM(u.uHorizon.value);
  let col = hor + (zen - hor) * Math.pow(Math.max(d.y, 0), 0.6);
  if (d.y > 0) {
    const cx = (d.x / (d.y + 0.15)) * 1.1;
    const cz = (d.z / (d.y + 0.15)) * 1.1;
    const cover = u.uCloudCover.value;
    const c = smooth(1 - cover, 1 - cover + 0.3, fbm(cx, cz));
    const lit = 0.75 + 0.5 * Math.pow(Math.max(d.dot(L), 0), 4);
    const cloud = (hor * 0.9 + (1.6 - hor * 0.9) * 0.6) * lit;
    col += (cloud - col) * c * smooth(0, 0.2, d.y);
  }
  const s = Math.max(d.dot(L), 0);
  col += LUM(u.uSunColor.value) * Math.pow(s, 16) * 0.18;
  return col;
}

// Cosine-weighted directions over the upper hemisphere (deterministic).
function hemisphereSamples(n) {
  const out = [];
  const g = (1 + Math.sqrt(5)) / 2;
  for (let i = 0; i < n; i++) {
    const r = Math.sqrt((i + 0.5) / n);
    const phi = 2 * Math.PI * fract(i / g);
    out.push(new THREE.Vector3(r * Math.cos(phi), Math.sqrt(1 - r * r), r * Math.sin(phi)));
  }
  return out;
}

// Does a ray from (x, 0, z) in direction d reach the sky over the walls?
// Walls: an axis-aligned box of half extents hx, hz, top at height top.
function overWalls(x, z, d, hx, hz, top) {
  let t = Infinity;
  if (d.x > 1e-6) t = Math.min(t, (hx - x) / d.x);
  if (d.x < -1e-6) t = Math.min(t, (-hx - x) / d.x);
  if (d.z > 1e-6) t = Math.min(t, (hz - z) / d.z);
  if (d.z < -1e-6) t = Math.min(t, (-hz - z) / d.z);
  return d.y * t > top;
}

export function computeSkylight(skyUniforms, sunDir, sunIrradiance, { hx, hz, top, poolW, poolD, C = 0.1 }) {
  const ASHRAE_C = C;
  const L = sunDir.clone().normalize();
  const samples = hemisphereSamples(4096);

  // Open sky's horizontal irradiance, unscaled: pi x mean radiance over
  // cosine-weighted directions.
  let meanL = 0;
  for (const d of samples) meanL += skyLum(d, L, skyUniforms);
  meanL /= samples.length;
  const eOpen = Math.PI * meanL;
  const eDN = LUM(sunIrradiance);
  const scale = (ASHRAE_C * eDN) / eOpen;

  // Sky view factor, averaged over a grid of points on the pool.
  let seen = 0;
  let total = 0;
  for (let j = 0; j < 5; j++) {
    for (let i = 0; i < 5; i++) {
      const x = ((i + 0.5) / 5 - 0.5) * poolW;
      const z = ((j + 0.5) / 5 - 0.5) * poolD;
      for (let k = 0; k < samples.length; k += 4) {
        if (overWalls(x, z, samples[k], hx, hz, top)) seen++;
        total++;
      }
    }
  }
  const svf = seen / total;

  // The walls fill the rest: stone lit about half by the sun (one or two of
  // the four faces, at a mean incidence of ~60 degrees) and all by the sky.
  const wallRadiance = (WALL_ALBEDO / Math.PI) * (0.5 * eDN * 0.5 + ASHRAE_C * eDN * 0.5);
  const eWater = ASHRAE_C * eDN * svf + Math.PI * wallRadiance * (1 - svf);

  return {
    scale,                                       // multiply the sky dome's radiance by this
    svf,
    eWater,                                      // irradiance on the water from sky and walls
    diffuseFraction: eWater / (eWater + eDN * Math.max(L.y, 0)),
  };
}
