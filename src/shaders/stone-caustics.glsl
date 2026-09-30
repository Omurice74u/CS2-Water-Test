// Sunlight that reaches stone by way of the water surface, computed on the
// stone where it lands. It only ever changes direct sunlight, and it follows
// energy: water can move light around or take it away, never add it.
//
//   Below the waterline: three's in-air sun is switched off (rcAirSun) and
//   replaced by light that came through the surface. Fresnel transmission,
//   the beam spreading as it bends toward the vertical, the cosine against the
//   refracted direction, a shadow tested where the light actually entered,
//   and the turbid water: only the unscattered beam (falling off with the
//   full attenuation) carries the ripples' focusing; light that has scattered
//   forward (falling off with the slower diffuse attenuation) arrives smooth.
//   So the pattern fades out a short way below the surface, and the floor
//   below gets dim, even light, with the total never above the unfocused.
//
//   Above the waterline: sunlight reflected off the pool (Fresnel, 2-15%),
//   on stone that faces the water.
//
// Both patterns are projected, not painted (causticVolume.js): the surface's
// rays, refracted down or reflected up, rasterised into slices by depth or
// height with additive blending. That conserves energy (1 on average), gives
// zero contrast at the waterline, and comes from the same surface refraction
// uses (water_surface).

#include <water_noise>

uniform sampler2D rcWaterN;
uniform vec2 rcWindDir;
uniform float rcWindSpeed;
uniform float rcSimTime;
uniform float rcWindAng;
uniform float rcChurnGain;
uniform sampler2D rcShelter;
uniform highp sampler2DArray rcCausticSharp;   // causticVolume.js: sunlight through the surface, per depth slice
uniform highp sampler2DArray rcCausticBlur;    // the same, blurred by forward scattering
uniform float rcSliceDepth[8];
uniform highp sampler2DArray rcReflSlices;    // causticVolume.js: sunlight reflected by the surface, per height
uniform float rcReflHeight[5];
uniform sampler2D rcState;
uniform sampler2DShadow rcSunShadow;
uniform mat4 rcSunShadowMatrix;
uniform vec2 rcShadowTexel;
#include <sun_pcss>
uniform vec3 rcSunDir;
uniform vec3 rcSunIrradiance;   // sun colour x intensity, as three's light uses it
uniform vec2 rcPoolSize;
uniform vec2 rcTexel;
uniform float rcAmp;
uniform float rcDisplaceOn;     // 1 when the water mesh is displaced by the height field
uniform float rcMPT;
uniform float rcTime;
uniform int rcChopMode;
uniform float rcChop;
uniform float rcChopScale;
uniform float rcChopSpeed;
uniform float rcCs2Phase;
uniform vec3 rcAtten;           // beam attenuation (absorption + scattering) per metre
uniform vec3 rcKd;              // diffuse attenuation: scattered forward, still heading down
uniform sampler2D rcClutter;    // sim.js clutter: R suspended silt (g/m^3)
#include <water_optics>

// Beam and diffuse attenuation over P, with the silt stirred up there.
void rcLocalOptics(vec2 xz, out vec3 c, out vec3 kd) {
  vec3 rrs;
  woLocal(textureLod(rcClutter, xz / rcPoolSize + 0.5, 0.0).r, c, kd, rrs);
}
uniform float rcContrast;       // x physical focusing
uniform float rcReflStrength;   // x physical Fresnel reflectance
uniform int rcDebug;            // 0 lit, 1 caustics only, 2 wetness mask
uniform float rcLite;
uniform samplerCube rcEnv;      // the reflection probe (what the meniscus reflects)
uniform vec3 rcProbePos;
uniform vec3 rcBoxMin;
uniform vec3 rcBoxMax;
uniform float rcMeniscusH;      // m: how high the meniscus climbs the wall
uniform vec4 rcPosts[16];       // per post: (x, z, cos rot, sin rot), (hw, hd, top, present)
uniform float rcBasinTop;       // m: top of the basin walls above the rest level
uniform float rcContact;        // 0-1: strength of contact shading (1 = physical)           // 1 in the water's own scene passes: skip the reflected-light pattern
uniform float rcWetBand;        // m: how far the damp band reaches above the rest level
uniform float rcFilmBand;       // m: how far a surface film (splash, meniscus) reaches
uniform float rcBiofilm;        // 0-1: strength of algae/biofilm staining

varying vec3 rcWorld;

// For the caustics-only view: focus x sun visibility where water light reaches
// this point (1 = unfocused), -1 where it doesn't.
float rcDbgFocus = -1.0;

const float RC_ETA = 1.0 / 1.333;

bool rcInPool(vec2 xz) {
  vec2 uv = xz / rcPoolSize + 0.5;
  return uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0;
}

