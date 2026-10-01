// Floating algae film ("water_film" chunk): the water shader draws it and
// the caustic surface pass shades the water under it, with the same patches.
//
// How much film there is comes from the transport's B channel (Γ, 1 = full
// cover) on the sim grid; below the grid a marbling texture (film.js) gives
// the patches their edges. It's carried along the surface flow with a
// two-phase flow map (each phase slides with the flow and fades out as the
// other fades in), so the marbling stretches and swirls with the water
// instead of sitting still under it. Thresholding the equalised marbling at
// 1 - c covers exactly the fraction c.

uniform sampler2D uFilmDetail;   // film.js createScumDetail: R marbling (uniform 0-1), G scum density (0 in torn holes), B pale flakes, A flake outlines
uniform float uFilmTile;         // m per repeat
uniform float uFilmPeriod;       // s: flow-map phase period (film, oil)
uniform float uFoamPeriod;       // s: the foam's (shorter: it moves faster)
uniform float uFilmTime;         // s
uniform sampler2D uFilmCoords;   // sim.js: advected coordinates, RG layer A, BA layer B (pool m)
uniform vec2 uFilmCoordW;        // blend weights of layers A, B
uniform vec2 uFilmPool;          // m: pool size (for the coordinates' uv)

// Blending the two flow-map phases without changing how much gets covered
// (histogram-preserving blending, Heitz & Neyret 2018). The textures hold
// values spread evenly over 0-1, so thresholding at 1 - c covers exactly c.
// A weighted sum of two such values isn't spread evenly (it bunches toward
// the middle), so mid-crossfade the same threshold covered a different
// amount and the film swelled and shrank every cycle. Blended as Gaussians
// instead (a weighted sum of Gaussians, rescaled, is exactly Gaussian) and
// mapped back, the result stays evenly spread at every point of the fade.
float wfInvPhi(float p) {        // inverse normal CDF (Abramowitz & Stegun 26.2.23, error < 5e-4)
  p = clamp(p, 0.002, 0.998);
  float q = p < 0.5 ? p : 1.0 - p;
  float t = sqrt(-2.0 * log(q));
  float x = t - (2.515517 + 0.802853 * t + 0.010328 * t * t) / (1.0 + 1.432788 * t + 0.189269 * t * t + 0.001308 * t * t * t);
  return p < 0.5 ? -x : x;
}
float wfPhi(float x) {           // normal CDF (tanh approximation, error ~1e-4)
  return 0.5 + 0.5 * tanh(0.7978845608 * (x + 0.044715 * x * x * x));
}
float wfBlend(float a, float b, float w0, float w1) {
  return wfPhi((w0 * wfInvPhi(a) + w1 * wfInvPhi(b)) / sqrt(w0 * w0 + w1 * w1));
}

// What the detail slides along: the smoothed drift, capped. Fine detail can
// only follow a flow for so long before a flow map stretches it; past a few
// cm/s (stirring) the grid-scale cover moves it instead.
// Displacement within a flow-map phase is capped at ~4 cm (2 cm/s over the
// 2 s phase): the texture shears by (velocity gradient) x displacement, and
// past a few cm that reads as combing.
vec2 wfFlow(vec2 smoothedDrift) {
  float s = length(smoothedDrift);
  return s > 0.02 ? smoothedDrift * (0.02 / s) : smoothedDrift;
}

