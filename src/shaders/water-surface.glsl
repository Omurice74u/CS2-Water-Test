// The water surface's shape at the scale that bends light: the simulated
// ripples plus the first two chop octaves, pre-filtered. Refraction, the
// caustics and the underwater shadow wobble all read this one function, so
// they can't disagree about where the surface tilts. (The finest chop octave
// only feeds the shading normal: glint and reflection.)
//
// Everything is passed in, so the water shader and the stone materials can
// both include it with their own uniforms. Registered as ShaderChunk
// "water_surface". Includers declare uRideGain, uModGain (x physical),
// uPatchiness and uShelterAmount (0-1), and uSimAlpha (0-1).

// Where each chop octave scrolls (CS2 mode), in radians in the xz plane:
// downwind, fanned +/-35 degrees off the wind, as wind ripples are. (CS2's own
// 3.5 / (i + 1) rotation sends the second octave nearly upwind.)
// The simulated height at a state texel, blended between the last two
// solver steps (G holds the previous height) by how far the display frame
// is between them: the sim runs at a fixed rate, the display at its own.
float wsH(vec4 t) {
  return mix(t.g, t.r, uSimAlpha);
}

float wsOctaveAngle(int i, float windAng) {
  return windAng + (i == 0 ? 0.0 : i == 1 ? 0.6 : -0.6);
}

// Strength of wind-driven roughness under the gust field: 0.35 in the lulls,
// 1.92 in the gusts. wsGust averages 0.4135 (measured), so this averages 1:
// the gusts move the roughness around without changing its mean.
// uPatchiness blends toward uniform (0) without changing the mean either.
float wsGustFactor(float gust) {
  return mix(1.0, mix(0.35, 1.922, gust), uPatchiness);
}

// The chop rides the simulated waves (the sim's own slope and curvature):
//   ride: surface particles move sideways with a passing wave, by -grad(eta)
//     / k for a wave of wavenumber k (Tessendorf's choppy displacement), so
//     the ripples on it are squeezed on the crests and stretched in the
//     troughs instead of sliding under it;
//   modulation: those squeezed ripples are also steeper. Short-wave energy
//     varies by ~4.5 k eta over a long wave (the hydrodynamic modulation
//     measured by Keller and Wright), amplitude by ~2.25 k eta, highest on
//     the crests. Locally k eta = -lap(eta) / k.
// k is taken at 25 cm, typical of the simulated waves.
const float WS_K0 = 25.1;
vec2 wsRide(vec2 minusGradEta) {
  return minusGradEta * (uRideGain / WS_K0);
}
float wsModulation(float lapEta) {
  return clamp(1.0 - uModGain * 2.25 * lapEta / WS_K0, 0.3, 3.0);
}

// The chop's local strength, a multiplier on the strength setting:
//   wind: the ripples follow the breeze's gusts (wsGustFactor, mean 1);
//   churn: turbulence roughens the surface. Eddies of size l with energy q
//     tilt it by ~q / (g l); churnGain converts that to units of the chop's
//     own rms slope (set in main.js from the eddy size and chop strength).
// `shelter` (0-1) is how much of the breeze reaches this point (shelter.js);
// the churn doesn't care where the wind is.
float wsChopFactor(float gust, float q, float churnGain, float shelter) {
  return min(wsGustFactor(gust) * shelter + max(q, 0.0) * churnGain, 4.0);
}

// Shelter at xz, blended toward none by uShelterAmount (0-1).
float wsShelter(sampler2D shelterTex, vec2 xz, vec2 poolSize) {
  return mix(1.0, textureLod(shelterTex, xz / poolSize + 0.5, 0.0).r, uShelterAmount);
}

// The simulated surface's curvature, lap(eta), in 1/m.
float wsSimLap(sampler2D state, vec2 xz, vec2 poolSize, vec2 texel, float amp, float mpt) {
  vec2 uv = xz / poolSize + 0.5;
  float hC = wsH(textureLod(state, uv, 0.0));
  float hL = wsH(textureLod(state, uv - vec2(texel.x, 0.0), 0.0));
  float hR = wsH(textureLod(state, uv + vec2(texel.x, 0.0), 0.0));
  float hD = wsH(textureLod(state, uv - vec2(0.0, texel.y), 0.0));
  float hU = wsH(textureLod(state, uv + vec2(0.0, texel.y), 0.0));
  return (hL + hR + hD + hU - 4.0 * hC) * amp / (mpt * mpt);
}

// Chop's contribution to the normal's xz (that is, minus the height gradient).
// `lod` is the mip for the first octave; finer octaves step down with scale.
// `strength` includes the local factor (wsChopFactor).
vec2 wsChopXZ(sampler2D waterN, vec2 xz, float time, int mode, float scale,
              float speed, float strength, float cs2Phase, float lod, float windAng) {
  if (mode == 0) return vec2(0.0);
  vec2 p = xz * scale;
  vec2 n = vec2(0.0);
  float sc = 1.0;
  float ang = mode == 1 ? 0.9 : 0.0;
  for (int i = 0; i < 2; i++) {
    vec2 uv;
    float uvScale;
    if (mode == 1) {
      uv = p * sc + vec2(cos(ang), sin(ang)) * time * (speed * sc);
      uvScale = sc;
      sc *= 2.17;
      ang += 2.4;
    } else {
      float a = wsOctaveAngle(i, windAng);
      uv = vec2(cos(a), sin(a)) * (time * speed) * 0.5 * inversesqrt(sc) + p / sc;
      uvScale = 1.0 / sc;
      sc *= cs2Phase;
    }
    n += (textureLod(waterN, uv, lod + log2(uvScale)).xy * 2.0 - 1.0) / float(i + 1);
  }
  return normalize(vec3(n * strength, 1.0)).xy * 0.5;
}

// Exact unpolarised Fresnel reflectance of the air-water interface, for light
// meeting it at cosine `c` from the air side: 2.0% head-on, 35% at 80°,
// 58% at 85°. (Schlick runs 5-6 points high near grazing.)
float wsFresnel(float c) {
  const float eta = 1.333;
  c = clamp(c, 0.0, 1.0);
  float g = sqrt(eta * eta - 1.0 + c * c);
  float a = (g - c) / (g + c);
  float b = (c * (g + c) - 1.0) / (c * (g - c) + 1.0);
  return 0.5 * a * a * (1.0 + b * b);
}

// The simulated ripples' contribution to the normal's xz.
vec2 wsSimXZ(sampler2D state, vec2 xz, vec2 poolSize, vec2 texel, float amp, float mpt) {
  vec2 uv = xz / poolSize + 0.5;
  float hL = wsH(textureLod(state, uv - vec2(texel.x, 0.0), 0.0));
  float hR = wsH(textureLod(state, uv + vec2(texel.x, 0.0), 0.0));
  float hD = wsH(textureLod(state, uv - vec2(0.0, texel.y), 0.0));
  float hU = wsH(textureLod(state, uv + vec2(0.0, texel.y), 0.0));
  vec2 g = vec2(hL - hR, hD - hU) * amp / (2.0 * mpt);
  return normalize(vec3(g.x, 1.0, g.y)).xz;
}
