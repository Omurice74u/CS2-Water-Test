// Surface transport, once per fixed step, at the sim's resolution.
//   RG  surface velocity u (m/s), x and z
//   B   floating film (1 = full cover)
//   A   foam
//
// Linear theory at the surface: the velocity potential obeys
//   d(phi)/dt = -g (eta - D)
// (Bernoulli at the surface, with D the pressure head of the air and of
// anything standing in the water), so the surface velocity u = grad(phi)
// evolves as
//   du/dt = -g grad(eta - D).
// Local, exact for small waves at any depth, and it includes a leg pushing
// the water aside. That's the orbital motion of every wave on the grid. The
// net drift a floating thing makes (Stokes drift) needs no term of its own:
// it comes from sampling u where the thing is (semi-Lagrangian advection).
// Wind drags the top millimetres along at ~3% of its speed (Wu 1975); that's
// added when advecting, not stored.
//
// One thing potential flow can't have is a wake (d'Alembert): from the
// pressure head alone the water only moves out of a leg's way, so anything
// surfacing behind it was swept to the flanks, leaving hollow double lines.
// A real leg drags its near wake along at a good fraction of its speed, over
// about its own width and a few widths back; the velocity is relaxed toward
// that there (uWakeFollow of the leg's velocity, over ~0.1 s).
//
// Film (B) is a surface concentration Γ, so it's transported conservatively,
// d(Γ)/dt = -div(Γ v), in flux form: each face between texels passes film
// from its upwind side at the face's velocity, walls pass none, so the total
// is exact (a semi-Lagrangian step plus a divergence term leaked ~10% a
// minute where the flow meets a wall). It thins where the surface spreads
// and piles up where it converges (against a wall downwind, behind a post).
// Foam (A) is a cover fraction of bubbles, carried the same conservative way
// (so it gathers in lines where the surface converges). Its source is the
// entrained air that surfaced this step (aeration.frag.glsl: plunging
// breakers, fast legs, splashes, waves slapping stone); bubbles burst over
// their lifetime, long in algae water, whose organics stabilise them.
//
// Film spreads back into open water under its own surface pressure: slowly
// while it's sparse, stiffly once it's pressed past full cover (an algae mat
// resists being crushed), so the wind slides the whole mat downwind and
// leaves open water upwind, with a sharp edge between.

precision highp float;
precision highp int;

uniform sampler2D uTransport;   // previous step
uniform sampler2D uState;       // sim state after this step: R height (sim units)
uniform sampler2D uForcing;     // R pressure head D (sim units), G water mask
uniform ivec2 uSize;
uniform vec2 uPoolSize;         // m
uniform float uAmp;             // m per sim unit
uniform float uTexelM;          // m per texel
uniform float uDt;              // s per fixed step
uniform float uDamp;            // per step: the waves' damping, applied to u too
uniform vec2 uWindDir;          // unit, the way the breeze blows
uniform float uWindSpeed;       // m/s
uniform float uTime;
uniform sampler2D uShelter;
uniform float uShelterAmount;
uniform float uPatchiness;
uniform float uWindDrift;       // share of the wind speed the surface moves at
uniform vec4 uPressure[4];      // legs: xy position (pool metres from the corner), z radius
uniform vec4 uPressureVel[4];   // xy velocity (m/s), w presence
uniform int uPressureCount;
uniform float uWakeFollow;      // share of a leg's velocity its near wake moves at
uniform float uDriftLeak;       // s: time over which velocity the waves don't sustain leaks away
uniform float uEddy;            // m: size of the energy-carrying eddies (sim.frag.glsl)
uniform sampler2D uEddyPsi;     // stirring: stream function at cell corners (eddy.frag.glsl)
uniform float uFilmSpread;      // m^2/s per unit Γ: spreading into open water
uniform float uFilmStiff;       // m^2/s per unit Γ past full cover: a pressed mat pushing back
uniform float uFilmClear;       // m: how hard churned water pushes film away (v = -k grad u')
uniform float uFilmGrip;        // share of the wind drift a dense scum mat keeps (filmMobility)
uniform sampler2D uAeration;    // B: entrained air that surfaced this step (aeration.frag.glsl)
uniform float uFoamLife;        // s: bubble lifetime (thin foam, stabilised by organics)
uniform float uFoamCollapse;    // s: packed froth's collapse time at full cover
uniform float uFoamSpread;      // m^2/s: bubble rafts spreading and jostling apart (Marangoni)

