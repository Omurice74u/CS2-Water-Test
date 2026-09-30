// Entrained air, once per fixed step, at the sim's resolution.
//   R  air under the surface, in units of the foam cover it will make when it
//      surfaces
//   G  crater mask: 1 where an impulse just landed, decaying over ~0.4 s (the
//      crater's collapse and rebound jet, which the grid would read as breaking)
//   B  air that surfaced this step (the foam source transport.frag.glsl adds)
//   A  fine bubbles (≲ 0.2 mm) held in the water, same units: they rise at
//      ~1 cm/s, so they linger for tens of seconds and make the water milky
//      (for the optics) but little foam
//
// Coarse bubbles (~1 mm) rise at ~0.2 m/s from where the plunge took them
// (a few cm to ~15 cm, or the whole column where it's shallower): they leave
// in depth / rise speed, a fraction of a second. Fine bubbles are a tenth of
// the entrained air.
// Foam is air that reached the surface, so its sources put air in the water
// first, and it comes up over the bubbles' rise time (~0.5 s from a shallow
// plunge): a splash shows a ring that fills in, not a disc that pops into
// being. Air-entraining events only:
//   - breaking of waves long enough to plunge (the criterion on the surface
//     low-passed below ~25 cm: the grid's short ripples microbreak, losing
//     energy without trapping air). Suppressed inside a fresh crater, which
//     is the grid's picture of a sub-grid splash, not a breaking wave.
//   - a leg moving fast enough to ventilate: past U0 it drags air down into
//     its wake, in proportion to U^2 - U0^2.
//   - splashes: impact energy ~ J v / 2, as a ring at the crater's rim.
//   - waves slapping a wall or post: vertical surface speed w past w0.
// Energy to foam: a 2 mm layer of 0.5 mm bubbles holds ~0.8 J/m^2 of surface
// energy, and a few % of the dissipated energy goes into it (Deane & Stokes
// 2002): ~0.04 foam cover per J/m^2 (uYield).
// Carried with the water, conservatively (as silt).

precision highp float;
precision highp int;

#define MAX_PRESSURE 4
#define MAX_PUFFS 32

uniform sampler2D uAeration;    // previous step
uniform sampler2D uTransport;   // RG water surface velocity (m/s)
uniform sampler2D uState;       // R height, G previous height (sim units), A breaking loss (m^2/s^2)
uniform sampler2D uForcing;     // G water mask
uniform ivec2 uSize;
uniform vec2 uPoolSize;
uniform float uTexelM;
uniform float uDt;
uniform float uAmp;             // m per sim unit
uniform float uYield;           // foam cover per J/m^2 dissipated into air
uniform float uBreakDepth;      // m: depth the dissipated wave energy is spread over
uniform float uBreakOnset;      // slope where (resolved) breaking starts
uniform float uBreakFull;
uniform float uRiseSpeed;       // m/s: coarse bubbles' rise speed
uniform float uFineRise;        // m/s: fine bubbles' rise speed
uniform float uPlunge;          // m: how deep the air is taken
uniform sampler2D uDepth;       // rest depth, m
uniform float uLegU0;           // m/s: ventilation onset
uniform float uLegGain;         // foam cover per s per (m/s)^2 above onset, at the wake's centre
uniform float uLegSat;          // m/s: where the leg's air rate saturates
uniform float uWallW0;          // m/s: slap onset
uniform float uWallGain;        // foam cover per s per (m/s)^2 above onset
uniform vec4 uPressure[MAX_PRESSURE];    // xy position (pool metres from the corner), z radius (m)
uniform vec4 uPressureVel[MAX_PRESSURE]; // xy velocity (m/s), w presence 0-1
uniform int uPressureCount;
uniform vec4 uSplash[MAX_PUFFS];         // xy position (pool metres from the corner), z contact radius, w impact energy (J)
uniform int uSplashCount;

bool isWater(ivec2 p) {
  if (p.x < 0 || p.y < 0 || p.x >= uSize.x || p.y >= uSize.y) return false;
  return texelFetch(uForcing, p, 0).g > 0.5;
}

float hAt(ivec2 p, float own) {
  return isWater(p) ? texelFetch(uState, p, 0).r : own;
}

// Height averaged over 5 x 5 (a 31 cm box): keeps waves long enough to
// plunge (a leg's bow wave is ~2 pi U^2 / g ~ 0.9 m at 1.2 m/s) and drops the
// grid's short ripples and a footfall's ringing crater.
float hLow(ivec2 p, float own) {
  float s = 0.0;
  for (int j = -2; j <= 2; j++)
    for (int i = -2; i <= 2; i++) s += hAt(p + ivec2(i, j), own);
  return s / 25.0;
}

