import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import quadVert from './shaders/quad.vert.glsl?raw';
import simFrag from './shaders/sim.frag.glsl?raw';
import forcingFrag from './shaders/forcing.frag.glsl?raw';
import noiseGlsl from './shaders/noise.glsl?raw';
import transportFrag from './shaders/transport.frag.glsl?raw';
import clutterFrag from './shaders/clutter.frag.glsl?raw';
import aerationFrag from './shaders/aeration.frag.glsl?raw';
import eddyFrag from './shaders/eddy.frag.glsl?raw';
import filmCoordsFrag from './shaders/filmcoords.frag.glsl?raw';

THREE.ShaderChunk.water_noise = noiseGlsl;
// Stirring (eddy.frag.glsl): the stream function psi at cell corners. The
// includer declares uEddyPsi, uSize and uTexelM.
THREE.ShaderChunk.water_eddy = /* glsl */ `
float eddyPsi(ivec2 k) {
  if (k.x < 0 || k.y < 0 || k.x >= uSize.x || k.y >= uSize.y) return 0.0;
  return texelFetch(uEddyPsi, k, 0).r;
}
// Outward stirring velocity (m/s) through face o of cell c: the difference
// of the face's two corners, so a cell's four sum to exactly zero.
float eddyFlux(ivec2 c, ivec2 o) {
  // The face's two corners, ordered so the difference is the outward flux.
  ivec2 a = o.x > 0 ? c + ivec2(1, 1) : o.x < 0 ? c : o.y > 0 ? c + ivec2(0, 1) : c + ivec2(1, 0);
  ivec2 b = o.x > 0 ? c + ivec2(1, 0) : o.x < 0 ? c + ivec2(0, 1) : o.y > 0 ? c + ivec2(1, 1) : c;
  return (eddyPsi(a) - eddyPsi(b)) / uTexelM;
}
`;

export const MAX_IMPULSES = 32;
const MAX_PRESSURE = 4;
const FILM_COORD_PERIOD = 10;   // s: each film-coordinate layer's life (filmcoords.frag.glsl)
const GRAVITY = 9.81;
const RHO = 1000;              // kg/m^3
// Integral of the impulse profile (1 - smoothstep(0, 1, r / a)) over the
// plane, in units of a^2: 2 pi (1/2 - 3/4 + 2/5).
const PROFILE_AREA = 0.3 * Math.PI;
const MAX_QUEUED = 512;
const KR = 7;                  // kernel radius in texels (circular, within 15 x 15), as sim.frag.glsl
const KW = 2 * KR + 1;

// Half-float targets need one of these in WebGL2 (handoff §16.7).
export function supportsHalfFloatTargets(renderer) {
  return renderer.extensions.has('EXT_color_buffer_float') ||
         renderer.extensions.has('EXT_color_buffer_half_float');
}

// The iWave vertical-derivative kernel: a radially symmetric kernel on a
// circular footprint (a square one leaves a square halo around every ring)
// whose discrete Fourier response best matches |k| (texel units), fitted by
// weighted least squares over the frequency square. Weighted toward relative
// accuracy at long wavelengths, which carry most of the visible motion; zero
// response at k = 0 is enforced, so the kernel moves water around without
// raising or lowering the mean. Returns the kernel and the phase-speed error
// sqrt(K(k) / |k|) - 1 at a few wavelengths, along an axis and a diagonal.
function fitKernel() {
  const classes = [];
  for (let a = 0; a <= KR; a++) for (let b = 0; b <= a; b++) if (a * a + b * b <= (KR + 0.5) ** 2) classes.push([a, b]);
  const members = classes.map(([a, b]) => {
    const set = new Set();
    for (const [x, y] of [[a, b], [b, a]]) {
      for (const sx of [-1, 1]) for (const sy of [-1, 1]) set.add(`${sx * x},${sy * y}`);
    }
    return [...set].map((s) => s.split(',').map(Number));
  });
  const basis = (kx, ky) => members.map((m) => m.reduce((sum, [x, y]) => sum + Math.cos(kx * x + ky * y), 0));

  const n = classes.length;
  const A = Array.from({ length: n }, () => new Float64Array(n));
  const b = new Float64Array(n);
  const add = (row, target, w) => {
    for (let i = 0; i < n; i++) {
      b[i] += w * row[i] * target;
      for (let j = 0; j < n; j++) A[i][j] += w * row[i] * row[j];
    }
  };
  const S = 64;
  for (let iy = 0; iy <= S; iy++) {
    for (let ix = 0; ix <= S; ix++) {
      const kx = (ix / S) * Math.PI;
      const ky = (iy / S) * Math.PI;
      const k = Math.hypot(kx, ky);
      if (k === 0) continue;
      // Relative error weighting below k = 2.5 (wavelengths over 2.5 texels);
      // the shortest waves on the grid matter little and can't be fitted well.
      const w = (k <= 2.5 ? 1 : 0.05) / Math.max(k, 0.15) ** 2;
      add(basis(kx, ky), k, w);
    }
  }
  add(basis(0, 0), 0, 1e6);
  for (let i = 0; i < n; i++) A[i][i] += 1e-9;

  // Gaussian elimination with partial pivoting.
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    [A[col], A[piv]] = [A[piv], A[col]];
    [b[col], b[piv]] = [b[piv], b[col]];
    for (let r = col + 1; r < n; r++) {
      const f = A[r][col] / A[col][col];
      for (let c = col; c < n; c++) A[r][c] -= f * A[col][c];
      b[r] -= f * b[col];
    }
  }
  const coef = new Float64Array(n);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r];
    for (let c = r + 1; c < n; c++) s -= A[r][c] * coef[c];
    coef[r] = s / A[r][r];
  }

  const kernel = new Float32Array(KW * KW);
  members.forEach((m, ci) => {
    for (const [x, y] of m) kernel[(y + KR) * KW + (x + KR)] = coef[ci];
  });
  const response = (kx, ky) => basis(kx, ky).reduce((s, v, i) => s + v * coef[i], 0);
  const error = [8, 4, 3, 2.5].map((texels) => {
    const k = (2 * Math.PI) / texels;   // wavelength in texels
    const axis = Math.sqrt(response(k, 0) / k) - 1;
    const diag = Math.sqrt(response(k / Math.SQRT2, k / Math.SQRT2) / k) - 1;
    return { texels, axis, diag };
  });
  const long = [64, 32, 16].map((texels) => {
    const k = (2 * Math.PI) / texels;
    return { texels, axis: Math.sqrt(response(k, 0) / k) - 1, diag: 0 };
  });
  let maxResponse = 0;
  for (let iy = 0; iy <= S; iy++) {
    for (let ix = 0; ix <= S; ix++) maxResponse = Math.max(maxResponse, response((ix / S) * Math.PI, (iy / S) * Math.PI));
  }
  // Low-k curvature: at long wavelengths the kernel acts as shallow water
  // this many texels deep.
  const alpha = response(0.01, 0) / 1e-4;
  return { kernel, error: [...long, ...error], maxResponse, alpha };
}

