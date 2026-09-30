// Pressure pre-pass, once per substep: the surface the air and anything
// standing in the water try to hold the water to (D in sim.frag.glsl), as a
// head in sim units, plus the obstacle mask, so the solver's kernel reads
// both with one fetch per tap. Impacts are here too, as a head held for a
// single step: that is what a pressure impulse is.
//   R  pressure head D (sim units)
//   G  mask: 1 = water, 0 = obstacle
//   B  wake turbulence target q (m^2/s^2): what a leg's separated wake stirs up
//   A  height minus D: what the solver's kernel reads (one fetch per tap)

precision highp float;
precision highp int;

#define MAX_PRESSURE 4
#define MAX_IMPULSES 32

uniform sampler2D uMask;      // R: 1 = water, 0 = obstacle
uniform sampler2D uState;     // B: turbulence q
uniform float uTurbForcing;   // x rho u'^2: eddies' pressure on the surface
uniform float uEddy;          // m: size of the energy-carrying eddies
uniform ivec2 uSize;
uniform vec2 uPoolSize;       // metres
uniform float uAmp;           // metres per sim unit

uniform vec4 uPressure[MAX_PRESSURE];    // xy: position in pool metres, z: radius (m), w: static depth (sim units)
uniform vec4 uPressureVel[MAX_PRESSURE]; // xy: velocity (m/s), z: stagnation head v^2/2g (sim units), w: presence 0-1
uniform int uPressureCount;

uniform vec4 uImpulses[MAX_IMPULSES];    // xy: position in pool metres, z: radius (m), w: peak head this step (sim units)
uniform int uImpulseCount;

uniform float uBreeze;        // air-pressure head of the 40 cm band (m); the finer bands scale with length
uniform float uWindSpeed;     // m/s, what carries the gusts
uniform vec2 uWindDir;        // unit vector the breeze blows toward
uniform float uTime;          // s
uniform sampler2D uShelter;   // how much of the breeze reaches the water (shelter.js)
uniform float uShelterAmount; // 0-1

#include <water_noise>

// Ambient breeze (Phillips' mechanism): turbulent air pressure drifting over
// the water. Pressure blobs of size ~L moving downwind at the phase speed of
// waves of length L, sqrt(g L / 2 pi), resonate with those waves and grow
// them; the rest barely couple. Three bands, 40 / 20 / 10 cm, each fanned a
// little off the wind and slowly re-randomised, with heads proportional to L
// so each band drives the same slope. Light air is gusty: the whole field is
// switched by gust patches ~2 m across carried at the wind speed, which is
// what leaves drifting patches of ripples ("cat's paws") with calm between.
float breeze(vec2 x) {
  if (uBreeze == 0.0) return 0.0;
  float gust = wsGust(x, uWindDir, uWindSpeed, uTime)
             * mix(1.0, textureLod(uShelter, x / uPoolSize, 0.0).r, uShelterAmount);
  if (gust == 0.0) return 0.0;
  float sum = 0.0;
  float L = 0.4;
  for (int o = 0; o < 3; o++) {
    float speed = sqrt(9.81 * L / 6.2831853);
    float a = (float(o) - 1.0) * 0.35;
    vec2 dir = vec2(uWindDir.x * cos(a) - uWindDir.y * sin(a), uWindDir.x * sin(a) + uWindDir.y * cos(a));
    vec2 q = (x - dir * speed * uTime) / (0.5 * L);   // blobs half a wavelength across
    sum += noise3(vec3(q, uTime * 0.6 + float(o) * 17.0)) * (L / 0.4);
    L *= 0.5;
  }
  return uBreeze / uAmp * gust * sum;
}

// A leg is a cylinder of radius a moving through the water at U. Around it
// the surface follows Bernoulli, eta = (U^2 - |u|^2) / 2g. For potential
// flow past a cylinder that is, in units of U^2/2g, with theta from the front
// and q = (a / r)^2:
//   eta = 2 q cos(2 theta) - q^2
// up at the front and back (+1 on the body), down at the sides (-3 on the
// body), falling off as a quadrupole, so the lobes nearly cancel and little
// net water is moved. Real flow at wading Reynolds numbers (~1e5) separates
// near 80 degrees, which caps the side suction at the measured -1.2 and
// replaces the rear lobe with a separated wake: a strip about one diameter
// wide at the base pressure, -1.1, filling back in over a few diameters.
// Inside the leg there is no water; the field there holds its value at the
// body surface. Plus any static depth held inside (zero for a leg). A leg
// held still holds nothing and radiates nothing. Presence ramps it in as the
// leg is planted and out as it's lifted.
float wakeTurb = 0.0;   // set by legs(): turbulence target in a leg's separated wake