// Film at xz: cover 0-1 (hard-edged, antialiased), given the grid's
// coverage c and the surface flow there (m/s). `slope` out: the mat's
// relief (d height / dx, dz). `depth` out: how far inside a patch this is
// (0 at its edge, 1 deep in a mat), which thickens the film. `grain` out:
// fine filaments and flecks (0-1), carried with the mat like the rest.
// `grain` out: the clump height there (0 between clumps, 1 on a crown);
// wfCavity (global) how far into a crevice (0-1), for self-shading.
uniform sampler2D uClumpDetail;  // R height (equalised), GB slope (0.5 + s / 2), A cavity
uniform float uClumpTile;        // m per repeat
// Value noise in [-1, 1] (self-contained: not every pass that includes this
// file includes water_noise).
float wfHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float wfNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(wfHash(i), wfHash(i + vec2(1.0, 0.0)), f.x), mix(wfHash(i + vec2(0.0, 1.0)), wfHash(i + vec2(1.0, 1.0)), f.x), f.y) * 2.0 - 1.0;
}
// The film as a Kubelka-Munk layer of optical thickness SX over what lies
// under it: returns its transmittance T (one way) and, in R0, its
// reflectance over black; both tend to the layer's own R_inf as it thickens.
vec3 wfLayer(float SX, vec3 rInf, out vec3 R0) {
  vec3 kOverS = (1.0 - rInf) * (1.0 - rInf) / (2.0 * rInf);
  vec3 a = 1.0 + kOverS;
  vec3 b = sqrt(a * a - 1.0);
  vec3 bsx = min(b * SX, vec3(20.0));
  vec3 den = a * sinh(bsx) + b * cosh(bsx);
  R0 = sinh(bsx) / den;
  return b / den;
}
const vec3 WF_R_SCUM = vec3(0.26, 0.23, 0.07);    // golden-olive scum (CS2's sunlit scum)
const vec3 WF_R_FRESH = vec3(0.16, 0.22, 0.04);   // fresher, greener patches
const float WF_SX = 1.8;                          // optical thickness per unit of concentration x density
// Hex-tiling (after Mikkelsen, "Practical Real-Time Hex-Tiling", JCGT 2022;
// our own implementation): the texture is read on a grid of hexagons, each
// with its own random offset and rotation, and the three hexes around a
// point are blended with barycentric weights sharpened toward the denser
// sample, so the repeat of the tile disappears without the blur of a plain
// crossfade. Reads use the rotated screen derivatives, so mips stay right.
// uv in tile units; rate: hexes per tile; seed separates independent uses.
vec2 wfHexHash(vec2 v, float seed) {
  return vec2(wfHash(v + seed), wfHash(v + seed + 19.19));
}
vec4 wfHexSample(sampler2D tex, vec2 uv, float rate, float seed) {
  vec2 st = uv * rate;
  // Skew so the triangle grid's cells are right triangles in the unit square.
  vec2 sk = vec2(st.x - 0.57735027 * st.y, 1.15470054 * st.y);
  vec2 base = floor(sk);
  vec2 f = sk - base;
  vec2 v1, v2, v3;
  vec3 w;
  if (f.x + f.y < 1.0) {
    v1 = base; v2 = base + vec2(1.0, 0.0); v3 = base + vec2(0.0, 1.0);
    w = vec3(1.0 - f.x - f.y, f.x, f.y);
  } else {
    v1 = base + vec2(1.0, 1.0); v2 = base + vec2(0.0, 1.0); v3 = base + vec2(1.0, 0.0);
    w = vec3(f.x + f.y - 1.0, 1.0 - f.x, 1.0 - f.y);
  }
  vec2 dx = dFdx(uv);
  vec2 dy = dFdy(uv);
  vec4 acc = vec4(0.0);
  float wsum = 0.0;
  for (int k = 0; k < 3; k++) {
    vec2 v = k == 0 ? v1 : k == 1 ? v2 : v3;
    float wk = k == 0 ? w.x : k == 1 ? w.y : w.z;
    // The hex centre in tile units (unskewed), its offset and rotation.
    vec2 centre = vec2(v.x + 0.5 * v.y, 0.8660254 * v.y) / rate;
    vec2 h = wfHexHash(v, seed);
    float a = 6.2831853 * h.x;
    mat2 rot = mat2(cos(a), sin(a), -sin(a), cos(a));
    vec2 q = rot * (uv - centre) + centre + h * 7.13;
    vec4 smp = textureGrad(tex, q, rot * dx, rot * dy);
    // Sharpen the weights toward the denser sample (the scum's G), so
    // features win over each other at the seams instead of averaging.
    float wt = pow(wk, 4.0) * (0.25 + smp.g);
    acc += smp * wt;
    wsum += wt;
  }
  return acc / max(wsum, 1e-5);
}
float wfCavity = 0.0;
float wfFlake = 0.0;             // pale flakes (set by wfFilm)
float wfChurn = 0.0;             // the water's turbulence u' here (m/s), set by the caller (0: calm)
float wfChurnSlow = 0.0;         // the slow wake eddies' speed here (m/s): lasts seconds after a wade
float wfRidge = 0.0;             // piled scum along a torn edge (set by wfFilm)
float wfOutline = 0.0;           // darker lines around the flakes (set by wfFilm)
vec3 wfTint = vec3(0.5);         // colour-variation fields (see wfFilm)
float wfFilm(vec2 xz, float c, vec2 flow, out vec2 slope, out float depth, out float grain) {
  slope = vec2(0.0);
  depth = 0.0;
  grain = 0.5;
  if (c <= 0.001) return 0.0;
  // Everything reads through the flow-carried coordinates (sim.js,
  // filmcoords.frag.glsl), two layers blended by age, so shear draws the
  // scum out along the flow and eddies fold it; where the water is still it
  // sits in place. The scum detail and the marbling share one texture at the
  // same scale (film.js createScumDetail), so two reads give both; the old
  // two-phase flow map (ten more reads a pixel) is gone.
  vec4 cc = texture(uFilmCoords, xz / uFilmPool + 0.5);
  vec2 qa = cc.xy / uFilmTile;
  // Both layers read the same texture at the same place (standard flow
  // mapping): in still water they're identical and the crossfade is
  // invisible; in moving water they differ only by how far each has drifted,
  // so the grain stretches smoothly instead of morphing into other specks
  // every 5 s (the warping, once the specks drive the torn edges).
  vec2 qb = cc.zw / uFilmTile;
  // Hex-tiled (3 hexes per 2.4 m tile): the tile's repeat doesn't show.
  vec4 s0 = wfHexSample(uFilmDetail, qa, 3.0, 1.7);
  vec4 s1 = wfHexSample(uFilmDetail, qb, 3.0, 1.7);
  float wa = uFilmCoordW.x;
  float wb = uFilmCoordW.y;
  // Plain averages: a contrast-restoring blend of two near-identical samples
  // would boost contrast mid-cycle and pulse.
  float d = wa * s0.r + wb * s1.r;
  // Colour variation that moves with the mat: the marbling at larger scales,
  // ~1 m patches (x) and ~15 cm older patches (y); z is the density below.
  wfTint.x = wa * texture(uFilmDetail, qa * 0.41 + 0.13).r + wb * texture(uFilmDetail, qb * 0.41 + 0.13).r;
  wfTint.y = wa * texture(uFilmDetail, qa * 5.3 + 0.57).r + wb * texture(uFilmDetail, qb * 5.3 + 0.57).r;
  // The scum layer (film.js createScumDetail: grains gathered in clumps, pale
  // flakes, thin seams). Returns the density factor w (mean ~1, so the amount
  // of algae still follows the sim's concentration c); the layer's optical
  // thickness is c x w (water.frag.glsl, Kubelka-Munk). wfFlake marks the
  // pale flakes for the colour.
  float dens = wa * s0.g + wb * s1.g;
  float flake = wa * s0.b + wb * s1.b;
  float outline = wa * s0.a + wb * s1.a;
  float open = 1.0 - smoothstep(0.4, 1.1, c);                 // thin scum: grainier, more torn
  float w = mix(1.0, 0.25 + 1.5 * dens, mix(0.55, 0.9, open));
  w = (w + 0.6 * flake) * (1.0 - 0.25 * outline);
  w *= mix(0.85, 1.15, clamp(d, 0.0, 1.0));
  // Tearing (reference/cs2 algea: the crisp hole a wading leg leaves): a
  // scum mat holds together, so stretched thin it doesn't thin evenly but
  // parts into open water with a sharp edge, and what was pushed aside piles
  // up a little at the rim. Below ~15% of a full cover it's open; the edge
  // follows the scum's own grain (not the smooth contour of c) and is
  // antialiased over a pixel.
  // The edge follows the scum's grain, so thinned scum breaks into loose
  // specks and fringes that swirl with the water (the fun part; the user's
  // favourite look). The 'leopard spots' once blamed on this were mostly
  // fast-wading foam lace on the scum, fixed with foam under a mat.
  // Shredding: a leg tearing through a mat breaks it into fragments at once,
  // along its grain, before the churned water carries them off (the sim's
  // clearing takes a second or more behind a fast leg, which read as a
  // delayed, 'cinematic' rip). Where the water is churned (u' from ~0.03 to
  // 0.15 m/s, the wake of a fast leg) the mat holds less and splits into
  // specks; as the churn dies down over seconds, what's left knits back.
  // The fragments linger while the slow wake eddies still turn (a few
  // seconds), a little weaker than fresh, so a wade leaves a scatter of specks
  // swirling behind it before the mat knits back. Kept subtle: a treat for
  // wading, not a pattern everywhere.
  float shred = max(smoothstep(0.03, 0.15, wfChurn), 0.75 * smoothstep(0.012, 0.045, wfChurnSlow));
  float tear = c * (1.0 - 0.6 * shred) + mix(0.12, 0.4, shred) * (dens - 0.5) + 0.06 * (clamp(d, 0.0, 1.0) - 0.5);
  const float C_TEAR = 0.15;
  float te = max(fwidth(tear), 0.004);
  float cover = smoothstep(C_TEAR - te, C_TEAR + te, tear);
  // Ridge: the scum pushed aside piles up along the torn edge, a thicker,
  // darker band that outlines the channel (CS2's wade holes).
  float rim = exp(-pow((tear - C_TEAR - 0.07) / 0.06, 2.0));
  w *= cover * (1.0 + 0.9 * rim);
  wfRidge = rim * cover;
  wfFlake = flake;
  wfOutline = outline * cover;
  wfTint.z = dens;
  depth = d;
  return w;
}

