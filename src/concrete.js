import * as THREE from 'three';

// Procedural concrete (reference/Concrete Floor, reference/Pillars): tileable
// albedo, normal and roughness textures generated on the GPU, ~1 mm per texel.
//
// Built from a height field in millimetres plus an albedo, both periodic over
// the tile so it repeats seamlessly:
//   grain       fine sand and cement paste, a few mm (fbm)
//   aggregate   pale and dark specks where stones reach the surface
//   bugholes    air voids against the form: sparse pits 1-6 mm across
//   cracks      hairline shrinkage cracks: thin grooves, domain-warped
//   stains      broad darker blotches and pale efflorescence
// and per variant:
//   floor       a trowelled slab: faint trowel sweeps, saw-cut control
//               joints at the tile edge (the scene maps 2.4 m per tile)
//   formwork    cast against boards: panel seams (grooves), each panel its
//               own tone with straight edges, vertical weathering streaks
//
// Albedo is linear (the targets are sRGB, so the hardware encodes it), with
// pale concrete at ~0.4-0.5.

const SIZE = 2048;

const vert = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';

const common = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform int uMode;        // 0 floor, 1 formwork
  uniform float uTileMM;    // tile size in mm

  // Periodic hashes and noise: every lattice is wrapped by its own period,
  // so the tile repeats seamlessly at every scale.
  float hash(vec2 p) {
    p = fract(p * vec2(0.1031, 0.1030));
    p += dot(p, p.yx + 33.33);
    return fract((p.x + p.y) * p.x);
  }
  vec2 hash2(vec2 p) {
    return vec2(hash(p), hash(p + 17.31));
  }
  float vnoise(vec2 x, float period) {
    vec2 i = floor(x);
    vec2 f = fract(x);
    vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    float a = hash(mod(i, period));
    float b = hash(mod(i + vec2(1, 0), period));
    float c = hash(mod(i + vec2(0, 1), period));
    float d = hash(mod(i + vec2(1, 1), period));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y) * 2.0 - 1.0;
  }
  // fbm over the unit tile: cells lattice cells across the tile at the
  // first octave, doubling per octave.
  float fbm(vec2 uv, float cells, int octaves) {
    float s = 0.0;
    float a = 0.5;
    float n = cells;
    for (int i = 0; i < 8; i++) {
      if (i >= octaves) break;
      s += a * vnoise(uv * n + float(i) * 13.7, n);
      n *= 2.0;
      a *= 0.5;
    }
    return s;
  }
  // Nearest feature point in a wrapped grid of cells cells: distance (in
  // cells) and the feature's random id.
  vec2 cellular(vec2 uv, float cells, float jitter) {
    vec2 x = uv * cells;
    vec2 i = floor(x);
    float best = 1e9;
    float id = 0.0;
    for (int y = -1; y <= 1; y++) {
      for (int xx = -1; xx <= 1; xx++) {
        vec2 c = i + vec2(xx, y);
        vec2 w = mod(c, cells);
        vec2 p = c + 0.5 + (hash2(w) - 0.5) * jitter;
        float d = length(x - p);
        if (d < best) { best = d; id = hash(w + 91.7); }
      }
    }
    return vec2(best, id);
  }

  // Distance to the nearest cell edge of a wrapped Voronoi grid (F2 - F1, in
  // cells): polygonal networks, the shape shrinkage cracks take.
  float voronoiEdge(vec2 uv, float cells) {
    vec2 x = uv * cells;
    vec2 i = floor(x);
    float f1 = 1e9;
    float f2 = 1e9;
    for (int y = -1; y <= 1; y++) {
      for (int xx = -1; xx <= 1; xx++) {
        vec2 c = i + vec2(xx, y);
        vec2 p = c + hash2(mod(c, cells));
        float d = length(x - p);
        if (d < f1) { f2 = f1; f1 = d; } else if (d < f2) { f2 = d; }
      }
    }
    return f2 - f1;
  }

  // Height (mm) and albedo (linear) at uv.
  void concrete(vec2 uv, out float h, out vec3 alb) {
    float mmPerUv = uTileMM;
    // Base tone: broad variation of the pour or the panels.
    float broad = fbm(uv + vec2(0.37, 0.11), 3.0, 4);
    float tone = 0.46 + 0.035 * broad;

    // Formwork: board/panel layout, 4 x 3 panels per tile, each its own tone
    // with straight edges; seams are shallow grooves with a lip.
    float seam = 0.0;
    if (uMode == 1) {
      vec2 panels = vec2(2.0, 4.0);
      vec2 pc = floor(uv * panels);
      float pTone = hash(mod(pc, panels) + 3.1);
      tone += 0.05 * (pTone - 0.5);
      vec2 f = fract(uv * panels);
      vec2 dEdge = min(f, 1.0 - f) / panels * mmPerUv;   // mm to the nearest seam
      float dSeam = min(dEdge.x, dEdge.y);
      seam = 1.0 - smoothstep(0.4, 1.4, dSeam);
      // Vertical weathering streaks: long thin runs, stronger toward the
      // top of each panel (water sheets off the edge above).
      float streak = vnoise(vec2(uv.x * 160.0, uv.y * 3.0), 160.0) * 0.5 + 0.5;
      streak = smoothstep(0.55, 0.95, streak) * (0.4 + 0.6 * f.y);
      tone -= 0.06 * streak;
    } else {
      // Saw-cut control joint along the tile edge (a slab every 2.4 m).
      vec2 dEdge = min(uv, 1.0 - uv) * mmPerUv;
      float dJoint = min(dEdge.x, dEdge.y);
      seam = 1.0 - smoothstep(1.5, 2.5, dJoint);
      // Trowel sweeps: faint overlapping arcs, a slightly polished tone.
      vec2 c1 = cellular(uv, 5.0, 0.8);
      float arc = abs(fract(c1.x * 3.0 + c1.y * 7.0) - 0.5);
      tone += 0.012 * (smoothstep(0.1, 0.0, arc) - 0.3) * (0.5 + 0.5 * fbm(uv, 6.0, 2));
    }

    // Grain: sand and paste, 1-8 mm.
    float grain = fbm(uv, uTileMM / 8.0, 3);
    h = 0.15 * grain;
    tone += 0.045 * grain;

    // Aggregate: sand and fine stones reaching the surface, ~3 mm apart,
    // 1-2 mm across; pale quartz and dark specks, slightly raised.
    vec2 ag = cellular(uv, uTileMM / 3.0, 1.0);
    float speck = 1.0 - smoothstep(0.18, 0.32, ag.x);
    float agTone = ag.y > 0.72 ? 0.12 : ag.y < 0.22 ? -0.11 : 0.02;
    tone += speck * agTone;
    h += 0.08 * speck;

    // Bugholes: ~1 in 12 cells of 18 mm holds a void 1-6 mm across.
    vec2 bh = cellular(uv, uTileMM / 18.0, 0.9);
    float bhR = mix(0.03, 0.17, fract(bh.y * 7.3));      // radius in cells
    float hole = (bh.y < 0.085) ? 1.0 - smoothstep(bhR * 0.6, bhR, bh.x) : 0.0;
    h -= 0.9 * hole;
    tone -= 0.2 * hole;

    // Hairline shrinkage cracks: the edges of a warped Voronoi network
    // (~30 cm cells), a fraction of a millimetre wide, only where a mask
    // lets them through, so they run in broken, branching lengths.
    vec2 w = uv + 0.012 * vec2(fbm(uv, 12.0, 4), fbm(uv + 5.2, 12.0, 4));
    float cells = floor(uTileMM / 300.0);
    float edgeMM = voronoiEdge(w, cells) * (uTileMM / cells);
    float crackRegion = smoothstep(0.1, 0.3, fbm(uv + 9.1, 3.0, 3)) * smoothstep(-0.1, 0.2, fbm(uv + 1.3, 20.0, 2));
    float crack = (1.0 - smoothstep(0.35, 1.3, edgeMM)) * crackRegion;
    h -= 0.4 * crack;
    tone -= 0.14 * crack;

    // Seams and joints.
    h -= 0.8 * seam;
    tone -= 0.1 * seam;

    // Stains: broad darker blotches; pale efflorescence patches.
    // Kept gentle: strong stains make the tile's repeat obvious from afar.
    float stain = smoothstep(0.1, 0.6, fbm(uv + 2.7, 3.0, 5));
    float efflo = smoothstep(0.3, 0.6, fbm(uv + 6.3, 5.0, 4));
    tone = tone * (1.0 - 0.07 * stain) + 0.04 * efflo;

    // Crevices hold dirt and are shaded: darken with depth.
    tone *= 1.0 - 0.25 * clamp(-h, 0.0, 1.0);
    alb = vec3(tone) * vec3(1.0, 0.99, 0.96);   // concrete greys lean faintly warm
  }
