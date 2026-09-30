import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

// Detail for the floating algae film, below the sim grid's 6.25 cm: a tiling
// marbling texture (domain-warped periodic value noise, as flow-stretched
// scum looks), made once at startup.
//   R  marbling value, histogram-equalised to uniform 0-1: thresholding it at
//      1 - c covers exactly the fraction c, so hard-edged patches keep the
//      grid's coverage on average
//   GB its slope (x, z) as the mat's relief, 0.5 + slope / 0.2
// Tiled every FILM_TILE metres; the water shader carries it along the
// surface flow with a two-phase flow map (water-film.glsl).

export const FILM_TILE = 2.4;      // m per repeat
const N = 512;                     // texels per repeat (~5 mm)
const RELIEF = 0.002;              // m: mat thickness variation across the marbling

function hash(i, j, seed) {
  let h = (i * 374761393 + j * 668265263 + seed * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

// Value noise with period P cells, quintic-smoothed, in [0, 1].
function vnoise(x, y, P, seed) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const fx = x - xi;
  const fy = y - yi;
  const sx = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const sy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const m = (a) => ((a % P) + P) % P;
  const a = hash(m(xi), m(yi), seed);
  const b = hash(m(xi + 1), m(yi), seed);
  const c = hash(m(xi), m(yi + 1), seed);
  const d = hash(m(xi + 1), m(yi + 1), seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

// Periodic fbm over the unit tile (u, v in tile units), base period P cells.
function fbm(u, v, P, octaves, seed) {
  let s = 0;
  let amp = 0.5;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    const p = P << o;
    s += amp * vnoise(u * p, v * p, p, seed + o * 17);
    norm += amp;
    amp *= 0.5;
  }
  return s / norm;
}

export function createFilmDetail() {
  const val = new Float32Array(N * N);
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const u = i / N;
      const v = j / N;
      // Warps are periodic functions of (u, v), so the result still tiles.
      // Gentle warps (a tenth of the tile, not most of it): drifts that bend
      // and stretch, without the tightly wound spirals a strong domain warp
      // makes.
      const qx = fbm(u, v, 3, 3, 1);
      const qy = fbm(u + 0.37, v + 0.71, 3, 3, 2);
      const rx = fbm(u + 0.12 * qx, v + 0.12 * qy, 4, 3, 3);
      const ry = fbm(u + 0.12 * qx + 0.23, v + 0.12 * qy + 0.51, 4, 3, 4);
      val[j * N + i] = fbm(u + 0.15 * rx, v + 0.15 * ry, 5, 4, 5);
    }
  }
  // Smallest feature ~2 cm: a mat tears at the scale of its clumps, so no
  // gap or strand thinner than that (the threshold of a sharp field drew
  // hairline cracks). Separable box blur, radius 2 texels (~1 cm), twice.
  const tmpV = new Float32Array(N * N);
  for (let pass = 0; pass < 2; pass++) {
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      let s = 0; for (let d = -2; d <= 2; d++) s += val[j * N + ((i + d + N) % N)];
      tmpV[j * N + i] = s / 5;
    }
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      let s = 0; for (let d = -2; d <= 2; d++) s += tmpV[((j + d + N) % N) * N + i];
      val[j * N + i] = s / 5;
    }
  }
  // Histogram-equalise: rank / count.
  const order = Array.from({ length: N * N }, (_, k) => k).sort((a, b) => val[a] - val[b]);
  const eq = new Float32Array(N * N);
  order.forEach((k, r) => { eq[k] = r / (N * N - 1); });

  const data = new Uint8Array(N * N * 4);
  const texelM = FILM_TILE / N;
  const at = (i, j) => eq[((j + N) % N) * N + ((i + N) % N)];
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const k = (j * N + i) * 4;
      const sx = RELIEF * (at(i + 1, j) - at(i - 1, j)) / (2 * texelM);
      const sz = RELIEF * (at(i, j + 1) - at(i, j - 1)) / (2 * texelM);
      data[k] = Math.round(at(i, j) * 255);
      data[k + 1] = Math.round(THREE.MathUtils.clamp(0.5 + sx / 0.2, 0, 1) * 255);
      data[k + 2] = Math.round(THREE.MathUtils.clamp(0.5 + sz / 0.2, 0, 1) * 255);
      data[k + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, N, N, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

// Foam detail: what surface foam is made of, in the order it appears as the
// foam thins (dense froth -> a lace of bubble walls around open cells ->
// scattered bubbles). Periodic over FOAM_TILE metres.
//   R  foam value, equalised to uniform 0-1: thresholding at 1 - f covers the
//      fraction f. A bubbly sheet with round holes (high along the cell
//      walls, low at the centres), bubble clusters on top: dense foam is
//      solid froth, thinner foam lace with growing holes, thin foam islands.
//      (Isolated bubbles read as pixel noise; thin wall lines as cracks.)
//   G  bubble shading: bright rims, a darker middle (the bubble's curvature)
export const FOAM_TILE = 1.0;      // m per repeat (cells ~6 cm)
const FN = 512;                    // ~1 mm per texel

export function createFoamDetail() {
  const val = new Float32Array(FN * FN);
  const shade = new Float32Array(FN * FN);
  const rnd = (i, j, s) => hash(i, j, s);
  // Holes at two sizes (periodic Voronoi, ~10 and ~4 cm cells): the ratio
  // of the distances to the nearest and second-nearest cell centre is 0 at
  // a centre and 1 on a wall.
  function voronoiRatio(G, seed) {
    const cellPx = FN / G;
    const pts = [];
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) pts.push([(i + 0.1 + 0.8 * rnd(i, j, seed)) * cellPx, (j + 0.1 + 0.8 * rnd(i, j, seed + 6)) * cellPx]);
    const wrap = (d) => (d > FN / 2 ? d - FN : d < -FN / 2 ? d + FN : d);
    const out = new Float32Array(FN * FN);
    for (let y0 = 0; y0 < FN; y0++) {
      for (let x0 = 0; x0 < FN; x0++) {
        // Warped (periodically, so it tiles): uneven, curving walls.
        const x = (((x0 + 0.8 * cellPx * (fbm(x0 / FN, y0 / FN, 3, 3, seed + 20) - 0.5) * 2) % FN) + FN) % FN;
        const y = (((y0 + 0.8 * cellPx * (fbm(x0 / FN + 0.31, y0 / FN + 0.77, 3, 3, seed + 22) - 0.5) * 2) % FN) + FN) % FN;
        const ci = Math.floor(x / cellPx);
        const cj = Math.floor(y / cellPx);
        let f1 = 1e9;
        let f2 = 1e9;
        for (let dj = -2; dj <= 2; dj++) {
          for (let di = -2; di <= 2; di++) {
            const q = pts[((cj + dj + G) % G) * G + ((ci + di + G) % G)];
            const d = Math.hypot(wrap(q[0] - x), wrap(q[1] - y));
            if (d < f1) { f2 = f1; f1 = d; } else if (d < f2) f2 = d;
          }
        }
        out[y0 * FN + x0] = f1 / Math.max(f2, 1e-3);
      }
    }
    return out;
  }
  const big = voronoiRatio(10, 31);
  const small = voronoiRatio(26, 91);
  // Bubbles: a jittered 96 x 96 grid, some present, radius 1-5 texels,
  // denser where a cluster field is high.
  const B = 96;
  const bPx = FN / B;
  const bubbles = [];
  for (let j = 0; j < B; j++) {
    for (let i = 0; i < B; i++) {
      const cluster = fbm((i + 0.5) / B, (j + 0.5) / B, 4, 3, 41);
      if (rnd(i, j, 43) > 0.15 + 0.7 * cluster) continue;
      bubbles.push([(i + rnd(i, j, 47)) * bPx, (j + rnd(i, j, 53)) * bPx, 1 + 4 * rnd(i, j, 59) ** 2]);
    }
  }
  for (let k = 0; k < FN * FN; k++) {
    const x0 = k % FN;
    const y0 = Math.floor(k / FN);
    // Where the big holes are, small ones pock the sheet; which scale wins
    // varies across the tile.
    const mixS = fbm(x0 / FN, y0 / FN, 4, 2, 77);
    val[k] = 1.0 + (1 - 0.5 * mixS) * big[k] + (0.3 + 0.5 * mixS) * small[k] + 0.2 * fbm(x0 / FN, y0 / FN, 3, 3, 67);
  }
  // Bubbles on top: the highest values.
  for (const [bx, by, r] of bubbles) {
    const R = Math.ceil(r) + 1;
    for (let dy = -R; dy <= R; dy++) {
      for (let dx = -R; dx <= R; dx++) {
        const d = Math.hypot(dx, dy) / r;
        if (d > 1) continue;
        const k = ((Math.round(by) + dy + FN) % FN) * FN + ((Math.round(bx) + dx + FN) % FN);
        val[k] = Math.max(val[k], 1.05 + 0.3 * (1 - d) + 0.2 * fbm(bx / FN, by / FN, 4, 2, 73));
        shade[k] = Math.max(shade[k], d * d);            // rim bright, middle dim
      }
    }
  }
  const order = Array.from({ length: FN * FN }, (_, k) => k).sort((a, b) => val[a] - val[b]);
  const data = new Uint8Array(FN * FN * 4);
  order.forEach((k, r) => { data[k * 4] = Math.round(r / (FN * FN - 1) * 255); });
  for (let k = 0; k < FN * FN; k++) {
    data[k * 4 + 1] = Math.round(shade[k] * 255);
    data[k * 4 + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, FN, FN, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

// Clumps: what the algae mat is made of up close (references: bubbly lumps of
// filamentous algae, clustered duckweed specks). A tiling height field,
// CLUMP_TILE metres per repeat:
//   R  height 0-1, equalised (uniform): domed clumps 1-3 cm across with small
//      gas bubbles on them, and 3-6 mm specks between
//   GB its slope (x, z), 0.5 + slope / 2 (slopes of a real clump reach ~1)
//   A  cavity 0-1: how far below its surroundings a point sits (crevices,
//      the gaps between clumps), for self-shading
export const CLUMP_TILE = 0.5;     // m per repeat
const CN = 512;                    // ~1 mm per texel
const CLUMP_H = 0.004;             // m: a clump's height at its crown

// A well-mixed hash of one index (PCG-style): the shared 2-D hash above is
// fine for noise lattices, but used as a sequence of random positions its
// neighbouring values correlate and the points fall on diagonal lines.
function rnd1(k, seed) {
  let h = Math.imul(k ^ Math.imul(seed, 0x9E3779B1), 0x85EBCA6B) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xC2B2AE35) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x27D4EB2F) >>> 0;
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

export function createClumpDetail() {
  const hash = (i, j, s) => rnd1(i * 7919 + j * 104729 + 1, s);
  const hgt = new Float32Array(CN * CN);
  const px = CLUMP_TILE / CN;      // m per texel
  const stamp = (cx, cy, rPx, h, soft) => {
    const R = Math.ceil(rPx) + 1;
    for (let dy = -R; dy <= R; dy++) {
      for (let dx = -R; dx <= R; dx++) {
        const d = Math.hypot(dx, dy) / rPx;
        if (d >= 1) continue;
        const k = ((Math.round(cy) + dy + CN) % CN) * CN + ((Math.round(cx) + dx + CN) % CN);
        // Crowns aren't smooth: a lumpy modulation across each.
        const lump = 0.75 + 0.25 * fbm(((cx + dx) % CN + CN) % CN / CN, ((cy + dy) % CN + CN) % CN / CN, 48, 2, 191);
        const dome = h * Math.pow(1 - d * d, soft) * lump;
        hgt[k] = Math.max(hgt[k], dome);
      }
    }
  };
  // A low, lumpy mat everywhere under the clumps (so a dense patch reads as
  // one continuous surface, not packed discs).
  for (let y = 0; y < CN; y++) {
    for (let x = 0; x < CN; x++) hgt[y * CN + x] = 0.12 + 0.3 * fbm(x / CN, y / CN, 24, 3, 97);
  }
  // Clumps: scattered at random (no grid: a jittered grid reads as rows),
  // gathered into drifts by a cluster field, radius 3-25 mm (mostly small).
  const G = 34;
  for (let j = 0; j < G; j++) {
    for (let i = 0; i < G * 1.6; i++) {
      const cx = hash(i, j, 101) * CN;
      const cy = hash(i, j, 103) * CN;
      if (hash(i, j, 105) > 0.25 + 0.9 * fbm(cx / CN, cy / CN, 5, 3, 199)) continue;
      const r = (0.003 + 0.022 * hash(i, j, 107) ** 2) / px;
      stamp(cx, cy, r, 0.55 + 0.45 * hash(i, j, 109), 0.6);
      // A few lobes: clumps aren't round.
      for (let l = 0; l < 3; l++) {
        const a = 6.283 * hash(i, j, 113 + l);
        stamp(cx + Math.cos(a) * r * 0.7, cy + Math.sin(a) * r * 0.7, r * (0.4 + 0.3 * hash(i, j, 117 + l)), 0.4 + 0.4 * hash(i, j, 121 + l), 0.6);
      }
    }
  }
  // Gas bubbles on the clumps (1.5-4 mm): small bright domes.
  const B = 110;
  for (let j = 0; j < B; j++) {
    for (let i = 0; i < B; i++) {
      if (hash(i, j, 131) > 0.35) continue;
      const cx = hash(i, j, 137) * CN;
      const cy = hash(i, j, 139) * CN;
      const k = (Math.round(cy) % CN) * CN + (Math.round(cx) % CN);
      if (hgt[k] < 0.3) continue;
      stamp(cx, cy, (0.0015 + 0.0025 * hash(i, j, 149)) / px, hgt[k] + 0.18, 0.5);
    }
  }
  // Specks between clumps (duckweed-like fronds, 3-6 mm).
  const S = 90;
  for (let j = 0; j < S; j++) {
    for (let i = 0; i < S; i++) {
      if (hash(i, j, 151) > 0.5) continue;
      stamp(hash(i, j, 157) * CN, hash(i, j, 163) * CN,
        (0.0015 + 0.0015 * hash(i, j, 167)) / px, 0.25 + 0.2 * hash(i, j, 173), 0.4);
    }
  }
  // Cavity: height below a local mean (box 9 texels ~ 9 mm), clamped.
  const box = new Float32Array(CN * CN);
  const W = 6;
  for (let y = 0; y < CN; y++) {
    for (let x = 0; x < CN; x++) {
      let s = 0;
      for (let dy = -W; dy <= W; dy += 3) for (let dx = -W; dx <= W; dx += 3) s += hgt[((y + dy + CN) % CN) * CN + ((x + dx + CN) % CN)];
      box[y * CN + x] = s / 25;
    }
  }
  const order = Array.from({ length: CN * CN }, (_, k) => k).sort((a, b) => hgt[a] - hgt[b]);
  const data = new Uint8Array(CN * CN * 4);
  order.forEach((k, r) => { data[k * 4] = Math.round(r / (CN * CN - 1) * 255); });
  const at = (x, y) => hgt[((y + CN) % CN) * CN + ((x + CN) % CN)];
  for (let y = 0; y < CN; y++) {
    for (let x = 0; x < CN; x++) {
      const k = (y * CN + x) * 4;
      const sx = CLUMP_H * (at(x + 1, y) - at(x - 1, y)) / (2 * px);
      const sz = CLUMP_H * (at(x, y + 1) - at(x, y - 1)) / (2 * px);
      data[k + 1] = Math.round(THREE.MathUtils.clamp(0.5 + sx / 2, 0, 1) * 255);
      data[k + 2] = Math.round(THREE.MathUtils.clamp(0.5 + sz / 2, 0, 1) * 255);
      data[k + 3] = Math.round(THREE.MathUtils.clamp((box[y * CN + x] - hgt[y * CN + x]) * 1.8, 0, 1) * 255);
    }
  }
  const tex = new THREE.DataTexture(data, CN, CN, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

// The scum layer's detail (reference/cs2 algea: a fine granular speckle like
// damp play sand, pale flakes and strands, thin dark seams between clumps),
// made once on the GPU at startup and stored with the marbling from
// createFilmDetail, so the water shader needs no extra texture:
//   R  the marbling (createFilmDetail's R), unchanged
//   G  scum density 0-1: soft clumps of a few cm made of 3-6 mm grains
//   B  pale flakes and strands (0-1): thicker, lighter bits of scum
//   A  outlines (0-1): thin darker lines around the flakes
// Over the same FILM_TILE (2.4 m) at 2048 texels (~1.2 mm), mipmapped and
// periodic, so it tiles; sampled through the flow-carried coordinates
// (water-film.glsl), which stretch and fold it with the water.
const SN = 2048;
export function createScumDetail(renderer, filmDetail) {
  const rt = new THREE.WebGLRenderTarget(SN, SN, {
    type: THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
    depthBuffer: false,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.RepeatWrapping,
    wrapT: THREE.RepeatWrapping,
  });
  // 4x: at 16x the six hex-tiled reads cost ~0.6 ms; the scum is soft
  // enough that 4x looks the same at grazing angles.
  rt.texture.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
  const mat = new THREE.ShaderMaterial({
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform sampler2D uBase;
      varying vec2 vUv;
      // Periodic hash / value noise / cells, period P cells over the tile.
      float h1(vec2 c, float seed) {
        vec3 p = fract(vec3(c.xyx) * vec3(0.1031, 0.1030, 0.0973) + seed * 0.013);
        p += dot(p, p.yzx + 33.33);
        return fract((p.x + p.y) * p.z);
      }
      float vn(vec2 u, vec2 P, float seed) {
        vec2 x = u * P;
        vec2 i = floor(x);
        vec2 f = x - i;
        f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
        vec2 i1 = mod(i + 1.0, P);
        i = mod(i, P);
        return mix(mix(h1(i, seed), h1(vec2(i1.x, i.y), seed), f.x),
                   mix(h1(vec2(i.x, i1.y), seed), h1(i1, seed), f.x), f.y);
      }
      float fbm(vec2 u, vec2 P, int oct, float seed) {
        float s = 0.0, a = 0.5, n = 0.0;
        for (int o = 0; o < 5; o++) {
          if (o >= oct) break;
          s += a * vn(u, P, seed + float(o) * 7.0);
          n += a;
          a *= 0.5;
          P *= 2.0;
        }
        return s / n;
      }
      // Cells: distance to the nearest and second-nearest jittered point (in
      // cell units), and the nearest cell's id.
      vec3 cells(vec2 u, vec2 P, float seed, out vec2 id) {
        vec2 x = u * P;
        vec2 i = floor(x);
        vec2 f = x - i;
        float d1 = 8.0, d2 = 8.0;
        id = vec2(0.0);
        for (int y = -1; y <= 1; y++) {
          for (int xx = -1; xx <= 1; xx++) {
            vec2 o = vec2(float(xx), float(y));
            vec2 c = mod(i + o, P);
            vec2 p = o + vec2(h1(c, seed), h1(c, seed + 3.7));
            float d = length(p - f);
            if (d < d1) { d2 = d1; d1 = d; id = c; } else if (d < d2) { d2 = d; }
          }
        }
        return vec3(d1, d2, 0.0);
      }
      vec2 wq0(vec2 u) {
        return vec2(fbm(u, vec2(12.0), 2, 121.0), fbm(u + 0.43, vec2(12.0), 2, 123.0)) - 0.5;
      }
      void main() {
        vec2 u = vUv;
        vec2 id;
        // Clumps, a few cm (the tile is 2.4 m: 120 cells ~ 2 cm).
        float clump = fbm(u, vec2(60.0), 4, 1.0);
        // Grains: soft dots, ~6 mm and ~3 mm, radii varying per grain.
        vec3 g1 = cells(u, vec2(400.0), 11.0, id);
        float r1 = mix(0.3, 0.6, h1(id, 5.0));
        float grain1 = 1.0 - smoothstep(0.5 * r1, r1, g1.x);
        vec3 g2 = cells(u, vec2(800.0), 23.0, id);
        float r2 = mix(0.3, 0.6, h1(id, 9.0));
        float grain2 = 1.0 - smoothstep(0.5 * r2, r2, g2.x);
        float grains = 0.65 * grain1 + 0.35 * grain2;
        // Density: grains gathered on the clumps; between clumps sparse grains.
        float onClump = smoothstep(0.35, 0.65, clump);
        float density = clamp(mix(0.08 + 0.72 * grains, 0.35 + 0.65 * grains, onClump), 0.0, 1.0);
        // Mid-scale lumps (~5-15 cm): what's left of the texture from standing
        // height, once the grains have filtered away to their mean.
        density *= mix(0.7, 1.25, fbm(u + 0.004 * wq0(u), vec2(24.0), 3, 111.0));
        // Pale flakes: irregular patches of a few cm (a warped field
        // thresholded), in some areas only; the flow stretches them into
        // strands. Each has a thin dark outline just outside it, where the
        // scum is thinner (the dark lines trace the flakes).
        vec2 wq = vec2(fbm(u, vec2(48.0), 2, 91.0), fbm(u + 0.31, vec2(48.0), 2, 93.0)) - 0.5;
        // Two flake sizes (~2.5 and ~5 cm), mixed by a slow field, gathered
        // in clusters: dense where a cluster field is high, none elsewhere,
        // so the still scum has flaky patches and plain stretches.
        float ffS = fbm(u + 0.006 * wq, vec2(96.0), 3, 81.0);
        float ffL = fbm(u + 0.01 * wq, vec2(48.0), 3, 83.0);
        float ff = mix(ffS, ffL, smoothstep(0.35, 0.65, fbm(u, vec2(9.0), 2, 87.0)));
        float cluster = fbm(u, vec2(5.0), 3, 71.0);
        float area = smoothstep(0.5, 0.66, cluster);
        // Soft, uneven edges and grain inside (not flat fills: that read as a
        // cartoon), varying from flake to flake.
        float flakes = smoothstep(0.59 - 0.05 * area, 0.68 - 0.05 * area, ff) * area
                     * mix(0.45, 1.0, grains) * mix(0.6, 1.0, fbm(u, vec2(160.0), 2, 131.0));
        // Outline ~3-4 mm wide (wide enough to survive the first mips).
        float fwv = 0.022;
        float seam = (1.0 - smoothstep(0.3 * fwv, fwv, abs(ff - 0.6 + 0.05 * area))) * area * (1.0 - flakes);
        // Broken into fragments of varying strength: real scum has no clean
        // outlines, only darker scraps along some flake edges.
        seam *= smoothstep(0.45, 0.7, fbm(u, vec2(120.0), 3, 141.0));
        // A few torn holes, bigger, where the scum has parted: no scum at all.
        float holes = smoothstep(0.72, 0.75, fbm(u + 0.01 * wq, vec2(36.0), 3, 101.0)) * area;
        density *= 1.0 - holes;
        gl_FragColor = vec4(texture2D(uBase, u).r, density, flakes, seam);
      }`,
    uniforms: { uBase: { value: filmDetail } },
    depthTest: false,
    depthWrite: false,
  });
  const quad = new FullScreenQuad(mat);
  const prev = renderer.getRenderTarget();
  renderer.setRenderTarget(rt);
  quad.render(renderer);
  renderer.setRenderTarget(prev);
  mat.dispose();
  return rt.texture;
}
