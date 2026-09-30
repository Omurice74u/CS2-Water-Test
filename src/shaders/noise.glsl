// Procedural noise shared by the solver's forcing pass and the water shader
// (registered as ShaderChunk "water_noise"). Nothing here tiles.

float hash3(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.x + p.y) * p.z);
}

// Value noise in [-1, 1], quintic-smoothed. Its gradient's rms magnitude is
// 1.083 per cell (measured), which is how the capillary slopes are scaled.
float noise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float n000 = hash3(i), n100 = hash3(i + vec3(1, 0, 0)), n010 = hash3(i + vec3(0, 1, 0)), n110 = hash3(i + vec3(1, 1, 0));
  float n001 = hash3(i + vec3(0, 0, 1)), n101 = hash3(i + vec3(1, 0, 1)), n011 = hash3(i + vec3(0, 1, 1)), n111 = hash3(i + vec3(1, 1, 1));
  return mix(mix(mix(n000, n100, u.x), mix(n010, n110, u.x), u.y),
             mix(mix(n001, n101, u.x), mix(n011, n111, u.x), u.y), u.z) * 2.0 - 1.0;
}

// Light air is gusty: patches ~2 m across carried at the wind speed, 0 in the
// lulls and 1 in the gusts. Drives both the breeze's pressure (forcing) and
// the capillary roughness (water), so the ripples and the glitter move
// together as cat's paws.
float wsGust(vec2 x, vec2 windDir, float windSpeed, float t) {
  vec2 q = (x - windDir * windSpeed * t) / 2.0;
  return smoothstep(-0.25, 0.45, noise3(vec3(q, t * 0.08 + 5.3)));
}