`;

// Pass 1: albedo (rgb) and height (a, mm, remapped to 0-1 over +/-2 mm).
const albedoFrag = common + /* glsl */ `
  void main() {
    float h;
    vec3 alb;
    concrete(vUv, h, alb);
    gl_FragColor = vec4(clamp(alb, 0.0, 1.0), 0.5 + h / 4.0);
  }
`;

// Pass 2: normal (tangent space) from the height's gradient, and roughness.
const detailFrag = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D uHeight;
  uniform float uTexelMM;
  uniform int uOut;          // 0 normal, 1 roughness
  float H(vec2 uv) { return (texture2D(uHeight, fract(uv)).a - 0.5) * 4.0; }
  void main() {
    vec2 t = vec2(1.0 / ${SIZE}.0);
    float hx = H(vUv + vec2(t.x, 0.0)) - H(vUv - vec2(t.x, 0.0));
    float hy = H(vUv + vec2(0.0, t.y)) - H(vUv - vec2(0.0, t.y));
    if (uOut == 0) {
      vec3 n = normalize(vec3(-hx / (2.0 * uTexelMM), -hy / (2.0 * uTexelMM), 1.0));
      gl_FragColor = vec4(n * 0.5 + 0.5, 1.0);
    } else {
      // Weathered concrete ~0.9; voids and grooves fully rough, the
      // trowelled or form-faced high points a little smoother.
      float h = H(vUv);
      float r = clamp(0.9 - 0.08 * clamp(h * 4.0, 0.0, 1.0) + 0.1 * clamp(-h, 0.0, 1.0), 0.0, 1.0);
      gl_FragColor = vec4(r, r, r, 1.0);
    }
  }
`;