#include <water_noise>
#include <water_eddy>

bool isWater(ivec2 p) {
  if (p.x < 0 || p.y < 0 || p.x >= uSize.x || p.y >= uSize.y) return false;
  return texelFetch(uForcing, p, 0).g > 0.5;
}

// eta - D at p; walls and obstacles read the centre's own value (no slope
// into them, as the solver's wall condition).
float head(ivec2 p, float own) {
  return isWater(p) ? texelFetch(uState, p, 0).r - texelFetch(uForcing, p, 0).r : own;
}

// What floating things move with: the water's own surface velocity plus the
// wind's drag, where the breeze reaches (gusts and shelter, as the chop).
vec2 driftAt(vec2 xz, vec2 u) {
  float gust = wsGust(xz, uWindDir, uWindSpeed, uTime);
  float g = mix(1.0, mix(0.35, 1.922, gust), uPatchiness);
  float shelter = mix(1.0, textureLod(uShelter, xz / uPoolSize + 0.5, 0.0).r, uShelterAmount);
  return u + uWindDir * (uWindDrift * uWindSpeed * g * shelter);
}

vec2 xzOf(ivec2 p) {
  return ((vec2(p) + 0.5) / vec2(uSize) - 0.5) * uPoolSize;
}

// Stability of the explicit flux step: per step a cell sends out at most
// v dt/dx through each face by flow and D dt/dx^2 by spreading. If the sum
// over its 4 faces stays below 1, the new value is a weighted average of the
// old ones (positive weights): conservative, never negative, and it can't
// grow. Flow is capped at 1/8 of a cell per face per step (0.7 m/s at
// 6.25 cm and 90 Hz; faster motion clears over a few steps) and spreading at
// 1/10: 4 x (0.125 + 0.1) = 0.9. With 1/4 and 1/5 (1.8 in all) a pile of film
// swept by a fast leg oscillated and grew without bound (a user session:
// total film x10^31 in 10 s, then NaN everywhere).
vec2 cflCap(vec2 v) {
  float vmax = 0.125 * uTexelM / uDt;
  return clamp(v, -vmax, vmax);
}

// Total drift at a texel from last step's velocity, with no flow into walls.
vec2 vAt(ivec2 p) {
  if (!isWater(p)) return vec2(0.0);
  vec2 v = driftAt(xzOf(p), texelFetch(uTransport, p, 0).rg);
  if (!isWater(p + ivec2(1, 0)) && v.x > 0.0) v.x = 0.0;
  if (!isWater(p - ivec2(1, 0)) && v.x < 0.0) v.x = 0.0;
  if (!isWater(p + ivec2(0, 1)) && v.y > 0.0) v.y = 0.0;
  if (!isWater(p - ivec2(0, 1)) && v.y < 0.0) v.y = 0.0;
  return cflCap(v);
}

