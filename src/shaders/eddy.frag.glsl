// Stirring: the swirling part of the surface flow, once per fixed step.
//   R  stream function psi (m^2/s) at the texel's lower-left corner
//   GB column-mean velocity of the cell (m/s), what suspended silt moves with
//   A  energy of the slow large eddies at the corner, E (m^2/s^2)
//
// The transport's velocity is potential flow (u = grad phi, sim.js's linear
// theory) plus a leg's near wake: it can push water aside but never turn it,
// so a plume could only widen evenly into a straight, smooth-edged band.
// Real turbulent water stirs: eddies of the energy-carrying size fold a
// plume's edges into lobes and billows, and a moving leg sheds vortices to
// alternate sides (a Karman street, Strouhal number St = f D / U ~ 0.2), so
// its wake sways side to side with a wavelength of ~D / St = 5 leg widths.
//
// Both come in as a stream function psi, with velocity v = (dpsi/dz,
// -dpsi/dx): divergence-free, so stirring moves things around without piling
// them up or thinning them. Stored at cell corners, each face's flux is a
// difference of the two corners it joins (eddyFlux in sim.js's water_eddy
// chunk), so a cell's net stirring flux is exactly zero; psi is zero at any
// corner touching a wall or post, so nothing is stirred through them.
//   Eddies: value noise at the eddy size l, scaled so the stirring speed's
//     rms is uStir x u' (u' = sqrt(q), the sim's turbulence), evolving over
//     about its turnover time.
//   Shedding: behind each moving leg, psi = A sin(k along - phase), k =
//     2 pi St / D, lateral speed uShed x U; the phase advances at k U (sim.js)
//     so the pattern stays where it was shed while the leg moves on.
//   Slow eddies: the sim's turbulence q is the small, fast eddies (l = 8 cm,
//     gone in a fraction of a second). A wake also leaves eddies the size of
//     the wake (~30 cm) that keep turning for seconds, slowly folding a
//     plume and swirling what floats. Their energy E takes a share of q as
//     the leg passes and decays at their own turnover, dE/dt = -E^1.5 / L:
//     a few seconds from a brisk wade, slower as they weaken.
//
// Column-mean velocity: silt is mixed through the water's depth, and a short
// wave's to-and-fro motion fades within about its wavelength / 2 pi of the
// surface, so over the column it averages out (a factor (1 - e^-kh) / kh);
// the surface velocity carried silt back and forth under each crest of a
// leg's wake and the upwind step left it in stripes across the path. The
// water's velocity box-averaged over 5 x 5 texels (31 cm) keeps what moves
// the whole column (a leg's drag, currents) and drops the short waves.

precision highp float;
precision highp int;

#define MAX_PRESSURE 4

uniform sampler2D uState;       // B turbulence q (m^2/s^2)
uniform sampler2D uEddyPrev;    // this pass's last output (A: slow-eddy energy)
uniform float uDt;
uniform float uLargeEddy;       // m: size L of the slow eddies (0: none)
uniform float uLargeShare;      // share of q the slow eddies take up
uniform sampler2D uForcing;     // G water mask
uniform sampler2D uTransport;   // RG surface velocity (m/s), last step
uniform ivec2 uSize;
uniform float uTexelM;
uniform float uEddy;            // m: size of the energy-carrying eddies
uniform float uStir;            // rms stirring speed, x u'
uniform float uShed;            // lateral speed of a leg's shed vortices, x its speed
uniform float uStrouhal;
uniform float uTime;
uniform float uPrestir;         // m/s: large eddies stirring a freshly laid scum (sim.js prestir), 0 otherwise
uniform vec4 uPressure[MAX_PRESSURE];    // xy position (pool metres from the corner), z radius (m)
uniform vec4 uPressureVel[MAX_PRESSURE]; // xy velocity (m/s), w presence 0-1
uniform float uShedPhase[MAX_PRESSURE];
uniform int uPressureCount;

#include <water_noise>

bool isWater(ivec2 p) {
  if (p.x < 0 || p.y < 0 || p.x >= uSize.x || p.y >= uSize.y) return false;
  return texelFetch(uForcing, p, 0).g > 0.5;
}

vec2 columnMean(ivec2 c) {
  vec2 sum = vec2(0.0);
  float n = 0.0;
  for (int j = -2; j <= 2; j++) {
    for (int i = -2; i <= 2; i++) {
      ivec2 p = c + ivec2(i, j);
      if (!isWater(p)) continue;
      sum += texelFetch(uTransport, p, 0).rg;
      n += 1.0;
    }
  }
  return sum / max(n, 1.0);
}

