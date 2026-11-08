// Water surface: simulated gradient normals + ambient chop, then refraction
// with depth absorption, Fresnel reflection (planar, traced, over a
// box-projected probe), and a sun glint pushed past 1.0 for the bloom pass.

precision highp float;
precision highp int;

uniform sampler2D uState;
uniform float uSimAlpha;       // between the last two sim steps (wsH)
uniform sampler2D uWaterN;     // tangent-space normal (RGB) + height (A), tiling

uniform sampler2D uMirror;     // scene above the water from the mirrored camera
uniform sampler2D uMirrorDepth;
uniform mat4 uMirrorViewProj;
uniform sampler2D uUnder;      // same view, clipped to below the water (for refraction)
uniform sampler2D uUnderDepth;
uniform vec2 uResolution;      // of the scene pass, which has a guard band
uniform vec2 uMirrorRes;       // of the mirror pass (half resolution)
uniform float uNear;
uniform float uFar;
uniform mat4 uSceneProj;       // the scene pass's (wider) projection; same view as the camera
uniform vec3 uCamDir;

uniform samplerCube uEnv;
uniform vec3 uProbePos;
uniform vec3 uBoxMin;
uniform vec3 uBoxMax;

uniform sampler2DShadow uSunShadow;
uniform mat4 uSunShadowMatrix;
uniform vec2 uShadowTexel;
uniform float uShadowBias;
#include <sun_pcss>

uniform vec2 uPoolSize;        // metres
uniform sampler2D uDebrisMask;  // debris.js: R 1 where a leaf or fleck covers the water, G slow wake-eddy speed x 10 (pool uv)
uniform vec2 uTexel;           // 1 / sim size
uniform float uMPT;            // metres per texel
uniform float uAmp;
uniform float uTime;
uniform int uForm;             // 0 = velocity, 1 = leapfrog (for the buffer view)

uniform int uView;             // 0 lit, 1 normals, 2 height, 3 buffer, 4 sim normal only, 5 chop only
uniform int uChopMode;         // 0 off, 1 demo, 2 CS2
uniform float uChop;
uniform float uChopScale;
uniform float uChopSpeed;
uniform float uCs2Phase;
uniform float uCs2Displace;

uniform vec3 uAtten;           // attenuation (absorption + scattering) per metre, per channel
uniform vec3 uRrs;             // the water's own remote-sensing reflectance just below the surface (1/sr)
uniform vec3 uKd;              // diffuse attenuation of downwelling light (1/m)
// (uAtten, uRrs, uKd are the base water's; per pixel they're recomputed with
// the local silt, water-optics.glsl.)
uniform sampler2D uClutter;    // sim.js clutter: R suspended silt (g/m^3)
#include <water_optics>
uniform float uRefract;        // multiplier on the physical (Snell) shift
uniform float uChroma;         // RGB split along the refraction offset
uniform int uReflMode;         // 0 probe only, 1 planar over probe
uniform int uCostOff;          // profiling bitmask: 1 gust+shelter, 2 shading chop, 4 light-bending chop, 8 water shadow, 16 probe, 32 glint roughness
uniform int uTraceMode;        // debug/profiling: 0 both traces, 1 refraction untraced, 2 reflection untraced, 3 neither

uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyIrr;         // sky irradiance on a level surface
uniform float uSpecPower;      // Blinn power of the sun's disc (with a floor against aliasing)
uniform float uCapillary;      // rms slope of the capillary ripples below the grid (gust-average)
uniform vec2 uWindDir;         // the breeze's direction and speed, and the sim's clock,
uniform float uWindSpeed;      // so the capillaries follow the same gusts as the
uniform float uSimTime;        // simulated ripples
uniform float uWindAng;        // radians: the breeze's direction in the xz plane
uniform float uChurnGain;      // turbulence q -> chop strength (see wsChopFactor)
uniform float uRideGain;       // x physical: chop displaced by the sim's waves (wsRide)
uniform float uModGain;        // x physical: chop steepened on the sim's crests (wsModulation)
uniform float uPatchiness;     // 0-1: how much the roughness follows the gusts (wsGustFactor)
uniform sampler2D uShelter;    // how much of the breeze reaches the water (shelter.js)
uniform sampler2D uTransport;  // sim.js transport: RG surface velocity (m/s), B film, A foam
uniform float uWindDrift;      // share of the wind speed the surface moves at
uniform vec3 uFilmAlbedo;      // the algae film's diffuse reflectance (linear)
uniform float uFilmDamp;       // share of the chop a full film calms
uniform float uFoamTest;       // debug: 1 = full foam cover everywhere (lighting check)
#include <water_film>
uniform float uShelterAmount;  // 0-1

varying vec3 vWorld;
varying vec2 vSimUv;

#include <water_surface>
#include <water_noise>

// Demo variant, as the reference demo's code actually does it: three octaves
// of one map, non-integer scale step, only the scroll direction rotates.
vec2 chopDemo(vec2 p) {
  vec2 n = vec2(0.0);
  float sc = 1.0;
  float ang = 0.9;
  for (int i = 0; i < 3; i++) {
    vec2 dir = vec2(cos(ang), sin(ang));
    vec3 t = texture(uWaterN, p * sc + dir * uTime * (uChopSpeed * sc)).xyz * 2.0 - 1.0;
    n += t.xy / float(i + 1);
    sc *= 2.17;
    ang += 2.4;
  }
  return n;
}

// CS2 variant, following the decompiled loop in the teardown (§06):
//   - UV is divided by the tile scale, and the scale shrinks by g_flWavesPhaseOffset
//     (0.4) per octave, so each octave is 2.5x finer
//   - the angle accumulates: += 3.5/(i+1)
//   - scroll is scaled by 1/sqrt(scale), so finer octaves drift slower in world space
//   - tap 2 is parallax-offset by tap 1's height along the view direction
// Per-octave weights (g_flLow/Med/HighFreqWeight) aren't published; 1/(i+1) stands in.
vec2 chopCS2(vec2 p, vec3 V) {
  vec2 n = vec2(0.0);
  float texScale = 1.0;
  vec2 parallax = -V.xz / max(-V.y, 0.1);
  for (int i = 0; i < 3; i++) {
    float ang = wsOctaveAngle(i, uWindAng);
    vec2 anim = vec2(cos(ang), sin(ang)) * (uTime * uChopSpeed) * 0.5 * inversesqrt(texScale);
    float h1 = texture(uWaterN, anim + p / texScale).a - 0.5;
    vec2 uv2 = anim + (p + parallax * h1 * uCs2Displace) / texScale;
    vec3 t2 = texture(uWaterN, uv2).xyz * 2.0 - 1.0;
    n += t2.xy / float(i + 1);
    texScale *= uCs2Phase;
  }
  return n;
}