// What the film moves with: the surface drift, plus the two things that
// clear a slick around a wader (the water's own flow doesn't: a leg drags its
// wake along rather than pushing the surface aside):
//   - a leg is a solid: film can't stay in its footprint, it's pushed out
//     radially (at the leg's speed, or 0.3 m/s standing) within 2.5 radii;
//   - churned water clears: turbulent upwelling brings clean water to the
//     surface, which spreads and pushes surface films away (surface
//     renewal). Film is carried down the gradient of the eddies' speed,
//     v = -k grad(u'), u' = sqrt(q), so a wake opens a channel that the
//     film's own spreading closes as the turbulence dies.
float uPrime(ivec2 p, float own) {
  return isWater(p) ? sqrt(max(texelFetch(uState, p, 0).b, 0.0)) : own;
}
// A dense scum mat drifts far less than loose things: it holds together as
// a sheet pinned by the walls and posts, and it smooths the ripples the wind
// grips, so less of the wind's drag reaches it. Only the wind's share is
// reduced (the water's own motion still carries it fully): to uFilmGrip of
// it for a dense mat, all of it for sparse scum.
float filmMobility(float g) {
  return mix(1.0, uFilmGrip, smoothstep(0.3, 0.9, g));
}
vec2 vFilm(ivec2 p) {
  vec2 v = vAt(p);
  if (!isWater(p)) return v;
  v -= (driftAt(xzOf(p), vec2(0.0))) * (1.0 - filmMobility(texelFetch(uTransport, p, 0).b));
  float up = uPrime(p, 0.0);
  v -= uFilmClear * 0.5 * vec2(uPrime(p + ivec2(1, 0), up) - uPrime(p - ivec2(1, 0), up),
                               uPrime(p + ivec2(0, 1), up) - uPrime(p - ivec2(0, 1), up)) / uTexelM;
  vec2 xzC = (vec2(p) + 0.5) / vec2(uSize) * uPoolSize;
  for (int i = 0; i < 4; i++) {
    if (i >= uPressureCount) break;
    vec4 L = uPressure[i];
    vec4 Lv = uPressureVel[i];
    vec2 rel = xzC - L.xy;
    float d = length(rel);
    float R = 4.5 * L.z;   // the leg and its near wake push the film aside over a few leg widths
    if (d >= R || d < 1e-4 || Lv.w <= 0.0) continue;
    v += rel / d * (Lv.w * max(length(Lv.xy), 0.3) * (1.0 - d / R));
  }
  if (!isWater(p + ivec2(1, 0)) && v.x > 0.0) v.x = 0.0;
  if (!isWater(p - ivec2(1, 0)) && v.x < 0.0) v.x = 0.0;
  if (!isWater(p + ivec2(0, 1)) && v.y > 0.0) v.y = 0.0;
  if (!isWater(p - ivec2(0, 1)) && v.y < 0.0) v.y = 0.0;
  return cflCap(v);
}

float filmDiff(float g) {
  // Capped for the explicit step's stability (D dt / dx^2 <= 0.2).
  return min(uFilmSpread * g + uFilmStiff * max(g - 1.0, 0.0), 0.1 * uTexelM * uTexelM / uDt);
}