// Persistent world-space height field for one pool, stepped on a fixed clock.
export class WaveSim {
  constructor(renderer, { poolWidth, poolDepth, texelsPerMetre, mask }) {
    this.renderer = renderer;
    this.width = Math.round(poolWidth * texelsPerMetre);
    this.height = Math.round(poolDepth * texelsPerMetre);
    this.poolSize = new THREE.Vector2(poolWidth, poolDepth);
    this.metresPerTexel = 1 / texelsPerMetre;

    this.params = {
      damping: 0.15,         // 1/s on the vertical velocity (amplitude half-life 2 ln2 / damping, ~9 s):
                             // surface-film damping of 10-30 cm waves on still water is ~0.05-0.2/s
      gridDamping: 0.0015,   // k^4 damping of waves near the grid's shortest, per 1/120 s (see sim.frag.glsl)
      maxWadeSpeed: 1.2,     // m/s: above this a leg splashes, which the linear model can't do; its head saturates here
      plantTime: 0.1,        // s for a leg to go in or come out of the water
      breakOnset: 0.3,       // surface slope where short waves start to break
      breakFull: 0.45,       // the Stokes limit: slope of a 120-degree crest
      breakRate: 20,         // 1/s: vertical motion lost where fully breaking (~a tenth of a period at 20 cm)
      levelTime: 2,          // s: numerical volume drift is eased back to rest over this
      longWave: true,        // shallow-water bulk (sloshing, swells travel at sqrt(g h))
      eddy: 0.08,            // m: size of the energy-carrying eddies near the surface
      turbForcing: 1.0,      // x rho u'^2: how hard the eddies push the surface
      breakToTurb: 1.0,      // share of the energy breaking removes that turns into turbulence
      wakeTime: 0.05,        // s: how fast a leg's wake stirs the water up to its level
      breeze: 0.0008,        // m: air-pressure head of the 40 cm band. Measured: steady resolved rms slope 0.025
                             // (0.0012 gave 0.037 at 24-72 s), the grid-resolved part of light-air roughness
      windSpeed: 1.0,        // m/s: light air, what carries the gust patches
      windAngle: 30,         // degrees, the direction the breeze blows toward
      rate: 90,              // fixed steps per second (the display blends between steps: alpha)
      substeps: 1,
      windDrift: 0.03,       // share of the wind speed the top millimetres move at (Wu 1975)
      filmSpread: 0.0002,    // m^2/s per unit film: how fast it spreads back into open water (a cohesive scum barely creeps; 0.001 flooded its own gaps in seconds)
      filmStiff: 0.05,       // m^2/s per unit film past full cover: a pressed mat pushing back
      prestirSpeed: 0.25,    // m/s: eddies stirring a freshly laid scum before it's seen
      prestirTime: 8,        // s of that stirring (sim time, run at load, not shown)
      filmGrip: 0.15,        // share of the wind drift a dense scum mat keeps (it's cohesive and pinned)
      siltSettle: 0.003,     // m/s: settling velocity of the stirred silt (~coarse silt): ~1 min per 0.2 m of depth
      siltStir: 400,         // g/m^3 per s per m/s: a leg dragged through the bed's silt
      siltPuff: 150,         // g/m^3 at the centre of a footfall's puff, per 0.5 N s
      foamYield: 0.04,       // foam cover per J/m^2 dissipated into entrained air (bubble-layer surface energy x breaking efficiency)
      breakDepth: 0.04,      // m: depth the breaking loss is spread over (the grid's shortest waves reach ~1/k)
      foamSpread: 0.0005,    // m^2/s: foam rafts spreading apart (a packed patch widens ~5 cm in 2 s)
      foamCollapse: 1.5,     // s: packed froth collapses to lace (df/dt = -f^2 / this at full cover)
      wakeFollow: 0.4,       // share of a leg's velocity its near wake is dragged along at
      filmClear: 0.15,       // m: churned water pushes film away at -this x grad(u'); 0.05 left a fast (4-10 m/s) wade's path only thinned (scripts/filmclear.mjs)
      driftLeak: 1.0,        // s: surface velocity the waves don't sustain leaks away over this
      eddyStir: 1.0,         // rms stirring speed of the eddies, x u' (eddy.frag.glsl)
      largeEddy: 0.3,        // m: the slow eddies a wake leaves turning for seconds
      shedding: 0.25,        // lateral speed of a moving leg's shed vortices, x its speed
      airRise: 0.025,        // m/s: entrained bubbles' rise speed. Air trapped in turbid, organic water breaks into
                             // fine bubbles (0.1-0.3 mm, ~1-3 cm/s): foam comes up over seconds, thin and uneven
      fineRise: 0.01,        // m/s: fine (~0.2 mm) bubbles' rise speed: they linger, milky
      plungeDepth: 0.1,      // m: how deep splashes and breaking take the air (or the column, if shallower)
      legU0: 1.0,            // m/s: a leg (~10 cm across) starts trapping air near Froude 1, U ~ sqrt(g d)
      legFoam: 0.5,          // foam cover per s per (m/s)^2 above onset, at the wake's centre
      legSat: 4.0,           // m/s: past this a leg's ventilated wake mostly lengthens; its air rate saturates
                             // (at 3 m/s: 0.65 of the unsaturated rate; legFoam 0.5 was tuned live without it)
      wallW0: 0.05,          // m/s: vertical surface speed where waves slapping stone start trapping air
      wallFoam: 20,          // foam cover per s per (m/s)^2 above onset
      oilSpread: 2e-7,       // m^2/s per nm: a sheen spreads ~10 cm a minute and stays patchy
      foamLife: 20,          // s: bubble lifetime; algae and organics stabilise foam (clean water: ~1-3 s)
      boundary: 'reflective',
      absorbWidth: 8,
      absorbStrength: 0.2,
    };

    const fit = fitKernel();
    this.kernelFit = fit;
    console.log('[iwave] phase-speed error, sqrt(K/|k|) - 1, by wavelength:\n' + fit.error
      .map((e) => `  ${String(e.texels).padStart(3)} texels (${(e.texels * this.metresPerTexel * 100).toFixed(1)} cm): `
        + `axis ${(e.axis * 100).toFixed(2)}%${e.texels <= 8 ? `, diagonal ${(e.diag * 100).toFixed(2)}%` : ''}`)
      .join('\n'));

    // Full float where it can be rendered to and filtered: half float's
    // precision (~1e-5 near a 1 cm wave) swallows the smallest ripples and
    // the volume correction's per-step nudges.
    const fullFloat = renderer.extensions.has('EXT_color_buffer_float') && renderer.extensions.has('OES_texture_float_linear');
    this.stateType = fullFloat ? 'float32' : 'float16';
    const rtOptions = {
      type: fullFloat ? THREE.FloatType : THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    };
    console.log(`[iwave] state texture: ${this.stateType}`);
    this.read = new THREE.WebGLRenderTarget(this.width, this.height, rtOptions);
    this.write = new THREE.WebGLRenderTarget(this.width, this.height, rtOptions);
    this.forcing = new THREE.WebGLRenderTarget(this.width, this.height, {
      ...rtOptions, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
    });

    const size = new THREE.Vector2(this.width, this.height);
    this.impulseData = new Float32Array(MAX_IMPULSES * 4);
    this.pressureData = new Float32Array(MAX_PRESSURE * 4);
    this.pressureVelData = new Float32Array(MAX_PRESSURE * 4);
    this.shedPhaseData = new Float32Array(MAX_PRESSURE);
    this.amplitude = 0.135;  // metres per height unit, set by the renderer's amplitude

    this.simMat = new THREE.ShaderMaterial({
      vertexShader: quadVert,
      fragmentShader: simFrag,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        uState: { value: null },
        uForcing: { value: this.forcing.texture },
        uSize: { value: size },
        uKernel: { value: fit.kernel },
        uCoeff: { value: 0 },
        uDamp: { value: 0 },
        uHyper: { value: 0 },
        uSlopeScale: { value: 0 },
        uBreakOnset: { value: 0.3 },
        uBreakFull: { value: 0.45 },
        uBreakDamp: { value: 0 },
        uBoundary: { value: 0 },
        uAbsorbWidth: { value: 8 },
        uAbsorbStrength: { value: 0.2 },
      },
    });

