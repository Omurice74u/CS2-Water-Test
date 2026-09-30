// One solver substep: iWave (Tessendorf 2004). The height field obeys the
// linearised deep-water equation
//   d2h/dt2 = -g * K(h - D)
// where K is the vertical-derivative operator (symbol |k|), so every
// wavelength travels at its own speed, sqrt(g / |k|): the dispersion that
// turns a disturbance into a train of crests with the long ones leading.
// K is a circular kernel (radius 7 texels) fitted to |k| at startup (sim.js).
// D is the pressure head the air and anything standing in the water impose
// (forcing.frag.glsl: the breeze, and a leg as a cylinder in the flow).
//
// State layout (handoff §3):
//   R  height, signed (sim units; the renderer scales by amplitude)
//   G  previous height
//   B  turbulence: kinetic energy per unit mass near the surface, q = u'^2 (m^2/s^2)
//   A  breaking: the wave energy breaking removed this step (m^2/s^2, per
//      unit mass). It entrains air: the foam's source (transport.frag.glsl).

precision highp float;
precision highp int;

#define R 7

uniform sampler2D uState;
uniform sampler2D uForcing;   // R: pressure head D (sim units), G: 1 = water, 0 = obstacle, B: wake turbulence target q
uniform ivec2 uSize;

uniform float uKernel[(2 * R + 1) * (2 * R + 1)];
uniform float uCoeff;         // g * dt^2 / dx
uniform float uDamp;          // alpha * dt
uniform float uHyper;         // k^4 damping of the vertical velocity, per step

uniform float uSlopeScale;    // sim height units per texel -> surface slope (m/m)
uniform float uBreakOnset;    // slope where breaking starts
uniform float uBreakFull;     // slope where it's complete (the Stokes limit)
uniform float uBreakDamp;     // share of the vertical motion lost per step when fully breaking
uniform float uAmpM;          // metres per sim height unit
uniform float uDt;            // s per step
uniform float uTexelM;        // metres per texel
uniform float uEddy;          // m: size of the energy-carrying eddies
uniform float uBreakToTurb;   // share of the wave energy breaking removes that becomes turbulence
uniform float uWakeRate;      // per step: how fast the wake brings q up to its target
uniform sampler2D uVolume;    // 1x1: R = sum of heights over the water, G = water texel count

// Long waves (Jeschke and Wojtan 2023's split): the surface low-passed at
// two widths (sim.js, quarter resolution), blended per texel by depth, is
// the bulk that moves as shallow water, dd eta / dt^2 = g div(h grad eta).
// The kernel already carries alpha texels' worth of that depth at long
// wavelengths; the correction adds the rest, h - alpha.
uniform sampler2D uBulkA;     // R: (eta - D) low-passed at the narrow width
uniform sampler2D uBulkB;     // R: at the wide width
uniform sampler2D uDepth;     // R: rest depth (m)
uniform float uAlpha;         // texels: the kernel's own long-wave depth
uniform vec2 uDepthBlend;     // depth (m) where the wide low-pass takes over: from, to
uniform float uLongWave;      // 0 off, 1 on
uniform float uLevelRelax;    // share of the mean level's drift removed per step

uniform int uBoundary;        // 0 = reflective, 1 = absorbing edge
uniform float uAbsorbWidth;   // texels
uniform float uAbsorbStrength;

ivec2 mirror(ivec2 p) {
  return ivec2(p.x < 0 ? -p.x - 1 : p.x >= uSize.x ? 2 * uSize.x - 1 - p.x : p.x,
               p.y < 0 ? -p.y - 1 : p.y >= uSize.y ? 2 * uSize.y - 1 - p.y : p.y);
}

bool isWater(ivec2 p) {
  return texelFetch(uForcing, p, 0).g > 0.5;
}

// Height at a neighbour, with the kernel's wall rules.
float height(ivec2 p, float own) {
  p = mirror(p);
  return isWater(p) ? texelFetch(uState, p, 0).r : own;
}

// Turbulence at a neighbour, with the kernel's wall rules.
float turb(ivec2 p, float own) {
  p = mirror(p);
  return isWater(p) ? texelFetch(uState, p, 0).b : own;
}