float legs(vec2 x) {
  float d = 0.0;
  for (int i = 0; i < MAX_PRESSURE; i++) {
    if (i >= uPressureCount) break;
    vec4 s = uPressure[i];
    vec4 v = uPressureVel[i];
    float a = max(s.z, 1e-3);
    vec2 rel = x - s.xy;
    float r = length(rel);
    if (r > 8.0 * a) continue;
    float speed = length(v.xy);
    vec2 dir = speed > 1e-4 ? v.xy / speed : vec2(1.0, 0.0);
    float rr = max(r, a);
    float c = r > 1e-5 ? dot(rel / r, dir) : 1.0;       // cos of the angle from the front
    float q = a * a / (rr * rr);
    float pot = 2.0 * q * (2.0 * c * c - 1.0) - q * q;
    pot = pot < 0.0 ? pot * 0.4 : pot;                   // separation caps the side suction at -1.2
    // The separated wake: behind the body's centre, a strip ~2a wide.
    float behind = -dot(rel, dir);
    float lateral = abs(dot(rel, vec2(-dir.y, dir.x)));
    float inWake = exp(-(lateral * lateral) / (a * a)) * smoothstep(-0.3 * a, 0.5 * a, behind);
    float wake = -1.1 * exp(-max(behind - a, 0.0) / (4.0 * a));
    float cp = mix(pot, wake, inWake);
    float taper = 1.0 - smoothstep(5.0 * a, 8.0 * a, r);
    d += v.w * (s.w * step(r, a) + v.z * cp * taper);
    // Near-wake turbulence behind a cylinder: u' ~ 0.25 U over a few
    // diameters, at the full speed (past the wave cap, the extra energy
    // goes here rather than into waves).
    float u = 0.25 * min(speed, 3.0);
    float strip = exp(-(lateral * lateral) / (1.5 * a * a)) * smoothstep(-0.5 * a, 0.5 * a, behind)
                * exp(-max(behind, 0.0) / (6.0 * a));
    wakeTurb = max(wakeTurb, v.w * u * u * strip);
  }
  return d;
}

// Eddies reaching the surface push it around with pressure of order
// rho u'^2: in head, q / g. Two sizes, the energy-carrying eddy and half of
// it, each turning over in l / u' (a few tenths of a second) and carried
// nowhere (there's no current). Procedural: nothing repeats.
// The turnover rate can't multiply the time directly: u' varies across the
// pool, so neighbours' noise times drift apart as time grows, and after a
// minute the pattern across a wake's edge repeats every half millimetre
// (grid noise). Instead two layers run at fixed rates, the turnover at
// u' = 0.1 and 0.6 m/s, blended by the local u' and renormalised to the
// same rms: faster churn where the turbulence is stronger, no drift.
float eddyLayer(vec2 x, float t) {
  return noise3(vec3(x / uEddy, t + 3.1)) + 0.5 * noise3(vec3(x / (0.5 * uEddy), 2.0 * t + 9.7));
}
float eddies(vec2 x, float q) {
  if (q < 1e-6 || uTurbForcing == 0.0) return 0.0;
  float u = sqrt(q);
  float w = clamp((u - 0.1) / 0.5, 0.0, 1.0);
  float n = mix(eddyLayer(x, uTime * 0.1 / uEddy), eddyLayer(x + 37.3, uTime * 0.6 / uEddy + 5.1), w)
          / sqrt((1.0 - w) * (1.0 - w) + w * w);
  return uTurbForcing * q / 9.81 / uAmp * n;
}

// An impact (a foot plunging in, a stone, a drip) is a pressure impulse P over
// the contact patch. In linear deep-water theory it leaves the surface
// moving at w = -K P / rho, where K is the solver's own operator: downward
// under the impact, upward in a ring around it, no net volume moved. Held as
// a head for one step, the solver's kernel applies exactly that.
// (sim.js converts momentum to the peak head.)
float impulses(vec2 x) {
  float d = 0.0;
  for (int i = 0; i < MAX_IMPULSES; i++) {
    if (i >= uImpulseCount) break;
    vec4 im = uImpulses[i];
    // 1 - smoothstep(0, 1, x) rather than smoothstep(1, 0, x): GLSL leaves
    // edge0 >= edge1 undefined.
    d += (1.0 - smoothstep(0.0, 1.0, distance(x, im.xy) / max(im.z, 1e-3))) * im.w;
  }
  return d;
}

void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec2 x = (vec2(c) + 0.5) / vec2(uSize) * uPoolSize;
  float water = texelFetch(uMask, c, 0).r > 0.5 ? 1.0 : 0.0;
  vec4 st = texelFetch(uState, c, 0);
  float d = breeze(x) + legs(x) + impulses(x) + eddies(x, st.b);
  gl_FragColor = vec4(d, water, wakeTurb, st.r - d);
}
