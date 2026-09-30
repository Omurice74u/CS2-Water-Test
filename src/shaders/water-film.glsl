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

uniform sampler2D uFilmDetail;   // R marbling (uniform 0-1), GB relief slope (0.5 + s / 0.2)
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
// Speckle: soft dots at jittered points, one per cell (Worley-style), in
// [0, 1], mean ~0.5; radii vary from dot to dot.
float wfSpeckle(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  float v = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 o = vec2(float(x), float(y));
      vec2 h = vec2(wfHash(i + o), wfHash(i + o + 37.1));
      float r = mix(0.35, 0.65, wfHash(i + o + 71.3));
      float dd = length(o + h - f);
      v = max(v, 1.0 - smoothstep(0.6 * r, r, dd));
    }
  }
  return v;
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
float wfCavity = 0.0;
vec3 wfTint = vec3(0.5);         // colour-variation fields (see wfFilm)
float wfFilm(vec2 xz, float c, vec2 flow, out vec2 slope, out float depth, out float grain) {
  slope = vec2(0.0);
  depth = 0.0;
  grain = 0.5;
  if (c <= 0.001) return 0.0;
  float ph = fract(uFilmTime / uFilmPeriod);
  float ph1 = fract(ph + 0.5);
  vec2 uv0 = (xz - flow * (ph * uFilmPeriod)) / uFilmTile;
  // Both phases sample the same layout: the film drifts slowly (<= 2 cm/s,
  // so the phases sit <= 6 cm apart), so the crossfade is a small shift. With
  // the second phase offset to another part of the tile, every crossfade
  // dissolved one set of patches into another: the film "pulsed".
  vec2 uv1 = (xz - flow * (ph1 * uFilmPeriod)) / uFilmTile;
  float w0 = 1.0 - abs(2.0 * ph - 1.0);
  float w1 = 1.0 - w0;
  vec4 t0 = texture(uFilmDetail, uv0);
  vec4 t1 = texture(uFilmDetail, uv1);
  float dA = wfBlend(t0.r, t1.r, w0, w1);
  // A second copy, rotated 29 degrees and 1.61x larger, blended in (as
  // Gaussians, so the covered fraction still equals c): the 2.4 m tile's
  // repeat never lines up across the pool (it showed the same drifts 3x).
  const mat2 ROTF = mat2(0.8746, 0.4848, -0.4848, 0.8746);
  float dB = wfBlend(texture(uFilmDetail, ROTF * uv0 / 1.61 + 0.37).r,
                     texture(uFilmDetail, ROTF * uv1 / 1.61 + 0.37).r, w0, w1);
  float d = wfBlend(dA, dB, 0.8, 0.6);
  slope = (w0 * (t0.gb - 0.5) + w1 * (t1.gb - 0.5)) * 0.2;
  grain = 0.5;   // (the clump texture is gone: the scum's fine texture is the speckle below)
  // Colour variation that moves with the mat (the marbling texture at other
  // scales, on the same flow): x ~1 m patches, y ~15 cm, z per clump.
  wfTint = vec3(
    wfBlend(texture(uFilmDetail, uv0 * 0.41 + 0.13).r, texture(uFilmDetail, uv1 * 0.41 + 0.13).r, w0, w1),
    wfBlend(texture(uFilmDetail, uv0 * 5.3 + 0.57).r, texture(uFilmDetail, uv1 * 5.3 + 0.57).r, w0, w1),
    // (a wrapped function of height drew contour rings on each clump)
    wfBlend(texture(uFilmDetail, uv0 * 31.0 + 0.71).r, texture(uFilmDetail, uv1 * 31.0 + 0.71).r, w0, w1));
  // Density, not coverage (the film rebuild; reference/cs2 algea): the scum
  // thins out gradually, and up close it's a fine granular speckle, like
  // damp play sand: cells and clumps a few mm across, the scum gathered in
  // dots with thinner film between. As thickness (density), not relief.
  // Two cell sizes (~8 and ~3.5 mm); strongest where the scum is thin,
  // closing up where it's dense; each faded to its mean where its cells are
  // finer than a pixel. Broad variation from the marbling detail. Returns the
  // density factor w (mean ~1, so the amount of algae still follows c); the
  // layer's optical thickness is c x w (water.frag.glsl, Kubelka-Munk).
  // Sampled at coordinates carried by the actual surface drift (sim.js,
  // filmcoords.frag.glsl), two layers blended by age: shear draws the
  // speckle out into streaks along the flow and eddies fold it, as the pale
  // strands in reference/cs2 algea. Where the water is still they're the
  // plain position.
  vec4 cc = texture(uFilmCoords, xz / uFilmPool + 0.5);
  float speck = 0.0;
  for (int k = 0; k < 2; k++) {
    vec2 q = k == 0 ? cc.xy : cc.zw;
    float wk = k == 0 ? uFilmCoordW.x : uFilmCoordW.y;
    if (wk <= 0.0) continue;
    float px = max(length(fwidth(q)), 1e-5);                 // coordinate m per pixel
    float s1 = wfSpeckle(q / 0.008);
    float s2 = wfSpeckle(q / 0.0035 + 11.0);
    float f1 = clamp(1.5 - 2.0 * px / 0.008, 0.0, 1.0);
    float f2 = clamp(1.5 - 2.0 * px / 0.0035, 0.0, 1.0);
    speck += wk * (mix(0.5, s1, f1) * 0.65 + mix(0.5, s2, f2) * 0.35);   // mean ~0.5
  }
  // Two independent layers averaged are flatter than either: restore the
  // contrast (variance of a blend: w^2 + (1 - w)^2).
  float wv = sqrt(max(uFilmCoordW.x * uFilmCoordW.x + uFilmCoordW.y * uFilmCoordW.y, 0.25));
  speck = clamp(0.5 + (speck - 0.5) / wv, 0.0, 1.0);
  float open = 1.0 - smoothstep(0.4, 1.1, c);                // thin scum: dottier
  float w = max(mix(1.0, 2.0 * speck, mix(0.35, 0.85, open)), 0.0) * mix(0.85, 1.15, clamp(d, 0.0, 1.0));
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
