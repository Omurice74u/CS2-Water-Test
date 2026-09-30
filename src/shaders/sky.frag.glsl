uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uGround;
uniform float uCloudCover;
uniform float uSunDisc;       // 0 when baking the reflection probe: the glint term draws the sun
uniform float uSkyScale;      // radiance scale, from the clear-sky model (skylight.js)

varying vec3 vDir;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}

float fbm(vec2 p) {
  float a = 0.5;
  float sum = 0.0;
  for (int i = 0; i < 5; i++) {
    sum += a * noise(p);
    p = p * 2.03 + 17.1;
    a *= 0.5;
  }
  return sum;
}

void main() {
  vec3 d = normalize(vDir);
  vec3 L = normalize(uSunDir);
  vec3 col = mix(uHorizon, uZenith, pow(clamp(d.y, 0.0, 1.0), 0.6));

  // Flat cloud layer: something for the reflections to carry.
  if (d.y > 0.0) {
    vec2 cp = d.xz / (d.y + 0.15) * 1.1;
    float c = smoothstep(1.0 - uCloudCover, 1.0 - uCloudCover + 0.3, fbm(cp));
    float lit = 0.75 + 0.5 * pow(max(dot(d, L), 0.0), 4.0);
    vec3 cloud = mix(uHorizon * 0.9, vec3(1.0, 0.98, 0.95) * 1.6, 0.6) * lit;
    col = mix(col, cloud, c * smoothstep(0.0, 0.2, d.y));
  }

  col = mix(uGround, col, smoothstep(-0.03, 0.02, d.y));
  float s = max(dot(d, L), 0.0);
  col = (col + uSunColor * pow(s, 16.0) * 0.18) * uSkyScale;
  col += uSunColor * pow(s, 1200.0) * 40.0 * uSunDisc;
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
