import * as THREE from 'three';

// Sunlight under the water, projected (the rasterized method of real-time
// water caustics, e.g. Evan Wallace's WebGL Water; no ray tracing).
//
//   1. Surface pass: over a grid on the pool, the surface's normal (the same
//      one refraction uses: sim + chop), its level, and whether the sun
//      reaches it (the shadow map).
//   2. Projection: that grid drawn as a mesh once per depth slice and colour.
//      Each vertex follows the sun's ray refracted through its bit of surface
//      (Snell, n per colour) down to the slice's depth, and is dropped if the
//      ray hits a submerged pillar or leaves the pool. Each triangle deposits
//      (surface area / area it lands on) with additive blending, so where
//      rays cross the contributions add: folds and cusps come out on their
//      own, and the total is the light that went in (flat water: 1 everywhere).
//   3. Blur: a copy of each slice blurred by the spread of scattered light.
//      Natural waters scatter mostly forward but with long tails: Petzold's
//      phase functions have a mean cosine g ~ 0.924, an rms angle
//      sqrt(2 (1 - g)) ~ 0.39 rad. Over a path s with scattering coefficient
//      b the light has scattered ~b s times; the lateral spread goes from
//      theta s / sqrt(3) (single scattering) to theta sqrt(b s^3 / 3) (a
//      random walk): sigma = theta s sqrt((1 + b s) / 3).
//
// Stone under the water reads the slices at its depth (stone-caustics.glsl):
// the unscattered beam carries the sharp pattern, forward-scattered light the
// blurred one.
//
// The light the surface reflects is projected the same way, upward, into
// slices at heights above the rest level (REFL_HEIGHTS). Each slice is stored
// by the flat-water bounce point (where a ray reaching that spot would have
// left flat water), so stone above the water looks up its own bounce point,
// and flat water reads 1 everywhere. Past the ripples' focal distance (a few
// cm) the reflected sheets cross and overlap; the additive deposit sums them,
// which a per-pixel map can't. A focal line lands in a single texel, which
// bilinear filtering draws as a bright square: each slice is blurred by the
// sun's disc (~2.3 mm sigma per metre of height) over a floor of one texel,
// the finest detail the surface grid carries anyway.

export const SLICE_DEPTHS = [0.02, 0.05, 0.1, 0.16, 0.25, 0.4, 0.6, 0.9];
export const REFL_HEIGHTS = [0.03, 0.1, 0.3, 0.7, 1.5];
const MAX_PILLARS = 8;
// Refractive index of water across the visible (Hale and Querry): red 656 nm,
// green 550 nm, blue 450 nm.
const ETA_RGB = [1.3311, 1.3339, 1.3385];

const quadVert = 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }';