// Mean |slope|^2 of uWaterN lost to box-filtered mips: level 0 minus level k,
// k = 0..9 (512 down to 1 texel). Measured from the texture.
float nMapLost(float lod) {
  const float L0 = 0.0, L1 = 7.547e-4, L2 = 2.075e-3, L3 = 3.836e-3, L4 = 5.534e-3;
  const float L5 = 6.863e-3, L6 = 7.694e-3, L7 = 7.955e-3, L8 = 8.022e-3, L9 = 8.051e-3;
  float k = clamp(lod, 0.0, 9.0);
  float f = fract(k);
  int i = int(floor(k));
  float a = i == 0 ? L0 : i == 1 ? L1 : i == 2 ? L2 : i == 3 ? L3 : i == 4 ? L4 : i == 5 ? L5 : i == 6 ? L6 : i == 7 ? L7 : i == 8 ? L8 : L9;
  float b = i == 0 ? L1 : i == 1 ? L2 : i == 2 ? L3 : i == 3 ? L4 : i == 4 ? L5 : i == 5 ? L6 : i == 6 ? L7 : i == 7 ? L8 : L9;
  return mix(a, b, f);
}

// Slope variance of the ambient chop this pixel can't resolve. The chop's
// slope is ~0.5 x strength x sum of octave taps / (i + 1) (chopDemo/chopCS2
// and the normalisation after them), octaves roughly independent. Each
// octave's mip follows the hardware's rule with 8x anisotropic filtering.
float chopLostVariance(vec2 p, float factor) {
  vec2 dx = dFdx(p) * 512.0;
  vec2 dy = dFdy(p) * 512.0;
  float fMax = max(length(dx), length(dy));
  float fMin = max(min(length(dx), length(dy)), 1e-6);
  float aniso = min(8.0, fMax / fMin);
  float scale = 1.0;
  float sum = 0.0;
  for (int i = 0; i < 3; i++) {
    float w = 1.0 / float(i + 1);
    sum += w * w * nMapLost(log2(max(fMax * scale / aniso, 1e-4)));
    scale *= uChopMode == 1 ? 2.17 : 1.0 / uCs2Phase;
  }
  float amp = 0.5 * uChop * factor;
  return amp * amp * sum;
}

// Capillary ripples: the 1-6 cm gravity-capillary waves below the solver's
// grid. Two octaves of value noise (4 and 1.7 cm cells), each drifting
// downwind at its phase speed (sqrt(g/k + sigma k / rho): 0.36 and 0.26 m/s)
// and re-forming over a few tenths of a second, as capillaries do. Their rms
// slope is uCapillary, split evenly, scaled by the gust (0.35 in the lulls,
// more in the gusts, averaging to uCapillary): calm patches are glassy.
// Returns the slope (d eta / dx, d eta / dz) this pixel can show, and in
// `lost` the slope variance it can't, which the glint lobe takes as
// roughness: an octave fades out as its cells shrink below ~2 pixels.
vec2 capillarySlope(vec2 xz, out float lost) {
  float gust = wsGust(xz, uWindDir, uWindSpeed, uSimTime);
  float sigma = uCapillary * wsGustFactor(gust) * wsShelter(uShelter, xz, uPoolSize);
  vec2 dx = dFdx(xz);
  vec2 dy = dFdy(xz);
  float fp = max(length(dx), length(dy));
  vec2 slope = vec2(0.0);
  lost = 0.0;
  float cell = 0.04;
  float speed = 0.36;
  for (int o = 0; o < 2; o++) {
    float so = sigma * 0.70710678;
    float w = 1.0 - smoothstep(0.5 * cell, 2.0 * cell, fp);
    lost += so * so * (1.0 - w * w);
    if (w > 0.0) {
      vec2 q = (xz - uWindDir * speed * uSimTime) / cell;
      float z = uSimTime * 3.0 + float(o) * 11.0;
      const float e = 0.25;
      vec2 g = vec2(noise3(vec3(q + vec2(e, 0.0), z)) - noise3(vec3(q - vec2(e, 0.0), z)),
                    noise3(vec3(q + vec2(0.0, e), z)) - noise3(vec3(q - vec2(0.0, e), z))) / (2.0 * e);
      slope += g * (so / 1.083) * w;
    }
    cell *= 0.425;
    speed = 0.26;
  }
  return slope;
}

float linDepth(float d) {
  float z = d * 2.0 - 1.0;
  return (2.0 * uNear * uFar) / (uFar + uNear - z * (uFar - uNear));
}

float sunVisibilityN(vec3 wp, int nSearch, int nFilter, float phiOffset) {
  vec4 sc = uSunShadowMatrix * vec4(wp, 1.0);
  vec3 c = sc.xyz / sc.w;
  if (c.x < 0.0 || c.x > 1.0 || c.y < 0.0 || c.y > 1.0 || c.z > 1.0) return 1.0;
  c.z += uShadowBias;
  // The sun's penumbra, widening with distance from the occluder (sun-pcss.glsl).
  return sunPcssN(uSunShadow, c, vec3(0.0, 1.0, 0.0), (sunIGN(gl_FragCoord.xy) + phiOffset) * 6.2831853, nSearch, nFilter);
}
// At the surface (the glint, film, foam): light tap counts.
float sunVisibility(vec3 wp) { return sunVisibilityN(wp, 4, 6, 0.0); }

// Parallax-corrected probe lookup against the courtyard's bounds, so wall
// reflections line up with the walls instead of sliding with the camera.
vec3 boxProject(vec3 pos, vec3 dir) {
  vec3 t = max((uBoxMax - pos) / dir, (uBoxMin - pos) / dir);
  float d = min(min(t.x, t.y), t.z);
  return pos + dir * d - uProbePos;
}