// Height of the water surface over xz, as the water mesh displaces it, so the
// waterline on stone moves with the waves. (A fixed y = 0 left a sliver of
// submerged pillar lit as dry stone whenever the water rose: a bright ring.)
// Obstacle texels hold their neighbours' mean, so this is right at a pillar.
float rcWaterLevel(vec2 xz) {
  if (!rcInPool(xz)) return 0.0;
  return wsH(textureLod(rcState, xz / rcPoolSize + 0.5, 0.0)) * rcAmp * rcDisplaceOn;
}

// three's sun shadow lookup on stone, replaced (caustics.js) by one with the
// sun's penumbra.
float rcSunShadowPcss(sampler2DShadow map, float bias, vec4 coord, vec3 N) {
  vec3 c = coord.xyz / coord.w;
  c.z += bias;
  return sunPcss(map, c, N, sunIGN(gl_FragCoord.xy) * 6.2831853);
}

// The projected sunlight at xz and a depth below the surface: linear between
// the two slices around it (flat unshadowed water: 1).
vec3 rcCausticAt(highp sampler2DArray t, vec2 xz, float depth) {
  vec2 uv = xz / rcPoolSize + 0.5;
  if (depth <= rcSliceDepth[0]) return texture(t, vec3(uv, 0.0)).rgb;
  for (int i = 0; i < 7; i++) {
    if (depth < rcSliceDepth[i + 1]) {
      float f = (depth - rcSliceDepth[i]) / (rcSliceDepth[i + 1] - rcSliceDepth[i]);
      return mix(texture(t, vec3(uv, float(i))).rgb, texture(t, vec3(uv, float(i + 1))).rgb, f);
    }
  }
  return texture(t, vec3(uv, 7.0)).rgb;
}

// The reflected light at height h above the rest level, for flat-water
// bounce point q (1 = as flat water reflects it, 0 = none: shadowed at the
// bounce point, blocked on the way up, or no water there). Below the first
// slice the pattern is the first slice's; above the last, the last's.
float rcReflAt(vec2 q, float h) {
  vec2 uv = q / rcPoolSize + 0.5;
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return 0.0;
  if (h <= rcReflHeight[0]) return texture(rcReflSlices, vec3(uv, 0.0)).g;
  for (int i = 0; i < 4; i++) {
    if (h < rcReflHeight[i + 1]) {
      float f = (h - rcReflHeight[i]) / (rcReflHeight[i + 1] - rcReflHeight[i]);
      return mix(texture(rcReflSlices, vec3(uv, float(i))).g, texture(rcReflSlices, vec3(uv, float(i + 1))).g, f);
    }
  }
  return texture(rcReflSlices, vec3(uv, 4.0)).g;
}

// Fresnel reflectance of flat water for light at the sun's incidence.
float rcSunFresnel(vec3 L) {
  return wsFresnel(L.y);
}

// Direct sun irradiance reaching P by way of the water (added to three's,
// which is switched off below the waterline).
vec3 rcWaterLight(vec3 P, vec3 N, float level) {
  vec3 L = normalize(rcSunDir);
  if (L.y < 0.05) return vec3(0.0);
  float R = rcSunFresnel(L);

  if (P.y < level) {
    vec3 Lw = -refract(-L, vec3(0.0, 1.0, 0.0), RC_ETA);   // towards the light, under water
    float ndl = dot(N, Lw);
    if (ndl <= 0.0) return vec3(0.0);
    float depth = level - P.y;
    float path = depth / Lw.y;
    // The projected light (causticVolume.js) already carries the ripples'
    // focusing and folds, dispersion, the shadows of everything above the
    // water, of submerged pillars and of the basin walls. The unscattered
    // beam carries its sharp pattern; forward-scattered light the pattern
    // blurred by its spread. Flux per horizontal area is conserved through
    // the surface, so the beam under water carries E * (1-R) * L.y / Lw.y
    // per unit of its cross-section.
    vec3 sharpF = rcCausticAt(rcCausticSharp, P.xz, depth);
    vec3 blurF = rcCausticAt(rcCausticBlur, P.xz, depth);
    vec3 cHere, kdHere;
    rcLocalOptics(P.xz, cHere, kdHere);
    vec3 direct = exp(-cHere * path);
    vec3 diffuse = max(exp(-kdHere * path), direct);
    vec3 carried = direct * sharpF + (diffuse - direct) * blurF;
    rcDbgFocus = carried.g / diffuse.g;
    return rcSunIrradiance * ((1.0 - R) * L.y / Lw.y * ndl) * carried;
  }

  // Above the water: the reflected beam travels up and away from the sun.
  // Its pattern (focusing, the sun's shadows on the water, posts in the way)
  // is in the reflected slices, looked up by this point's flat-water bounce
  // point.
  vec3 Rdir = vec3(-L.x, L.y, -L.z);
  float cosIn = dot(N, -Rdir);
  // Faint, and only seen second-hand in the water's reflection and
  // refraction passes: skipped there.
  if (cosIn <= 0.0 || rcReflStrength <= 0.0 || rcLite > 0.5) return vec3(0.0);
  float h = max(P.y, 0.0);
  float pattern = rcReflAt(P.xz + L.xz * (h / L.y), h);
  rcDbgFocus = pattern;
  return rcSunIrradiance * (R * rcReflStrength * cosIn * pattern);
}

