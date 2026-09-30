// Sun shadows with the sun's own penumbra (PCSS: Fernando, "Percentage-Closer
// Soft Shadows", 2005). The sun is a disc 0.53 degrees across, so an edge d
// metres from its occluder is spread over d x tan(0.53 deg) = 0.93 cm per
// metre: sharp where a post meets the floor, a few cm wide at the far end of
// its shadow. Search the raw caster depth near the receiver for occluders,
// average their distance, then filter the comparison map over that width.
// The raw copy exists because three's shadow map can only be read through a
// comparison sampler (Unity/Godot can read the shadow map itself).
//
// Receiver-plane depth: each tap compares against the receiver's plane at the
// tap, not its centre depth, so a wide kernel on a slope doesn't shadow the
// slope itself.

uniform highp sampler2D uSunDepth;   // raw light-space depth of the shadow casters
uniform vec3 uSunRight;              // shadow camera axes, world space
uniform vec3 uSunUp;
uniform vec3 uSunFwd;                // from the sun into the scene
uniform vec3 uSunExtent;             // metres per unit of shadow u, v, depth
uniform float uSunPcssOff;           // profiling: 1 = a fixed 3x3 kernel (the old lookup)

const float SUN_TAN = 0.00925;       // tan(0.53 deg)
const float SUN_SEARCH = 0.04;       // m: half-width searched, the half-penumbra of an occluder ~8.6 m away

vec2 sunVogel(int i, int n, float phi) {
  float r = sqrt((float(i) + 0.5) / float(n));
  float t = float(i) * 2.39996323 + phi;
  return vec2(cos(t), sin(t)) * r;
}

float sunIGN(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

// c: the receiver's shadow coordinates (uv, depth), bias applied.
// N: its world normal. phi: rotation of the tap pattern (0 = fixed).
// nSearch / nFilter: tap counts (at most 8 / 12); sunPcss uses the full set,
// the water surface a light one (its shadow edge is softened anyway).
float sunPcssN(sampler2DShadow cmp, vec3 c, vec3 N, float phi, int nSearch, int nFilter) {
  if (c.x < 0.0 || c.x > 1.0 || c.y < 0.0 || c.y > 1.0 || c.z > 1.0) return 1.0;
  if (uSunPcssOff > 0.5) {
    vec2 tx = 1.5 / vec2(textureSize(uSunDepth, 0));
    float f = 0.0;
    for (int i = -1; i <= 1; i++)
      for (int j = -1; j <= 1; j++) f += texture(cmp, vec3(c.xy + vec2(i, j) * tx, c.z));
    return f / 9.0;
  }
  // Depth change per unit of shadow uv across the receiver's plane.
  float nf = min(dot(N, uSunFwd), -0.2);
  vec2 grad = -vec2(dot(N, uSunRight), dot(N, uSunUp)) / nf * uSunExtent.xy / uSunExtent.z;

  // 1. Occluders: anything more than 2 cm nearer the sun than the receiver's plane.
  vec2 rs = vec2(SUN_SEARCH) / uSunExtent.xy;
  float eps = 0.02 / uSunExtent.z;
  float sum = 0.0;
  float n = 0.0;
  for (int i = 0; i < 8; i++) {
    if (i >= nSearch) break;
    vec2 o = sunVogel(i, nSearch, phi) * rs;
    float zb = texture(uSunDepth, c.xy + o).r;
    if (zb < c.z + dot(grad, o) - eps) { sum += zb; n += 1.0; }
  }
  if (n == 0.0) return 1.0;
  float d = max(c.z - sum / n, 0.0) * uSunExtent.z;   // m from occluder to receiver

  // 2. Filter over the half-penumbra (at least half a texel: hardware PCF
  // already softens by one).
  vec2 r = max(vec2(0.5 * d * SUN_TAN), 1.0 * uSunExtent.xy / vec2(textureSize(uSunDepth, 0))) / uSunExtent.xy;
  float s = 0.0;
  for (int i = 0; i < 12; i++) {
    if (i >= nFilter) break;
    vec2 o = sunVogel(i, nFilter, phi) * r;
    s += texture(cmp, vec3(c.xy + o, c.z + dot(grad, o)));
  }
  return s / float(nFilter);
}
float sunPcss(sampler2DShadow cmp, vec3 c, vec3 N, float phi) {
  return sunPcssN(cmp, c, N, phi, 8, 12);
}