void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec4 a = texelFetch(uAeration, c, 0);
  if (!isWater(c)) { gl_FragColor = vec4(0.0); return; }
  vec2 xz = (vec2(c) + 0.5) / vec2(uSize) * uPoolSize;   // pool metres from the corner
  vec4 st = texelFetch(uState, c, 0);

  // Carried with the water (upwind flux, no flux through walls).
  float A0 = a.r;
  float dA = 0.0;
  bool nearWall = false;
  vec2 u = texelFetch(uTransport, c, 0).rg;
  for (int i = 0; i < 4; i++) {
    ivec2 o = i == 0 ? ivec2(1, 0) : i == 1 ? ivec2(-1, 0) : i == 2 ? ivec2(0, 1) : ivec2(0, -1);
    ivec2 nb = c + o;
    if (!isWater(nb)) { nearWall = true; continue; }
    float vf = 0.5 * dot(u + texelFetch(uTransport, nb, 0).rg, vec2(o));
    vf = clamp(vf, -0.125 * uTexelM / uDt, 0.125 * uTexelM / uDt);   // CFL (see transport.frag.glsl cflCap)
    dA -= vf > 0.0 ? vf * A0 : vf * texelFetch(uAeration, nb, 0).r;
  }
  float air = max(A0 + dA * uDt / uTexelM, 0.0);

  // Crater mask: decays; refreshed below where a splash lands.
  float crater = a.g * exp(-uDt / 0.4);

  // Splashes: impact energy spread over a ring at the crater's rim.
  for (int i = 0; i < MAX_PUFFS; i++) {
    if (i >= uSplashCount) break;
    vec4 p = uSplash[i];
    float d = length(xz - p.xy);
    float rr = max(1.5 * p.z, uTexelM);            // rim radius
    float w = max(0.5 * p.z, 0.5 * uTexelM);      // rim width
    float ring = exp(-0.5 * (d - rr) * (d - rr) / (w * w));
    float centre = 0.3 * exp(-0.5 * d * d / (w * w));
    float area = 6.2831853 * rr * w * 2.5066 + 0.3 * 6.2831853 * w * w;
    air += uYield * p.w / area * (ring + centre);
    crater = max(crater, exp(-0.5 * d * d / ((rr + 2.0 * w) * (rr + 2.0 * w))));
  }

  // Breaking of the resolved (plunging-scale) waves.
  float own = st.r;
  float sx = 0.25 * (hLow(c + ivec2(2, 0), own) - hLow(c - ivec2(2, 0), own));
  float sy = 0.25 * (hLow(c + ivec2(0, 2), own) - hLow(c - ivec2(0, 2), own));
  float slopeLow = length(vec2(sx, sy)) * uAmp / uTexelM;
  float plunging = smoothstep(uBreakOnset, uBreakFull, slopeLow) * (1.0 - crater);
  air += uYield * 1000.0 * max(st.a, 0.0) * uBreakDepth * plunging;

  // Legs ventilating their wake.
  for (int i = 0; i < MAX_PRESSURE; i++) {
    if (i >= uPressureCount) break;
    vec4 p = uPressure[i];
    vec4 pv = uPressureVel[i];
    float U = length(pv.xy);
    float excess = U * U - uLegU0 * uLegU0;
    if (excess <= 0.0 || pv.w <= 0.0) continue;
    // Saturates: once the wake is ventilated, more speed mostly lengthens the
    // air cavity (x2 from 1.5 to 3 m/s rather than x6).
    float eSat = max(uLegSat * uLegSat - uLegU0 * uLegU0, 1e-3);
    excess = excess / (1.0 + excess / eSat);
    vec2 dir = pv.xy / U;
    vec2 wakeC = p.xy - dir * (1.5 * p.z);          // just behind the leg
    vec2 rel = xz - wakeC;
    float along = dot(rel, -dir);                   // + downstream
    float across = dot(rel, vec2(-dir.y, dir.x));
    float w = exp(-0.5 * across * across / (p.z * p.z))
            * exp(-0.5 * along * along / (4.0 * p.z * p.z));
    air += pv.w * uLegGain * excess * w * uDt;
  }

  // Waves slapping stone.
  if (nearWall) {
    float wv = (st.r - st.g) * uAmp / uDt;
    float ex = wv * wv - uWallW0 * uWallW0;
    if (ex > 0.0) air += uWallGain * ex * uDt;
  }

  // What was entrained this step is split: 90% coarse, 10% fine.
  float added = max(air - max(A0 + dA * uDt / uTexelM, 0.0), 0.0);
  float coarse = air - 0.1 * added;
  float fine = a.a + 0.1 * added;
  // Fine bubbles carried the same way.
  float dF = 0.0;
  for (int i = 0; i < 4; i++) {
    ivec2 o = i == 0 ? ivec2(1, 0) : i == 1 ? ivec2(-1, 0) : i == 2 ? ivec2(0, 1) : ivec2(0, -1);
    ivec2 nb = c + o;
    if (!isWater(nb)) continue;
    float vf = 0.5 * dot(u + texelFetch(uTransport, nb, 0).rg, vec2(o));
    vf = clamp(vf, -0.125 * uTexelM / uDt, 0.125 * uTexelM / uDt);   // CFL (see transport.frag.glsl cflCap)
    dF -= vf > 0.0 ? vf * a.a : vf * texelFetch(uAeration, nb, 0).a;
  }
  fine = max(fine + dF * uDt / uTexelM, 0.0);

  // Surfacing: each population leaves in (depth it's at) / (rise speed).
  float h = min(uPlunge, max(texture(uDepth, (vec2(c) + 0.5) / vec2(uSize)).r, 0.02));
  float upC = coarse * (1.0 - exp(-uDt * uRiseSpeed / h));
  float upF = fine * (1.0 - exp(-uDt * uFineRise / h));
  vec4 outA = vec4(min(coarse - upC, 4.0), crater, upC + upF, min(fine - upF, 4.0));
  gl_FragColor = (any(isnan(outA)) || any(isinf(outA))) ? vec4(0.0) : outA;   // the buffer persists: never keep a NaN
}