void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec4 t = texelFetch(uTransport, c, 0);
  if (!isWater(c)) {
    // Inside a post: hold the neighbours' film, so sampling across the edge
    // doesn't pull in zero. (Not counted: only water texels hold film.)
    float sum = 0.0;
    float n = 0.0;
    for (int i = 0; i < 4; i++) {
      ivec2 o = i == 0 ? ivec2(1, 0) : i == 1 ? ivec2(-1, 0) : i == 2 ? ivec2(0, 1) : ivec2(0, -1);
      if (isWater(c + o)) { sum += texelFetch(uTransport, c + o, 0).b; n += 1.0; }
    }
    gl_FragColor = vec4(0.0, 0.0, n > 0.0 ? sum / n : 0.0, 0.0);
    return;
  }

  // Velocity: integrate -g grad(eta - D).
  float own = texelFetch(uState, c, 0).r - texelFetch(uForcing, c, 0).r;
  vec2 grad = 0.5 * vec2(head(c + ivec2(1, 0), own) - head(c - ivec2(1, 0), own),
                         head(c + ivec2(0, 1), own) - head(c - ivec2(0, 1), own)) * uAmp / uTexelM;
  // Integrated on its own, u keeps any net push the pressure gave it (a leg
  // faster than its waves leaves an outward shove on both sides of its
  // path), with nothing in the heights to take it back: a steady surface
  // drift the real water can't hold without its level changing. Let what the
  // waves don't keep re-driving leak away (their orbital motion is re-driven
  // every step, so it's kept).
  // Churned water loses its surface drift much faster: the eddies mix the
  // surface layer's momentum down into the still water below at a rate
  // u'/l (the eddies' turnover, as the turbulence's own decay), so a wake's
  // drift dies within a few tenths of a second where it's turbulent, and
  // whatever floats in it stops with it rather than coasting on.
  float leak = 1.0 / uDriftLeak + sqrt(max(texelFetch(uState, c, 0).b, 0.0)) / uEddy;
  vec2 u = (t.rg * exp(-uDt * leak) - 9.81 * grad * uDt) / (1.0 + uDamp);
  // The legs' near wakes.
  vec2 xzCorner = (vec2(c) + 0.5) / vec2(uSize) * uPoolSize;
  for (int i = 0; i < 4; i++) {
    if (i >= uPressureCount) break;
    vec4 p = uPressure[i];
    vec4 pv = uPressureVel[i];
    float U = length(pv.xy);
    if (U < 0.05 || pv.w <= 0.0) continue;
    vec2 dir = pv.xy / U;
    vec2 rel = xzCorner - p.xy;
    float along = -dot(rel, dir);                       // + behind the leg
    float across = dot(rel, vec2(-dir.y, dir.x));
    // Near wake ~1.5-2 leg widths across (sigma 1.5 radii).
    float w = pv.w * exp(-0.5 * across * across / (2.25 * p.z * p.z))
            * smoothstep(-p.z, 0.0, along) * exp(-max(along, 0.0) / (5.0 * p.z));
    u = mix(u, uWakeFollow * pv.xy, w * (1.0 - exp(-uDt / 0.1)));
  }
  // No flow into a wall or an obstacle.
  if (!isWater(c + ivec2(1, 0)) && u.x > 0.0) u.x = 0.0;
  if (!isWater(c - ivec2(1, 0)) && u.x < 0.0) u.x = 0.0;
  if (!isWater(c + ivec2(0, 1)) && u.y > 0.0) u.y = 0.0;
  if (!isWater(c - ivec2(0, 1)) && u.y < 0.0) u.y = 0.0;

  // Film: upwind flux through each face (velocity averaged across it), plus
  // spreading. Same face terms on both sides of every face: conservative.
  float g0 = t.b;
  float f0 = t.a;
  float dGamma = 0.0;
  float dFoam = 0.0;
  for (int i = 0; i < 4; i++) {
    ivec2 o = i == 0 ? ivec2(1, 0) : i == 1 ? ivec2(-1, 0) : i == 2 ? ivec2(0, 1) : ivec2(0, -1);
    ivec2 nb = c + o;
    if (!isWater(nb)) continue;        // walls pass nothing
    float gn = texelFetch(uTransport, nb, 0).b;
    // Outward velocity through this face, with the eddies' stirring
    // (divergence-free: it moves film and foam around, never piles them).
    float ve = eddyFlux(c, o);
    float vmax = 0.125 * uTexelM / uDt;
    float vf = clamp(0.5 * dot(vAt(c) + vAt(nb), vec2(o)) + ve, -vmax, vmax);
    float vg = clamp(0.5 * dot(vFilm(c) + vFilm(nb), vec2(o)) + ve, -vmax, vmax);
    dGamma -= vg > 0.0 ? vg * g0 : vg * gn;          // out of here, or in from there
    float fn = texelFetch(uTransport, nb, 0).a;
    dFoam -= vf > 0.0 ? vf * f0 : vf * fn;
    // Rafts spread apart, faster where they're packed: a converging crater
    // gathers foam into a patch, not a single texel.
    dFoam += min(uFoamSpread * (1.0 + 2.0 * max(f0, fn)), 0.1 * uTexelM * uTexelM / uDt) * (fn - f0) / uTexelM;
    dGamma += filmDiff(0.5 * (g0 + gn)) * (gn - g0) / uTexelM;
  }
  float film = max(g0 + dGamma * uDt / uTexelM, 0.0);

  float foam = f0 + dFoam * uDt / uTexelM + texelFetch(uAeration, c, 0).b;
  // Thin foam bursts over its lifetime; packed froth coalesces and drains
  // much faster, at a rate proportional to how packed it is:
  //   df/dt = -f / life - f^2 / collapse
  // so a wake's white froth collapses to lace within a second or two and
  // only the lace lingers.
  foam = foam * exp(-uDt / uFoamLife);
  foam = foam / (1.0 + foam * uDt / uFoamCollapse);
  foam = clamp(foam, 0.0, 1.5);

  // The buffer persists: one NaN or Inf and it never clears.
  if (isnan(film) || isinf(film)) film = 0.0;
  if (isnan(foam) || isinf(foam)) foam = 0.0;
  if (any(isnan(u)) || any(isinf(u))) u = vec2(0.0);
  gl_FragColor = vec4(u, min(film, 20.0), foam);
}