// The bulk surface at a texel (bilinear from the quarter-res low-passes),
// and the depth in texels past the kernel's own.
float bulkAt(ivec2 p) {
  vec2 uv = (vec2(p) + 0.5) / vec2(uSize);
  float d = texelFetch(uDepth, p, 0).r;
  float w = smoothstep(uDepthBlend.x, uDepthBlend.y, d);
  return mix(texture2D(uBulkA, uv).r, texture2D(uBulkB, uv).r, w);
}
float extraDepth(ivec2 p) {
  return max(texelFetch(uDepth, p, 0).r / uTexelM - uAlpha, 0.0);
}

// Vertical velocity (per step) at a neighbour, with the same wall rules as
// the kernel: pool edges mirror, obstacles read the centre texel's own.
float vel(ivec2 p, float own) {
  p = mirror(p);
  if (!isWater(p)) return own;
  vec4 t = texelFetch(uState, p, 0);
  return t.r - t.g;
}

void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec4 s = texelFetch(uState, c, 0);
  vec4 fc = texelFetch(uForcing, c, 0);

  if (fc.g < 0.5) {
    // Obstacle texels never feed the solver (taps on them read the centre
    // texel instead), so fill them with their water neighbours' mean.
    // Bilinear reads near a pillar (normals, caustics, displacement) then see
    // no step at the edge.
    float sum = 0.0;
    float count = 0.0;
    for (int i = 0; i < 4; i++) {
      ivec2 o = i == 0 ? ivec2(-1, 0) : i == 1 ? ivec2(1, 0) : i == 2 ? ivec2(0, -1) : ivec2(0, 1);
      ivec2 n = clamp(c + o, ivec2(0), uSize - 1);
      if (isWater(n)) {
        sum += texelFetch(uState, n, 0).r;
        count += 1.0;
      }
    }
    float fill = count > 0.0 ? sum / count : 0.0;
    gl_FragColor = vec4(fill, fill, 0.0, 0.0);
    return;
  }

  float h = s.r;
  float ownRel = h - fc.r;
  float ownVel = h - s.g;
  float conv = 0.0;
  for (int j = -R; j <= R; j++) {
    for (int i = -R; i <= R; i++) {
      float w = uKernel[(j + R) * (2 * R + 1) + (i + R)];
      if (w == 0.0) continue;
      // Pool edges mirror (a straight wall reflects exactly). A tap on an
      // obstacle reads this texel's own height: the zero-slope wall condition,
      // so the water rises and falls against a pillar and the wave reflects
      // without flipping.
      ivec2 p = mirror(c + ivec2(i, j));
      vec4 f = texelFetch(uForcing, p, 0);
      float v = f.g > 0.5 ? f.a : ownRel;     // A: height - D, packed by the forcing pass
      conv += w * v;
    }
  }

  // Waves only two or three texels long aren't resolved (the fitted kernel
  // is least accurate there, and they'd read as a grid-scale crosshatch).
  // Physically they're the capillaries that surface films on algae-laden
  // water damp within centimetres. A biharmonic (k^4) damping of the
  // vertical velocity; its stencil's response is 64 at the diagonal Nyquist,
  // 16 on the axis, 9 at 3 texels, 4 at 4 texels (12.5 cm) and 0.34 at 8
  // (25 cm), times uHyper per step: at 0.0015, 10% / 2.4% / 1.4% / 0.6% /
  // 0.05% per step.
  float bih = 20.0 * ownVel
    - 8.0 * (vel(c + ivec2(1, 0), ownVel) + vel(c + ivec2(-1, 0), ownVel) + vel(c + ivec2(0, 1), ownVel) + vel(c + ivec2(0, -1), ownVel))
    + 2.0 * (vel(c + ivec2(1, 1), ownVel) + vel(c + ivec2(-1, 1), ownVel) + vel(c + ivec2(1, -1), ownVel) + vel(c + ivec2(-1, -1), ownVel))
    + (vel(c + ivec2(2, 0), ownVel) + vel(c + ivec2(-2, 0), ownVel) + vel(c + ivec2(0, 2), ownVel) + vel(c + ivec2(0, -2), ownVel));

  // Leapfrog with damping on the vertical velocity (Tessendorf's form).
  // Shallow-water flux form on the bulk: faces to a wall or an obstacle
  // carry nothing (the water can't flow through them), so volume is kept.
  float longWave = 0.0;
  if (uLongWave > 0.5) {
    float bC = bulkAt(c);
    float hC = extraDepth(c);
    for (int i = 0; i < 4; i++) {
      ivec2 o = i == 0 ? ivec2(1, 0) : i == 1 ? ivec2(-1, 0) : i == 2 ? ivec2(0, 1) : ivec2(0, -1);
      ivec2 n = c + o;
      if (n.x < 0 || n.y < 0 || n.x >= uSize.x || n.y >= uSize.y || !isWater(n)) continue;
      longWave += 0.5 * (hC + extraDepth(n)) * (bulkAt(n) - bC);
    }
  }

  float hNew = (h * (2.0 - uDamp) - s.g - uCoeff * (conv - longWave)) / (1.0 + uDamp) - uHyper * bih;
  // Breaking. A linear solver lets a wave grow without limit; real ones
  // can't pass the Stokes limit (crest angle 120 degrees, slope ~0.45), and
  // short waves start breaking from ~0.3. Where the surface is that steep,
  // the energy goes into turbulence and foam instead of carrying on as a
  // wave: damp the vertical motion there, fully by the limit.
  float sx = 0.5 * (height(c + ivec2(1, 0), h) - height(c + ivec2(-1, 0), h));
  float sy = 0.5 * (height(c + ivec2(0, 1), h) - height(c + ivec2(0, -1), h));
  float steep = length(vec2(sx, sy)) * uSlopeScale;
  float breaking = smoothstep(uBreakOnset, uBreakFull, steep);
  float lost = uBreakDamp * breaking;
  float wBefore = (hNew - h) * uAmpM / uDt;   // vertical velocity, m/s
  hNew = h + (hNew - h) * (1.0 - lost);
  float gNew = h;

  // Turbulence. Sources: the wave energy breaking just removed (the
  // vertical motion's kinetic energy, 1/2 w^2 per unit mass, of which the
  // lost share goes into eddies), and the separated wake behind a leg,
  // which brings q up to its measured level (u' ~ 0.25 U) inside the strip.
  // Kolmogorov decay: dq/dt = -q^1.5 / l, so strong churn dies within a
  // fraction of a second and weak churn lingers. Eddy diffusion spreads it
  // at nu_t ~ 0.1 l sqrt(q).
  float q = s.b;
  float broken = 0.5 * wBefore * wBefore * (1.0 - (1.0 - lost) * (1.0 - lost));
  q += uBreakToTurb * broken;
  q += max(fc.b - q, 0.0) * uWakeRate;
  float qLap = turb(c + ivec2(1, 0), q) + turb(c + ivec2(-1, 0), q) + turb(c + ivec2(0, 1), q) + turb(c + ivec2(0, -1), q) - 4.0 * q;
  float nu = 0.1 * uEddy * sqrt(max(q, 0.0));
  q += min(nu * uDt / (uTexelM * uTexelM), 0.2) * qLap;
  q -= uDt * pow(max(q, 0.0), 1.5) / uEddy;
  q = clamp(q, 0.0, 1.0);

  if (uBoundary == 1) {
    // Absorbing edge: pull toward zero over the last few texels. Quadratic
    // ramp so the impedance change is gradual and the ramp itself reflects little.
    int d = min(min(c.x, c.y), min(uSize.x - 1 - c.x, uSize.y - 1 - c.y));
    float t = clamp(1.0 - float(d) / max(uAbsorbWidth, 1.0), 0.0, 1.0);
    float k = 1.0 - uAbsorbStrength * t * t;
    hNew *= k;
    gNew *= k;
  }

  // The buffer is persistent: one NaN and it never clears. Guard regardless.
  hNew = (isnan(hNew) || isinf(hNew)) ? 0.0 : clamp(hNew, -8.0, 8.0);
  gNew = (isnan(gNew) || isinf(gNew)) ? 0.0 : clamp(gNew, -8.0, 8.0);

  // Volume. The kernel moves no net water and neither do impulses or the
  // breeze, but breaking damps motion locally, which isn't exactly
  // conservative. A pool's volume is fixed, so ease the mean level back to
  // rest. Height and previous height together: no velocity is implied.
  vec4 vol = texelFetch(uVolume, ivec2(0), 0);
  float drift = vol.r / max(vol.g, 1.0) * uLevelRelax;
  hNew -= drift;
  gNew -= drift;

  q = (isnan(q) || isinf(q)) ? 0.0 : q;

  gl_FragColor = vec4(hNew, gNew, q, isnan(broken) ? 0.0 : broken);
}
