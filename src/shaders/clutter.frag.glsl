// Suspended sediment, once per fixed step, at the sim's resolution.
//   R  silt: suspended sediment concentration, g/m^3 (mg/L), depth-averaged
//   G  oil: sheen thickness, nm (biogenic or spilt; interference colours from
//      ~50 to ~1000 nm). A surface film like the algae, so it moves with the
//      surface drift (water plus wind), conservatively, and spreads slowly.
//   BA the surface drift averaged over ~1 s and ~0.3 m (m/s): what the fine
//      detail of the film, foam and oil is carried along by (water-film.glsl).
//      The raw velocity swings back and forth with every wave, and spreads
//      out from every splash; a flow map driven by it jitters, and stretches
//      its texture into rays around each disturbance. Only the drift on
//      scales much larger than the texture's features can move it.
//
// Sources: a leg in the water stirs the bed around its foot, more the faster
// it moves; a footfall or anything dropped in kicks up a puff. Carried by the
// water's velocity in flux form, d(S)/dt = -div(S u) (a mass per volume; the
// advective form made mass where the flow spreads, around a wading leg) (not the wind's surface drift: that's the top millimetres,
// the silt is in the column), mixed by the turbulence (eddy diffusivity
// ~0.1 l sqrt(q), plus a little background), and settling out at its Stokes
// velocity w_s: a well-mixed column of depth h clears as exp(-w_s t / h).

precision highp float;
precision highp int;

#define MAX_PRESSURE 4
#define MAX_PUFFS 32

uniform sampler2D uClutter;     // previous step
uniform sampler2D uTransport;   // RG water surface velocity (m/s)
uniform sampler2D uState;       // B turbulence q (m^2/s^2)
uniform sampler2D uForcing;     // G water mask
uniform sampler2D uDepth;       // rest depth, m
uniform ivec2 uSize;
uniform vec2 uPoolSize;
uniform float uTexelM;
uniform float uDt;
uniform float uEddy;            // m: eddy size
uniform float uSettle;          // m/s: settling velocity w_s
uniform float uStirRate;        // g/m^3/s from a planted leg, per m/s of its speed (+ a base for standing)
uniform vec4 uPressure[MAX_PRESSURE];    // xy position (pool metres from the corner), z radius (m)
uniform vec4 uPressureVel[MAX_PRESSURE]; // xy velocity (m/s), w presence 0-1
uniform int uPressureCount;
uniform vec4 uPuffs[MAX_PUFFS];          // xy position (pool metres from the corner), z radius (m), w strength (1 = a 0.5 N s footfall)
uniform float uSiltPuff;                 // g/m^3 at a strength-1 puff's centre
uniform int uPuffCount;
uniform vec2 uWindDir;
uniform float uWindSpeed;
uniform float uTime;
uniform sampler2D uShelter;
uniform float uShelterAmount;
uniform float uPatchiness;
uniform float uWindDrift;
uniform float uOilSpread;       // m^2/s per nm of thickness
uniform sampler2D uEddyPsi;     // eddy.frag.glsl: R stirring stream function at cell corners, GB column-mean velocity

#include <water_noise>
#include <water_eddy>

// The surface drift (as transport.frag.glsl): water plus the wind's drag.
vec2 surfDrift(ivec2 p) {
  vec2 xz = ((vec2(p) + 0.5) / vec2(uSize) - 0.5) * uPoolSize;
  float gust = wsGust(xz, uWindDir, uWindSpeed, uTime);
  float g = mix(1.0, mix(0.35, 1.922, gust), uPatchiness);
  float shelter = mix(1.0, textureLod(uShelter, xz / uPoolSize + 0.5, 0.0).r, uShelterAmount);
  return texelFetch(uTransport, p, 0).rg + uWindDir * (uWindDrift * uWindSpeed * g * shelter);
}

bool isWater(ivec2 p) {
  if (p.x < 0 || p.y < 0 || p.x >= uSize.x || p.y >= uSize.y) return false;
  return texelFetch(uForcing, p, 0).g > 0.5;
}