// Foam at xz, given the grid's foam cover f and the surface flow there:
// returns its opacity (0-1) and, in `shade`, its brightness relative to
// fresh dense froth (0-1).
//   - Where it's dense it's solid froth; as it thins it opens into lace, then
//     islands and lone bubbles (the foam texture, film.js createFoamDetail,
//     thresholded by cover).
//   - Thin foam is fewer bubble layers: translucent, and greyer. Opacity
//     rises with cover; under ~2% nothing is drawn.
//   - Its edges fray: the threshold band widens as it thins, and a
//     bubble-scale layer (~6x finer) erodes it into specks.
//   - Streaks: foam draws out along the wind (windrows), a fixed 1.4x
//     stretch in the wind's frame. (A per-pixel frame following the local
//     flow rotated the texture about the world origin: a degree of turn
//     slid it centimetres, shearing the foam into combs and spirals.)
//   - A pixel-noise offset on the threshold dissolves what's left of the
//     steps into grain instead of crawling edges.
uniform sampler2D uFoamDetail;   // R equalised foam value, G bubble shading
uniform float uFoamTile;         // m per repeat
uniform vec2 uFoamStreakDir;     // unit: the wind's direction
float wfFoam(vec2 xz, float f, vec2 flow, out float shade) {
  shade = 1.0;
  if (f <= 0.02) return 0.0;
  vec2 dir = uFoamStreakDir;
  vec2 perp = vec2(-dir.y, dir.x);
  const float stretch = 1.4;
  float ph = fract(uFilmTime / uFoamPeriod);
  float ph1 = fract(ph + 0.5);
  vec2 p0 = xz - flow * (ph * uFoamPeriod);
  vec2 p1 = xz - flow * (ph1 * uFoamPeriod);
  vec2 q0 = vec2(dot(p0, dir) / stretch, dot(p0, perp)) / uFoamTile;
  vec2 q1 = vec2(dot(p1, dir) / stretch, dot(p1, perp)) / uFoamTile + vec2(0.61, 0.17);
  float w0 = 1.0 - abs(2.0 * ph - 1.0);
  float w1 = 1.0 - w0;
  float norm = sqrt(w0 * w0 + w1 * w1);
  vec4 t0 = texture(uFoamDetail, q0);
  vec4 t1 = texture(uFoamDetail, q1);
  float d = wfBlend(t0.r, t1.r, w0, w1);
  // Bubble scale: ~6x finer, same flow.
  float bub = wfBlend(texture(uFoamDetail, q0 * 6.1 + 0.23).r, texture(uFoamDetail, q1 * 6.1 + 0.71).r, w0, w1);
  float c = clamp(f, 0.0, 1.0);
  d += (bub - 0.5) * mix(0.35, 0.08, c);
  float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  d += (ign - 0.5) * 0.04;
  float e = max(fwidth(d) * 1.5, mix(0.25, 0.03, c));
  // Past ~90% cover the threshold clears the erosion and noise entirely:
  // dense froth has no pinholes (the glint showed through them).
  float thr = 1.0 - c * 1.2;
  float cover = max(smoothstep(thr - e, thr + e, d), smoothstep(0.8, 1.0, c));
  float opacity = smoothstep(0.02, 0.5, f);
  float dense = smoothstep(0.3, 0.9, f);
  float rim = 1.0 - 0.35 * (1.0 - (w0 * t0.g + w1 * t1.g));
  shade = mix(0.6, 1.0, dense) * mix(rim, 1.0, dense) * mix(0.75, 1.1, bub);
  return cover * opacity;
}