// --- wet stone -----------------------------------------------------------
// How wet the stone is at P (0 dry, 1 saturated), and how much of a surface
// water film it carries (0-1). Below the waterline: both 1. Above it, the
// porous concrete wicks water up and splashes keep it damp: saturation
// fades out over rcWetBand above the rest level, the band's top edge wavy
// and uneven (capillary rise follows the pore structure, and drying is
// uneven); a film only in the lowest few cm.
float rcWetness(vec3 P, float level, out float film) {
  if (P.y <= level) { film = 1.0; return 1.0; }
  // Well above the band (its wander reaches 1.5x): dry, no noise needed.
  if (P.y > level + 1.6 * rcWetBand + rcFilmBand) { film = 0.0; return 0.0; }
  float y = P.y;   // above the rest level (0)
  // The edge wanders along the surface: coarse lobes and fine fingers.
  float wander = 0.35 * noise3(vec3(P.xz * 3.0, P.y * 2.0) + vec3(0.0, 3.1, 0.0))
               + 0.15 * noise3(vec3(P.xz * 14.0, P.y * 6.0) + vec3(7.3, 0.0, 1.9));
  float band = max(rcWetBand * (1.0 + wander), 0.01);
  float wet = 1.0 - smoothstep(0.55 * band, band, y);
  film = 1.0 - smoothstep(0.3 * rcFilmBand, rcFilmBand, y - level);
  return clamp(wet, 0.0, 1.0);
}

float rcLevel0(vec3 P) { return rcWaterLevel(P.xz); }

// Albedo of a porous surface wetted by water (Lekner and Dorf 1988): light
// crosses the water film (losing ~6.6% of diffuse light at its surface),
// and of what the stone scatters back up, ~60% is internally reflected at
// the film's surface and returns to the stone for another chance of being
// absorbed. Pale concrete (0.5) falls to ~0.27; darker channels fall
// proportionally more, which is why wet stone looks more saturated.
vec3 rcWetAlbedo(vec3 a) {
  const float T_IN = 0.934;
  const float R_INT = 0.6;
  return T_IN * (1.0 - R_INT) * a / (1.0 - R_INT * a);
}

// Algae and biofilm at the waterline: patchy green-brown staining that is
// strongest right at the contact (a darker line) and thins out up the band;
// below the water it carries on for a few cm. A multiplier on albedo.
vec3 rcBiofilmTint(vec3 P, float wet) {
  float d = P.y;   // height above the rest level
  if (wet <= 0.0 && abs(d) > 0.2) return vec3(1.0);   // nothing reaches here
  float nearLine = exp(-abs(d) / 0.04);
  float patchy = smoothstep(-0.2, 0.5, noise3(vec3(P.xz * 6.0, P.y * 10.0) + 13.7));
  float amount = rcBiofilm * (0.75 * nearLine + 0.35 * wet * patchy);
  vec3 algae = vec3(0.42, 0.44, 0.30);   // olive-brown relative to the concrete
  return mix(vec3(1.0), algae, clamp(amount, 0.0, 0.85));
}

// --- meniscus ------------------------------------------------------------
// Water climbs a wettable wall over the capillary length (~2.7 mm); on
// concrete (contact angle ~30 degrees) it rises ~3 mm. That strip of water
// curves from level to nearly vertical, so it faces up-and-out and reflects
// a wide band of sky toward the viewer at high Fresnel: the thin bright line
// where water meets stone. Drawn on the wall's own pixels just above the
// water level: the strip's mean normal (halfway between the wall's normal
// and up), the probe blurred over the spread of normals, Fresnel for that
// normal, over the wet stone it covers. Where the strip is thinner than a
// pixel it's blended by its coverage, so it stays a line of the right
// average brightness instead of flickering.
vec3 rcBoxProject(vec3 pos, vec3 dir) {
  vec3 t = max((rcBoxMax - pos) / dir, (rcBoxMin - pos) / dir);
  float d = min(min(t.x, t.y), t.z);
  return pos + dir * d - rcProbePos;
}