// Returns { map, normalMap, roughnessMap } for `mode` 'floor' or 'formwork',
// tiling every `tileMetres`.
export function makeConcreteMaps(renderer, { mode = 'floor', tileMetres = 2.4 } = {}) {
  const opts = (srgb) => ({
    type: THREE.UnsignedByteType,
    depthBuffer: false,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.RepeatWrapping,
    wrapT: THREE.RepeatWrapping,
    colorSpace: srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace,
    anisotropy: Math.min(8, renderer.capabilities.getMaxAnisotropy()),
  });
  // Height pass at full precision (the normal is its derivative).
  const heightRT = new THREE.WebGLRenderTarget(SIZE, SIZE, {
    type: THREE.HalfFloatType, depthBuffer: false, wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping,
  });
  const albedoRT = new THREE.WebGLRenderTarget(SIZE, SIZE, opts(true));
  const normalRT = new THREE.WebGLRenderTarget(SIZE, SIZE, opts(false));
  const roughRT = new THREE.WebGLRenderTarget(SIZE, SIZE, opts(false));

  const tileMM = tileMetres * 1000;
  const scene = new THREE.Scene();
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
  quad.frustumCulled = false;
  scene.add(quad);

  const genMat = new THREE.ShaderMaterial({
    vertexShader: vert,
    fragmentShader: albedoFrag,
    uniforms: { uMode: { value: mode === 'formwork' ? 1 : 0 }, uTileMM: { value: tileMM } },
    depthTest: false,
    depthWrite: false,
  });
  const detailMat = new THREE.ShaderMaterial({
    vertexShader: vert,
    fragmentShader: detailFrag,
    uniforms: { uHeight: { value: heightRT.texture }, uTexelMM: { value: tileMM / SIZE }, uOut: { value: 0 } },
    depthTest: false,
    depthWrite: false,
  });

  const prev = renderer.getRenderTarget();
  quad.material = genMat;
  renderer.setRenderTarget(heightRT);
  renderer.render(scene, cam);
  renderer.setRenderTarget(albedoRT);
  renderer.render(scene, cam);
  quad.material = detailMat;
  renderer.setRenderTarget(normalRT);
  renderer.render(scene, cam);
  detailMat.uniforms.uOut.value = 1;
  renderer.setRenderTarget(roughRT);
  renderer.render(scene, cam);
  renderer.setRenderTarget(prev);

  heightRT.dispose();
  genMat.dispose();
  detailMat.dispose();
  quad.geometry.dispose();
  return { map: albedoRT.texture, normalMap: normalRT.texture, roughnessMap: roughRT.texture };
}