// The marbling on the same flow map, at `scale` x the film's frequency:
// 0-1, uniform. For detail that moves with the surface (oil thickness).
float wfMarble(vec2 xz, vec2 flow, float scale, vec2 offset) {
  float ph = fract(uFilmTime / uFilmPeriod);
  float ph1 = fract(ph + 0.5);
  vec2 uv0 = (xz - flow * (ph * uFilmPeriod)) / uFilmTile * scale + offset;
  vec2 uv1 = (xz - flow * (ph1 * uFilmPeriod)) / uFilmTile * scale + offset;   // same layout (see wfFilm)
  float w0 = 1.0 - abs(2.0 * ph - 1.0);
  float w1 = 1.0 - w0;
  return wfBlend(texture(uFilmDetail, uv0).r, texture(uFilmDetail, uv1).r, w0, w1);
}

// Reflectance of water under an oil film (n 1.47) of thickness t nm, at
// incidence cosine ci: two-interface Airy reflectance, s and p averaged, per
// channel averaged over three wavelengths across it (a single wavelength
// rings through saturated colours at thicknesses where the eye sees white).
float wfAiry(float r01, float r12, float delta) {
  float k = 2.0 * r01 * r12 * cos(delta);
  return (r01 * r01 + r12 * r12 + k) / (1.0 + r01 * r01 * r12 * r12 + k);
}
vec3 wfOilReflectance(float ci, float t) {
  const float n1 = 1.47;
  const float n2 = 1.333;
  float s2 = 1.0 - ci * ci;
  float c1 = sqrt(1.0 - s2 / (n1 * n1));
  float c2 = sqrt(1.0 - s2 / (n2 * n2));
  float rs01 = (ci - n1 * c1) / (ci + n1 * c1);
  float rs12 = (n1 * c1 - n2 * c2) / (n1 * c1 + n2 * c2);
  float rp01 = (n1 * ci - c1) / (n1 * ci + c1);
  float rp12 = (n2 * c1 - n1 * c2) / (n2 * c1 + n1 * c2);
  float phase = 4.0 * 3.14159265 * n1 * t * c1;
  vec3 R = vec3(0.0);
  for (int k = -1; k <= 1; k++) {
    vec3 lambda = vec3(650.0, 550.0, 450.0) + float(k) * vec3(40.0, 40.0, 30.0);
    vec3 d = phase / lambda;
    R += 0.5 * vec3(wfAiry(rs01, rs12, d.r) + wfAiry(rp01, rp12, d.r),
                    wfAiry(rs01, rs12, d.g) + wfAiry(rp01, rp12, d.g),
                    wfAiry(rs01, rs12, d.b) + wfAiry(rp01, rp12, d.b));
  }
  return R / 3.0;
}