vec3 rcMeniscus(vec3 P, vec3 N, float level, vec3 col) {
  if (abs(N.y) > 0.5 || rcMeniscusH <= 0.0) return col;   // walls only
  float h = P.y - level;
  float fw = max(fwidth(P.y), 1e-5);
  // The part of the strip [0, H] this pixel covers.
  float z0 = max(h - 0.5 * fw, 0.0);
  float z1 = min(h + 0.5 * fw, rcMeniscusH);
  if (z1 <= z0) return col;
  float cover = (z1 - z0) / fw;
  // Capillary profile against a vertical wall: at height z the surface is
  // tilted by alpha = 2 asin(z / 2 l_c) (l_c = 2.7 mm), from flat at the
  // foot to steep at the contact line. Four normals across this pixel's
  // part of the fan, each reflecting the probe with its own Fresnel.
  const float LC = 0.0027;
  vec3 wallN = normalize(vec3(N.x, 0.0, N.z));
  vec3 V = normalize(P - cameraPosition);
  vec3 sum = vec3(0.0);
  for (int k = 0; k < 4; k++) {
    float z = mix(z0, z1, (float(k) + 0.5) / 4.0);
    float alpha = 2.0 * asin(clamp(z / (2.0 * LC), 0.0, 1.0));
    vec3 nM = vec3(0.0, cos(alpha), 0.0) + wallN * sin(alpha);
    vec3 R = reflect(V, nM);
    R = normalize(vec3(R.x, max(R.y, 0.02), R.z));
    float F = wsFresnel(dot(-V, nM));
    sum += col * (1.0 - F) + textureLod(rcEnv, rcBoxProject(P, R), 2.0).rgb * F;
  }
  return mix(col, sum * 0.25, cover);
}

// --- contact shading ------------------------------------------------------
// A post standing on a floor blocks part of the floor's sky. For a point at
// distance r from a post that rises H above it and spans azimuth dphi, the
// cosine-weighted share of the hemisphere it blocks is
//   dphi / 2 pi x H^2 / (H^2 + r^2)
// (the post blocks elevations up to atan(H / r) over dphi; the cosine-weighted
// light from elevations 0..e is sin^2 e of the total). The same for the
// basin walls (an infinite wall spans dphi = pi). Applied to indirect light
// on upward-facing surfaces.
float rcContactShade(vec3 P, vec3 N) {
  if (N.y < 0.5 || rcContact <= 0.0) return 1.0;
  float vis = 1.0;
  for (int i = 0; i < 8; i++) {
    vec4 a = rcPosts[2 * i];
    vec4 b = rcPosts[2 * i + 1];
    if (b.w < 0.5) continue;
    // Distance to the post's footprint (a rotated rectangle).
    vec2 rel = P.xz - a.xy;
    vec2 loc = vec2(rel.x * a.z + rel.y * a.w, -rel.x * a.w + rel.y * a.z);
    vec2 q = abs(loc) - b.xy;
    float d = length(max(q, 0.0));
    if (d > 3.0) continue;
    float halfSpan = 0.5 * (b.x + b.y);
    float dphi = 2.0 * atan(halfSpan / max(d, 1e-3));
    float H = b.z - P.y;
    // A post doesn't shade its own top, or anything level with or above it.
    if (d < 1e-3 || H < 1e-3) continue;
    vis *= 1.0 - dphi / 6.2831853 * H * H / (H * H + d * d + 1e-6);
  }
  // Basin walls: four infinite walls at the pool's edges.
  vec2 half_ = 0.5 * rcPoolSize;
  float Hw = max(rcBasinTop - P.y, 0.0);
  if (P.y < rcBasinTop - 0.01) {
    for (int k = 0; k < 4; k++) {
      float d = k == 0 ? half_.x - P.x : k == 1 ? P.x + half_.x : k == 2 ? half_.y - P.z : P.z + half_.y;
      if (d < 0.0 || d > 3.0) continue;
      vis *= 1.0 - 0.5 * Hw * Hw / (Hw * Hw + d * d + 1e-6);
    }
  }
  return mix(1.0, vis, rcContact * N.y);
}

// Sky and bounce light under water: Fresnel loses ~7% of diffuse light at the
// surface, and it falls off with the diffuse attenuation along a path ~1.25x
// the depth (the average slant of diffuse light).
vec3 rcIndirectUnderwater(vec3 P, float level) {
  if (P.y >= level) return vec3(1.0);
  vec3 cHere, kdHere;
  rcLocalOptics(P.xz, cHere, kdHere);
  return 0.934 * exp(-kdHere * ((level - P.y) * 1.25));
}