void main() {
  ivec2 k = ivec2(gl_FragCoord.xy);   // this corner is shared by cells k - (0|1, 0|1)
  vec2 um = isWater(k) ? columnMean(k) : vec2(0.0);
  if (any(isnan(um)) || any(isinf(um))) um = vec2(0.0);
  float q = 0.0;
  for (int j = -1; j <= 0; j++) {
    for (int i = -1; i <= 0; i++) {
      ivec2 p = k + ivec2(i, j);
      if (!isWater(p)) { gl_FragColor = vec4(0.0, um, 0.0); return; }
      q += max(texelFetch(uState, p, 0).b, 0.0);
    }
  }
  float up = sqrt(0.25 * q);
  vec2 x = vec2(k) * uTexelM;   // pool metres from the corner

  // Slow eddies: take up a share of the turbulence, spread to their own size
  // (a wake's large eddies fill a region ~L across; left at the width of the
  // leg's trail, the swirl's strength would fall off across the trail's edges
  // and the stream function would turn that into a jet running along the
  // path, sliding leaves along it), decay at their turnover.
  float Eavg = 0.0;
  float nE = 0.0;
  for (int j = -2; j <= 2; j++) {
    for (int i = -2; i <= 2; i++) {
      ivec2 p = k + ivec2(i, j);
      if (p.x < 0 || p.y < 0 || p.x >= uSize.x || p.y >= uSize.y) continue;
      Eavg += max(texelFetch(uEddyPrev, p, 0).a, 0.0);
      nE += 1.0;
    }
  }
  Eavg /= max(nE, 1.0);
  float E = max(texelFetch(uEddyPrev, k, 0).a, 0.0);
  E += (Eavg - E) * (1.0 - exp(-uDt / 0.3));
  E += max(uLargeShare * 0.25 * q - E, 0.0) * (1.0 - exp(-uDt / 0.2));
  float L = max(uLargeEddy, 1e-3);
  E /= pow(1.0 + 0.5 * uDt * sqrt(E) / L, 2.0);
  if (uLargeEddy <= 0.0 || isnan(E) || isinf(E)) E = 0.0;

  // Eddies: psi = s l N(x / l) gives a speed of rms 1.083 s (the noise's
  // gradient rms per cell). One size, l: q is the energy of eddies that size
  // (the forcing's half-size octave is below this grid's reach); the larger
  // scale is the slow eddies'.
  float l = uEddy;
  float psi = uStir * up / 1.083 * l * noise3(vec3(x / l, uTime / 0.3 + 8.3));
  // Slow eddies: one size L, evolving over ~L / (0.1 m/s).
  psi += uStir * sqrt(Eavg) / 1.083 * L * noise3(vec3(x / L, uTime * 0.1 / L + 4.1));
  // Pre-stirring at seeding: eddies of ~0.7 m and ~0.3 m turning over a few
  // times, so the scum opens already marbled (lobes, peninsulas wrapped
  // round each other, layers), as a pool a breeze and passers-by have
  // worked on.
  if (uPrestir > 0.0) {
    psi += uPrestir / 1.083 * (0.7 * noise3(vec3(x / 0.7, uTime * 0.35 + 19.3))
                             + 0.35 * 0.3 * noise3(vec3(x / 0.3, uTime * 0.6 + 41.7)));
  }

  // Vortex streets behind moving legs.
  for (int i = 0; i < MAX_PRESSURE; i++) {
    if (i >= uPressureCount) break;
    vec4 p = uPressure[i];
    vec4 pv = uPressureVel[i];
    float U = min(length(pv.xy), 2.0);
    if (U < 0.05 || pv.w <= 0.0) continue;
    vec2 dir = pv.xy / length(pv.xy);
    vec2 rel = x - p.xy;
    float along = -dot(rel, dir);                  // + behind the leg
    float across = dot(rel, vec2(-dir.y, dir.x));
    float D = 2.0 * p.z;
    float kk = 6.2831853 * uStrouhal / D;
    float lambda = D / uStrouhal;
    float env = pv.w * exp(-0.5 * across * across / (D * D))
              * smoothstep(-p.z, p.z, along) * exp(-max(along, 0.0) / (1.5 * lambda));
    psi += uShed * U / kk * env * sin(kk * along - uShedPhase[i]);
  }
  if (isnan(psi) || isinf(psi)) psi = 0.0;
  gl_FragColor = vec4(psi, um, E);
}