    this.forcingMat = new THREE.ShaderMaterial({
      vertexShader: quadVert,
      fragmentShader: forcingFrag,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        uMask: { value: mask },
        uSize: { value: size },
        uPoolSize: { value: this.poolSize },
        uAmp: { value: this.amplitude },
        uPressure: { value: this.pressureData },
        uPressureVel: { value: this.pressureVelData },
        uPressureCount: { value: 0 },
        uImpulses: { value: this.impulseData },
        uImpulseCount: { value: 0 },
        uBreeze: { value: 0 },
        uWindSpeed: { value: 1 },
        uWindDir: { value: new THREE.Vector2(1, 0) },
        uTime: { value: 0 },
        uState: { value: null },
        uTurbForcing: { value: 1 },
        uShelter: { value: null },
        uShelterAmount: { value: 1 },
        uEddy: { value: 0.08 },
      },
    });

    // Surface transport (transport.frag.glsl): RG surface velocity, B film,
    // A foam. Ping-pong at the sim's resolution, stepped after the solver.
    this.transportRead = new THREE.WebGLRenderTarget(this.width, this.height, rtOptions);
    this.transportWrite = new THREE.WebGLRenderTarget(this.width, this.height, rtOptions);
    const fu0 = this.forcingMat.uniforms;
    this.transportMat = new THREE.ShaderMaterial({
      vertexShader: quadVert,
      fragmentShader: transportFrag,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        uTransport: { value: null },
        uState: { value: null },
        uForcing: { value: this.forcing.texture },
        uSize: { value: size },
        uPoolSize: { value: this.poolSize },
        uAmp: { value: this.amplitude },
        uTexelM: { value: this.metresPerTexel },
        uDt: { value: 0 },
        uDamp: { value: 0 },
        uWindDir: fu0.uWindDir,
        uWindSpeed: fu0.uWindSpeed,
        uTime: { value: 0 },
        uShelter: fu0.uShelter,
        uShelterAmount: fu0.uShelterAmount,
        uPatchiness: { value: 1 },
        uWindDrift: { value: 0.03 },
        uFilmSpread: { value: 0.001 },
        uFilmStiff: { value: 0.05 },
        uAeration: { value: null },
        uFoamLife: { value: 20 },
        uFoamSpread: { value: 0.0005 },
        uFoamCollapse: { value: 1.5 },
        uPressure: fu0.uPressure,
        uPressureVel: fu0.uPressureVel,
        uPressureCount: fu0.uPressureCount,
        uWakeFollow: { value: 0.4 },
        uFilmClear: { value: 0.15 },
        uFilmGrip: { value: 0.15 },
        uDriftLeak: { value: 1.0 },
        uEddy: { value: 0.08 },
      },
    });

    // Stirring (eddy.frag.glsl): R stream function at cell corners, GB the
    // column-mean velocity silt moves with. Read by the transport, the
    // silt/oil pass and the floating debris.
    this.eddyRead = new THREE.WebGLRenderTarget(this.width, this.height, rtOptions);
    this.eddyWrite = new THREE.WebGLRenderTarget(this.width, this.height, rtOptions);
    this.eddyU = { value: this.eddyRead.texture };   // shared by every reader, swapped each step
    this.eddyMat = new THREE.ShaderMaterial({
      vertexShader: quadVert,
      fragmentShader: eddyFrag,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        uState: { value: null },
        uEddyPrev: { value: null },
        uForcing: { value: this.forcing.texture },
        uTransport: { value: null },
        uSize: { value: size },
        uTexelM: { value: this.metresPerTexel },
        uDt: { value: 0 },
        uEddy: { value: 0.08 },
        uLargeEddy: { value: 0.3 },
        uLargeShare: { value: 0.1 },   // wake swirl speeds a few diameters back are ~0.1-0.15 U
        uStir: { value: 1 },
        uShed: { value: 0.25 },
        uStrouhal: { value: 0.2 },
        uTime: { value: 0 },
        uPressure: fu0.uPressure,
        uPressureVel: fu0.uPressureVel,
        uShedPhase: { value: this.shedPhaseData },
        uPrestir: { value: 0 },
        uPressureCount: fu0.uPressureCount,
      },
    });
    this.transportMat.uniforms.uEddyPsi = this.eddyU;

    // Advected texture coordinates for the film's detail (filmcoords.frag.glsl):
    // two layers, reset in turn every FILM_COORD_PERIOD s.
    this.coordRead = new THREE.WebGLRenderTarget(this.width, this.height, rtOptions);
    this.coordWrite = new THREE.WebGLRenderTarget(this.width, this.height, rtOptions);
    this.coordU = { value: this.coordRead.texture };   // shared by the film's readers
    this.coordW = { value: new THREE.Vector2(1, 0) };  // blend weights of layers A, B
    this.coordInit = true;
    this.coordMat = new THREE.ShaderMaterial({
      vertexShader: quadVert,
      fragmentShader: filmCoordsFrag,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        uCoords: { value: null },
        uTransport: { value: null },
        uClutter: { value: null },
        uEddyPsi: this.eddyU,
        uForcing: { value: this.forcing.texture },
        uSize: { value: size },
        uPoolSize: { value: this.poolSize },
        uTexelM: { value: this.metresPerTexel },
        uDt: { value: 0 },
        uWindDrift: { value: new THREE.Vector2() },
        uReset: { value: new THREE.Vector2() },
        uFilmGrip: { value: 0.15 },
        uInit: { value: 1 },
      },
    });

    // Suspended silt (clutter.frag.glsl): R silt g/m^3, G reserved (oil).
    this.clutterRead = new THREE.WebGLRenderTarget(this.width, this.height, rtOptions);
    this.clutterWrite = new THREE.WebGLRenderTarget(this.width, this.height, rtOptions);
    this.puffData = new Float32Array(MAX_IMPULSES * 4);
    this.clutterMat = new THREE.ShaderMaterial({
      vertexShader: quadVert,
      fragmentShader: clutterFrag,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        uClutter: { value: null },
        uTransport: { value: null },
        uState: { value: null },
        uForcing: { value: this.forcing.texture },
        uDepth: { value: null },
        uSize: { value: size },
        uPoolSize: { value: this.poolSize },
        uTexelM: { value: this.metresPerTexel },
        uDt: { value: 0 },
        uEddy: { value: 0.08 },
        uSettle: { value: 0.003 },
        uStirRate: { value: 400 },
        uPressure: fu0.uPressure,
        uPressureVel: fu0.uPressureVel,
        uPressureCount: fu0.uPressureCount,
        uPuffs: { value: this.puffData },
        uPuffCount: { value: 0 },
        uSiltPuff: { value: 150 },
        uWindDir: fu0.uWindDir,
        uWindSpeed: fu0.uWindSpeed,
        uTime: { value: 0 },
        uShelter: fu0.uShelter,
        uShelterAmount: fu0.uShelterAmount,
        uPatchiness: this.transportMat.uniforms.uPatchiness,
        uWindDrift: this.transportMat.uniforms.uWindDrift,
        uOilSpread: { value: 2e-7 },
        uEddyPsi: this.eddyU,
      },
    });

    // Entrained air (aeration.frag.glsl): R air, G crater mask, B surfaced
    // this step (the foam source). Stepped before the transport.
    this.aerationRead = new THREE.WebGLRenderTarget(this.width, this.height, rtOptions);
    this.aerationWrite = new THREE.WebGLRenderTarget(this.width, this.height, rtOptions);
    this.splashData = new Float32Array(MAX_IMPULSES * 4);
    this.aerationMat = new THREE.ShaderMaterial({
      vertexShader: quadVert,
      fragmentShader: aerationFrag,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        uAeration: { value: null },
        uTransport: { value: null },
        uState: { value: null },
        uForcing: { value: this.forcing.texture },
        uSize: { value: size },
        uPoolSize: { value: this.poolSize },
        uTexelM: { value: this.metresPerTexel },
        uDt: { value: 0 },
        uAmp: { value: this.amplitude },
        uYield: { value: 0.04 },
        uBreakDepth: { value: 0.04 },
        uBreakOnset: { value: 0.3 },
        uBreakFull: { value: 0.45 },
        uRiseSpeed: { value: 0.025 },
        uFineRise: { value: 0.01 },
        uPlunge: { value: 0.1 },
        uDepth: { value: null },
        uLegU0: { value: 1.0 },
        uLegGain: { value: 0.5 },
        uLegSat: { value: 4.0 },
        uWallW0: { value: 0.05 },
        uWallGain: { value: 20 },
        uPressure: fu0.uPressure,
        uPressureVel: fu0.uPressureVel,
        uPressureCount: fu0.uPressureCount,
        uSplash: { value: this.splashData },
        uSplashCount: { value: 0 },
      },
    });

    // Volume: sum the heights over the water in two passes (16 x 16 blocks,
    // then the blocks), entirely on the GPU, for the solver to read.
    const fOpts = { type: THREE.FloatType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter };
    const bw = Math.ceil(this.width / 16);
    const bh = Math.ceil(this.height / 16);
    this.volBlocks = new THREE.WebGLRenderTarget(bw, bh, fOpts);
    this.volume = new THREE.WebGLRenderTarget(1, 1, fOpts);
    this.volBlockMat = new THREE.ShaderMaterial({
      vertexShader: quadVert,
      fragmentShader: `
        precision highp float;
        uniform sampler2D uState;
        uniform sampler2D uForcing;
        uniform ivec2 uSize;
        void main() {
          ivec2 o = ivec2(gl_FragCoord.xy) * 16;
          vec2 acc = vec2(0.0);
          for (int j = 0; j < 16; j++) {
            for (int i = 0; i < 16; i++) {
              ivec2 p = o + ivec2(i, j);
              if (p.x >= uSize.x || p.y >= uSize.y) continue;
              float w = texelFetch(uForcing, p, 0).g > 0.5 ? 1.0 : 0.0;
              acc += vec2(texelFetch(uState, p, 0).r * w, w);
            }
          }
          gl_FragColor = vec4(acc, 0.0, 0.0);
        }`,
      uniforms: {
        uState: { value: null },
        uForcing: { value: this.forcing.texture },
        uSize: { value: size },
      },
      depthTest: false,
      depthWrite: false,
    });
    this.volSumMat = new THREE.ShaderMaterial({
      vertexShader: quadVert,
      fragmentShader: `
        precision highp float;
        uniform sampler2D uBlocks;
        uniform ivec2 uBlockSize;
        void main() {
          vec2 acc = vec2(0.0);
          for (int j = 0; j < 64; j++) {
            if (j >= uBlockSize.y) break;
            for (int i = 0; i < 64; i++) {
              if (i >= uBlockSize.x) break;
              acc += texelFetch(uBlocks, ivec2(i, j), 0).rg;
            }
          }
          gl_FragColor = vec4(acc, 0.0, 0.0);
        }`,
      uniforms: {
        uBlocks: { value: this.volBlocks.texture },
        uBlockSize: { value: new THREE.Vector2(bw, bh) },
      },
      depthTest: false,
      depthWrite: false,
    });
    this.simMat.uniforms.uVolume = { value: this.volume.texture };
    this.simMat.uniforms.uLevelRelax = { value: 0 };

    // Long waves: the surface (minus any held depression) averaged down to
    // quarter resolution over the water, then Gaussian-blurred at two widths.
    // Widths fitted to the exact dispersion, g k tanh(k h): best ~22 cm in
    // 16 cm of water, ~44 cm in 85 cm; the solver blends between them by
    // local depth. Normalised by the water fraction, so walls and pillars
    // neither leak nor pull the level down.
    const cw = Math.ceil(this.width / 4);
    const ch = Math.ceil(this.height / 4);
    const cOpts = { type: THREE.FloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter };
    this.bulkDown = new THREE.WebGLRenderTarget(cw, ch, cOpts);
    this.bulkTmp = new THREE.WebGLRenderTarget(cw, ch, cOpts);
    this.bulkA = new THREE.WebGLRenderTarget(cw, ch, cOpts);
    this.bulkB = new THREE.WebGLRenderTarget(cw, ch, cOpts);
    this.bulkDownMat = new THREE.ShaderMaterial({
      vertexShader: quadVert,
      fragmentShader: `
        precision highp float;
        uniform sampler2D uState;
        uniform sampler2D uForcing;
        uniform ivec2 uSize;
        void main() {
          ivec2 o = ivec2(gl_FragCoord.xy) * 4;
          float sum = 0.0;
          float w = 0.0;
          for (int j = 0; j < 4; j++) {
            for (int i = 0; i < 4; i++) {
              ivec2 p = min(o + ivec2(i, j), uSize - 1);
              vec4 f = texelFetch(uForcing, p, 0);
              float water = f.g > 0.5 ? 1.0 : 0.0;
              sum += water * (texelFetch(uState, p, 0).r - f.r);
              w += water;
            }
          }
          // R: sum of water heights, G: water texels (for normalising later).
          gl_FragColor = vec4(sum, w, 0.0, 0.0);
        }`,
      uniforms: { uState: { value: null }, uForcing: { value: this.forcing.texture }, uSize: { value: size } },
      depthTest: false,
      depthWrite: false,
    });
    const blurFrag = (final) => `
      precision highp float;
      uniform sampler2D uSrc;
      uniform ivec2 uCoarse;
      uniform ivec2 uDir;
      uniform float uSigma;   // coarse texels
      void main() {
        ivec2 c = ivec2(gl_FragCoord.xy);
        vec2 acc = vec2(0.0);
        int r = int(ceil(3.0 * uSigma));
        for (int i = -24; i <= 24; i++) {
          if (i < -r || i > r) continue;
          ivec2 p = c + uDir * i;
          if (p.x < 0 || p.y < 0 || p.x >= uCoarse.x || p.y >= uCoarse.y) continue;
          float g = exp(-0.5 * float(i * i) / (uSigma * uSigma));
          acc += g * texelFetch(uSrc, p, 0).rg;
        }
        ${final ? 'gl_FragColor = vec4(acc.x / max(acc.y, 1e-6), 0.0, 0.0, 0.0);' : 'gl_FragColor = vec4(acc, 0.0, 0.0);'}
      }`;
    const blurUniforms = () => ({
      uSrc: { value: null },
      uCoarse: { value: new THREE.Vector2(cw, ch) },
      uDir: { value: new THREE.Vector2(1, 0) },
      uSigma: { value: 1 },
    });
    this.bulkBlurX = new THREE.ShaderMaterial({ vertexShader: quadVert, fragmentShader: blurFrag(false), uniforms: blurUniforms(), depthTest: false, depthWrite: false });
    this.bulkBlurY = new THREE.ShaderMaterial({ vertexShader: quadVert, fragmentShader: blurFrag(true), uniforms: blurUniforms(), depthTest: false, depthWrite: false });
    this.bulkSigmas = [0.22 / this.metresPerTexel / 4, 0.44 / this.metresPerTexel / 4];   // coarse texels
    Object.assign(this.simMat.uniforms, {
      uBulkA: { value: this.bulkA.texture },
      uBulkB: { value: this.bulkB.texture },
      uDepth: { value: null },
      uAlpha: { value: fit.alpha },
      uDepthBlend: { value: new THREE.Vector2(0.16, 0.85) },
      uLongWave: { value: 1 },
    });
    console.log(`[iwave] kernel's own long-wave depth ${(fit.alpha * this.metresPerTexel * 100).toFixed(1)} cm; `
      + `bulk low-pass widths ${this.bulkSigmas.map((s) => (s * 4 * this.metresPerTexel * 100).toFixed(0)).join(' / ')} cm`);
    Object.assign(this.simMat.uniforms, {
      uAmpM: { value: 0 },
      uDt: { value: 0 },
      uTexelM: { value: this.metresPerTexel },
      uEddy: { value: 0.08 },
      uBreakToTurb: { value: 1 },
      uWakeRate: { value: 0 },
    });

    this.quad = new FullScreenQuad(this.simMat);
    this.queue = [];
    this.pressure = new Map();
    this.accumulator = 0;
    this.time = 0;
    this.liftSerial = 0;
    this.stepsLastFrame = 0;
    this.clear();
  }

  get texture() {
    return this.read.texture;
  }

  get transportTexture() {
    return this.transportRead.texture;
  }

  get clutterTexture() {
    return this.clutterRead.texture;
  }

  // The film's advected coordinates and their layer weights (uniforms kept
  // current each step).
  get filmCoordsUniform() {
    return this.coordU;
  }

  get filmCoordWeights() {
    return this.coordW;
  }

  // The stirring texture's uniform (eddy.frag.glsl), kept current each step.
  get eddyUniform() {
    return this.eddyU;
  }

  get fixedDt() {
    return 1 / this.params.rate;
  }

  get substepDt() {
    return this.fixedDt / this.params.substeps;
  }

  // Stability of the leapfrog step: omega_max * dt must stay under 2. The
  // fastest wave on the grid has omega^2 = g * max|K| / dx.
  // Sleep: a pool nobody can see stops stepping. On waking, the waves it
  // would have had are damped as they would have been (vertical velocity
  // damping: amplitude falls as exp(-damping t / 2)); turbulence is gone.
  sleep() {
    if (this.asleep) return;
    this.asleep = true;
    this.sleptAt = performance.now();
  }

  wake() {
    if (!this.asleep) return;
    this.asleep = false;
    const t = Math.min((performance.now() - this.sleptAt) / 1000, 600);
    this.accumulator = 0;
    if (t < 0.05) return;
    if (!this.settleMat) {
      this.settleMat = new THREE.ShaderMaterial({
        vertexShader: quadVert,
        fragmentShader: `
          precision highp float;
          uniform sampler2D uState;
          uniform float uK;
          void main() {
            vec4 s = texelFetch(uState, ivec2(gl_FragCoord.xy), 0);
            gl_FragColor = vec4(s.rg * uK, 0.0, s.a);
          }`,
        uniforms: { uState: { value: null }, uK: { value: 1 } },
        depthTest: false,
        depthWrite: false,
      });
    }
    this.settleMat.uniforms.uK.value = Math.exp(-0.5 * this.params.damping * t);
    this._pass(this.settleMat);
    this._ageFloating(t);
    this.time += t;
  }

  // What floats and what's suspended, aged by t seconds asleep with the same
  // laws the passes use: foam bursts (exp(-t / lifetime)), surface velocity
  // and the smoothed drift damp as the waves do, silt settles out of each
  // column (exp(-w_s t / depth)), entrained air rises out (exp(-t v / h),
  // what surfaced joining the foam); film and oil don't decay.
  _ageFloating(t) {
    if (!this.ageMat) {
      this.ageMat = new THREE.ShaderMaterial({
        vertexShader: quadVert,
        fragmentShader: `
          precision highp float;
          uniform sampler2D uTransport;
          uniform sampler2D uClutter;
          uniform sampler2D uDepth;
          uniform ivec2 uSize;
          uniform sampler2D uAeration;
          uniform int uWhich;       // 0 transport, 1 clutter, 2 aeration
          uniform float uKCoarse;   // air left after t (coarse, fine)
          uniform float uKFine;
          uniform float uKFoam;
          uniform float uKVel;
          uniform float uSettleT;   // w_s t (m)
          uniform float uH;         // m: plunge depth, for the air's rise
          void main() {
            ivec2 c = ivec2(gl_FragCoord.xy);
            if (uWhich == 0) {
              // Air that surfaced while asleep became foam, then aged with it
              // (approximately: as if it all surfaced at the start).
              vec4 tr = texelFetch(uTransport, c, 0);
              vec4 ae = texelFetch(uAeration, c, 0);
              float surfaced = ae.r * (1.0 - uKCoarse) + ae.a * (1.0 - uKFine);
              gl_FragColor = vec4(tr.rg * uKVel, tr.b, (tr.a + surfaced) * uKFoam);
            } else if (uWhich == 2) {
              vec4 ae = texelFetch(uAeration, c, 0);
              gl_FragColor = vec4(ae.r * uKCoarse, ae.g * uKVel, 0.0, ae.a * uKFine);
            } else {
              vec4 cl = texelFetch(uClutter, c, 0);
              float h = max(texture(uDepth, (vec2(c) + 0.5) / vec2(uSize)).r, 0.02);
              gl_FragColor = vec4(cl.r * exp(-uSettleT / h), cl.g, cl.ba * uKVel);
            }
          }`,
        uniforms: {
          uTransport: { value: null },
          uClutter: { value: null },
          uDepth: { value: null },
          uSize: { value: new THREE.Vector2(this.width, this.height) },
          uAeration: { value: null },
          uWhich: { value: 0 },
          uKCoarse: { value: 1 },
          uKFine: { value: 1 },
          uH: { value: 0.1 },
          uKFoam: { value: 1 },
          uKVel: { value: 1 },
          uSettleT: { value: 0 },
        },
        depthTest: false,
        depthWrite: false,
      });
    }
    const u = this.ageMat.uniforms;
    const p = this.params;
    u.uKFoam.value = Math.exp(-t / Math.max(p.foamLife, 1e-3));
    u.uKVel.value = Math.exp(-p.damping * t);
    u.uSettleT.value = p.siltSettle * t;
    u.uDepth.value = this.simMat.uniforms.uDepth.value;
    // Air rises out on its own clock (plunge depth / rise speed): a short
    // sleep keeps some, a long one none, with no pop at the switch.
    u.uKCoarse.value = Math.exp(-t * p.airRise / p.plungeDepth);
    u.uKFine.value = Math.exp(-t * p.fineRise / p.plungeDepth);
    u.uAeration.value = this.aerationRead.texture;
    u.uWhich.value = 0;
    u.uTransport.value = this.transportRead.texture;
    this._render(this.ageMat, this.transportWrite);
    [this.transportRead, this.transportWrite] = [this.transportWrite, this.transportRead];
    u.uWhich.value = 1;
    u.uClutter.value = this.clutterRead.texture;
    this._render(this.ageMat, this.clutterWrite);
    [this.clutterRead, this.clutterWrite] = [this.clutterWrite, this.clutterRead];
    u.uWhich.value = 2;
    this._render(this.ageMat, this.aerationWrite);
    [this.aerationRead, this.aerationWrite] = [this.aerationWrite, this.aerationRead];
  }

  // How far the display frame is past the last step, 0-1 (render blends
  // the previous and current heights by it).
  get alpha() {
    return Math.min(1, this.accumulator / this.fixedDt);
  }

  get omegaDt() {
    return Math.sqrt(GRAVITY * this.kernelFit.maxResponse / this.metresPerTexel) * this.substepDt;
  }

  clear() {
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevColor = r.getClearColor(new THREE.Color());
    const prevAlpha = r.getClearAlpha();
    r.setClearColor(0x000000, 0);
    for (const rt of [this.read, this.write, this.transportRead, this.transportWrite, this.clutterRead, this.clutterWrite,
      this.aerationRead, this.aerationWrite]) {
      r.setRenderTarget(rt);
      r.clear(true, false, false);
    }
    r.setRenderTarget(prevTarget);
    r.setClearColor(prevColor, prevAlpha);
    this.queue.length = 0;
    this.pressure.clear();
    this.accumulator = 0;
  }

  // An impact: world-space position (pool centred on the origin), contact
  // radius in metres, and the vertical momentum it hands the water in N s
  // (kg m/s), positive downward: a stone's mass x speed, or for a foot the
  // water it drags with it (added mass) x its speed. Negative pulls water up.
  // `speed` (m/s): how fast it was moving when it hit, for the splash's
  // energy (J v / 2) and so its foam; a planted foot ~1 m/s, a drip ~7 m/s.
  addImpulse(x, z, radius, momentum, speed = 1) {
    if (this.queue.length >= MAX_QUEUED) return;
    // Narrower than two texels the grid can't draw it round; the finer
    // ripples a smaller drop makes are below the grid anyway. Same momentum.
    const r = Math.max(radius, 2 * this.metresPerTexel);
    this.queue.push(x + this.poolSize.x / 2, z + this.poolSize.y / 2, r, momentum, speed);
  }

  // A pressure source (something standing in the water) at a world-space
  // position. Call again to move it: over the steps of the next update it
  // travels there in a straight line, one position per step, so its wake is
  // continuous. Its wake comes from its speed; `depth` is any depression it
  // holds when still (height units; zero for a leg).
  // It's planted over plantTime: its pressure ramps in.
  // The rest depth of the water per texel (a float texture, metres).
  setDepth(texture) {
    this.simMat.uniforms.uDepth.value = texture;
  }

  setPressure(id, x, z, radius, depth) {
    const to = [x + this.poolSize.x / 2, z + this.poolSize.y / 2];
    let s = this.pressure.get(id);
    if (s && s.lifting) {
      // Planted again while the last one is still coming out: let that one
      // finish on its own.
      this.pressure.delete(id);
      this.pressure.set(`${id}#${++this.liftSerial}`, s);
      s = null;
    }
    if (s) {
      s.to = to;
      s.radius = radius;
      s.depth = depth;
    } else if (this.pressure.size < MAX_PRESSURE) {
      this.pressure.set(id, { from: to, to, radius, depth, pos: to.slice(), vel: [0, 0], presence: 0, lifting: false });
    }
  }

  // Lifting it out over plantTime: it carries on at the speed it had while
  // its pressure ramps out, and the foot pulls `momentum` N s of water up
  // with it (an upward impulse where it leaves).
  releasePressure(id, momentum = 0) {
    const s = this.pressure.get(id);
    if (!s || s.lifting) return;
    s.lifting = true;
    if (momentum > 0) {
      this.addImpulse(s.pos[0] - this.poolSize.x / 2, s.pos[1] - this.poolSize.y / 2, s.radius, -momentum);
    }
  }

  // Fixed timestep with capped catch-up. Never steps on raw frame time.
  update(frameDt) {
    if (this.asleep) { this.stepsLastFrame = 0; return 0; }
    this.accumulator += Math.min(Math.max(frameDt, 0), 0.25);
    const dt = this.fixedDt;
    const steps = Math.floor(this.accumulator / dt + 1e-6);
    this.accumulator -= steps * dt;
    for (let i = 0; i < steps; i++) this._fixedStep((i + 1) / steps);
    if (steps > 0) for (const s of this.pressure.values()) s.from = s.to;
    this.stepsLastFrame = steps;
    return steps;
  }

  _fixedStep(f) {
    const p = this.params;

    const u = this.simMat.uniforms;
    const dt = this.substepDt;

    // Impacts land on the first substep only, once per fixed step (so raising
    // substeps never multiplies them); anything past MAX_IMPULSES waits for
    // the next. Momentum J over the profile gives the peak pressure impulse
    // P0 = J / (0.3 pi a^2); held for one substep that's a head of
    // -P0 / (rho g dt) (downward momentum is a push down: negative head).
    const n = Math.min(this.queue.length / 5, MAX_IMPULSES);
    const q = this.queue.splice(0, n * 5);
    for (let i = 0; i < n; i++) {
      const r = q[i * 5 + 2];
      const p0 = q[i * 5 + 3] / (PROFILE_AREA * r * r);
      this.impulseData.set([q[i * 5], q[i * 5 + 1], r, -p0 / (RHO * GRAVITY * dt) / this.amplitude], i * 4);
    }
    const impulseCount = n;
    // Each impact also kicks up a puff of silt, wider than the contact, and
    // splashes with energy J v / 2 (the air it drives down makes foam).
    for (let i = 0; i < n; i++) {
      this.puffData.set([q[i * 5], q[i * 5 + 1], Math.max(2 * q[i * 5 + 2], 0.1), Math.abs(q[i * 5 + 3]) / 0.5], i * 4);
      this.splashData.set([q[i * 5], q[i * 5 + 1], q[i * 5 + 2], 0.5 * Math.abs(q[i * 5 + 3]) * q[i * 5 + 4]], i * 4);
    }

    // Velocity per step, smoothed over ~50 ms so pointer jitter doesn't
    // read as sudden acceleration.
    let pi = 0;
    const smooth = Math.min(1, this.fixedDt / 0.05);
    const vMax = this.params.maxWadeSpeed;
    const ramp = this.fixedDt / Math.max(this.params.plantTime, 1e-3);
    for (const [id, s] of this.pressure) {
      if (s.lifting) {
        s.presence -= ramp;
        if (s.presence <= 0) { this.pressure.delete(id); continue; }
        s.pos[0] += s.vel[0] * this.fixedDt;
        s.pos[1] += s.vel[1] * this.fixedDt;
      } else {
        s.presence = Math.min(1, s.presence + ramp);
        const x = s.from[0] + (s.to[0] - s.from[0]) * f;
        const z = s.from[1] + (s.to[1] - s.from[1]) * f;
        s.vel[0] += ((x - s.pos[0]) / this.fixedDt - s.vel[0]) * smooth;
        s.vel[1] += ((z - s.pos[1]) / this.fixedDt - s.vel[1]) * smooth;
        s.pos[0] = x;
        s.pos[1] = z;
      }
      // Smoothstep of the ramp, so the pressure starts and stops gently.
      const pr = s.presence * s.presence * (3 - 2 * s.presence);
      const v2 = Math.min(s.vel[0] * s.vel[0] + s.vel[1] * s.vel[1], vMax * vMax);
      this.pressureData.set([s.pos[0], s.pos[1], s.radius, s.depth], pi * 4);
      this.pressureVelData.set([s.vel[0], s.vel[1], v2 / (2 * GRAVITY) / this.amplitude, pr], pi * 4);
      // Vortex shedding phase: advances at k U (k = 2 pi St / D), so the
      // street stays where it was shed (eddy.frag.glsl).
      const U = Math.min(Math.hypot(s.vel[0], s.vel[1]), 2);
      s.shedPhase = ((s.shedPhase || 0) + 2 * Math.PI * 0.2 / (2 * s.radius) * U * this.fixedDt) % (2 * Math.PI);
      this.shedPhaseData[pi] = s.shedPhase;
      pi++;
    }
    u.uCoeff.value = GRAVITY * dt * dt / this.metresPerTexel;
    u.uDamp.value = p.damping * dt;
    u.uHyper.value = p.gridDamping * dt * 120;   // the same damping per second at any rate
    u.uSlopeScale.value = this.amplitude / this.metresPerTexel;
    u.uBreakOnset.value = p.breakOnset;
    u.uBreakFull.value = Math.max(p.breakFull, p.breakOnset + 1e-3);
    u.uBreakDamp.value = 1 - Math.exp(-p.breakRate * dt);
    u.uLevelRelax.value = 1 - Math.exp(-dt / Math.max(p.levelTime, 1e-3));
    u.uLongWave.value = p.longWave ? 1 : 0;
    u.uAmpM.value = this.amplitude;
    u.uDt.value = dt;
    u.uEddy.value = p.eddy;
    u.uBreakToTurb.value = p.breakToTurb;
    u.uWakeRate.value = 1 - Math.exp(-dt / Math.max(p.wakeTime, 1e-3));
    u.uBoundary.value = p.boundary === 'absorbing' ? 1 : 0;
    u.uAbsorbWidth.value = p.absorbWidth;
    u.uAbsorbStrength.value = p.absorbStrength;

    const fu = this.forcingMat.uniforms;
    fu.uTurbForcing.value = p.turbForcing;
    fu.uEddy.value = p.eddy;
    fu.uPressureCount.value = pi;
    fu.uAmp.value = this.amplitude;
    fu.uBreeze.value = p.breeze;
    fu.uWindSpeed.value = p.windSpeed;
    const wa = THREE.MathUtils.degToRad(p.windAngle);
    fu.uWindDir.value.set(Math.cos(wa), Math.sin(wa));

    for (let i = 0; i < p.substeps; i++) {
      fu.uTime.value = this.time;
      fu.uImpulseCount.value = i === 0 ? impulseCount : 0;
      fu.uState.value = this.read.texture;
      this._render(this.forcingMat, this.forcing);
      if (p.longWave) this._bulk();
      this.volBlockMat.uniforms.uState.value = this.read.texture;
      this._render(this.volBlockMat, this.volBlocks);
      this._render(this.volSumMat, this.volume);
      this._pass(this.simMat);
      this.time += dt;
    }

    // Entrained air, from the heights just solved; what surfaces this step
    // is the foam source for the transport.
    const au = this.aerationMat.uniforms;
    au.uAeration.value = this.aerationRead.texture;
    au.uTransport.value = this.transportRead.texture;
    au.uState.value = this.read.texture;
    au.uDt.value = this.fixedDt;
    au.uAmp.value = this.amplitude;
    au.uYield.value = p.foamYield;
    au.uBreakDepth.value = p.breakDepth;
    au.uBreakOnset.value = p.breakOnset;
    au.uBreakFull.value = Math.max(p.breakFull, p.breakOnset + 1e-3);
    au.uRiseSpeed.value = p.airRise;
    au.uFineRise.value = p.fineRise;
    au.uPlunge.value = p.plungeDepth;
    au.uDepth.value = this.simMat.uniforms.uDepth.value;
    au.uLegU0.value = p.legU0;
    au.uLegGain.value = p.legFoam;
    au.uLegSat.value = p.legSat;
    au.uWallW0.value = p.wallW0;
    au.uWallGain.value = p.wallFoam;
    au.uSplashCount.value = impulseCount;
    this._render(this.aerationMat, this.aerationWrite);
    [this.aerationRead, this.aerationWrite] = [this.aerationWrite, this.aerationRead];

    // Stirring, from the turbulence just solved.
    const eu = this.eddyMat.uniforms;
    eu.uState.value = this.read.texture;
    eu.uTransport.value = this.transportRead.texture;
    eu.uEddy.value = p.eddy;
    eu.uStir.value = p.eddyStir;
    eu.uShed.value = p.shedding;
    eu.uTime.value = this.time;
    eu.uDt.value = this.fixedDt;
    eu.uLargeEddy.value = p.largeEddy;
    eu.uEddyPrev.value = this.eddyRead.texture;
    this._render(this.eddyMat, this.eddyWrite);
    [this.eddyRead, this.eddyWrite] = [this.eddyWrite, this.eddyRead];
    this.eddyU.value = this.eddyRead.texture;

    // Surface transport, once per fixed step, from the heights just solved.
    const tu = this.transportMat.uniforms;
    tu.uTransport.value = this.transportRead.texture;
    tu.uState.value = this.read.texture;
    tu.uAmp.value = this.amplitude;
    tu.uDt.value = this.fixedDt;
    tu.uDamp.value = p.damping * this.fixedDt;
    tu.uTime.value = this.time;
    tu.uWindDrift.value = p.windDrift;
    tu.uFilmSpread.value = p.filmSpread;
    tu.uFilmStiff.value = p.filmStiff;
    tu.uFoamLife.value = p.foamLife;
    tu.uFoamSpread.value = p.foamSpread;
    tu.uFoamCollapse.value = p.foamCollapse;
    tu.uWakeFollow.value = p.wakeFollow;
    tu.uFilmClear.value = p.filmClear;
    tu.uFilmGrip.value = p.filmGrip;
    tu.uDriftLeak.value = p.driftLeak;
    tu.uEddy.value = p.eddy;
    tu.uAeration.value = this.aerationRead.texture;
    this._render(this.transportMat, this.transportWrite);
    [this.transportRead, this.transportWrite] = [this.transportWrite, this.transportRead];

    // The film's texture coordinates, carried by the drift just computed.
    {
      const T = FILM_COORD_PERIOD;
      const t1 = this.time;
      const t0 = t1 - this.fixedDt;
      const wrapped = (off) => Math.floor(t1 / T + off) !== Math.floor(t0 / T + off);
      const cu2 = this.coordMat.uniforms;
      cu2.uCoords.value = this.coordRead.texture;
      cu2.uTransport.value = this.transportRead.texture;
      cu2.uClutter.value = this.clutterRead.texture;
      cu2.uDt.value = this.fixedDt;
      const wa = THREE.MathUtils.degToRad(p.windAngle);
      cu2.uWindDrift.value.set(Math.cos(wa), Math.sin(wa)).multiplyScalar(p.windDrift * p.windSpeed);
      cu2.uReset.value.set(wrapped(0) ? 1 : 0, wrapped(0.5) ? 1 : 0);
      cu2.uInit.value = this.coordInit ? 1 : 0;
      cu2.uFilmGrip.value = p.filmGrip;
      this.coordInit = false;
      this._render(this.coordMat, this.coordWrite);
      [this.coordRead, this.coordWrite] = [this.coordWrite, this.coordRead];
      this.coordU.value = this.coordRead.texture;
      // Each layer's weight rises from 0 at its reset to 1 half a period
      // later and falls back to 0 as its next reset nears.
      const pA = ((t1 / T) % 1 + 1) % 1;
      const wA = 1 - Math.abs(2 * pA - 1);
      this.coordW.value.set(wA, 1 - wA);
    }

    // Silt, carried by the water just computed.
    const cu = this.clutterMat.uniforms;
    cu.uClutter.value = this.clutterRead.texture;
    cu.uTransport.value = this.transportRead.texture;
    cu.uState.value = this.read.texture;
    cu.uDepth.value = this.simMat.uniforms.uDepth.value;
    cu.uDt.value = this.fixedDt;
    cu.uEddy.value = p.eddy;
    cu.uSettle.value = p.siltSettle;
    cu.uStirRate.value = p.siltStir;
    cu.uPuffCount.value = impulseCount;
    cu.uSiltPuff.value = p.siltPuff;
    cu.uTime.value = this.time;
    cu.uPatchiness = this.transportMat.uniforms.uPatchiness;
    cu.uOilSpread.value = p.oilSpread;
    this._render(this.clutterMat, this.clutterWrite);
    [this.clutterRead, this.clutterWrite] = [this.clutterWrite, this.clutterRead];
  }

  // Silt over the water, read back: mean and max concentration (g/m^3).
  measureSilt() {
    const w = this.width;
    const h = this.height;
    const buf = new Float32Array(w * h * 4);
    this.renderer.readRenderTargetPixels(this.clutterRead, 0, 0, w, h, buf);
    let sum = 0;
    let max = 0;
    let at = [0, 0];
    let oil = 0;
    for (let i = 0; i < w * h; i++) {
      oil += buf[i * 4 + 1];
      const v = buf[i * 4];
      sum += v;
      if (v > max) { max = v; at = [((i % w) + 0.5) / w * this.poolSize.x - this.poolSize.x / 2, (Math.floor(i / w) + 0.5) / h * this.poolSize.y - this.poolSize.y / 2]; }
    }
    return { mean: sum / (w * h), max, at, oil: oil / (w * h) };
  }

  // Lay down the floating film: patchy cover averaging `amount` (1 = the whole
  // surface), in drifts ~1.5 m across, over whatever velocity is there.
  seedFilm(amount) {
    if (!this.seedMat) {
      this.seedMat = new THREE.ShaderMaterial({
        vertexShader: quadVert,
        fragmentShader: `
          precision highp float;
          uniform sampler2D uTransport;
          uniform sampler2D uMask;
          uniform ivec2 uSize;
          uniform vec2 uPoolSize;
          uniform float uAmount;
          uniform vec2 uWindDir;
          #include <water_noise>
          void main() {
            ivec2 c = ivec2(gl_FragCoord.xy);
            vec4 t = texelFetch(uTransport, c, 0);
            vec2 xz = ((vec2(c) + 0.5) / vec2(uSize) - 0.5) * uPoolSize;
            // Laid down as a scum a breeze has been working on for a while
            // (reference/cs2 algea, micah-young): irregular rafts and islands
            // with open water between, gathered against the walls (most on the
            // downwind side) and in the lee of posts. uAmount is the rafts'
            // peak coverage; the swirling does the rest.
            vec2 halfPool = 0.5 * uPoolSize;
            // Rafts: a field at ~1.5 m, folded as if already stirred (a
            // two-stage domain warp: its edges curl into tongues, peninsulas
            // and tapering spits, like the user's swirled scum), with frayed
            // edges and small islands broken off.
            vec2 w1 = vec2(noise3(vec3(xz / 1.0, 1.3)), noise3(vec3(xz / 1.0, 8.9)));
            vec2 p1 = xz + 0.9 * w1;
            vec2 w2 = vec2(noise3(vec3(p1 / 0.45, 21.3)), noise3(vec3(p1 / 0.45, 27.9)));
            vec2 p2 = p1 + 0.35 * w2;
            float raft = noise3(vec3(p2 / 1.3, 3.1)) + 0.35 * noise3(vec3(p2 / 0.5, 7.7))
                       + 0.18 * noise3(vec3(xz / 0.2, 5.5));
            // The amount sets how much of the pool the rafts cover (0.7: about
            // 60%; 1: nearly all, a few channels; 0.3: scattered islands).
            float tRaft = 0.55 - 0.95 * uAmount;
            float field = smoothstep(tRaft - 0.22, tRaft + 0.22, raft);
            // Against the walls: within ~0.5 m of an edge, more on the downwind wall.
            float edgeD = min(halfPool.x - abs(xz.x), halfPool.y - abs(xz.y));
            vec2 wd = normalize(uWindDir);
            float downwind = clamp(0.5 + 0.5 * dot(normalize(xz + 1e-4), wd), 0.0, 1.0);
            float wall = (1.0 - smoothstep(0.1, 0.6, edgeD)) * mix(0.4, 1.0, downwind);
            field = max(field, wall * smoothstep(-0.5, 0.2, raft));
            // Stirred streaks inside the rafts (~35 cm apart, folded).
            vec2 perp = vec2(-0.33, 0.94);
            float warp = 1.6 * noise3(vec3(xz / 1.2, 1.3)) + 0.5 * noise3(vec3(xz / 0.45, 4.2));
            float bands = 0.5 + 0.5 * sin(dot(xz, perp) * 6.2831853 / 0.35 + 3.0 * warp);
            // The pool mask itself: the forcing pass may not have run yet.
            float water = texture(uMask, (vec2(c) + 0.5) / vec2(uSize)).r;
            // At most 0.95: a scum at rest isn't pressed past full cover. Above 1
            // the pressed-mat spreading (filmStiff) makes it ooze out and flood
            // its own gaps within seconds instead of swirling (seen at coverage
            // 1, where the rafts were seeded up to 1.15).
            // Coverage 0 is no scum at all (the thickness floor laid rafts down
            // in every look).
            float g = water > 0.5 && uAmount > 0.001
                    ? 0.95 * (0.35 + 0.65 * uAmount) * smoothstep(0.0, 0.1, uAmount) * field * mix(0.62, 1.0, bands) : 0.0;
            gl_FragColor = vec4(t.rg, g, t.a);
          }`,
        uniforms: {
          uTransport: { value: null },
          uMask: this.forcingMat.uniforms.uMask,
          uSize: { value: new THREE.Vector2(this.width, this.height) },
          uPoolSize: { value: this.poolSize },
          uAmount: { value: 0 },
          uWindDir: this.forcingMat.uniforms.uWindDir,
        },
        depthTest: false,
        depthWrite: false,
      });
    }
    this.seedMat.uniforms.uTransport.value = this.transportRead.texture;
    this.seedMat.uniforms.uAmount.value = amount;
    this._render(this.seedMat, this.transportWrite);
    [this.transportRead, this.transportWrite] = [this.transportWrite, this.transportRead];
    if (amount > 0.001) this.prestir();
  }

  // Stir a freshly laid scum for a few simulated seconds before it's seen
  // (eddy.frag.glsl uPrestir), so it opens marbled like a pool that's been
  // worked on, not as raw rafts. Seeded from the clock, so every reseed (a
  // look switch, the coverage slider) gives a new pattern; the capture
  // script's fixed seed keeps captures comparable.
  prestir(seconds = this.params.prestirTime, speed = this.params.prestirSpeed) {
    const eu = this.eddyMat.uniforms;
    const time0 = this.time;
    this.time += this.fixedPrestir ? 0 : (performance.now() % 1000);
    eu.uPrestir.value = speed;
    const n = Math.round(seconds / this.fixedDt);
    for (let i = 0; i < n; i++) this._fixedStep(1);
    eu.uPrestir.value = 0;
    this.time = time0;
    this.coordInit = true;   // the scum's texture starts unstretched
  }

  // Lay down an oil sheen: patches ~1 m across, `thickness` nm at their
  // thickest, covering about a third of the surface.
  // keepSilt false: also clear the suspended silt (switching looks: a clean
  // pool starts clean).
  seedOil(thickness, keepSilt = true) {
    if (!this.oilSeedMat) {
      this.oilSeedMat = new THREE.ShaderMaterial({
        vertexShader: quadVert,
        fragmentShader: `
          precision highp float;
          uniform sampler2D uClutter;
          uniform sampler2D uMask;
          uniform ivec2 uSize;
          uniform vec2 uPoolSize;
          uniform float uThick;
          uniform float uKeepSilt;
          #include <water_noise>
          void main() {
            ivec2 c = ivec2(gl_FragCoord.xy);
            vec4 t = texelFetch(uClutter, c, 0);
            vec2 uv = (vec2(c) + 0.5) / vec2(uSize);
            vec2 xz = (uv - 0.5) * uPoolSize;
            float n = noise3(vec3(xz / 1.0, 11.3)) * 0.7 + noise3(vec3(xz / 0.4, 5.9)) * 0.3;
            float oil = texture(uMask, uv).r > 0.5 ? uThick * smoothstep(0.1, 0.6, n) : 0.0;
            gl_FragColor = vec4(t.r * uKeepSilt, oil, 0.0, 0.0);
          }`,
        uniforms: {
          uClutter: { value: null },
          uMask: this.forcingMat.uniforms.uMask,
          uSize: { value: new THREE.Vector2(this.width, this.height) },
          uPoolSize: { value: this.poolSize },
          uThick: { value: 0 },
          uKeepSilt: { value: 1 },
        },
        depthTest: false,
        depthWrite: false,
      });
    }
    this.oilSeedMat.uniforms.uClutter.value = this.clutterRead.texture;
    this.oilSeedMat.uniforms.uThick.value = thickness;
    this.oilSeedMat.uniforms.uKeepSilt.value = keepSilt ? 1 : 0;
    this._render(this.oilSeedMat, this.clutterWrite);
    [this.clutterRead, this.clutterWrite] = [this.clutterWrite, this.clutterRead];
  }

  // Surface velocity over the water, read back (debug and capture logs):
  // rms and max speed, and the mean vector, of the stored water velocity
  // (wind drift is added at advection time and isn't in it).
  measureFlow() {
    const w = this.width;
    const h = this.height;
    const buf = new Float32Array(w * h * 4);
    const mask = new Float32Array(w * h * 4);
    this.renderer.readRenderTargetPixels(this.transportRead, 0, 0, w, h, buf);
    this.renderer.readRenderTargetPixels(this.forcing, 0, 0, w, h, mask);
    let n = 0;
    let s2 = 0;
    let max = 0;
    let mx = 0;
    let mz = 0;
    let film = 0;
    let filmMax = 0;
    let filmArea = 0;
    let foam = 0;
    let foamMax = 0;
    let foamAt = [0, 0];
    for (let i = 0; i < w * h; i++) {
      if (mask[i * 4 + 1] < 0.5) continue;
      film += buf[i * 4 + 2];
      filmMax = Math.max(filmMax, buf[i * 4 + 2]);
      if (buf[i * 4 + 2] > 0.05) filmArea++;
      foam += buf[i * 4 + 3];
      if (buf[i * 4 + 3] > foamMax) {
        foamMax = buf[i * 4 + 3];
        foamAt = [((i % w) + 0.5) / w * this.poolSize.x - this.poolSize.x / 2, (Math.floor(i / w) + 0.5) / h * this.poolSize.y - this.poolSize.y / 2];
      }
      const ux = buf[i * 4];
      const uz = buf[i * 4 + 1];
      const v2 = ux * ux + uz * uz;
      s2 += v2;
      max = Math.max(max, v2);
      mx += ux;
      mz += uz;
      n++;
    }
    return { rms: Math.sqrt(s2 / n), max: Math.sqrt(max), meanX: mx / n, meanZ: mz / n, film: film / n, filmMax, filmArea: filmArea / n, foam: foam / n, foamMax, foamAt };
  }

  // The low-passed bulk for this substep (see the solver's long-wave term).
  _bulk() {
    this.bulkDownMat.uniforms.uState.value = this.read.texture;
    this._render(this.bulkDownMat, this.bulkDown);
    const targets = [this.bulkA, this.bulkB];
    for (let k = 0; k < 2; k++) {
      const sx = this.bulkBlurX.uniforms;
      sx.uSrc.value = this.bulkDown.texture;
      sx.uDir.value.set(1, 0);
      sx.uSigma.value = this.bulkSigmas[k];
      this._render(this.bulkBlurX, this.bulkTmp);
      const sy = this.bulkBlurY.uniforms;
      sy.uSrc.value = this.bulkTmp.texture;
      sy.uDir.value.set(0, 1);
      sy.uSigma.value = this.bulkSigmas[k];
      this._render(this.bulkBlurY, targets[k]);
    }
  }

  _render(material, target) {
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    this.quad.material = material;
    r.setRenderTarget(target);
    this.quad.render(r);
    r.setRenderTarget(prevTarget);
  }

  // RMS slope of the simulated surface over the water, in metres per metre,
  // measured on the GPU and read back (for calibrating the breeze).
  // Solver cost: ms of GPU time per fixed step (all passes), timed on the CPU
  // around n steps with a readback on each side to drain the GPU. Advances
  // the simulation by n steps.
  benchmark(n = 240) {
    this.measureSlope();
    const s0 = performance.now();
    this.measureSlope();
    const sync = performance.now() - s0;
    const t0 = performance.now();
    for (let i = 0; i < n; i++) this._fixedStep(1);
    this.measureSlope();
    const ms = (performance.now() - t0 - sync) / n;
    return { msPerStep: ms, msPerSecond: ms * this.params.rate * 1 };
  }

  // Furthest distance from (x0, z0) along +x, on that row, where the surface
  // is disturbed by more than `thresholdM` (for measuring wave speed).
  // Call after measureSlope (it reads that buffer).
  frontDistance(x0, z0, thresholdM) {
    const j = Math.round((z0 / this.poolSize.y + 0.5) * this.height - 0.5);
    const i0 = Math.round((x0 / this.poolSize.x + 0.5) * this.width - 0.5);
    let far = 0;
    for (let i = i0; i < this.width; i++) {
      const hM = this.slopeBuf[(j * this.width + i) * 4 + 2] * this.amplitude;
      if (hM > thresholdM) far = (i - i0) * this.metresPerTexel;
    }
    return far;
  }

  measureSlope() {
    if (!this.slopeRT) {
      this.slopeRT = new THREE.WebGLRenderTarget(this.width, this.height, { type: THREE.FloatType, depthBuffer: false });
      this.slopeMat = new THREE.ShaderMaterial({
        vertexShader: quadVert,
        fragmentShader: `
          precision highp float;
          uniform sampler2D uState;
          uniform sampler2D uForcing;
          uniform ivec2 uSize;
          uniform float uScale;
          void main() {
            ivec2 c = ivec2(gl_FragCoord.xy);
            ivec2 l = clamp(c - ivec2(1, 0), ivec2(0), uSize - 1), r = clamp(c + ivec2(1, 0), ivec2(0), uSize - 1);
            ivec2 d = clamp(c - ivec2(0, 1), ivec2(0), uSize - 1), u = clamp(c + ivec2(0, 1), ivec2(0), uSize - 1);
            bool ok = texelFetch(uForcing, c, 0).g > 0.5 && texelFetch(uForcing, l, 0).g > 0.5 && texelFetch(uForcing, r, 0).g > 0.5
                   && texelFetch(uForcing, d, 0).g > 0.5 && texelFetch(uForcing, u, 0).g > 0.5;
            vec2 g = vec2(texelFetch(uState, r, 0).r - texelFetch(uState, l, 0).r,
                          texelFetch(uState, u, 0).r - texelFetch(uState, d, 0).r) * uScale;
            float h = texelFetch(uForcing, c, 0).g > 0.5 ? texelFetch(uState, c, 0).r : 0.0;
            gl_FragColor = vec4(ok ? dot(g, g) : 0.0, ok ? 1.0 : 0.0, abs(h), h);
          }`,
        uniforms: {
          uState: { value: null },
          uForcing: { value: this.forcing.texture },
          uSize: { value: new THREE.Vector2(this.width, this.height) },
          uScale: { value: 0 },
        },
      });
      this.slopeBuf = new Float32Array(this.width * this.height * 4);
    }
    this.slopeMat.uniforms.uState.value = this.read.texture;
    this.slopeMat.uniforms.uScale.value = this.amplitude / (2 * this.metresPerTexel);
    this._render(this.slopeMat, this.slopeRT);
    this.renderer.readRenderTargetPixels(this.slopeRT, 0, 0, this.width, this.height, this.slopeBuf);
    let s2 = 0;
    let n = 0;
    let hMax = 0;
    let iMax = 0;
    let hSum = 0;
    const abs = [];
    for (let i = 0; i < this.width * this.height; i++) {
      s2 += this.slopeBuf[i * 4];
      n += this.slopeBuf[i * 4 + 1];
      const h = this.slopeBuf[i * 4 + 2];
      if (h > hMax) { hMax = h; iMax = i; }
      if (this.slopeBuf[i * 4 + 1] > 0) abs.push(h);
      hSum += this.slopeBuf[i * 4 + 3];
    }
    abs.sort((x, y) => x - y);
    const pct = (f) => (abs.length ? abs[Math.min(abs.length - 1, Math.floor(f * abs.length))] : 0) * this.amplitude;
    return {
      rmsSlope: Math.sqrt(s2 / Math.max(n, 1)),
      maxHeight: hMax * this.amplitude,
      maxAt: [((iMax % this.width) + 0.5) * this.metresPerTexel - this.poolSize.x / 2,
              (Math.floor(iMax / this.width) + 0.5) * this.metresPerTexel - this.poolSize.y / 2],
      p99Height: pct(0.99),
      p999Height: pct(0.999),
      meanHeight: (hSum / Math.max(n, 1)) * this.amplitude,
    };
  }

  _pass(material) {
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    material.uniforms.uState.value = this.read.texture;
    this.quad.material = material;
    r.setRenderTarget(this.write);
    this.quad.render(r);
    r.setRenderTarget(prevTarget);
    [this.read, this.write] = [this.write, this.read];
  }
}