void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec4 t = texelFetch(uClutter, c, 0);
  if (!isWater(c)) { gl_FragColor = vec4(0.0); return; }
  vec2 uv = (vec2(c) + 0.5) / vec2(uSize);
  vec2 xz = uv * uPoolSize;   // pool metres from the corner, as the sources

  // Carried by the water (upwind flux per face, velocity averaged across it)
  // and mixed by the eddies; nothing passes through walls. Conservative.
  vec2 u = texelFetch(uTransport, c, 0).rg;
  float q = max(texelFetch(uState, c, 0).b, 0.0);
  float nu = 1e-4 + 0.1 * uEddy * sqrt(q);
  float S0 = t.r;
  float dS = 0.0;
  float o0 = t.g;
  float dO = 0.0;
  vec2 v0 = surfDrift(c);
  for (int i = 0; i < 4; i++) {
    ivec2 o = i == 0 ? ivec2(1, 0) : i == 1 ? ivec2(-1, 0) : i == 2 ? ivec2(0, 1) : ivec2(0, -1);
    ivec2 nb = c + o;
    if (!isWater(nb)) continue;
    float Sn = texelFetch(uClutter, nb, 0).r;
    float qn = max(texelFetch(uState, nb, 0).b, 0.0);
    // Silt is mixed through the column: it moves with the column-mean
    // velocity (short waves' sloshing averages out), and the eddies stir it.
    float ve = eddyFlux(c, o);
    float vf = 0.5 * dot(texelFetch(uEddyPsi, c, 0).gb + texelFetch(uEddyPsi, nb, 0).gb, vec2(o)) + ve;
    vf = clamp(vf, -0.125 * uTexelM / uDt, 0.125 * uTexelM / uDt);   // CFL (see transport.frag.glsl cflCap)
    dS -= vf > 0.0 ? vf * S0 : vf * Sn;
    float nuf = min(0.5 * (nu + 1e-4 + 0.1 * uEddy * sqrt(qn)), 0.1 * uTexelM * uTexelM / uDt);
    dS += nuf * (Sn - S0) / uTexelM;
    // Oil: upwind flux on the surface drift, and spreading.
    float on = texelFetch(uClutter, nb, 0).g;
    float vs = 0.5 * dot(v0 + surfDrift(nb), vec2(o)) + ve;
    vs = clamp(vs, -0.125 * uTexelM / uDt, 0.125 * uTexelM / uDt);   // CFL (see transport.frag.glsl cflCap)
    dO -= vs > 0.0 ? vs * o0 : vs * on;
    dO += min(uOilSpread * 0.5 * (o0 + on), 0.1 * uTexelM * uTexelM / uDt) * (on - o0) / uTexelM;
  }
  float oil = max(o0 + dO * uDt / uTexelM, 0.0);
  float S = max(S0 + dS * uDt / uTexelM, 0.0);

  // Stirred up: legs, then puffs.
  for (int i = 0; i < MAX_PRESSURE; i++) {
    if (i >= uPressureCount) break;
    vec4 p = uPressure[i];
    vec4 pv = uPressureVel[i];
    float d = length(xz - p.xy);
    float r = 1.5 * p.z;   // the disturbed bed is wider than the leg
    float w = exp(-0.5 * (d * d) / (r * r));
    // Speed counted up to 2 m/s: a flailing pointer isn't a faster leg (it
    // stirred ~3 kg/m^3, opaque mud); past a brisk wade the bed's loose silt
    // is what limits it.
    S += pv.w * w * uStirRate * (0.1 + min(length(pv.xy), 2.0)) * uDt;
  }
  for (int i = 0; i < MAX_PUFFS; i++) {
    if (i >= uPuffCount) break;
    vec4 p = uPuffs[i];
    float d = length(xz - p.xy);
    S += uSiltPuff * p.w * exp(-0.5 * (d * d) / (p.z * p.z));
  }

  // Settles out of a mixed column of this depth.
  float h = max(texture(uDepth, uv).r, 0.02);
  S *= exp(-uSettle * uDt / h);

  // Water velocity box-averaged over 5 x 5 texels (31 cm), plus the wind's
  // drag here (smooth already).
  vec2 uAvg = vec2(0.0);
  float nAvg = 0.0;
  for (int j = -2; j <= 2; j++) {
    for (int i = -2; i <= 2; i++) {
      ivec2 p = c + ivec2(i, j);
      if (!isWater(p)) continue;
      uAvg += texelFetch(uTransport, p, 0).rg;
      nAvg += 1.0;
    }
  }
  vec2 vLow = uAvg / max(nAvg, 1.0) + (v0 - u);
  vec2 drift = mix(t.ba, vLow, 1.0 - exp(-uDt / 1.0));
  if (isnan(S) || isinf(S)) S = 0.0;               // the buffer persists: never keep a NaN
  if (isnan(oil) || isinf(oil)) oil = 0.0;
  if (any(isnan(drift)) || any(isinf(drift))) drift = vec2(0.0);
  gl_FragColor = vec4(max(S, 0.0), oil, drift);
}