export function createCausticVolume(renderer, uniforms, { poolW, poolD, texW = 512, texH = 384, gridW = 384, gridH = 288 }) {
  const u = uniforms;   // the stone lighting's uniform objects (rc*): shared, so it follows the same surface

  const surfaceRT = new THREE.WebGLRenderTarget(gridW, gridH, {
    type: THREE.FloatType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
  });
  const sliceOpts = {
    type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping, generateMipmaps: false,
  };
  const sharp = new THREE.WebGLArrayRenderTarget(texW, texH, SLICE_DEPTHS.length, sliceOpts);
  const blurred = new THREE.WebGLArrayRenderTarget(texW, texH, SLICE_DEPTHS.length, sliceOpts);
  // The sharp pattern as stone reads it: reconstructed over ~1 texel. The
  // raw deposit is a field of flat-shaded triangles on a 1.6 cm grid; read
  // directly it showed the grid as a crosshatch, and a lone ray of one colour
  // (dispersion) as a single red, green or blue texel. The smoothing is a
  // little wider than the sun's own blur (0.5 x depth x tan 0.53 deg, <5 mm
  // here) and keeps the total (a normalised Gaussian).
  const smooth = new THREE.WebGLArrayRenderTarget(texW, texH, SLICE_DEPTHS.length, sliceOpts);
  const tmp = new THREE.WebGLRenderTarget(texW, texH, sliceOpts);
  // Reflected light, ~3 cm texels. Deliberately not aligned with the surface
  // grid: with a texel per grid vertex every pixel centre sits on a vertex and
  // point-samples one triangle's deposit instead of averaging (measured: the
  // lowest slices read 2% dark).
  const reflW = 256;
  const reflH = 192;
  const reflected = new THREE.WebGLArrayRenderTarget(reflW, reflH, REFL_HEIGHTS.length, sliceOpts);
  const reflBlurred = new THREE.WebGLArrayRenderTarget(reflW, reflH, REFL_HEIGHTS.length, sliceOpts);
  const reflTmp = new THREE.WebGLRenderTarget(reflW, reflH, sliceOpts);
  // Quarter resolution, for wide blurs.
  const lowW = Math.ceil(texW / 4);
  const lowH = Math.ceil(texH / 4);
  const lowA = new THREE.WebGLRenderTarget(lowW, lowH, sliceOpts);
  const lowB = new THREE.WebGLRenderTarget(lowW, lowH, sliceOpts);

  const params = {
    dispersion: true,
    phaseG: 0.924,        // mean cosine of the scattering phase function (Petzold's natural waters)
    scatter: 15,          // 1/m: scattering coefficient b (set from the water's optics)
    cG: 19,               // 1/m: green beam attenuation (set from the water's optics)
    kdG: 5.5,             // 1/m: green diffuse attenuation
    // Unscattered share of the light (w) below which a slice drops
    // dispersion (colour fringes can't show), and below which it projects at
    // half grid density (no pattern left to see; it still carries shadows).
    wDispersion: 0.05,
    wCoarse: 0.01,
    auditMode: false,     // no shadows or occlusion: every slice should average 1
  };

  // ---------------------------------------------------------------- 1. surface
  const surfaceMat = new THREE.ShaderMaterial({
    vertexShader: quadVert,
    fragmentShader: `
      precision highp float;
      uniform float uRideGain;
      uniform float uModGain;
      uniform float uPatchiness;
      uniform float uShelterAmount;
      uniform float uSimAlpha;
      #include <water_surface>
      #include <water_noise>
      uniform sampler2D rcState;
      uniform sampler2D rcWaterN;
      uniform sampler2D rcShelter;
      uniform sampler2DShadow rcSunShadow;
      uniform mat4 rcSunShadowMatrix;
      uniform vec2 rcShadowTexel;
      #include <sun_pcss>
      uniform vec2 rcPoolSize;
      uniform vec2 rcTexel;
      uniform float rcAmp, rcMPT, rcTime, rcChop, rcChopScale, rcChopSpeed, rcCs2Phase;
      uniform float rcDisplaceOn, rcWindSpeed, rcSimTime, rcWindAng, rcChurnGain;
      uniform vec2 rcWindDir;
      uniform int rcChopMode;
      uniform vec2 uGrid;
      uniform float uChopLod;
      uniform int uAudit;
      uniform sampler2D uTransport;   // sim.js transport: RG surface velocity, B film
      uniform sampler2D uDebrisMask;  // debris.js: 1 where a leaf or fleck covers the water
      uniform sampler2D rcClutter;    // sim.js clutter: BA smoothed surface drift
      uniform float uWindDrift;
      uniform float uFilmDamp;
      #include <water_film>

      float sunVis(vec3 wp) {
        vec4 sc = rcSunShadowMatrix * vec4(wp, 1.0);
        vec3 c = sc.xyz / sc.w;
        if (c.x < 0.0 || c.x > 1.0 || c.y < 0.0 || c.y > 1.0 || c.z > 1.0) return 1.0;
        c.z -= 0.00005;
        // A fixed tap pattern: this is a grid of surface points, not pixels.
        return sunPcss(rcSunShadow, c, vec3(0.0, 1.0, 0.0), 0.0);
      }

      void main() {
        vec2 xz = (gl_FragCoord.xy / uGrid - 0.5) * rcPoolSize;
        vec2 uv = xz / rcPoolSize + 0.5;
        vec4 st = textureLod(rcState, uv, 0.0);
        vec2 sim = wsSimXZ(rcState, xz, rcPoolSize, rcTexel, rcAmp, rcMPT);
        // The floating film calms the chop (as the water shader) and blocks
        // the light: nothing goes down into the water or up off it there.
        vec4 tr = textureLod(uTransport, uv, 0.0);
        float filmC = clamp(tr.b, 0.0, 1.0);
        float gust = wsGust(xz, rcWindDir, rcWindSpeed, rcSimTime);
        float shelter = wsShelter(rcShelter, xz, rcPoolSize);
        float f = wsChopFactor(gust, st.b, rcChurnGain, shelter)
                * wsModulation(wsSimLap(rcState, xz, rcPoolSize, rcTexel, rcAmp, rcMPT))
                * (1.0 - uFilmDamp * max(filmC, smoothstep(0.1, 0.6, tr.a)));
        vec2 flow = wfFlow(textureLod(rcClutter, uv, 0.0).ba);
        vec2 filmSlope;
        float filmDepth;
        float filmGrain;
        // The scum lets through its Kubelka-Munk transmittance (one way down).
        float filmW = wfFilm(xz, filmC, flow, filmSlope, filmDepth, filmGrain);
        vec3 filmR0;
        float filmT = filmC > 0.001 ? wfLayer(WF_SX * filmC * filmW, WF_R_SCUM, filmR0).g : 1.0;
        vec2 nxz = sim + wsChopXZ(rcWaterN, xz + wsRide(sim), rcTime, rcChopMode, rcChopScale, rcChopSpeed, rcChop * f, rcCs2Phase, uChopLod, rcWindAng);
        float level = wsH(st) * rcAmp * rcDisplaceOn;
        float foamShade;
        float foam = wfFoam(xz, tr.a, flow, foamShade);
        float vis = uAudit == 1 ? 1.0 : sunVis(vec3(xz.x, level, xz.y)) * filmT * (1.0 - foam)
                  * (1.0 - textureLod(uDebrisMask, uv, 0.0).r);
        gl_FragColor = vec4(nxz, vis, level);
      }`,
    uniforms: {
      ...u,
      uGrid: { value: new THREE.Vector2(gridW, gridH) },
      uChopLod: { value: 0 },
      uAudit: { value: 0 },
    },
    depthTest: false,
    depthWrite: false,
  });

  // ---------------------------------------------------------------- 2. projection
  // One vertex per surface-grid cell centre; two triangles per cell.
  const geo = new THREE.BufferGeometry();
  const cell = new Float32Array(gridW * gridH * 2);
  for (let j = 0; j < gridH; j++) {
    for (let i = 0; i < gridW; i++) {
      cell[(j * gridW + i) * 2] = i;
      cell[(j * gridW + i) * 2 + 1] = j;
    }
  }
  const index = new Uint32Array((gridW - 1) * (gridH - 1) * 6);
  let k = 0;
  for (let j = 0; j < gridH - 1; j++) {
    for (let i = 0; i < gridW - 1; i++) {
      const a = j * gridW + i;
      index.set([a, a + 1, a + gridW, a + 1, a + gridW + 1, a + gridW], k);
      k += 6;
    }
  }
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(gridW * gridH * 3), 3));
  geo.setAttribute('aCell', new THREE.BufferAttribute(cell, 2));
  geo.setIndex(new THREE.BufferAttribute(index, 1));

  // Two vec4 per pillar: (x, z, cos rot, sin rot) and (hw, hd, top, present).
  const pillarData = new Float32Array(MAX_PILLARS * 8);
  const projMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: `
      precision highp float;
      in vec2 aCell;
      uniform sampler2D uSurface;
      uniform vec2 uGrid;
      uniform vec2 uPool;
      uniform vec3 uSunDir;
      uniform float uEta;
      uniform float uDepth;
      uniform vec4 uPillars[${MAX_PILLARS * 2}];   // per pillar: (x, z, cos, sin), (hw, hd, top, present)
      uniform int uAudit;
      out vec2 vOld;
      out float vW;

      float fresnelT(float c) {
        // exact unpolarised transmission, as wsFresnel
        const float n = 1.333;
        c = clamp(c, 0.0, 1.0);
        float g = sqrt(n * n - 1.0 + c * c);
        float a = (g - c) / (g + c);
        float b = (c * (g + c) - 1.0) / (c * (g - c) + 1.0);
        return 1.0 - 0.5 * a * a * (1.0 + b * b);
      }

      void main() {
        vec4 s = texelFetch(uSurface, ivec2(aCell), 0);
        vec2 xz = ((aCell + 0.5) / uGrid - 0.5) * uPool;
        vec3 n = normalize(vec3(s.x, 1.0, s.y));
        vec3 L = normalize(uSunDir);
        vec3 T = refract(-L, n, 1.0 / uEta);
        // Transmission through this bit of surface, relative to flat water
        // (the receiver applies the flat value).
        float w = s.z * fresnelT(dot(L, n)) / fresnelT(L.y);
        float t = (s.w + uDepth) / max(-T.y, 1e-3);
        vec2 p = xz + T.xz * t;
        if (abs(p.x) > 0.5 * uPool.x || abs(p.y) > 0.5 * uPool.y) w = 0.0;   // into the basin wall
        if (uAudit == 0) {
          // Through a submerged pillar on the way down: its underwater shadow.
          // Only rays that pass through and out the far side are stopped; a
          // ray that ends inside hit the pillar's sunlit face, which reads
          // the slice right there, so it keeps its light. Slab test in the
          // pillar's own frame (square posts).
          for (int i = 0; i < ${MAX_PILLARS}; i++) {
            vec4 a = uPillars[2 * i];
            vec4 b = uPillars[2 * i + 1];
            if (b.w < 0.5) continue;
            mat2 toLocal = mat2(a.z, -a.w, a.w, a.z);
            vec2 o = toLocal * (xz - a.xy);
            vec2 e = toLocal * (p - a.xy);
            vec2 d = e - o;
            if (abs(o.x) < b.x && abs(o.y) < b.y) { w = 0.0; break; }   // starts inside it
            vec2 inv = 1.0 / sign(d) / max(abs(d), vec2(1e-6));
            vec2 t1 = (-b.xy - o) * inv;
            vec2 t2 = (b.xy - o) * inv;
            float tIn = max(min(t1.x, t2.x), min(t1.y, t2.y));
            float tOut = min(max(t1.x, t2.x), max(t1.y, t2.y));
            if (tIn < tOut && tIn > 0.0 && tOut < 1.0) { w = 0.0; break; }
          }
        }
        vOld = xz;
        vW = w;
        gl_Position = vec4(p / uPool * 2.0, 0.0, 1.0);
      }`,
    fragmentShader: `
      precision highp float;
      in vec2 vOld;
      in float vW;
      uniform vec3 uMask;
      uniform float uTexelArea;
      out vec4 outColor;
      void main() {
        // Surface area this pixel's patch of the slice received light from.
        vec2 ox = dFdx(vOld);
        vec2 oy = dFdy(vOld);
        float area = abs(ox.x * oy.y - ox.y * oy.x);
        outColor = vec4(uMask * (vW * area / uTexelArea), 1.0);
      }`,
    uniforms: {
      uSurface: { value: surfaceRT.texture },
      uGrid: { value: new THREE.Vector2(gridW, gridH) },
      uPool: { value: new THREE.Vector2(poolW, poolD) },
      uSunDir: u.rcSunDir,
      uEta: { value: 1.333 },
      uDepth: { value: 0 },
      uPillars: { value: pillarData },
      uAudit: { value: 0 },
      uMask: { value: new THREE.Vector3(1, 1, 1) },
      uTexelArea: { value: (poolW / texW) * (poolD / texH) },
    },
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  // The same grid at half density (every other vertex), for slices where the
  // pattern has scattered away. The deposit is area-based (dFdx of the
  // source position), so energy is the same at any density.
  const cw = Math.floor((gridW - 1) / 2);
  const chh = Math.floor((gridH - 1) / 2);
  const coarseIndex = new Uint32Array(cw * chh * 6);
  k = 0;
  for (let j = 0; j < chh; j++) {
    for (let i = 0; i < cw; i++) {
      const a = (2 * j) * gridW + 2 * i;
      const r = a + 2;
      const d = a + 2 * gridW;
      coarseIndex.set([a, r, d, r, d + 2, d], k);
      k += 6;
    }
  }
  const coarseGeo = new THREE.BufferGeometry();
  coarseGeo.setAttribute('position', geo.getAttribute('position'));
  coarseGeo.setAttribute('aCell', geo.getAttribute('aCell'));
  coarseGeo.setIndex(new THREE.BufferAttribute(coarseIndex, 1));

  const projMesh = new THREE.Mesh(geo, projMat);
  projMesh.frustumCulled = false;
  const projScene = new THREE.Scene();
  projScene.add(projMesh);

  // Reflected: each vertex follows the sun's ray reflected off its bit of
  // surface up to the slice's height, and is stored at the flat-water bounce
  // point of where it lands. Weight: sun visibility x reflectance relative to
  // flat water (the receiver applies the flat value). Rays that pass through
  // a post below its top on the way up are its shadow.
  const reflMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: `
      precision highp float;
      in vec2 aCell;
      uniform sampler2D uSurface;
      uniform vec2 uGrid;
      uniform vec2 uPool;
      uniform vec3 uSunDir;
      uniform float uHeight;
      uniform float uFocus;       // x physical slopes (the 'reflected light focusing' slider)
      uniform vec4 uPillars[${MAX_PILLARS * 2}];
      uniform int uAudit;
      out vec2 vOld;
      out float vW;

      float fresnelR(float c) {
        const float n = 1.333;
        c = clamp(c, 0.0, 1.0);
        float g = sqrt(n * n - 1.0 + c * c);
        float a = (g - c) / (g + c);
        float b = (c * (g + c) - 1.0) / (c * (g - c) + 1.0);
        return 0.5 * a * a * (1.0 + b * b);
      }

      void main() {
        vec4 s = texelFetch(uSurface, ivec2(aCell), 0);
        vec2 xz = ((aCell + 0.5) / uGrid - 0.5) * uPool;
        vec3 n = normalize(vec3(s.xy * uFocus, 1.0).xzy);
        vec3 L = normalize(uSunDir);
        vec3 R = reflect(-L, n);
        // (Audit: the mapping alone, which must conserve area exactly; the
        // facets' Fresnel spread is physics, not an energy leak.)
        float w = uAudit == 1 ? 1.0 : s.z * fresnelR(dot(L, n)) / fresnelR(L.y);
        if (R.y < 0.02) w = 0.0;                          // back into the water
        float t = max(uHeight - s.w, 0.0) / max(R.y, 0.02);
        vec2 p = xz + R.xz * t;
        if (uAudit == 0) {
          for (int i = 0; i < ${MAX_PILLARS}; i++) {
            vec4 a = uPillars[2 * i];
            vec4 b = uPillars[2 * i + 1];
            if (b.w < 0.5) continue;
            mat2 toLocal = mat2(a.z, -a.w, a.w, a.z);
            vec2 o = toLocal * (xz - a.xy);
            vec2 e = toLocal * (p - a.xy);
            vec2 d = e - o;
            if (abs(o.x) < b.x && abs(o.y) < b.y) { w = 0.0; break; }   // no water inside a post
            vec2 inv = 1.0 / sign(d) / max(abs(d), vec2(1e-6));
            vec2 t1 = (-b.xy - o) * inv;
            vec2 t2 = (b.xy - o) * inv;
            float tIn = max(min(t1.x, t2.x), min(t1.y, t2.y));
            float tOut = min(max(t1.x, t2.x), max(t1.y, t2.y));
            // Passes through and out below the post's top: shadowed. Ending
            // inside means it lit the post's face, which reads its own height.
            float yIn = mix(s.w, uHeight, tIn);
            if (tIn < tOut && tIn > 0.0 && tOut < 1.0 && yIn < b.z) { w = 0.0; break; }
          }
        }
        // Stored by the flat-water bounce point: the flat reflection runs
        // -L.xz per L.y of height.
        vec2 q = p + L.xz * (uHeight / max(L.y, 0.02));
        vOld = xz;
        vW = w;
        gl_Position = vec4(q / uPool * 2.0, 0.0, 1.0);
      }`,
    fragmentShader: projMat.fragmentShader,
    uniforms: {
      uSurface: { value: surfaceRT.texture },
      uGrid: { value: new THREE.Vector2(gridW, gridH) },
      uPool: { value: new THREE.Vector2(poolW, poolD) },
      uSunDir: u.rcSunDir,
      uHeight: { value: 0.1 },
      uFocus: u.rcContrast,
      uPillars: { value: pillarData },
      uAudit: { value: 0 },
      uMask: { value: new THREE.Vector3(1, 1, 1) },
      uTexelArea: { value: (poolW / reflW) * (poolD / reflH) },
    },
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const reflMesh = new THREE.Mesh(geo, reflMat);
  reflMesh.frustumCulled = false;
  const reflScene = new THREE.Scene();
  reflScene.add(reflMesh);
  const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  // ---------------------------------------------------------------- 3. blur
  // Separable Gaussian, 25 taps over +/- 3 sigma: across (array layer -> tmp),
  // then along (tmp -> blurred layer). Two materials, so neither pass has its
  // own target bound as an input.
  const blurFrag = (sampler, fetch) => `
      precision highp float;
      precision highp sampler2DArray;
      uniform ${sampler} uSrc;
      uniform int uLayer;
      uniform vec2 uDir;        // texel step
      uniform float uSigma;     // texels
      uniform vec2 uSize;
      out vec4 outColor;
      vec3 fetch(vec2 uv) { return ${fetch}; }
      void main() {
        vec2 uv = gl_FragCoord.xy / uSize;
        if (uSigma < 0.3) { outColor = vec4(fetch(uv), 1.0); return; }
        vec3 acc = vec3(0.0);
        float wsum = 0.0;
        // Taps over +/- 3 sigma, spaced 0.25 sigma but never closer than
        // 0.75 texel (bilinear fills between): a narrow blur takes ~9 taps,
        // not 25.
        float stp = max(0.25 * uSigma, 0.75);
        int nt = int(min(ceil(3.0 * uSigma / stp), 12.0));
        for (int i = -12; i <= 12; i++) {
          if (i < -nt || i > nt) continue;
          float x = float(i) * stp;
          float w = exp(-0.5 * (x / uSigma) * (x / uSigma));
          acc += fetch(uv + uDir * x) * w;
          wsum += w;
        }
        outColor = vec4(acc / wsum, 1.0);
      }`;
  const blurUniforms = () => ({
    uLayer: { value: 0 },
    uDir: { value: new THREE.Vector2() },
    uSigma: { value: 0 },
    uSize: { value: new THREE.Vector2(texW, texH) },
  });
  const blurA = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: blurFrag('sampler2DArray', 'texture(uSrc, vec3(uv, float(uLayer))).rgb'),
    uniforms: { ...blurUniforms(), uSrc: { value: sharp.texture } },
    depthTest: false,
    depthWrite: false,
  });
  const blurB = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: blurFrag('sampler2D', 'texture(uSrc, uv).rgb'),
    uniforms: { ...blurUniforms(), uSrc: { value: tmp.texture } },
    depthTest: false,
    depthWrite: false,
  });

  const blurRA = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: blurFrag('sampler2DArray', 'texture(uSrc, vec3(uv, float(uLayer))).rgb'),
    uniforms: { ...blurUniforms(), uSrc: { value: reflected.texture } },
    depthTest: false,
    depthWrite: false,
  });
  blurRA.uniforms.uSize.value.set(reflW, reflH);

  // 4 x 4 box average of a layer: pre-filters the sharp pattern (whose cusps
  // are spikes) before a wide blur samples it sparsely.
  const downMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: `
      precision highp float;
      precision highp sampler2DArray;
      uniform sampler2DArray uSrc;
      uniform int uLayer;
      uniform ivec2 uFull;
      out vec4 outColor;
      void main() {
        ivec2 o = ivec2(gl_FragCoord.xy) * 4;
        vec3 acc = vec3(0.0);
        for (int j = 0; j < 4; j++)
          for (int i = 0; i < 4; i++)
            acc += texelFetch(uSrc, ivec3(min(o + ivec2(i, j), uFull - 1), uLayer), 0).rgb;
        outColor = vec4(acc / 16.0, 1.0);
      }`,
    uniforms: { uSrc: { value: sharp.texture }, uLayer: { value: 0 }, uFull: { value: new THREE.Vector2(texW, texH) } },
    depthTest: false,
    depthWrite: false,
  });

  const quadGeo = new THREE.PlaneGeometry(2, 2);
  const quadScene = new THREE.Scene();
  const quad = new THREE.Mesh(quadGeo, surfaceMat);
  quad.frustumCulled = false;
  quadScene.add(quad);

  function drawQuad(mat, target, layer = 0) {
    quad.material = mat;
    renderer.setRenderTarget(target, layer);
    renderer.render(quadScene, orthoCam);
  }

  const clearColor = new THREE.Color();
  // `mark` (optional): the profiler's section marker.
  function update(pillars, mark = () => {}) {
    const prevTarget = renderer.getRenderTarget();
    const prevAuto = renderer.autoClear;
    renderer.getClearColor(clearColor);
    const prevAlpha = renderer.getClearAlpha();
    renderer.autoClear = false;
    renderer.setClearColor(0x000000, 0);

    mark('caustics:surface');
    // 1. surface. Chop mip for the grid's spacing: texels of the chop map per
    // grid cell, as refraction's pre-filter does.
    const spacing = poolW / gridW;
    surfaceMat.uniforms.uChopLod.value = Math.max(0, Math.log2(spacing * u.rcChopScale.value * 512));
    surfaceMat.uniforms.uAudit.value = params.auditMode ? 1 : 0;
    renderer.setRenderTarget(surfaceRT);
    renderer.clear(true, false, false);
    drawQuad(surfaceMat, surfaceRT);

    // 2. projection
    mark('caustics:project');
    pillarData.fill(0);
    pillars.slice(0, MAX_PILLARS).forEach((p, i) => pillarData.set(
      [p.x, p.z, Math.cos(p.rot), Math.sin(p.rot), p.hw, p.hd, p.top, 1], i * 8));
    projMat.uniforms.uAudit.value = params.auditMode ? 1 : 0;
    const Ls = u.rcSunDir.value.clone().normalize();
    const cosWs = Math.sqrt(1 - (1 - Ls.y * Ls.y) / (1.333 * 1.333));
    const rgb = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    for (let s = 0; s < SLICE_DEPTHS.length; s++) {
      renderer.setRenderTarget(sharp, s);
      renderer.clear(true, false, false);
      projMat.uniforms.uDepth.value = SLICE_DEPTHS[s];
      // How much of the sharp pattern survives to this depth (green).
      const w = params.auditMode ? 1 : Math.exp(-(params.cG - params.kdG) * SLICE_DEPTHS[s] / cosWs);
      const disperse = params.dispersion && w >= params.wDispersion;
      projMesh.geometry = w < params.wCoarse ? coarseGeo : geo;
      if (disperse) {
        for (let c = 0; c < 3; c++) {
          projMat.uniforms.uMask.value.fromArray(rgb[c]);
          projMat.uniforms.uEta.value = ETA_RGB[c];
          renderer.render(projScene, orthoCam);
        }
      } else {
        projMat.uniforms.uMask.value.set(1, 1, 1);
        projMat.uniforms.uEta.value = ETA_RGB[1];
        renderer.render(projScene, orthoCam);
      }
    }
    projMesh.geometry = geo;

    // 2b. reflected light, per height
    mark('caustics:reflect');
    reflMat.uniforms.uAudit.value = params.auditMode ? 1 : 0;
    for (let s = 0; s < REFL_HEIGHTS.length; s++) {
      renderer.setRenderTarget(reflected, s);
      renderer.clear(true, false, false);
      reflMat.uniforms.uHeight.value = REFL_HEIGHTS[s];
      renderer.render(reflScene, orthoCam);
    }

    // Reflected: sun disc over a one-texel floor, separable.
    const reflTexel = poolW / reflW;
    for (let s = 0; s < REFL_HEIGHTS.length; s++) {
      const sigma = Math.hypot(1, 0.0023 * REFL_HEIGHTS[s] / reflTexel);
      blurRA.uniforms.uSigma.value = sigma;
      blurRA.uniforms.uLayer.value = s;
      blurRA.uniforms.uDir.value.set(1 / reflW, 0);
      drawQuad(blurRA, reflTmp);
      blurB.uniforms.uSrc.value = reflTmp.texture;
      blurB.uniforms.uSize.value.set(reflW, reflH);
      blurB.uniforms.uSigma.value = sigma;
      blurB.uniforms.uDir.value.set(0, 1 / reflH);
      drawQuad(blurB, reflBlurred, s);
    }

    mark('caustics:blur');
    const texelS = poolW / texW;
    for (let s = 0; s < SLICE_DEPTHS.length; s++) {
      const sun = 0.5 * SLICE_DEPTHS[s] * 0.00925 / texelS;
      const sigma = Math.hypot(0.9, sun);
      blurA.uniforms.uSrc.value = sharp.texture;
      blurA.uniforms.uSize.value.set(texW, texH);
      blurA.uniforms.uSigma.value = sigma;
      blurA.uniforms.uLayer.value = s;
      blurA.uniforms.uDir.value.set(1 / texW, 0);
      drawQuad(blurA, tmp);
      blurB.uniforms.uSrc.value = tmp.texture;
      blurB.uniforms.uSize.value.set(texW, texH);
      blurB.uniforms.uSigma.value = sigma;
      blurB.uniforms.uDir.value.set(0, 1 / texH);
      drawQuad(blurB, smooth, s);
    }
    // 3. blur by the forward-scattered spread over the slant path to each slice.
    const L = u.rcSunDir.value.clone().normalize();
    const cosW = Math.sqrt(1 - (1 - L.y * L.y) / (1.333 * 1.333));
    const texel = poolW / texW;
    for (let s = 0; s < SLICE_DEPTHS.length; s++) {
      const path = SLICE_DEPTHS[s] / cosW;
      const theta = Math.sqrt(2 * (1 - params.phaseG));
      const sigma = Math.min(theta * path * Math.sqrt((1 + params.scatter * path) / 3) / texel, 160);
      if (sigma <= 6) {
        blurA.uniforms.uSigma.value = sigma;
        blurA.uniforms.uLayer.value = s;
        blurA.uniforms.uDir.value.set(1 / texW, 0);
        drawQuad(blurA, tmp);
        blurB.uniforms.uSrc.value = tmp.texture;
        blurB.uniforms.uSize.value.set(texW, texH);
        blurB.uniforms.uSigma.value = sigma;
        blurB.uniforms.uDir.value.set(0, 1 / texH);
        drawQuad(blurB, blurred, s);
      } else {
        // Wide: box down to quarter resolution, blur there (densely sampled),
        // upsample. The box adds ~1 texel^2 of variance, negligible here.
        downMat.uniforms.uLayer.value = s;
        drawQuad(downMat, lowA);
        const sl = sigma / 4;
        blurB.uniforms.uSize.value.set(lowW, lowH);
        blurB.uniforms.uSigma.value = sl;
        blurB.uniforms.uSrc.value = lowA.texture;
        blurB.uniforms.uDir.value.set(1 / lowW, 0);
        drawQuad(blurB, lowB);
        blurB.uniforms.uSrc.value = lowB.texture;
        blurB.uniforms.uDir.value.set(0, 1 / lowH);
        drawQuad(blurB, lowA);
        blurB.uniforms.uSrc.value = lowA.texture;
        blurB.uniforms.uSize.value.set(texW, texH);
        blurB.uniforms.uSigma.value = 0;       // pass-through: bilinear upsample
        drawQuad(blurB, blurred, s);
      }
    }

    renderer.autoClear = prevAuto;
    renderer.setClearColor(clearColor, prevAlpha);
    renderer.setRenderTarget(prevTarget);
  }

  // Per slice, over the pool inset from the walls: mean, min and max of the
  // sharp pattern, and of what stone receives (w x sharp + (1 - w) x blurred,
  // w = the unscattered share at that depth, from wFor(depth)). Green channel.
  // Reads back: debug use only.
  function readSlices(wFor = () => 1, inset = 0.12) {
    const bs = new Uint16Array(texW * texH * 4);
    const bb = new Uint16Array(texW * texH * 4);
    const out = [];
    const i0 = Math.floor(texW * inset);
    const j0 = Math.floor(texH * inset);
    const h = THREE.DataUtils.fromHalfFloat;
    for (let s = 0; s < SLICE_DEPTHS.length; s++) {
      renderer.setRenderTarget(sharp, s);   // attaches layer s; the read takes the attached layer
      renderer.readRenderTargetPixels(sharp, 0, 0, texW, texH, bs);
      renderer.setRenderTarget(blurred, s);
      renderer.readRenderTargetPixels(blurred, 0, 0, texW, texH, bb);
      const w = wFor(SLICE_DEPTHS[s]);
      const st = { sum: 0, min: Infinity, max: -Infinity };
      const rc = { min: Infinity, max: -Infinity };
      let n = 0;
      for (let j = j0; j < texH - j0; j++) {
        for (let i = i0; i < texW - i0; i++) {
          const k = (j * texW + i) * 4 + 1;
          const v = h(bs[k]);
          const r = w * v + (1 - w) * h(bb[k]);
          st.sum += v;
          st.min = Math.min(st.min, v);
          st.max = Math.max(st.max, v);
          rc.min = Math.min(rc.min, r);
          rc.max = Math.max(rc.max, r);
          n++;
        }
      }
      out.push({ depth: SLICE_DEPTHS[s], mean: st.sum / n, min: st.min, max: st.max, stoneMin: rc.min, stoneMax: rc.max });
    }
    renderer.setRenderTarget(null);
    return out;
  }

  // Reflected slices: mean, min, max over the pool inset from the walls (green).
  function readReflected(inset = 0.12) {
    const buf = new Uint16Array(reflW * reflH * 4);
    const h = THREE.DataUtils.fromHalfFloat;
    const i0 = Math.floor(reflW * inset);
    const j0 = Math.floor(reflH * inset);
    const out = [];
    for (let s = 0; s < REFL_HEIGHTS.length; s++) {
      renderer.setRenderTarget(reflected, s);
      renderer.readRenderTargetPixels(reflected, 0, 0, reflW, reflH, buf);
      let sum = 0;
      let min = Infinity;
      let max = -Infinity;
      let n = 0;
      for (let j = j0; j < reflH - j0; j++) {
        for (let i = i0; i < reflW - i0; i++) {
          const v = h(buf[(j * reflW + i) * 4 + 1]);
          sum += v;
          min = Math.min(min, v);
          max = Math.max(max, v);
          n++;
        }
      }
      out.push({ height: REFL_HEIGHTS[s], mean: sum / n, min, max });
    }
    renderer.setRenderTarget(null);
    return out;
  }

  return { sharp, smooth, blurred, reflected: reflBlurred, params, update, readSlices, readReflected, slices: SLICE_DEPTHS };
}