void main() {
  // No discard over obstacles: the pillars occlude the plane anyway, and the
  // mask's 6.25 cm blocks poke past their silhouettes.
  vec4 s = texture(uState, vSimUv);
  s.r = wsH(s);

  // World-space gradient normal: the texel step is a known distance, so the
  // normal stays correctly scaled at grazing angles (handoff §7). No mask
  // lookups: the solver's obstacle fill keeps pillar edges smooth, and
  // mirroring at the mask's 6.25 cm stair-steps left jagged normals.
  float hL = wsH(texture(uState, vSimUv - vec2(uTexel.x, 0.0)));
  float hR = wsH(texture(uState, vSimUv + vec2(uTexel.x, 0.0)));
  float hD = wsH(texture(uState, vSimUv - vec2(0.0, uTexel.y)));
  float hU = wsH(texture(uState, vSimUv + vec2(0.0, uTexel.y)));
  vec2 g = vec2(hL - hR, hD - hU) * uAmp / (2.0 * uMPT);
  vec3 rip = normalize(vec3(g.x, 1.0, g.y));

  vec3 V = normalize(vWorld - cameraPosition);

  // Chop is blended in slope space, as the demo does, so it adds detail
  // without diluting the simulated slopes.
  // Its strength follows the breeze's gusts and the simulated churn.
  // And it rides the simulated waves: displaced by them, steeper on their
  // crests. g is -grad(eta); the curvature comes from the same taps.
  float lapEta = (hL + hR + hD + hU - 4.0 * s.r) * uAmp / (uMPT * uMPT);
  bool offGust = (uCostOff & 1) != 0;
  float shelterHere = offGust ? 1.0 : wsShelter(uShelter, vWorld.xz, uPoolSize);
  float gustHere = offGust ? 0.4135 : wsGust(vWorld.xz, uWindDir, uWindSpeed, uSimTime);
  // Floating film (transport B): films damp short waves (the Marangoni
  // effect), so covered water is calm and open water rippled.
  vec4 tr = texture(uTransport, vSimUv);
  if (uFoamTest > 0.5) tr.a = 1.0;
  // The water's optics here, with whatever silt is stirred up.
  vec4 clutterAll = texture(uClutter, vSimUv);
  vec2 clutterHere = clutterAll.rg;
  float siltHere = clutterHere.r;
  vec3 cL, kdL, rrsL;
  woLocal(siltHere, cL, kdL, rrsL);
  float filmC = clamp(tr.b, 0.0, 1.0);
  // Thick foam damps the short waves too (a bubble raft is stiff).
  float calm = max(filmC, smoothstep(0.1, 0.6, tr.a));
  float chopF = wsChopFactor(gustHere, s.b, uChurnGain, shelterHere)
              * wsModulation(lapEta) * (1.0 - uFilmDamp * calm);
  vec2 flowHere = wfFlow(clutterAll.ba);
  vec2 filmSlope;
  float filmDepth;
  float filmGrain;
  wfChurn = sqrt(max(s.b, 0.0));   // the sim's turbulence u' (m/s): churned scum shreds
  wfChurnSlow = 0.1 * texture(uDebrisMask, vSimUv).g;   // the slow wake eddies, lasting seconds (debris.js churnMat)
  float filmW = wfFilm(vWorld.xz, filmC, flowHere, filmSlope, filmDepth, filmGrain);
  // The film as a Kubelka-Munk layer (see the floating-film shading below):
  // one pigment, chlorophyll, which absorbs red and blue, so a bloom has one
  // hue and varies in density. Optical thickness SX from the concentration
  // and its clumping; reflectance over black R0 and transmittance T tend to
  // the layer's own R_inf as it thickens; pressed mats a little darker.
  vec3 filmR0 = vec3(0.0);
  vec3 filmT = vec3(1.0);
  if (filmC > 0.001) {
    // Scum, not a fresh bloom: old algae with detritus and pollen, golden
    // olive (CS2's scum; the pale scum in sebastian-schuster), in places
    // fresher and greener.
    vec3 rInf = mix(WF_R_SCUM, WF_R_FRESH, 0.5 * smoothstep(0.55, 0.9, wfTint.x)) * mix(0.9, 1.08, wfTint.z)
              * mix(1.0, 0.72, max(clamp((tr.b - 0.9) / 0.5, 0.0, 1.0), 0.8 * wfRidge));   // pressed and piled scum: darker
    rInf = mix(rInf, vec3(0.36, 0.32, 0.15), 0.6 * wfFlake);     // pale flakes and strands
    rInf = mix(rInf, vec3(0.1, 0.09, 0.04), 0.35 * wfOutline);   // darker scraps along some flake edges (older, decayed scum)
    filmT = wfLayer(WF_SX * filmC * filmW, rInf, filmR0);
  }
  // How much of what's under and reflected in the water the film hides.
  float film = filmC > 0.001 ? 1.0 - filmT.g * filmT.g : 0.0;
  float foamShade;
  float foam = wfFoam(vWorld.xz, tr.a, flowHere, foamShade);
  bool filmSolid = max(film, foam) > 0.995;   // nothing below or reflected shows: skip the traces
  vec2 chopXZ = vWorld.xz + wsRide(g);
  vec2 chopSlope = vec2(0.0);
  vec2 p = chopXZ * uChopScale;
  // The light-bending surface (water_surface): the same one the stone's
  // caustics and underwater shadows trace through. Two mips above what this
  // pixel needs, so fine detail doesn't shred edges seen through the water.
  float footprint = max(length(dFdx(p)), length(dFdy(p))) * 512.0;
  float lodRefr = max(log2(max(footprint, 1e-4)), 0.0) + 2.0;
  vec2 chopCoarse = vec2(0.0);
  if (uChopMode == 2 && (uCostOff & 6) == 0) {
    // CS2 chop, both surfaces from one set of reads. Per octave, one read at
    // the light-bending mip gives that octave's coarse normal (.xy, as
    // wsChopXZ) and the height the sharp tap is parallax-offset by (.a: a
    // blurred height only moves the tap more smoothly); then one sharp read
    // for the shading normal. 3 + 3 reads instead of 3 + 3 + 2, and the
    // three height reads are coarse mips instead of anisotropic full-res.
    vec2 parallax = -V.xz / max(-V.y, 0.1);
    vec2 nS = vec2(0.0);
    vec2 nC = vec2(0.0);
    float sc = 1.0;
    for (int i = 0; i < 3; i++) {
      float ang = wsOctaveAngle(i, uWindAng);
      vec2 uv = vec2(cos(ang), sin(ang)) * (uTime * uChopSpeed) * 0.5 * inversesqrt(sc) + p / sc;
      vec4 coarse = textureLod(uWaterN, uv, lodRefr - log2(sc));
      if (i < 2) nC += (coarse.xy * 2.0 - 1.0) / float(i + 1);
      vec3 t2 = texture(uWaterN, uv + parallax * (coarse.a - 0.5) * uCs2Displace / sc).xyz * 2.0 - 1.0;
      nS += t2.xy / float(i + 1);
      sc *= uCs2Phase;
    }
    chopSlope = normalize(vec3(nS * uChop * chopF, 1.0)).xy * 0.5;
    chopCoarse = normalize(vec3(nC * uChop * chopF, 1.0)).xy * 0.5;
  } else {
    if (uChopMode != 0 && (uCostOff & 2) == 0) {
      vec2 c = uChopMode == 1 ? chopDemo(p) : chopCS2(p, V);
      chopSlope = normalize(vec3(c * uChop * chopF, 1.0)).xy * 0.5;
    }
    chopCoarse = (uCostOff & 4) != 0 ? vec2(0.0)
      : wsChopXZ(uWaterN, chopXZ, uTime, uChopMode, uChopScale, uChopSpeed, uChop * chopF, uCs2Phase, lodRefr, uWindAng);
  }
  vec3 n = normalize(vec3(rip.x + chopSlope.x, 1.0, rip.z + chopSlope.y));
  vec3 nRefr = normalize(vec3(rip.x + chopCoarse.x, 1.0, rip.z + chopCoarse.y));

  if (uView == 1) {
    // Normal-map style: flat water reads (0.5, 0.5, 1). Slopes doubled for visibility.
    gl_FragColor = vec4(vec3(n.x * 2.0, n.z * 2.0, n.y) * 0.5 + 0.5, 1.0);
    return;
  }
  if (uView == 2) {
    // Height: mid grey = rest, white/black = +/-1 cm.
    gl_FragColor = vec4(vec3(clamp(0.5 + s.r * uAmp * 50.0, 0.0, 1.0)), 1.0);
    return;
  }
  if (uView == 3) {
    // Buffer view: warm = up, cool = down (full at 1 cm), green = vertical
    // speed (full at 5 cm/s), magenta = turbulence (full at u' = 0.2 m/s).
    float h = s.r * uAmp;
    float v = uForm == 0 ? s.g : (s.r - s.g) * uAmp * 120.0;
    vec3 c = vec3(0.07, 0.085, 0.105);
    c += vec3(0.89, 0.50, 0.33) * clamp(h * 100.0, 0.0, 1.0);
    c += vec3(0.30, 0.42, 0.62) * clamp(-h * 100.0, 0.0, 1.0);
    c += vec3(0.44, 0.80, 0.58) * clamp(abs(v) * 20.0, 0.0, 1.0);
    c += vec3(0.85, 0.20, 0.80) * clamp(sqrt(max(s.b, 0.0)) / 0.2, 0.0, 1.0);
    gl_FragColor = vec4(c, 1.0);
    return;
  }
  if (uView == 4) { n = rip; nRefr = rip; }
  if (uView == 5) {
    n = normalize(vec3(chopSlope.x, 1.0, chopSlope.y));
    nRefr = normalize(vec3(chopCoarse.x, 1.0, chopCoarse.y));
  }

  float fres = wsFresnel(dot(-V, n));
  float sunVis = (uCostOff & 8) != 0 ? 1.0 : sunVisibility(vWorld);

  // --- refraction (handoff §8) -------------------------------------------
  // Everything under the water is looked up in the below-water pass (the
  // scene pass's projection: it covers more than the screen).
  mat4 viewProj = uSceneProj * viewMatrix;
  vec4 sClip = viewProj * vec4(vWorld, 1.0);
  vec2 suv = sClip.xy / sClip.w * 0.5 + 0.5;
  float surfDepth = linDepth(gl_FragCoord.z);
  float column0 = max(linDepth(texture(uUnderDepth, suv).x) - surfDepth, 0.0);
  if (uView == 6) {
    // What's under the water, straight from the below-water pass.
    gl_FragColor = vec4(texture(uUnder, suv).rgb, 1.0);
    return;
  }
  if (uView == 7) {
    // Water column in view depth: grey ramps to white at 1 m; red is the
    // shoreline band (column < 1/7 m) where the water fades to the scene.
    float band = 1.0 - clamp(column0 * 7.0, 0.0, 1.0);
    gl_FragColor = vec4(mix(vec3(clamp(column0, 0.0, 1.0)), vec3(1.0, 0.0, 0.0), band), 1.0);
    return;
  }
  // Trace the refracted view ray through the water against the depth buffer.
  // This is the whole refraction, the flat-surface bend included: the bed
  // rises to ~3/4 of its depth seen from above and much less at grazing
  // angles, and anything standing in the water kinks at the waterline. (The
  // old version only added the ripples' *difference* from a flat surface, so
  // the pool looked its true depth and pillars ran straight down.)
  vec3 T =normalize(mix(V, refract(V, nRefr, 1.0 / 1.333), uRefract));
  vec2 ruv = suv;
  vec2 lastFront = suv;
  float pathLen = column0 / max(dot(V, uCamDir), 0.05);
  bool traced = false;
  bool rejected = false;       // crossed, but the depth gap said "behind a silhouette"
  float tPrev = 0.0;
  float t = 0.0;
  float dt = 0.03;
  // Screen-space data runs out where the refracted target is off screen (the
  // bottom edge, mostly: water bends the view toward points below the frame)
  // or hidden behind something else under the water. There, hold the last
  // point the ray passed in front of, so the image stretches instead of
  // snapping back to the unrefracted sample.
  // Where the water is too deep to see through, skip the trace: estimate
  // the refracted path from the depth of what's straight behind this pixel;
  // if less than 0.5% of the bed's light would survive it (in the clearest
  // channel), the bed can't contribute and the body colour is all there is.
  vec3 pHit = vWorld + V * (column0 / max(dot(V, uCamDir), 0.05));
  float pathEst = max(vWorld.y - pHit.y, 0.0) / max(-T.y, 0.05);
  float cMin = min(cL.r, min(cL.g, cL.b));
  bool skipTrace = exp(-cMin * pathEst) < 0.005 || filmSolid;
  if (skipTrace) pathLen = pathEst;
  bool refrTrace = uTraceMode != 1 && uTraceMode != 3;
  if (!skipTrace && refrTrace) {
    for (int i = 0; i < 24; i++) {
      t += dt;
      vec4 cp = viewProj * vec4(vWorld + T * t, 1.0);
      vec2 u = cp.xy / cp.w * 0.5 + 0.5;
      if (u.x < 0.0 || u.x > 1.0 || u.y < 0.0 || u.y > 1.0) break;
      if (cp.w > linDepth(textureLod(uUnderDepth, u, 0.0).x)) {
        // Crossed behind the scene: bisect back to the crossing.
        float a = tPrev;
        float b = t;
        for (int j = 0; j < 6; j++) {
          float m = 0.5 * (a + b);
          vec4 cm = viewProj * vec4(vWorld + T * m, 1.0);
          vec2 um = cm.xy / cm.w * 0.5 + 0.5;
          if (cm.w > linDepth(textureLod(uUnderDepth, um, 0.0).x)) b = m; else a = m;
        }
        vec4 cb = viewProj * vec4(vWorld + T * b, 1.0);
        vec2 ub = cb.xy / cb.w * 0.5 + 0.5;
        // A real surface meets the ray there; a big depth gap means it went
        // behind something (the submerged part of a pillar). The tolerance
        // grows with the depth buffer's own slope: on far floor seen at a
        // grazing angle one texel spans several cm of depth. The smaller
        // one-sided difference per axis, so a silhouette (continuous on one
        // side) stays strict.
        vec2 tx = 1.0 / uResolution;
        float dC = linDepth(textureLod(uUnderDepth, ub, 0.0).x);
        float sx = min(abs(linDepth(textureLod(uUnderDepth, ub - vec2(tx.x, 0.0), 0.0).x) - dC),
                       abs(linDepth(textureLod(uUnderDepth, ub + vec2(tx.x, 0.0), 0.0).x) - dC));
        float sy = min(abs(linDepth(textureLod(uUnderDepth, ub - vec2(0.0, tx.y), 0.0).x) - dC),
                       abs(linDepth(textureLod(uUnderDepth, ub + vec2(0.0, tx.y), 0.0).x) - dC));
        if (cb.w - dC < 0.08 + 2.0 * max(sx, sy)) {
          ruv = ub;
          pathLen = b;
          traced = true;
        } else {
          rejected = true;
        }
        break;
      }
      lastFront = u;
      tPrev = t;
      dt *= 1.12;
    }
  }
  if (!skipTrace && !traced && tPrev > 0.0) {
    ruv = lastFront;
    pathLen = tPrev;
  }
  // Dispersion: blue bends ~1% more than red (n 1.340 vs 1.331).
  vec2 disp = (ruv - suv) * 0.01 * uChroma;
  vec3 bed;
  if (skipTrace) {
    bed = vec3(0.0);
  } else {
    bed.r = texture(uUnder, clamp(ruv - disp, vec2(0.002), vec2(0.998))).r;
    bed.g = texture(uUnder, ruv).g;
    bed.b = texture(uUnder, clamp(ruv + disp, vec2(0.002), vec2(0.998))).b;
  }

  // Caustics aren't done here: they're computed on the stone where the light
  // lands (stone-caustics.glsl), so uUnder already has them and the
  // refraction carries them through.
  vec3 L = normalize(uSunDir);

  // --- turbidity ---------------------------------------------------------
  // Radiance just below the surface, looking down along the refracted path
  // (Lee et al.'s shallow-water model): the bed, attenuated along the view,
  // plus the light the water column itself scatters back up. The column's
  // share is 1 - T_view x exp(-Kd z), the complement of what the bed gets
  // through both ways (its own light already fell off with depth), so a bed
  // that reflects like the water vanishes into it exactly. The column's
  // radiance is its reflectance times the light that got in: sun (after
  // Fresnel, and shadowed where the surface is) plus sky (diffuse light loses
  // ~7% at the surface). Sunlit water is brighter than water in shadow, so
  // shadows land on the water itself, not only on the floor.
  vec3 decay = exp(-cL * pathLen);
  float bedZ = pathLen * max(-T.y, 0.05);
  // Shadows on the water body (pillars, walls, floating leaves). The light
  // scattered back from depth z along the refracted view entered the surface
  // upstream along the refracted sun, so a shadow falls on the water offset
  // away from the sun: at P + (view drift - sun drift) z. Averaged over three
  // depths spread as the scattering's weight exp(-(c/|T.y| + Kd) z) (and not
  // below the bed), so it softens with depth; silt and mud, which shorten
  // that depth, keep it crisp and in place (reference/Videos/frames2 00121).
  // The surface's own sunVis stays for what lies on it (glint, film, foam).
  float bodySun = sunVis;
  {
    vec3 Ts = refract(-L, vec3(0.0, 1.0, 0.0), 1.0 / 1.333);
    vec2 drift = T.xz / max(-T.y, 0.05) - Ts.xz / max(-Ts.y, 0.05);
    float zMean = 1.0 / (cL.g / max(-T.y, 0.05) + kdL.g);
    float cover = 0.0;
    for (int i = 0; i < 3; i++) {
      float z = min(zMean * (i == 0 ? 0.3 : i == 1 ? 1.0 : 2.2), bedZ);
      cover += textureLod(uDebrisMask, (vWorld.xz + drift * z) / uPoolSize + 0.5, 0.0).r;
    }
    // Pillars and walls from the shadow map, at two depths only (each lookup
    // costs ~0.05 ms): the shallowest sits nearly at the surface, so the
    // surface's own visibility stands in for it; the two deeper ones merge
    // into one lookup at their mean depth.
    vec2 at = vWorld.xz + drift * min(1.6 * zMean, bedZ);
    float deep = (uCostOff & 8) != 0 ? 1.0 : sunVisibilityN(vec3(at.x, vWorld.y, at.y), 2, 4, 0.5);
    bodySun = (sunVis + 2.0 * deep) / 3.0 * (1.0 - cover / 3.0);
  }
  vec3 eIn = uSunColor * ((1.0 - wsFresnel(L.y)) * max(L.y, 0.0) * bodySun) + uSkyIrr * 0.934;
  vec3 bodyLight = rrsL * eIn;
  vec3 body = bed * decay + bodyLight * (1.0 - decay * exp(-kdL * bedZ));

  // --- reflection (planar) ---------------------------------------------
  // The pass behind uMirror is the scene above the water seen by the camera
  // mirrored through the rest plane, so it holds exactly what flat water
  // reflects, including things off screen or behind the camera. For rippled
  // water the reflected ray is traced against that pass's depth, the way the
  // refraction ray is traced below: same light-bending surface (nRefr), so
  // reflection distortion matches refraction and caustics in scale and motion.
  vec3 Rs = reflect(V, nRefr);
  Rs = normalize(vec3(Rs.x, max(Rs.y, 0.02), Rs.z));
  vec2 muv = vec2(0.0);
  vec2 mLastFront = vec2(-1.0);
  float mLastD = 0.0;          // distance along the ray, and mirror view depth,
  float mLastW = 0.0;          // of the point the lookup lands on (for its mip)
  float mHitD = 0.0;
  float mHitW = 0.0;
  bool mHit = false;
  bool mCrossed = false;
  float mtPrev = 0.0;
  float mt = 0.0;
  float mdt = 0.03;
  bool reflTrace = uTraceMode != 2 && uTraceMode != 3 && foam <= 0.995;
  // 20 steps growing 1.28x from 3 cm reach ~15 m: past the farthest thing in
  // the courtyard (32 steps at 1.2x reached ~50 m for nothing).
  for (int i = 0; i < 20; i++) {
    // Untraced (debug): no march; the lookup below is the flat mirror's, in
    // the reflected ray's direction.
    if (!reflTrace) break;
    mt += mdt;
    vec4 cp = uMirrorViewProj * vec4(vWorld + Rs * mt, 1.0);
    vec2 u = cp.xy / cp.w * 0.5 + 0.5;
    if (cp.w <= 0.0 || u.x < 0.0 || u.x > 1.0 || u.y < 0.0 || u.y > 1.0) break;
    if (cp.w > linDepth(textureLod(uMirrorDepth, u, 0.0).x)) {
      float a = mtPrev;
      float b = mt;
      for (int j = 0; j < 6; j++) {
        float m = 0.5 * (a + b);
        vec4 cm = uMirrorViewProj * vec4(vWorld + Rs * m, 1.0);
        vec2 um = cm.xy / cm.w * 0.5 + 0.5;
        if (cm.w > linDepth(textureLod(uMirrorDepth, um, 0.0).x)) b = m; else a = m;
      }
      vec4 cb = uMirrorViewProj * vec4(vWorld + Rs * b, 1.0);
      vec2 ub = cb.xy / cb.w * 0.5 + 0.5;
      // Same slope-aware gap test as the refraction trace.
      vec2 tx = 1.0 / uMirrorRes;
      float dC = linDepth(textureLod(uMirrorDepth, ub, 0.0).x);
      float sx = min(abs(linDepth(textureLod(uMirrorDepth, ub - vec2(tx.x, 0.0), 0.0).x) - dC),
                     abs(linDepth(textureLod(uMirrorDepth, ub + vec2(tx.x, 0.0), 0.0).x) - dC));
      float sy = min(abs(linDepth(textureLod(uMirrorDepth, ub - vec2(0.0, tx.y), 0.0).x) - dC),
                     abs(linDepth(textureLod(uMirrorDepth, ub + vec2(0.0, tx.y), 0.0).x) - dC));
      mCrossed = true;
      if (cb.w - dC < 0.08 + 2.0 * max(sx, sy)) {
        muv = ub;
        mHit = true;
        mHitD = b;
        mHitW = cb.w;
      }
      break;
    }
    mLastFront = u;
    mLastD = mt;
    mLastW = cp.w;
    mtPrev = mt;
    mdt *= 1.28;
  }
  float mWeight = 1.0;
  if (!mHit) {
    if (mCrossed && mLastFront.x >= 0.0) {
      // Went behind something (a pillar, seen from below): hold the last
      // point it passed in front of, so the image stretches rather than
      // switching source.
      muv = mLastFront;
      mHitD = mLastD;
      mHitW = mLastW;
    } else {
      // Crossed nothing: open sky (or too far to reach). The mirror pass
      // shows it in the ray's direction.
      vec4 ci = uMirrorViewProj * vec4(Rs, 0.0);
      muv = ci.xy / ci.w * 0.5 + 0.5;
      if (ci.w <= 0.0) mWeight = 0.0;
    }
  }
  // Off the mirror pass: fade to the probe across its guard band.
  mWeight *= smoothstep(0.0, 0.06, muv.x) * smoothstep(1.0, 0.94, muv.x)
           * smoothstep(0.0, 0.06, muv.y) * smoothstep(1.0, 0.94, muv.y);
  // Mip by how far apart neighbouring pixels' rays land, so ripples that
  // scatter the reflection blur it instead of aliasing. A ray differential
  // (Igehy 1999): neighbouring rays start dFdx(vWorld) apart and spread by
  // dFdx(Rs) per metre, both smooth across the surface. Differentiating muv
  // itself fails wherever the trace switches surfaces (a post's reflection
  // and what's past it, hit and sky): the jump reads as a huge footprint and
  // drew a line of the blurriest mip along every such edge.
  float posFoot = max(length(dFdx(vWorld)), length(dFdy(vWorld)));
  float angFoot = max(length(dFdx(Rs)), length(dFdy(Rs)));
  float pxPerRad = uSceneProj[1][1] * 0.5 * uMirrorRes.y;   // the mirror pass shares the scene projection
  float footPx = mHitW > 0.0 ? (posFoot + mHitD * angFoot) / mHitW * pxPerRad : angFoot * pxPerRad;
  float lodM = clamp(log2(max(footPx, 1e-4)), 0.0, 5.0);
  vec3 refl = textureLod(uMirror, muv, lodM).rgb;
  vec3 Rd = reflect(V, n);
  Rd = normalize(vec3(Rd.x, max(Rd.y, 0.02), Rd.z));
  vec3 Rdx = dFdx(Rd);
  vec3 Rdy = dFdy(Rd);
  float lodEnv = clamp(log2(max(sqrt(max(dot(Rdx, Rdx), dot(Rdy, Rdy))) * 256.0, 1e-4)), 0.0, 7.0);
  vec3 probe = (uCostOff & 16) != 0 ? uSkyIrr * 0.1 : textureLod(uEnv, boxProject(vWorld, Rd), lodEnv).rgb;
  // uReflMode 0 shows the probe alone, for comparison.
  refl = uReflMode == 0 ? probe : mix(probe, refl, mWeight);

  // --- sun glint -----------------------------------------------------------
  // The sun's reflection as a microfacet specular term: Fresnel at the half
  // vector x a normalised Blinn distribution x sun irradiance / (4 n.v). The
  // normal is the shading normal plus the capillary ripples below the grid
  // (capillarySlope). Cox and Munk measured total rms slopes of 0.055-0.09 for
  // calm to lightly breezy water (sigma^2 = 0.003 + 0.00512 U); the grid
  // resolves ~0.025 of that, the capillaries carry the rest. One lobe. Its
  // width is the sun's own size (with a floor against aliasing) plus the
  // ripple slope this pixel can't show (Toksvig/LEAN-style). Up close the
  // capillaries are resolved and the lobe stays sun-sized, so the sun breaks
  // into glitter on them; further off it widens by what was lost into a
  // sheen, and the simulated ripples show through it. Values run far past 1.0
  // at grazing angles because the sun's reflection really is that bright.
  float lostCap;
  vec2 cap = uCapillary > 0.0 ? capillarySlope(vWorld.xz, lostCap) : vec2(0.0);
  if (uCapillary <= 0.0) lostCap = 0.0;
  vec3 nGlint = normalize(n + vec3(-cap.x, 0.0, -cap.y));
  vec3 H = normalize(L - V);
  float lost = lostCap + (uChopMode == 0 || (uCostOff & 32) != 0 ? 0.0 : chopLostVariance(p, chopF));
  float sigma2 = 2.0 / (uSpecPower + 2.0) + lost;
  float power = 2.0 / sigma2 - 2.0;
  const float INV_2PI = 0.15915494;
  float dGlint = (power + 2.0) * INV_2PI * pow(max(dot(nGlint, H), 0.0), power);
  float nv = max(dot(n, -V), 0.1);
  vec3 glint = uSunColor * sunVis * wsFresnel(dot(-V, H)) * dGlint / (4.0 * nv);

  // No shoreline fade: the traced refraction meets the stone continuously at
  // the contact line, and the surface there still reflects.
  // Crossing out of the water, radiance keeps L / n^2 (the n^2 law) and
  // loses the Fresnel share, so what's under the surface reaches the eye at
  // (1 - F) / n^2 = ~0.55 of its radiance in the water.
  const float INV_N2 = 1.0 / (1.333 * 1.333);
  // Oil sheen: a film tens to hundreds of nm thick changes the surface's
  // reflectance per wavelength (thin-film interference) and nothing else.
  // It tints what's reflected, glint included; where nothing bright is
  // reflected there's nothing to tint.
  vec3 fresC = vec3(fres);
  vec3 oilTint = vec3(1.0);
  float oilT = 0.0;
  if (clutterHere.g > 1.0) {
    oilT = clutterHere.g * mix(0.3, 1.7, wfMarble(vWorld.xz, flowHere, 2.3, vec2(0.37, 0.11)));
    float ci = clamp(dot(-V, n), 0.0, 1.0);
    fresC = wfOilReflectance(ci, oilT);
    oilTint = fresC / max(fres, 1e-4);
    glint *= wfOilReflectance(clamp(dot(-V, H), 0.0, 1.0), oilT) / max(wsFresnel(dot(-V, H)), 1e-4);
  }
  // Floating film (algae scum): it lies just under the air-water surface, so
  // the surface's reflection and glint stay on top of it (reference: CS2's
  // scum, shengnan-gao, sara-pashakhanlou), and what it sends up leaves
  // through the surface like the water body, x (1 - F) / n^2. Below the
  // surface it's the Kubelka-Munk layer computed above: its own reflectance
  // lit by the light that got in (sun past the surface's shadow, and sky),
  // plus the water body seen through it twice.
  vec3 under = body;
  if (filmC > 0.001) {
    // Floating leaves shade the scum right under them: it lies within
    // millimetres of the surface, so the shadow sits just beside the leaf,
    // offset away from the sun by the leaf's curl, and is crisp (the leaf mask).
    vec3 TsF = refract(-L, vec3(0.0, 1.0, 0.0), 1.0 / 1.333);
    vec2 atF = vWorld.xz - TsF.xz / max(-TsF.y, 0.05) * 0.015;   // leaves curl up ~1-2 cm at the edges
    float leafShade = 1.0 - textureLod(uDebrisMask, atF / uPoolSize + 0.5, 0.0).r;
    vec3 eFilm = uSunColor * ((1.0 - wsFresnel(L.y)) * max(L.y, 0.0) * sunVis * leafShade) + uSkyIrr * 0.934;
    under = body * filmT * filmT + filmR0 * 0.31830989 * eFilm;
  }
  vec3 col = under * ((1.0 - fresC) * INV_N2) + refl * fresC + glint;

  // --- foam ------------------------------------------------------------------
  // Bubbles: a diffuse white scatterer on top of water and film, lit like
  // the film (sun where the surface is lit, and sky). Fresh foam reflects
  // ~55% (whitecap reflectance); it's never brighter than a white matte
  // surface in the same light.
  if (foam > 0.0) {
    // Lit with the sim's own (smooth) normal: a foam layer doesn't follow
    // the chop's millimetre tilts, and N.L on them flickers its brightness.
    // Over 4 texels (25 cm) instead of 2: a foam raft rides the longer
    // waves, not the grid's shortest ripples.
    float h2L = wsH(texture(uState, vSimUv - vec2(2.0 * uTexel.x, 0.0)));
    float h2R = wsH(texture(uState, vSimUv + vec2(2.0 * uTexel.x, 0.0)));
    float h2D = wsH(texture(uState, vSimUv - vec2(0.0, 2.0 * uTexel.y)));
    float h2U = wsH(texture(uState, vSimUv + vec2(0.0, 2.0 * uTexel.y)));
    vec3 nFoam = normalize(vec3((h2L - h2R) * uAmp / (4.0 * uMPT), 1.0, (h2D - h2U) * uAmp / (4.0 * uMPT)));
    float ndlF = max(dot(nFoam, L), 0.0);
    // Brightness from wfFoam: denser froth is whiter (more bubble walls
    // scatter); thin foam and lone bubbles are greyer.
    // Its colour: light scattered back out of foam has crossed many bubble
    // walls, a couple of cm of the pool's own water in all (FOAM_PATH), so it
    // takes that water's absorption, here with the local silt: near-white
    // cream in the algae water (reference/Videos/frames3 00049), brown in
    // mud (frames2 00041), white in clean water.
    const float FOAM_PATH = 0.02;
    vec3 aHere = woA + woSiltA * siltHere;
    vec3 foamCol = 0.58 * exp(-aHere * FOAM_PATH) * foamShade
                 * 0.31830989 * (uSunColor * (ndlF * sunVis) + uSkyIrr);
    // Under a scum mat: air surfacing beneath it stays trapped under the
    // mat or merges into it, so little open foam shows, and what does is
    // seen through the scum (its colour). Without this, fast-wading lace lay
    // over the scum as a pale cracked network (user session 14-12-47).
    float underMat = smoothstep(0.1, 0.6, filmC);
    foamCol = mix(foamCol, foamCol * filmT * filmT + filmR0 * 0.31830989 * (uSunColor * (ndlF * sunVis) + uSkyIrr), underMat);
    col = mix(col, foamCol, foam * (1.0 - 0.8 * underMat));
  }

  if (uView == 8) { gl_FragColor = vec4(vec3(fres), 1.0); return; }
  if (uView == 9) { gl_FragColor = vec4(refl, 1.0); return; }
  if (uView == 10) { gl_FragColor = vec4(body, 1.0); return; }
  if (uView == 24) {
    // Oil: the sheen's tint on a white reflection (grey = none).
    gl_FragColor = vec4(clamp(oilTint * 0.5, 0.0, 1.0), 1.0);
    return;
  }
  if (uView == 23) {
    // Foam: grey = grid cover (white = full), cyan = the bubbles drawn.
    gl_FragColor = vec4(vec3(clamp(tr.a, 0.0, 1.0)) * 0.5 + vec3(0.0, 0.5, 0.5) * foam, 1.0);
    return;
  }
  if (uView == 22) {
    // Silt: brightness = concentration (full at 100 g/m^3, a murky plume).
    gl_FragColor = vec4(vec3(0.8, 0.55, 0.3) * clamp(siltHere / 100.0, 0.0, 1.0), 1.0);
    return;
  }
  if (uView == 21) {
    // Film: grey = grid coverage (white = full), green = the patches drawn,
    // red where the mat is pressed past full cover.
    vec3 fc = vec3(filmC) * 0.5 + vec3(0.0, 0.5, 0.0) * film * (0.4 + 0.6 * filmDepth);
    fc.r += 0.5 * clamp(tr.b - 1.0, 0.0, 1.0);
    gl_FragColor = vec4(fc, 1.0);
    return;
  }
  if (uView == 20) {
    // Surface flow, what floating things move with: the water's velocity
    // plus the wind's drift. Hue = direction, brightness = speed (full at
    // 5 cm/s); black = still.
    vec2 u = texture(uTransport, vSimUv).rg
           + uWindDir * (uWindDrift * uWindSpeed * wsGustFactor(gustHere) * shelterHere);
    float a = atan(u.y, u.x);
    vec3 hue = 0.5 + 0.5 * cos(a + vec3(0.0, 2.094, 4.189));
    gl_FragColor = vec4(hue * clamp(length(u) / 0.05, 0.0, 1.0), 1.0);
    return;
  }
  if (uView == 16) {
    // Shelter: white = full breeze, black = none reaches the water.
    gl_FragColor = vec4(vec3(shelterHere), 1.0);
    return;
  }
  if (uView == 12 || uView == 15 || uView == 18) {
    // Caustics only / wetness mask: the stone draws those itself; show it
    // straight through, unrefracted, so the pattern sits where it is.
    gl_FragColor = vec4(texture(uUnder, suv).rgb, 1.0);
    return;
  }
  if (uView == 13) {
    // Refraction offset in scene-buffer uv: grey = none, red/green = x/y.
    gl_FragColor = vec4(clamp(vec3(0.5 + (ruv - suv) * 6.0, 0.5), 0.0, 1.0), 1.0);
    return;
  }
  if (uView == 14) {
    // Attenuation only: transmittance along the view path (white = none).
    gl_FragColor = vec4(decay, 1.0);
    return;
  }
  if (uView == 11) {
    // Refraction trace: green = hit; fell back: yellow = crossing rejected by
    // the depth-gap test, red = no crossing (off screen or out of steps);
    // dark blue = not traced, too deep to see the bed through.
    vec3 tc = skipTrace ? vec3(0.1, 0.15, 0.6) : traced ? vec3(0.0, 1.0, 0.0) : rejected ? vec3(1.0, 0.9, 0.0) : vec3(1.0, 0.0, 0.0);
    gl_FragColor = vec4(mix(bed, tc, 0.5), 1.0);
    return;
  }
  if (uView == 19) {
    // Reflection trace, over the reflection: green = hit; yellow = went
    // behind something, holding the last point in front; blue = crossed
    // nothing (sky, or out of reach).
    vec3 tc = mHit ? vec3(0.0, 1.0, 0.0) : mCrossed ? vec3(1.0, 0.9, 0.0) : vec3(0.2, 0.4, 1.0);
    gl_FragColor = vec4(mix(refl, tc, 0.5), 1.0);
    return;
  }

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
