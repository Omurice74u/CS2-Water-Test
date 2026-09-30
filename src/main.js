import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GlarePass } from './glare.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import GUI from 'lil-gui';
import { WaveSim, supportsHalfFloatTargets } from './sim.js';
import { createMask, createPillarMeshes, PILLARS } from './mask.js';
import { makeConcreteMaps } from './concrete.js';
import { addWaterLight } from './caustics.js';
import { createCausticAudit } from './audit.js';
import { createShelter } from './shelter.js';
import { createCausticVolume, SLICE_DEPTHS, REFL_HEIGHTS } from './causticVolume.js';
import { computeSkylight } from './skylight.js';
import { createFilmDetail, createScumDetail, FILM_TILE, createFoamDetail, FOAM_TILE, createClumpDetail, CLUMP_TILE } from './film.js';
import { createDebris } from './debris.js';
import { createTelemetry } from './telemetry.js';
import { createProfiler } from './profiler.js';
import waterVert from './shaders/water.vert.glsl?raw';
import waterFrag from './shaders/water.frag.glsl?raw';
import skyVert from './shaders/sky.vert.glsl?raw';
import skyFrag from './shaders/sky.frag.glsl?raw';

// Test scene: a small walled pool seen from standing eye height, the handoff's
// target case (bounded pool, first person, near-still water).
const POOL_W = 8;              // m, along X
const POOL_D = 6;              // m, along Z
const TEX_PER_M = 32;          // 3.1 cm texels -> 256 x 192; the shortest wave is ~10 cm
const WALK_TOP = 0.35;         // walkway top above the water
const WALK_W = 3;
const WALL_H = 2.6;
const BASIN_FLOOR = -1.2;
const EYE = new THREE.Vector3(0, WALK_TOP + 1.65, POOL_D / 2 + 1.5);


const SUN_COLOR = new THREE.Color('#fff1dc').multiplyScalar(3.0);
const HEMI_SKY = new THREE.Color('#a9bdd2');
const HEMI_GROUND = new THREE.Color('#4b4740');

const VIEWS = {
  'Lit': 0, 'Normals': 1, 'Height': 2, 'Buffer': 3, 'Sim normal only': 4, 'Chop only': 5,
  'Scene behind water': 6, 'Water column': 7,
  'Fresnel': 8, 'Reflection only': 9, 'Refraction only': 10, 'Refraction trace': 11,
  'Caustics only': 12, 'Refraction offset': 13, 'Absorption only': 14, 'Wetness mask': 15, 'Shelter': 16, 'Contact shading': 18, 'Reflection trace': 19, 'Surface flow': 20, 'Film': 21, 'Silt': 22, 'Foam': 23, 'Oil': 24,
};
// URL names (?view=caustics) and keys 1-7 for the views screenshots.md asks for.
const VIEW_NAMES = {
  final: 0, caustics: 12, refraction: 13, reflection: 9, fresnel: 8, absorption: 14, attenuation: 14, wetness: 15, shelter: 16, ao: 18,
  normals: 1, height: 2, buffer: 3, scene: 6, column: 7, body: 10, trace: 11, rtrace: 19, flow: 20, film: 21, silt: 22, foam: 23, oil: 24,
};
const VIEW_KEYS = ['final', 'caustics', 'refraction', 'reflection', 'fresnel', 'absorption', 'wetness'];

// Fixed cameras for comparable captures (screenshots.md). Pillar A is at
// (-1.7, -0.7); the sun (azimuth 215) comes from -x, -z.
const PRESETS = {
  // Low, across the pool at pillar A and the far walls: Fresnel, reflections,
  // apparent depth. 0.55 m up: from a standing 2 m eye the far water is only
  // ~73 deg off vertical, where water reflects ~20%, too little to test "mostly mirror".
  grazing: { eye: [3.6, 0.55, 2.7], aim: [-1.7, 0, -0.7] },
  // Pillar A's sunlit side where it enters the water: meniscus, wet band, refraction offset.
  waterline: { eye: [-2.55, 0.45, -1.35], aim: [-1.7, 0, -0.7] },
  // Steeply down at the sunlit deep floor beside pillar A: caustics, refraction, contact.
  topdown: { eye: [-2.6, 1.8, -1.6], aim: [-2.1, 0, -1.2] },
  // Pillar A's shadow across the submerged floor: shadow distortion, refraction in shadow.
  shadow: { eye: [-0.04, 1.8, 1.68], aim: [-1.7, 0, -0.7] },
  // Standing at the near rim looking down over the edge: the refracted view
  // goes under the walkway, which hides that bed in the full scene.
  edge: { eye: [1.0, 1.5, 3.9], aim: [1.5, 0, 2.2] },
};
const CHOP_MODES = { 'Off': 0, 'Demo': 1, 'CS2': 2 };
const REFLECTION_MODES = { 'Probe': 0, 'Planar + probe': 1 };

// Turbid standing water is the target ("Canal": algae water; "Mud": mineral
// mud), and "Clean" is unpolluted water (no algae, film, oil, debris or silt) to
// see the underwater light (caustics, refraction) plainly. Clean water's
// colour is pure water's: red absorbed most (~0.35/m), blue least (~0.015/m),
// so its channel shape is the reverse of the algae water's, and absorption
// rather than scattering is most of its attenuation.
const ALGAE_SHAPE = [1.2, 1.0, 1.5];   // c relative to green: algae and organics take blue and red
const LOOKS = {
  // Canal (reference/Videos/frames3, a sunlit algae pond): algae plus fine
  // sediment, so mostly scattering, bb/b 0.026 (darker than the pond clip,
  // by request); red absorbed only a little more than green. Sends back
  // ~3.6% green, 2.3% red, 0.7% blue: dark olive-khaki. Silt kept moderate
  // here (stirred less than Swamp), so the two read apart.
  Canal: { secchi: 0.35, backscatter: 0.026, chop: 0.42, organics: 1, attenShape: [1.05, 1.0, 1.4], scatterShare: 0.9,
    scum: 0, oil: 350, debris: 400, sim: { siltStir: 250, siltPuff: 100, siltSettle: 0.003 } },
  // Swamp: Canal's water with a deep bed of loose silt (a wade stirs up
  // much more of it, and the finer stuff settles out slower) and an algae
  // scum on the surface.
  Swamp: { secchi: 0.35, backscatter: 0.035, chop: 0.42, organics: 1, attenShape: [1.05, 1.0, 1.4], scatterShare: 0.9,
    scum: 0.7, oil: 350, debris: 400, sim: { siltStir: 700, siltPuff: 260, siltSettle: 0.0018 } },
  // Mineral mud (reference/Videos/frames2): suspended clay and iron oxides,
  // nearly all scattering (spectrally flat), with the absorption in the blue.
  // bb/b 0.03 is typical of mineral particles. The water sends back ~8% of
  // red, 4% of green, 1% of blue: opaque orange in sun; in shadow that light
  // is gone and only the sky's reflection is left. Visibility a few cm.
  Mud: { secchi: 0.05, backscatter: 0.03, chop: 0.42, organics: 0, attenShape: [0.95, 1.0, 1.25], scatterShare: 0.9,
    scum: 0, oil: 0, debris: 400, sim: { siltStir: 400, siltPuff: 150, siltSettle: 0.003 } },
  // Mud retuned for iron oxides (hematite, goethite), which absorb green
  // much more than red: fitted to the elephant clip's sunlit water (red ~3x
  // green, linear) and its churn (green ~0.7x red); bb/b 0.05, the high end
  // for mineral particles (the clip's water is nearly as bright as the wet
  // bank). Sends back ~8% red, 2.9% green, 0.9% blue: orange; foam and
  // splashes orange-brown. Kept beside Mud for comparison.
  'Iron mud': { secchi: 0.05, backscatter: 0.05, chop: 0.42, organics: 0, attenShape: [0.9, 1.0, 1.3], scatterShare: 0.86,
    scum: 0, oil: 0, debris: 400, sim: { siltStir: 400, siltPuff: 150, siltSettle: 0.003 } },
  Clean: { secchi: 12, backscatter: 0.01, chop: 0.15, organics: 0, attenShape: [3.0, 1.0, 0.75], scatterShare: 0.4,
    scum: 0, oil: 0, debris: 0, sim: { siltStir: 0, siltPuff: 0, siltSettle: 0.003 } },   // a clean floor has no loose sediment
};
const HEMI_INTENSITY = 2.6;

// Water optics from two knobs (principles.md, Turbidity). The first is the
// Secchi depth, the field measure of how far down you can see: a white disc
// vanishes at z = 8.7 / (c + Kd) (Tyler), counting both the light going down
// to it and the view coming back up. That sets green's attenuation c.
// Suspended particles scatter about equally at every wavelength; algae and
// dissolved organics absorb blue and red, which is the rest of c and what
// tints the water green. Diffuse attenuation (light that has scattered
// forward but is still heading down) follows Kirk's Kd = sqrt(a^2 + 0.256 a b).
// The water's own colour is its remote-sensing reflectance just below the
// surface, rrs = (0.089 + 0.125 u) u with u = bb / (a + bb) (Lee et al.):
// upwelling radiance per unit downwelling irradiance, in 1/sr.
// shape: c per channel relative to green; scatterShare: scattering's share of
// green's c (scattering is spectrally flat). Set by the look (LOOKS).
const SECCHI_GAMMA = 8.7;              // Tyler's coupling constant
function waterOptics(secchi, backscatter, out, shape = ALGAE_SHAPE, scatterShare = 0.8) {
  const aShare = 1 - scatterShare;
  const kdOverC = Math.sqrt(aShare * aShare + 0.256 * aShare * scatterShare);
  const cG = SECCHI_GAMMA / (secchi * (1 + kdOverC));
  const b = scatterShare * cG;
  out.scatter = b;
  const bb = backscatter * b;
  out.bb = bb;
  for (let i = 0; i < 3; i++) {
    const c = shape[i] * cG;
    const a = c - b;
    const u = bb / (a + bb);
    if (out.a) out.a.setComponent(i, a);
    out.atten.setComponent(i, c);
    out.rrs.setComponent(i, (0.089 + 0.125 * u) * u);
    out.kd.setComponent(i, Math.sqrt(a * a + 0.256 * a * b));
  }
  return out;
}

const errorEl = document.getElementById('error');
function fail(message) {
  errorEl.textContent = message;
  errorEl.style.display = 'block';
}

main().catch((err) => {
  console.error(err);
  fail(String(err.message || err));
});

async function main() {
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  // renderScale (URL/GUI) scales the pixel ratio: on a scaled desktop a
  // browser renders up to 2x the CSS pixels per axis.
  const renderScale = Number(new URLSearchParams(window.location.search).get('renderScale')) || 1;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2) * renderScale);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  // The scene is static: re-render shadows only when the sun or pillars change.
  renderer.shadowMap.autoUpdate = false;
  document.body.appendChild(renderer.domElement);

  // Which GPU is drawing: the capture script refuses software renderers.
  const gl = renderer.getContext();
  const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
  window.__glRenderer = debugInfo ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  const prof = createProfiler(gl);
  console.log(`[profile] GPU timer queries ${prof.available ? 'available' : 'unavailable (CPU fallback only)'}`);
  console.log(`[webgl] ${window.__glRenderer}`);
  // Shown on the page too: embedded browsers (editor previews) can draw on a
  // software or reduced backend, and the look isn't valid there.
  const hintEl = document.getElementById('hint');
  const hintBase = `${hintEl.textContent} · GPU: ${window.__glRenderer}`;
  let hintFlash = '';
  let hintFlashUntil = 0;
  hintEl.textContent = hintBase;
  if (/swiftshader|llvmpipe|software|basic render/i.test(window.__glRenderer)) hintEl.style.color = '#ff6b6b';

  if (!supportsHalfFloatTargets(renderer)) {
    fail('This needs WebGL2 with EXT_color_buffer_float or EXT_color_buffer_half_float: ' +
         'the height field is a half-float render target and 8-bit stair-steps within seconds.');
    return;
  }

  const loader = new THREE.TextureLoader();
  const base = import.meta.env.BASE_URL;
  const [waterN, stone, stoneN] = await Promise.all(
    ['waterN', 'stone', 'stoneN'].map((name) => loader.loadAsync(`${base}textures/${name}.png`)),
  );
  const anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  for (const t of [waterN, stone, stoneN]) {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = anisotropy;
  }
  stone.colorSpace = THREE.SRGBColorSpace;

  // ---------------------------------------------------------------- params

  const params = {
    view: VIEWS.Lit,
    cam: 'eye',
    eye: '',                   // URL only: ?eye=x,y,z&aim=x,0,z places the camera
    aim: '',
    preset: '',                // URL only: grazing | waterline | topdown | shadow
    capture: false,            // URL only: frozen time and sim, no GUI (scripts/capture.mjs)
    t: 2.0,                    // capture time in seconds: sim warm-up and animation clock
    look: 'Canal',

    amplitude: 0.135,          // demo value
    displace: true,
    chopMode: CHOP_MODES.CS2,  // background texture on top of the breeze-driven sim ripples (~0.022 rms slope at 0.42)
    chopChurn: 1,
    chopRide: 1,               // x the physical displacement of the chop by the sim's waves (-grad eta / k)
    chopMod: 1,
    patchiness: 1,
    shelter: 1,                // 0 none, 1 physical: how much the pool edge and pillars shelter the water from the breeze             // 0 uniform roughness, 1 follows the gusts (physical); the mean doesn't change                // x the physical steepening of the chop on the sim's crests (2.25 k eta)              // x the physical roughening of the chop by turbulence (q / g l)
    chop: LOOKS.Canal.chop,    // demo used 0.85; far too much for near-still water
    chopScale: 0.55,           // demo: world xz * 0.55
    chopSpeed: 0.035,
    cs2Phase: 0.4,             // g_flWavesPhaseOffset
    cs2Displace: 0.15,         // parallax offset by tap-1 height; CS2's scale isn't published

    secchi: LOOKS.Canal.secchi,            // m: Secchi depth, where a white disc straight down vanishes
    backscatter: LOOKS.Canal.backscatter,  // share of scattering sent back up (muddier = more)
    attenShape: LOOKS.Canal.attenShape,    // (set by the look) attenuation per channel relative to green
    scatterShare: LOOKS.Canal.scatterShare, // (set by the look) scattering's share of green's attenuation
    refraction: 1.0,           // x physical Snell shift (the demo's 0.055 was a screen-uv nudge)
    chroma: 1,                 // x physical dispersion (blue bends ~1% more than red)
    reflection: REFLECTION_MODES['Planar + probe'],

    sunAzimuth: 215,
    sunElevation: 34,
    cloudCover: 0.45,
    skyC: 0.2,                 // ASHRAE clear-sky diffuse ratio: 0.06-0.14 clear through the year; 0.2 a hazy day
    capillary: 0,              // rms slope of sub-grid capillary ripples. 0: algae and scum films damp capillaries
    underScale: 0.5,           // resolution of the pass refraction reads (x screen)
    causticEvery: 2,           // recompute the underwater light every N frames (1 = every frame)
    scum: 0,                   // floating algae film (WORK IN PROGRESS, off by default): share of the surface it covers, ~0.7 for a scummy pool
    filmDamp: 0.8,             // share of the chop a full film calms
    oil: 350,                  // nm: thickest oil sheen (patches over ~a third of the surface); 0 = none
    organics: 1,               // dissolved organics / surfactants (0 clean - 1 algae water): how long foam lasts
    debris: 400,               // floating leaves (~45%) and small flecks
                               // (slicks are glassy); ~0.05 for clean water. Above 0 the glint breaks into sparks
    specPower: 20000,          // the sun's disc (half a degree) plus a floor against aliasing; unresolved ripples widen it

    causticStrength: 1,        // x physical focusing (traced through the surface; mean stays 1)
    reflectedLight: 1.0,       // x physical Fresnel reflectance off the pool

    glare: 1,                  // x the measured glare PSF (Spencer et al. 1995); 0 = none
    displayWhite: 1.2,         // linear radiance the display shows as white: only light above it is spread
    saturation: 16,            // linear radiance where the "sensor" clips, ahead of glare
    exposure: 1,

    // A foot goes in toe-first and streamlined, so it hands the waves far less
    // than a flat disc's added mass ((8/3) rho a^3, ~0.9 kg): most of its
    // energy goes into splash and turbulence, which a linear model can't show.
    // Calibrated to the wading references' ~1.5 cm rings (0.6 N s measured
    // 5.3 cm): ~0.25 kg of water set moving at ~0.7 m/s.
    impactRadius: 0.07,        // m: the foot's contact patch
    impactMomentum: 0.17,      // N s, down, on planting
    liftMomentum: 0.07,        // N s, up, on lifting: slower, and a leg drawn out along its length drags less
    wadeRadius: 0.06,          // a leg (calf) standing in the water: its wake comes from its speed
    wadeStyle: 'Classic',      // Classic: the leg sticks to the pointer (responsive, for play); Wade: it chases it at up to wadeMaxSpeed (realism tests)
    wadeMaxSpeed: 1.3,         // m/s: a brisk wade (a leg can't be pushed through water much faster)
    wadeDepth: 0,              // any dimple it holds when still (a leg holds none)
    openingDrops: true,
    profile: false,            // GPU timings per section, overlay bottom left
    stress: false,             // a heavy level around the pool (performance testing)
    sleep: true,               // stop the sim while the pool is off screen
    costOff: 0,                // debug: bitmask of water-shader terms replaced by constants (profiling)
    bloom: true,               // debug: the glare pass on/off (profiling)
    traceMode: 0,              // debug: 0 both traces, 1 refraction untraced, 2 reflection untraced, 3 neither
    meniscusH: 0.003,          // m: how high the meniscus climbs a wall (capillary rise on concrete)
    contact: 1,                // contact shading at post bases and basin corners (1 = physical)
    mirrorMinAngle: 5.0,       // deg: smaller objects (seen from the pool) are left out of the reflection pass
    bench: false,              // URL only: log the solver's cost (advances the sim; use a separate capture)
    wade: '',                  // URL only: x0,z0,x1,z1[,speed m/s] scripted drag
    wadeAfter: 0.4,            // URL only: seconds between the scripted drag's end and the capture
    wadeHz: 60,                // URL only: pointer-move rate of the scripted drag
    midstep: 1,                // URL only: render this far between the last two sim steps in captures (tests)
    pulse: '',                 // URL only: x,z,radius,momentum: an impulse at t = 0 (tests)
    drips: true,
    dripRate: 1.0,             // per second

    pillars: true,
    walls: false,              // the courtyard walls around the walkway
    simRate: 90,               // sim steps per second, fixed; the display blends between steps. auto = one step per display frame
  };

  // ---------------------------------------------------------------- sim

  const mask = createMask(POOL_W * TEX_PER_M, POOL_D * TEX_PER_M, POOL_W, POOL_D);
  const sim = window.__sim = new WaveSim(renderer, {   // window.__sim: for scripts/sequence.mjs
    poolWidth: POOL_W,
    poolDepth: POOL_D,
    texelsPerMetre: TEX_PER_M,
    mask: mask.texture,
  });

  // Rest depth per sim texel, from the bed (long waves travel at sqrt(g h)).
  const depthData = new Float32Array(sim.width * sim.height);
  for (let j = 0; j < sim.height; j++) {
    for (let i = 0; i < sim.width; i++) {
      const x = ((i + 0.5) / sim.width - 0.5) * POOL_W;
      const z = ((j + 0.5) / sim.height - 0.5) * POOL_D;
      depthData[j * sim.width + i] = Math.max(-bedHeight(x, z), 0.02);
    }
  }
  const depthTex = new THREE.DataTexture(depthData, sim.width, sim.height, THREE.RedFormat, THREE.FloatType);
  depthTex.needsUpdate = true;
  sim.setDepth(depthTex);

  const shelter = createShelter(sim.width, sim.height, POOL_W, POOL_D);
  sim.forcingMat.uniforms.uShelter.value = shelter.texture;
  // Rebuilds the map only when the wind or the pillars change. Called before
  // any stepping (the capture warm-up runs the sim before the render loop).
  function syncShelter() {
    shelter.update(params.pillars ? PILLARS : [], sim.params.windAngle, WALK_TOP);
    sim.forcingMat.uniforms.uShelterAmount.value = params.shelter;
    waterU.uShelterAmount.value = params.shelter;   // declared below; only called after it
  }

  // ?view=2&form=leapfrog&depth=3&cam=top ... overrides any default above.
  applyUrlOverrides(params, sim.params);
  // ?look=Clean: the look's values first, then any explicit URL values over them.
  function applyLook(k) {
    const { sim: simLook, ...rest } = LOOKS[k];
    Object.assign(params, rest);
    Object.assign(sim.params, simLook || {});
  }
  if (params.look !== 'Canal' && LOOKS[params.look]) {
    applyLook(params.look);
    applyUrlOverrides(params, sim.params);
  }
  const viewQuery = new URLSearchParams(window.location.search).get('view');
  if (viewQuery in VIEW_NAMES) params.view = VIEW_NAMES[viewQuery];
  if (params.capture) params.drips = false;

  // ---------------------------------------------------------------- scene

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.05, 400);
  // The water's scene passes render a guard band around the screen, so
  // refraction (which bends the view toward points below the frame) and the
  // reflection trace still find real data near the edges.
  const SCENE_OVERSCAN = 1.2;
  const sceneCam = new THREE.PerspectiveCamera();
  function syncSceneCam() {
    sceneCam.position.copy(camera.position);
    sceneCam.quaternion.copy(camera.quaternion);
    sceneCam.aspect = camera.aspect;
    sceneCam.near = camera.near;
    sceneCam.far = camera.far;
    sceneCam.fov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) * SCENE_OVERSCAN));
    sceneCam.updateProjectionMatrix();
    sceneCam.updateMatrixWorld();
  }

  const sunDir = new THREE.Vector3();
  const sunLight = new THREE.DirectionalLight(0xfff1dc, 3.0);
  sunLight.castShadow = true;
  // 4096: 0.5 cm texels over the 20 m fitted frustum. Near a post the sun's
  // penumbra is under a centimetre; at 2048 its edge showed the texel stairs.
  const SHADOW_RES = 4096;
  sunLight.shadow.mapSize.set(SHADOW_RES, SHADOW_RES);
  // Fitted to the courtyard (radius ~10 m around the target, sun at 40 m): a
  // tight depth range keeps the bias in millimetres. At near 1 / far 90 the old
  // bias was ~4.5 cm, which detached every shadow from its caster (peter-panning)
  // and left lit slivers around the pillar feet and waterline.
  Object.assign(sunLight.shadow.camera, { left: -10, right: 10, top: 10, bottom: -10, near: 29, far: 51 });
  sunLight.shadow.bias = -0.0002;
  sunLight.shadow.normalBias = 0.01;
  scene.add(sunLight, sunLight.target);
  // Sky light's colour is set from the clear-sky model in relight(); the
  // ground term (light bounced up off water and walkway) stays as it was.
  const hemi = new THREE.HemisphereLight(HEMI_SKY.clone(), HEMI_GROUND.clone().multiplyScalar(HEMI_INTENSITY), 1);
  scene.add(hemi);

  const skyU = {
    uSunDir: { value: sunDir },
    uSunColor: { value: SUN_COLOR },
    uZenith: { value: new THREE.Color('#4f7fbf') },
    uHorizon: { value: new THREE.Color('#bccbd9') },
    uGround: { value: new THREE.Color('#34332f') },
    uCloudCover: { value: params.cloudCover },
    uSunDisc: { value: 1 },
    uSkyScale: { value: 1 },
  };
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(200, 32, 16),
    new THREE.ShaderMaterial({
      vertexShader: skyVert,
      fragmentShader: skyFrag,
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: skyU,
    }),
  );
  sky.renderOrder = -1;
  scene.add(sky);

  // Cast concrete throughout (concrete.js): albedo, normal and roughness
  // generated once at startup, ~1 mm per texel. A trowelled slab for the
  // walkway, basin and bed (2.4 m per tile, a saw-cut joint at each edge);
  // formwork-cast faces for the posts (2 m per tile).
  const slab = makeConcreteMaps(renderer, { mode: 'floor', tileMetres: 2.4 });
  const formwork = makeConcreteMaps(renderer, { mode: 'formwork', tileMetres: 2.0 });
  const concreteOpts = (maps) => ({ ...maps, roughness: 1, metalness: 0, normalScale: new THREE.Vector2(1, 1) });
  const wallMat = new THREE.MeshStandardMaterial({ ...concreteOpts(slab) });
  const walkMat = new THREE.MeshStandardMaterial({ ...concreteOpts(slab) });
  // The bed a touch darker: silt settles on it.
  const bedMat = new THREE.MeshStandardMaterial({ ...concreteOpts(slab), color: 0xd8d6cf });
  const pillarMat = new THREE.MeshStandardMaterial({ ...concreteOpts(formwork) });
  const stoneMats = [wallMat, walkMat, bedMat, pillarMat];

  const shadowed = (mesh) => { mesh.castShadow = true; mesh.receiveShadow = true; return mesh; };

  // Walkway: a frame around the basin, not a slab (a slab would cover the water).
  const walkH = WALK_TOP - BASIN_FLOOR;
  const outerW = POOL_W + 2 * WALK_W;
  const outerD = POOL_D + 2 * WALK_W;
  for (const [w, d, x, z] of [
    [outerW, WALK_W, 0, -(POOL_D + WALK_W) / 2],
    [outerW, WALK_W, 0, (POOL_D + WALK_W) / 2],
    [WALK_W, POOL_D, -(POOL_W + WALK_W) / 2, 0],
    [WALK_W, POOL_D, (POOL_W + WALK_W) / 2, 0],
  ]) {
    const slab = shadowed(new THREE.Mesh(metricUVs(new THREE.BoxGeometry(w, walkH, d), 2.4, [x, 0, z]), walkMat));
    slab.position.set(x, BASIN_FLOOR + walkH / 2, z);
    scene.add(slab);
  }

  // Courtyard walls facing inward, open to the sky. Off by default: the pool
  // stands in the open, with only the walkway around it.
  const wallGroup = new THREE.Group();
  scene.add(wallGroup);
  for (const [w, x, z, rotY] of [
    [outerW, 0, -outerD / 2, 0],
    [outerW, 0, outerD / 2, Math.PI],
    [outerD, -outerW / 2, 0, Math.PI / 2],
    [outerD, outerW / 2, 0, -Math.PI / 2],
  ]) {
    const wall = shadowed(new THREE.Mesh(metricUVs(new THREE.PlaneGeometry(w, WALL_H), 2.4), wallMat));
    wall.position.set(x, WALK_TOP + WALL_H / 2, z);
    wall.rotation.y = rotY;
    wallGroup.add(wall);
  }

  // Bed: a shallow shelf along the near side, deepening toward the far wall,
  // so absorption has a gradient to show.
  const bedGeo = new THREE.PlaneGeometry(POOL_W, POOL_D, 64, 48).rotateX(-Math.PI / 2);
  const bp = bedGeo.attributes.position;
  for (let i = 0; i < bp.count; i++) bp.setY(i, bedHeight(bp.getX(i), bp.getZ(i)));
  bedGeo.computeVertexNormals();
  const bed = new THREE.Mesh(metricUVs(bedGeo, 2.4), bedMat);
  bed.receiveShadow = true;
  scene.add(bed);

  const pillarGroup = createPillarMeshes(PILLARS, pillarMat, BASIN_FLOOR, 2.0);

  // Stress scene: a level's worth of geometry around the pool, so the extra
  // scene passes cost what they would in the game. ~280 separate concrete
  // blocks (draw calls, and the full stone shader with the water-light
  // chunk) and 20 dense meshes (~20k triangles each), 8-40 m out.
  const stressGroup = new THREE.Group();
  {
    let seed = 1234;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 280; i++) {
      const w = 0.3 + rnd() * 2.7;
      const h = 0.3 + rnd() * 5;
      const d = 0.3 + rnd() * 2.7;
      const r = 8 + rnd() * 32;
      const a = rnd() * Math.PI * 2;
      const m = new THREE.Mesh(metricUVs(new THREE.BoxGeometry(w, h, d), 2.4), walkMat);
      m.position.set(Math.cos(a) * r, WALK_TOP + h / 2, Math.sin(a) * r);
      m.rotation.y = rnd() * Math.PI;
      m.receiveShadow = true;
      stressGroup.add(m);
    }
    const dense = new THREE.IcosahedronGeometry(1.2, 32);
    for (let i = 0; i < 20; i++) {
      const r = 10 + rnd() * 25;
      const a = rnd() * Math.PI * 2;
      const m = new THREE.Mesh(dense, walkMat);
      m.position.set(Math.cos(a) * r, WALK_TOP + 1.2, Math.sin(a) * r);
      stressGroup.add(m);
    }
  }
  stressGroup.visible = params.stress;
  scene.add(stressGroup);
  // Cast only: a convex pillar self-shadows through N.L already, and letting the
  // shadow map do it too cuts the lit side off early along a hard vertical line.
  // Cast from front faces: three defaults to back faces, which starts the
  // shadow at the pillar's far side and left a lit, glinting sliver of water
  // hugging it at the waterline and bed. (Safe because pillars don't receive.)
  pillarMat.shadowSide = THREE.FrontSide;
  pillarGroup.children.forEach((m) => { m.castShadow = true; });
  scene.add(pillarGroup);

  // ---------------------------------------------------------------- probe

  // One box-projected probe for the courtyard (CS2: parallax-corrected cubemaps).
  const probePos = new THREE.Vector3(0, 1.0, 0);
  const cubeRT = new THREE.WebGLCubeRenderTarget(256, {
    type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter,
  });
  const cubeCam = new THREE.CubeCamera(0.05, 300, cubeRT);
  cubeCam.position.copy(probePos);
  scene.add(cubeCam);

  // ---------------------------------------------------------------- water

  // What refraction sees: the scene clipped to below the water, so nothing
  // standing above the surface (the walkway lip, a pillar's upper part) can
  // hide the bed from the refracted ray or leak into the refracted image.
  // Clipped a little above rest level so the waterline band survives the
  // waves' displacement.
  const underRT = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType });
  underRT.depthTexture = new THREE.DepthTexture(1, 1, THREE.UnsignedIntType);
  const UNDER_CLIP = 0.03;     // m above rest level
  const underClip = [new THREE.Plane(new THREE.Vector3(0, -1, 0), UNDER_CLIP)];

  // What reflection sees: the scene above the rest plane from the camera
  // mirrored through it (planar reflection), with the same widened projection
  // as the below-water pass. Mipmapped, so rippled reflections can blur.
  const mirrorRT = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter,
  });
  mirrorRT.depthTexture = new THREE.DepthTexture(1, 1, THREE.UnsignedIntType);
  const mirrorClip = [new THREE.Plane(new THREE.Vector3(0, 1, 0), 0)];
  const mirrorCam = new THREE.PerspectiveCamera();
  const mirrorViewProj = new THREE.Matrix4();
  const _up = new THREE.Vector3();
  const _dir = new THREE.Vector3();
  function syncMirrorCam() {
    mirrorCam.projectionMatrix.copy(sceneCam.projectionMatrix);
    mirrorCam.projectionMatrixInverse.copy(sceneCam.projectionMatrixInverse);
    const p = camera.position;
    mirrorCam.position.set(p.x, -p.y, p.z);
    camera.getWorldDirection(_dir);
    _up.set(0, 1, 0).applyQuaternion(camera.quaternion);
    mirrorCam.up.set(_up.x, -_up.y, _up.z);
    mirrorCam.lookAt(p.x + _dir.x, -p.y - _dir.y, p.z + _dir.z);
    mirrorCam.updateMatrixWorld();
    mirrorViewProj.multiplyMatrices(mirrorCam.projectionMatrix, mirrorCam.matrixWorldInverse);
  }

  // The sun's penumbra (sun-pcss.glsl) needs the casters' raw light-space
  // depth, which three's comparison-only shadow map can't give: a second depth
  // render from the shadow camera, redone only when the shadow map is.
  const sunDepthRT = new THREE.WebGLRenderTarget(SHADOW_RES, SHADOW_RES, {
    depthTexture: new THREE.DepthTexture(SHADOW_RES, SHADOW_RES, THREE.UnsignedIntType),
  });
  const sunDepthMat = new THREE.MeshDepthMaterial({ side: THREE.DoubleSide, colorWrite: false });
  const sunPcssU = {
    uSunDepth: { value: sunDepthRT.depthTexture },
    uSunRight: { value: new THREE.Vector3(1, 0, 0) },
    uSunUp: { value: new THREE.Vector3(0, 1, 0) },
    uSunFwd: { value: new THREE.Vector3(0, 0, -1) },
    uSunExtent: { value: new THREE.Vector3(1, 1, 1) },
    uSunPcssOff: { value: new URLSearchParams(window.location.search).get('pcss') === '0' ? 1 : 0 },   // profiling
  };
  renderer.setRenderTarget(sunDepthRT);   // allocate it, cleared: no occluders until the first shadow render
  renderer.clear();
  renderer.setRenderTarget(null);
  function renderSunDepth() {
    // The shadow camera, placed as three's shadow pass will place it.
    sunLight.updateMatrixWorld();
    sunLight.target.updateMatrixWorld();
    sunLight.shadow.updateMatrices(sunLight);
    const cam = sunLight.shadow.camera;
    const hidden = [];
    scene.traverse((o) => { if (o.visible && (o.isMesh || o.isPoints || o.isLine) && !o.castShadow) { o.visible = false; hidden.push(o); } });
    const mask = cam.layers.mask;
    const clip = renderer.clippingPlanes;
    cam.layers.enableAll();
    renderer.clippingPlanes = [];
    scene.overrideMaterial = sunDepthMat;
    renderer.setRenderTarget(sunDepthRT);
    renderer.clear();
    renderer.render(scene, cam);
    scene.overrideMaterial = null;
    renderer.clippingPlanes = clip;
    cam.layers.mask = mask;
    for (const o of hidden) o.visible = true;
    const e = cam.matrixWorld.elements;
    sunPcssU.uSunRight.value.set(e[0], e[1], e[2]).normalize();
    sunPcssU.uSunUp.value.set(e[4], e[5], e[6]).normalize();
    sunPcssU.uSunFwd.value.set(-e[8], -e[9], -e[10]).normalize();
    sunPcssU.uSunExtent.value.set(cam.right - cam.left, cam.top - cam.bottom, cam.far - cam.near);
  }

  const waterU = {
    ...sunPcssU,
    uState: { value: sim.texture },
    uMask: { value: mask.texture },
    uWaterN: { value: waterN },
    uPoolSize: { value: sim.poolSize },
    uTexel: { value: new THREE.Vector2(1 / sim.width, 1 / sim.height) },
    uMPT: { value: sim.metresPerTexel },
    uAmp: { value: params.amplitude },
    uDisplace: { value: 1 },
    uTime: { value: 0 },
    uForm: { value: 0 },
    uView: { value: 0 },
    uChopMode: { value: 1 },
    uChop: { value: 0 },
    uChopScale: { value: 0 },
    uChopSpeed: { value: 0 },
    uCs2Phase: { value: 0 },
    uCs2Displace: { value: 0 },

    uMirror: { value: mirrorRT.texture },
    uMirrorDepth: { value: mirrorRT.depthTexture },
    uMirrorViewProj: { value: mirrorViewProj },
    uUnder: { value: underRT.texture },
    uUnderDepth: { value: underRT.depthTexture },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uMirrorRes: { value: new THREE.Vector2(1, 1) },
    uNear: { value: camera.near },
    uFar: { value: camera.far },
    uSceneProj: { value: sceneCam.projectionMatrix },
    uCamDir: { value: new THREE.Vector3() },

    uEnv: { value: cubeRT.texture },
    uProbePos: { value: probePos },
    uBoxMin: { value: new THREE.Vector3(-outerW / 2, BASIN_FLOOR, -outerD / 2) },
    uBoxMax: { value: new THREE.Vector3(outerW / 2, 60, outerD / 2) },

    // Until the sun's shadow map exists (the first render allocates it), a real
    // 1x1 depth texture: three's own fallback for an empty shadow sampler is
    // never uploaded, so WebGL flags a sampler/texture mismatch.
    uSunShadow: { value: placeholderShadow() },
    uSunShadowMatrix: { value: sunLight.shadow.matrix },
    uShadowTexel: { value: new THREE.Vector2(1 / SHADOW_RES, 1 / SHADOW_RES) },
    uShadowBias: { value: -0.00005 },   // the water isn't in the shadow map, so no acne to fight

    uAtten: { value: new THREE.Vector3() },
    uClutter: { value: sim.clutterTexture },
    // Base water (waterOptics) and silt, for the per-pixel optics (water-optics.glsl).
    // Silt: mineral particles (Babin et al. 2003): scattering ~0.5 m^2/g,
    // backscatter ratio ~0.02, absorption 0.041 m^2/g at 443 nm falling as
    // exp(-0.0123 (lambda - 443)): 0.003 / 0.011 / 0.037 at 656 / 550 / 450.
    woA: { value: new THREE.Vector3() },
    woB: { value: 0 },
    woBB: { value: 0 },
    woSiltB: { value: 0.5 },
    woSiltA: { value: new THREE.Vector3(0.003, 0.011, 0.037) },
    woSiltBBR: { value: 0.02 },
    uRrs: { value: new THREE.Vector3() },
    uKd: { value: new THREE.Vector3() },
    uRefract: { value: 0 },
    uChroma: { value: 0 },
    uReflMode: { value: 1 },
    uTraceMode: { value: 0 },
    uCostOff: { value: 0 },

    uSunDir: { value: sunDir },
    uSunColor: { value: SUN_COLOR },
    uSkyIrr: { value: HEMI_SKY.clone().multiplyScalar(HEMI_INTENSITY) },
    uSpecPower: { value: 300 },
    uCapillary: { value: 0.06 },
    uWindDir: { value: new THREE.Vector2(1, 0) },
    uWindSpeed: { value: 1 },
    uSimTime: { value: 0 },
    uSimAlpha: { value: 1 },
    uWindAng: { value: 0 },
    uChurnGain: { value: 0 },
    uRideGain: { value: 1 },
    uModGain: { value: 1 },
    uPatchiness: { value: 1 },
    uTransport: { value: sim.transportTexture },
    uWindDrift: { value: sim.params.windDrift },
    uFilmDetail: { value: createScumDetail(renderer, createFilmDetail()) },
    uFilmTile: { value: FILM_TILE },
    uFoamDetail: { value: createFoamDetail() },
    uClumpDetail: { value: createClumpDetail() },
    uClumpTile: { value: CLUMP_TILE },
    uFoamTile: { value: FOAM_TILE },
    uFoamStreakDir: { value: new THREE.Vector2(1, 0) },
    uFilmPeriod: { value: 6 },            // s: flow-map phase (film, oil: slow drifts)
    uFoamPeriod: { value: 2 },            // s: the foam's (it moves faster)
    uFilmTime: { value: 0 },
    uFilmCoords: sim.filmCoordsUniform,
    uFilmCoordW: sim.filmCoordWeights,
    uFilmPool: { value: new THREE.Vector2(POOL_W, POOL_D) },
    uFilmAlbedo: { value: new THREE.Vector3(0.13, 0.14, 0.045) },   // olive scum, linear (wet concrete ~0.25)
    uFilmDamp: { value: params.filmDamp },
    uFoamTest: { value: new URLSearchParams(window.location.search).get('foamTest') === '1' ? 1 : 0 },
    uShelter: { value: shelter.texture },
    uShelterAmount: { value: 1 },
  };

  // One vertex per texel.
  const water = new THREE.Mesh(
    new THREE.PlaneGeometry(POOL_W, POOL_D, sim.width, sim.height).rotateX(-Math.PI / 2),
    new THREE.ShaderMaterial({ vertexShader: waterVert, fragmentShader: waterFrag, uniforms: waterU }),
  );
  scene.add(water);

  // The under pass draws only what intersects the pool volume (layer 1):
  // the basin, the bed and the posts, however big the level around them.
  const UNDER_LAYER = 1;
  {
    const vol = new THREE.Box3(
      new THREE.Vector3(-POOL_W / 2 - 0.1, BASIN_FLOOR - 0.1, -POOL_D / 2 - 0.1),
      new THREE.Vector3(POOL_W / 2 + 0.1, UNDER_CLIP, POOL_D / 2 + 0.1),
    );
    const box = new THREE.Box3();
    scene.updateMatrixWorld(true);
    scene.traverse((o) => {
      // Lights are filtered by layer too: they all belong to the under pass.
      if (o.isLight) { o.layers.enable(UNDER_LAYER); return; }
      if (!o.isMesh || o === water) return;
      box.setFromObject(o);
      if (box.intersectsBox(vol)) o.layers.enable(UNDER_LAYER);
    });
  }
  // The mirror pass draws only what can show in a rippled, half-resolution
  // reflection (layer 2): everything within 3 m of the pool, and beyond that
  // only objects subtending at least mirrorMinAngle as seen from the pool
  // (bounding-sphere radius over distance). Smaller, farther things are a
  // few blurred pixels in the reflection; the probe carries the rest.
  const MIRROR_LAYER = 2;
  const nearPool = new THREE.Box3(
    new THREE.Vector3(-POOL_W / 2 - 3, BASIN_FLOOR, -POOL_D / 2 - 3),
    new THREE.Vector3(POOL_W / 2 + 3, 50, POOL_D / 2 + 3),
  );
  const poolFloorBox = new THREE.Box3(
    new THREE.Vector3(-POOL_W / 2, 0, -POOL_D / 2), new THREE.Vector3(POOL_W / 2, 0, POOL_D / 2),
  );
  function assignMirrorLayer() {
    const box = new THREE.Box3();
    const sphere = new THREE.Sphere();
    const minAngle = THREE.MathUtils.degToRad(params.mirrorMinAngle);
    let kept = 0;
    let dropped = 0;
    scene.updateMatrixWorld(true);
    scene.traverse((o) => {
      if (o.isLight || o === sky) { o.layers.enable(MIRROR_LAYER); return; }
      if (!o.isMesh || o === water) return;
      box.setFromObject(o);
      box.getBoundingSphere(sphere);
      const dist = Math.max(poolFloorBox.distanceToPoint(sphere.center), 1e-3);
      const show = box.intersectsBox(nearPool) || sphere.radius / dist >= minAngle;
      if (show) { o.layers.enable(MIRROR_LAYER); kept++; } else { o.layers.disable(MIRROR_LAYER); dropped++; }
    });
    console.log(`[mirror] ${kept} objects reflected, ${dropped} too small to show (< ${params.mirrorMinAngle} deg)`);
  }
  assignMirrorLayer();

  water.onBeforeRender = () => prof.mark('water');
  water.onAfterRender = () => prof.mark('scene');

  // Sunlight arriving on stone via the water (stone-caustics.glsl): transmitted
  // caustics below the waterline, reflected ones above. Shares the water's
  // uniform objects, so it follows the same waves, ripples, sun and shadow.
  const optics = { atten: waterU.uAtten.value, rrs: waterU.uRrs.value, kd: waterU.uKd.value, a: waterU.woA.value };
  waterOptics(params.secchi, params.backscatter, optics, params.attenShape, params.scatterShare);
  waterU.woB.value = optics.scatter;
  waterU.woBB.value = optics.bb;
  // The posts for contact shading: (x, z, cos, sin), (hw, hd, top, present).
  const postData = new Float32Array(16 * 4);
  const dummyCube = new THREE.WebGLCubeRenderTarget(1);
  function syncPosts() {
    postData.fill(0);
    (params.pillars ? PILLARS : []).slice(0, 8).forEach((p, i) => postData.set(
      [p.x, p.z, Math.cos(p.rot), Math.sin(p.rot), p.hw, p.hd, p.top, 1], i * 8));
  }
  syncPosts();

  sim.transportMat.uniforms.uPatchiness = waterU.uPatchiness;   // the same gusts drag the surface

  // Floating leaves and flecks (debris.js).
  const debris = createDebris(renderer, { poolW: POOL_W, poolD: POOL_D, waterU, sim, posts: postData, count: params.debris });
  scene.add(debris.mesh);
  waterU.uDebrisMask = { value: debris.mask };   // leaf shadows on the water body
  window.__debris = { debris, camera, POOL_W, POOL_D };   // for scripts/leafclick.mjs
  const debrisLegs = () => [...sim.pressure.values()].slice(0, 4).map((s) => ({ x: s.pos[0], z: s.pos[1], r: s.radius, presence: s.presence }));

  const waterLightU = {
    ...sunPcssU,
    uDebrisMask: { value: debris.mask },
    uTransport: waterU.uTransport,
    uWindDrift: waterU.uWindDrift,
    uFilmDetail: waterU.uFilmDetail,
    uFilmTile: waterU.uFilmTile,
    uFoamDetail: waterU.uFoamDetail,
    uClumpDetail: waterU.uClumpDetail,
    uClumpTile: waterU.uClumpTile,
    uFoamTile: waterU.uFoamTile,
    uFoamStreakDir: waterU.uFoamStreakDir,
    uFilmPeriod: waterU.uFilmPeriod,
    uFoamPeriod: waterU.uFoamPeriod,
    uFilmTime: waterU.uFilmTime,
    uFilmCoords: waterU.uFilmCoords,
    uFilmCoordW: waterU.uFilmCoordW,
    uFilmPool: waterU.uFilmPool,
    uFilmDamp: waterU.uFilmDamp,
    rcWaterN: waterU.uWaterN,
    rcState: waterU.uState,
    rcSunShadow: waterU.uSunShadow,
    rcSunShadowMatrix: waterU.uSunShadowMatrix,
    rcShadowTexel: waterU.uShadowTexel,
    rcSunDir: waterU.uSunDir,
    rcSunIrradiance: { value: sunLight.color.clone().multiplyScalar(sunLight.intensity) },
    rcPoolSize: waterU.uPoolSize,
    rcTexel: waterU.uTexel,
    rcMPT: waterU.uMPT,
    rcDisplaceOn: waterU.uDisplace,
    rcChopMode: waterU.uChopMode,
    rcCs2Phase: waterU.uCs2Phase,
    rcAmp: waterU.uAmp,
    rcTime: waterU.uTime,
    rcChop: waterU.uChop,
    rcChopScale: waterU.uChopScale,
    rcChopSpeed: waterU.uChopSpeed,
    rcWindDir: waterU.uWindDir,
    rcWindSpeed: waterU.uWindSpeed,
    rcSimTime: waterU.uSimTime,
    uSimAlpha: waterU.uSimAlpha,
    rcWindAng: waterU.uWindAng,
    rcChurnGain: waterU.uChurnGain,
    uRideGain: waterU.uRideGain,
    uModGain: waterU.uModGain,
    uPatchiness: waterU.uPatchiness,
    rcShelter: waterU.uShelter,
    uShelterAmount: waterU.uShelterAmount,
    rcAtten: waterU.uAtten,
    rcKd: { value: optics.kd },
    rcClutter: waterU.uClutter,
    woA: waterU.woA,
    woB: waterU.woB,
    woBB: waterU.woBB,
    woSiltB: waterU.woSiltB,
    woSiltA: waterU.woSiltA,
    woSiltBBR: waterU.woSiltBBR,
    rcContrast: { value: params.causticStrength },
    rcReflStrength: { value: params.reflectedLight },
    rcDebug: { value: 0 },
    rcLite: { value: 0 },
    rcEnv: { value: cubeRT.texture },
    rcProbePos: waterU.uProbePos,
    rcBoxMin: waterU.uBoxMin,
    rcBoxMax: waterU.uBoxMax,
    rcMeniscusH: { value: params.meniscusH },   // m: capillary rise on concrete (contact angle ~30 deg)
    rcPosts: { value: postData },
    rcBasinTop: { value: WALK_TOP },
    rcContact: { value: params.contact },
    rcWetBand: { value: 0.1 },
    rcFilmBand: { value: 0.03 },
    rcBiofilm: { value: 0.35 },
  };
  // Sunlight through the surface, projected per depth slice (causticVolume.js).
  const causticVol = createCausticVolume(renderer, waterLightU, { poolW: POOL_W, poolD: POOL_D, texW: 768, texH: 576, gridW: 448, gridH: 336 });
  Object.assign(waterLightU, {
    rcCausticSharp: { value: causticVol.smooth.texture },   // the sharp pattern, reconstructed (causticVolume.js)
    rcCausticBlur: { value: causticVol.blurred.texture },
    rcSliceDepth: { value: SLICE_DEPTHS },
    rcReflSlices: { value: causticVol.reflected.texture },
    rcReflHeight: { value: REFL_HEIGHTS },
  });
  for (const m of [wallMat, walkMat, bedMat, pillarMat]) addWaterLight(m, waterLightU);
  const runCausticAudit = createCausticAudit(renderer, waterLightU, causticVol, () => (params.pillars ? PILLARS : []));
  // The caustic audit reads textures back from the GPU (a stall): only in
  // capture runs, or from the button.
  let auditIn = params.capture ? 2 : 0;   // frames until it runs (uniforms are live by then)

  // Probe bake without the water or the sun disc (the glint term draws the sun).
  function bakeProbe() {
    water.visible = false;
    debris.mesh.visible = false;
    skyU.uSunDisc.value = 0;
    const debug = waterLightU.rcDebug.value;
    waterLightU.rcDebug.value = 0;       // never bake a debug view into the reflections
    waterLightU.rcLite.value = 1;        // and nothing that reads the probe itself (meniscus):
    waterLightU.rcEnv.value = dummyCube.texture;   // even bound but unread, it's a feedback loop
    if (sunLight.shadow.map) waterU.uSunShadow.value = sunLight.shadow.map.depthTexture;
    cubeCam.update(renderer, scene);
    waterLightU.rcDebug.value = debug;
    waterLightU.rcLite.value = 0;
    waterLightU.rcEnv.value = cubeRT.texture;
    skyU.uSunDisc.value = 1;
    water.visible = true;
    debris.mesh.visible = params.debris > 0;
  }

  function relight() {
    const a = THREE.MathUtils.degToRad(params.sunAzimuth);
    const e = THREE.MathUtils.degToRad(params.sunElevation);
    sunDir.set(Math.cos(e) * Math.sin(a), Math.sin(e), Math.cos(e) * Math.cos(a));
    sunLight.position.copy(sunDir).multiplyScalar(40);
    skyU.uCloudCover.value = params.cloudCover;
    const sl = computeSkylight(skyU, sunDir, sunLight.color.clone().multiplyScalar(sunLight.intensity), {
      hx: params.walls ? outerW / 2 : POOL_W / 2, hz: params.walls ? outerD / 2 : POOL_D / 2,
      top: params.walls ? WALK_TOP + WALL_H : WALK_TOP, poolW: POOL_W, poolD: POOL_D, C: params.skyC,
    });
    skyU.uSkyScale.value = sl.scale;
    const skyLum = 0.2126 * HEMI_SKY.r + 0.7152 * HEMI_SKY.g + 0.0722 * HEMI_SKY.b;
    hemi.color.copy(HEMI_SKY).multiplyScalar(sl.eWater / skyLum);
    waterU.uSkyIrr.value.copy(hemi.color);
    console.log(`[skylight] sky dome x${sl.scale.toFixed(3)}, sky view factor ${sl.svf.toFixed(3)}, `
      + `sky+walls on the water ${sl.eWater.toFixed(3)} (was ${(skyLum * HEMI_INTENSITY).toFixed(3)}), diffuse fraction ${(sl.diffuseFraction * 100).toFixed(0)}%`);
    renderer.shadowMap.needsUpdate = true;
    renderSunDepth();
    bakeProbe();
  }

  function applyPillars() {
    mask.setPillars(params.pillars ? PILLARS : []);
    syncPosts();
    pillarGroup.visible = params.pillars;
    wallGroup.visible = params.walls;
    relight();
  }

  applyPillars();

  // ---------------------------------------------------------------- post

  const composer = new EffectComposer(renderer);
  // MSAA only where the scene is rendered: RenderPass draws into
  // renderTarget2, the glare pass writes renderTarget1, and with two swaps
  // per frame (glare, output) that order never changes.
  composer.renderTarget1.samples = 0;
  composer.renderTarget2.samples = 4;
  composer.addPass(new RenderPass(scene, camera));
  // Glare from the eye's measured point-spread function (glare.js): only
  // light above display white is spread, with an inverse-square tail. The
  // sensor clip still applies to what it spreads.
  const bloom = new GlarePass({ camera, white: params.displayWhite, max: params.saturation, gain: params.glare });
  composer.addPass(bloom);
  composer.addPass(new OutputPass());
  const passLabels = ['scene', 'bloom', 'output'];
  composer.passes.forEach((pass, i) => {
    const render = pass.render.bind(pass);
    pass.render = (...args) => { prof.mark(passLabels[i] || `pass${i}`); render(...args); };
  });

  function resize() {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    composer.setSize(window.innerWidth, window.innerHeight);
    const db = renderer.getDrawingBufferSize(new THREE.Vector2());
    const sw = Math.round(db.x * SCENE_OVERSCAN);
    const sh = Math.round(db.y * SCENE_OVERSCAN);
    // Half resolution: the reflection is ripple-distorted and mip-filtered.
    mirrorRT.setSize(Math.ceil(sw / 2), Math.ceil(sh / 2));
    waterU.uMirrorRes.value.set(Math.ceil(sw / 2), Math.ceil(sh / 2));
    // Refraction reads the pool interior through turbid water (and a
    // ripple-bent, blurred trace): its detail is lost within centimetres,
    // so the pass needn't be full resolution (underScale, default 0.5).
    const uw = Math.ceil(sw * params.underScale);
    const uh = Math.ceil(sh * params.underScale);
    underRT.setSize(uw, uh);
    waterU.uResolution.value.set(uw, uh);
  }
  window.addEventListener('resize', resize);
  resize();

  // ---------------------------------------------------------------- camera

  const controls = new OrbitControls(camera, renderer.domElement);
  // Left button is for disturbing the water, as in the demo.
  controls.mouseButtons = { LEFT: -1, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE };
  controls.enableDamping = true;
  controls.screenSpacePanning = false;

  // Keep the pivot on the water inside the pool. Move the camera by the same
  // correction so the view doesn't jump.
  const pivotBefore = new THREE.Vector3();
  controls.addEventListener('change', () => {
    const t = controls.target;
    pivotBefore.copy(t);
    t.set(
      THREE.MathUtils.clamp(t.x, -POOL_W / 2, POOL_W / 2),
      0,
      THREE.MathUtils.clamp(t.z, -POOL_D / 2, POOL_D / 2),
    );
    camera.position.add(pivotBefore.sub(t).negate());
  });

  function eyeLevel() {
    params.cam = 'eye';
    controls.minDistance = 1.5;
    controls.maxDistance = 30;
    controls.minPolarAngle = 1.0;
    controls.maxPolarAngle = 1.5;
    camera.position.copy(EYE);
    controls.target.set(0, 0, -1);
    controls.update();
  }

  function topDown() {
    params.cam = 'top';
    controls.minDistance = 1;
    controls.maxDistance = 40;
    controls.minPolarAngle = 0;
    controls.maxPolarAngle = 1.5;
    camera.position.set(0, 10.5, 0.01);
    controls.target.set(0, 0, 0);
    controls.update();
  }

  function applyPreset(name) {
    const p = PRESETS[name];
    if (!p) return;
    params.preset = name;
    controls.minDistance = 0.5;
    controls.maxDistance = 40;
    controls.minPolarAngle = 0;
    controls.maxPolarAngle = 1.55;
    camera.position.fromArray(p.eye);
    controls.target.fromArray(p.aim);
    controls.update();
  }

  if (params.cam === 'top') topDown(); else eyeLevel();
  if (params.preset) applyPreset(params.preset);
  if (params.eye) camera.position.fromArray(params.eye.split(',').map(Number));
  if (params.aim) controls.target.fromArray(params.aim.split(',').map(Number));
  controls.update();

  // ---------------------------------------------------------------- input

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const waterPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const el = renderer.domElement;
  let dragging = false;

  function poolHit(e) {
    const r = el.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const p = raycaster.ray.intersectPlane(waterPlane, new THREE.Vector3());
    if (!p || Math.abs(p.x) > POOL_W / 2 || Math.abs(p.z) > POOL_D / 2) return null;
    return p;
  }

  // Click: a footfall (an instant crater). Drag: the leg stays in the water
  // as a pressure source that follows the pointer, stepped through every
  // position in between, so the wake is continuous. Release: the leg lifts
  // out and the water springs back.
  // Input history: the last 2 minutes of wading (world positions with
  // times), camera moves and setting changes, so a session can be replayed
  // exactly (scripts/sequence.mjs, REPLAY=). H saves it as a file.
  //   [t, 'd' | 'm', x, z]   leg planted / moved      [t, 'u']  lifted
  //   [t, 'c', ex, ey, ez, ax, ay, az]  camera (eye, aim): 10 Hz while it
  //     moves, and every 2 s regardless, so a window always starts with one
  //   [t, 's', property, value, name, previous]  a setting changed (name
  //     tells apart controllers sharing a property, e.g. 'value')
  const inputLog = [];
  const pushLog = (e) => {
    inputLog.push(e);
    while (inputLog.length && e[0] - inputLog[0][0] > 120) inputLog.shift();
  };
  const logInput = (k, p) => {
    const t = +(performance.now() / 1000).toFixed(3);
    pushLog(p ? [t, k, +p.x.toFixed(3), +p.z.toFixed(3)] : [t, k]);
  };
  let lastCamLog = -1;
  const lastEye = new THREE.Vector3(1e9, 0, 0);
  const lastAim = new THREE.Vector3(1e9, 0, 0);
  function logCamera() {
    const t = performance.now() / 1000;
    const moved = camera.position.distanceTo(lastEye) > 0.002 || controls.target.distanceTo(lastAim) > 0.002;
    if (!((moved && t - lastCamLog >= 0.1) || t - lastCamLog >= 2)) return;
    lastCamLog = t;
    lastEye.copy(camera.position);
    lastAim.copy(controls.target);
    const r = (v) => +v.toFixed(3);
    pushLog([+t.toFixed(3), 'c', r(lastEye.x), r(lastEye.y), r(lastEye.z), r(lastAim.x), r(lastAim.y), r(lastAim.z)]);
  }
  function plant(p) {
    if (p) sim.addImpulse(p.x, p.z, params.impactRadius, params.impactMomentum);
    wadeTo(p);
  }

  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    dragging = true;
    const p = poolHit(e);
    logInput('d', p);
    plant(p);
  });

  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const p = poolHit(e);
    logInput('m', p);
    wadeTo(p);
  });

  // Wade style. Classic (default, for play): the leg is wherever the pointer is, at any speed; a
  // flick drags it faster than any leg moves through water, and the wake
  // pinches into a spike with a chain of rings down it (and the water
  // wobbles like jelly). Wade (for testing realism): the leg chases the pointer at up to
  // wadeMaxSpeed (a brisk wade), so a fast flick makes it lag and the wake
  // opens into a V of chevrons, as a leg pushed through water does.
  let legPos = null;
  let legTarget = null;
  function wadeTo(p) {
    if (!p) {
      legPos = null;
      legTarget = null;
      sim.releasePressure('wade', params.liftMomentum);
      return;
    }
    if (params.wadeStyle === 'Classic' || !legPos) {
      legPos = p.clone();
      sim.setPressure('wade', p.x, p.z, params.wadeRadius, params.wadeDepth);
    }
    legTarget = p.clone();
  }
  // Each frame, before the sim steps: move the leg toward the pointer.
  function advanceLeg(dt) {
    if (params.wadeStyle === 'Classic' || !legPos || !legTarget) return;
    const d = legTarget.clone().sub(legPos);
    const len = d.length();
    const step = params.wadeMaxSpeed * dt;
    if (len > step) legPos.addScaledVector(d, step / len); else legPos.copy(legTarget);
    sim.setPressure('wade', legPos.x, legPos.z, params.wadeRadius, params.wadeDepth);
  }

  // Replay: events [t, k, x, z] with their original spacing (k: d down, m move, u up).
  window.__replay = (events) => new Promise((done) => {
    if (!events.length) { done(); return; }
    const t0 = events[0][0];
    const start = performance.now() / 1000;
    let i = 0;
    const tick = () => {
      const now = performance.now() / 1000 - start;
      while (i < events.length && events[i][0] - t0 <= now) {
        const ev = events[i++];
        const k = ev[1];
        if (k === 'c') {
          camera.position.set(ev[2], ev[3], ev[4]);
          controls.target.set(ev[5], ev[6], ev[7]);
          controls.update();
          continue;
        }
        if (k === 's') {
          const c = allControllers().find((cc) => cc.property === ev[2] && (ev[4] === undefined || cc._name === ev[4]));
          if (c) c.setValue(ev[3]);
          continue;
        }
        const p = ev[2] === undefined ? null : new THREE.Vector3(ev[2], 0, ev[3]);
        if (k === 'd') plant(p); else if (k === 'm') wadeTo(p); else wadeTo(null);
      }
      if (i < events.length) requestAnimationFrame(tick); else done();
    };
    requestAnimationFrame(tick);
  });

  const endDrag = () => { if (dragging) logInput('u', null); dragging = false; wadeTo(null); };
  el.addEventListener('pointerup', endDrag);
  el.addEventListener('pointercancel', endDrag);

  // ---------------------------------------------------------------- gui

  const readout = { k: '', steps: '', fps: '' };
  const actions = {
    reset: () => sim.clear(),
    stall: () => {
      const t = performance.now();
      while (performance.now() - t < 500) { /* deliberate frame spike */ }
    },
    eyeLevel,
    topDown,
  };

  // Two panels: the water on the right (what's tweaked most), lighting and
  // wind on the left, below the hint bar (the profiler and telemetry sit at
  // the bottom left). Every controller keeps its object and property: URL
  // overrides, the H-key session file, replays and the reset buttons use
  // those. Only Surface clutter and Water start open; a subfolder always
  // opens with its parent (nothing hidden inside an open folder); open or
  // closed is remembered per folder.
  const gui = new GUI({ title: 'Water' });
  const guiL = new GUI({ title: 'Light & wind' });
  Object.assign(guiL.domElement.style, { left: '12px', right: 'auto', top: '52px', maxHeight: 'calc(100% - 64px)' });
  const guis = [gui, guiL];
  const allControllers = () => guis.flatMap((g) => g.controllersRecursive());
  const refreshControllers = () => allControllers().forEach((c) => c.updateDisplay());

  // A row of buttons for a choice (presets), instead of a dropdown. The
  // property's own controller stays, hidden, as the source of truth.
  {
    const style = document.createElement('style');
    style.textContent = `.lil-gui .rc-row { display: flex; flex-wrap: wrap; gap: 3px; padding: 3px var(--padding, 4px) 3px 8px; }
      .lil-gui .rc-row button { flex: 1 1 var(--rc-basis, 28%); min-width: 0; height: var(--widget-height, 20px); border: none; border-radius: var(--widget-border-radius, 2px);
        background: var(--widget-color); color: var(--text-color); font: inherit; cursor: pointer; padding: 0 2px; }
      .lil-gui .rc-row button:hover { background: var(--hover-color); }
      .lil-gui .rc-row button.on { background: var(--number-color, #2cc9ff); color: #111; }`;
    document.head.appendChild(style);
  }
  // perRow: buttons per line (they wrap onto further lines).
  function buttonRow(folder, obj, prop, options, labels = options, onChange = null, perRow = 3) {
    const c = folder.add(obj, prop, options).hide();
    if (onChange) c.onChange(onChange);
    const row = document.createElement('div');
    row.className = 'rc-row';
    row.style.setProperty('--rc-basis', `${Math.floor(100 / perRow) - 6}%`);
    const buttons = options.map((opt, i) => {
      const b = document.createElement('button');
      b.textContent = labels[i];
      b.addEventListener('click', () => c.setValue(opt));
      row.appendChild(b);
      return b;
    });
    const refresh = () => buttons.forEach((b, i) => b.classList.toggle('on', obj[prop] === options[i]));
    const update = c.updateDisplay.bind(c);
    c.updateDisplay = () => { update(); refresh(); return c; };
    c.onFinishChange(refresh);
    c.domElement.after(row);
    refresh();
    return c;
  }

  // ---- right: the water
  buttonRow(gui, params, 'look', Object.keys(LOOKS), Object.keys(LOOKS), (k) => {
    applyLook(k);
    // What floats is laid down anew for the look (film, oil sheen, leaves).
    sim.seedFilm(params.scum);
    sim.seedOil(params.oil, false);   // and clears the silt stirred up in the last look
    debris.seed(params.debris);
    refreshControllers();
  }, 3);

  const fClutter = gui.addFolder('Surface clutter');
  const fLeaves = fClutter.addFolder('Leaves & flecks');
  fLeaves.add(params, 'debris', 0, 1024, 1).name('count (reseeds)').onChange((v) => debris.seed(v));
  fLeaves.add(sim.params, 'windDrift', 0, 0.05, 0.005).name('wind drift (x wind speed)')
    .onChange((v) => { waterU.uWindDrift.value = v; });
  const fFoam = fClutter.addFolder('Foam');
  fFoam.add(params, 'organics', 0, 1, 0.05).name('organics (foam life)');
  fFoam.add(sim.params, 'foamLife').name('lifetime (s)').listen().disable();
  fFoam.add(sim.params, 'foamCollapse', 0.2, 10, 0.1).name('froth collapse (s)');
  fFoam.add(sim.params, 'foamYield', 0, 0.2, 0.005).name('per J/m2 (yield)');
  fFoam.add(sim.params, 'airRise', 0.005, 0.5, 0.005).name('bubble rise speed (m/s)');
  fFoam.add(sim.params, 'plungeDepth', 0.02, 0.3, 0.01).name('plunge depth (m)');
  fFoam.add(sim.params, 'legU0', 0, 2, 0.05).name('leg foams above (m/s)');
  fFoam.add(sim.params, 'legFoam', 0, 5, 0.05).name('leg wake foam');
  fFoam.add(sim.params, 'legSat', 1, 5, 0.1).name('leg foam saturates at (m/s)');
  fFoam.add(sim.params, 'wallW0', 0, 0.3, 0.005).name('wall slap onset (m/s)');
  fFoam.add(sim.params, 'wallFoam', 0, 100, 1).name('wall slap foam');
  const fSilt = fClutter.addFolder('Silt');
  fSilt.add(sim.params, 'siltSettle', 0.0005, 0.02, 0.0005).name('settling (m/s)');
  fSilt.add(sim.params, 'siltStir', 0, 1500, 10).name('stirred by a leg');
  fSilt.add(sim.params, 'siltPuff', 0, 600, 10).name('per footfall');
  const fOil = fClutter.addFolder('Oil sheen');
  fOil.add(params, 'oil', 0, 1000, 10).name('thickness (nm, reseeds)').onChange((v) => sim.seedOil(v));
  const fFilm = fClutter.addFolder('Algae film (WIP)');
  fFilm.add(params, 'scum', 0, 1, 0.05).name('coverage (reseeds)').onChange((v) => sim.seedFilm(v));
  fFilm.add(sim.params, 'filmSpread', 0, 0.01, 0.0005).name('spreading (m2/s)');
  fFilm.add(sim.params, 'filmStiff', 0, 0.1, 0.005).name('stiffness (m2/s)');
  fFilm.add(sim.params, 'filmGrip', 0, 1, 0.05).name('wind grip on dense scum');
  fFilm.add(waterU.uFilmDamp, 'value', 0, 1, 0.05).name('calms chop');

  const fWater = gui.addFolder('Water optics');
  fWater.add(params, 'secchi', 0.03, 15, 0.01).name('Secchi depth (m)');
  fWater.add(params, 'backscatter', 0.005, 0.1, 0.001).name('backscatter (mud)');
  fWater.add(params, 'refraction', 0, 3, 0.01).name('refraction (x Snell)');
  fWater.add(params, 'chroma', 0, 20, 0.1).name('dispersion (x phys)');
  fWater.add(params, 'reflection', REFLECTION_MODES);

  const fWade = gui.addFolder('Wading & stirring').close();
  buttonRow(fWade, params, 'wadeStyle', ['Classic', 'Wade'], ['Classic (follows pointer)', 'Wade (speed-limited)'], null, 2);
  fWade.add(params, 'wadeMaxSpeed', 0.3, 3, 0.05).name('wade top speed (m/s)');
  fWade.add(params, 'wadeRadius', 0.03, 0.5, 0.01).name('wade radius (m)');
  fWade.add(params, 'wadeDepth', -0.5, 0, 0.005).name('wade depth');
  fWade.add(params, 'impactMomentum', 0, 3, 0.01).name('plant momentum (N s)');
  fWade.add(params, 'liftMomentum', 0, 3, 0.01).name('lift momentum (N s)');
  fWade.add(sim.params, 'plantTime', 0.01, 0.5, 0.01).name('plant / lift time (s)');
  fWade.add(params, 'impactRadius', 0.03, 0.5, 0.01).name('impact radius (m)');
  fWade.add(sim.params, 'maxWadeSpeed', 0.2, 3, 0.05).name('wake saturates at (m/s)');
  fWade.add(sim.params, 'eddyStir', 0, 3, 0.05).name("eddy stirring (x u')");
  fWade.add(sim.params, 'shedding', 0, 1, 0.01).name('vortex shedding (x leg speed)');
  fWade.add(sim.params, 'largeEddy', 0, 1, 0.01).name('slow wake eddies (m)');
  fWade.add(sim.params, 'eddy', 0.03, 0.3, 0.005).name('eddy size (m)');
  fWade.add(sim.params, 'turbForcing', 0, 3, 0.05).name("eddy push (x rho u'^2)");
  fWade.add(params, 'drips');
  fWade.add(params, 'dripRate', 0, 10, 0.1).name('drips / s');

  const fWet = gui.addFolder('Wet stone').close();
  fWet.add(waterLightU.rcMeniscusH, 'value', 0, 0.01, 0.0005).name('meniscus height (m)');
  fWet.add(waterLightU.rcContact, 'value', 0, 1, 0.05).name('contact shading');
  fWet.add(waterLightU.rcWetBand, 'value', 0, 0.6, 0.01).name('damp band (m)');
  fWet.add(waterLightU.rcFilmBand, 'value', 0, 0.15, 0.005).name('film band (m)');
  fWet.add(waterLightU.rcBiofilm, 'value', 0, 1, 0.01).name('biofilm');

  // ---- left: lighting and wind
  const fLight = guiL.addFolder('Light').close();
  fLight.add(params, 'sunAzimuth', 0, 360, 1).name('sun azimuth').onFinishChange(relight);
  fLight.add(params, 'sunElevation', 2, 89, 1).name('sun elevation').onFinishChange(relight);
  fLight.add(params, 'cloudCover', 0, 1, 0.01).name('cloud cover').onFinishChange(relight);
  fLight.add(params, 'skyC', 0.04, 0.4, 0.005).name('sky brightness (clear-sky C)').onFinishChange(relight);
  fLight.add(params, 'exposure', 0.2, 3, 0.01);
  fLight.add(params, 'glare', 0, 3, 0.05).name('glare (x measured PSF)');
  fLight.add(params, 'displayWhite', 0.5, 4, 0.05).name('display white (glare above)');
  fLight.add(params, 'specPower', 1000, 60000, 100).name('sun lobe power');
  const fUnder = fLight.addFolder('Underwater & reflected light');
  fUnder.add(causticVol.params, 'dispersion').name('caustic dispersion (RGB)');
  fUnder.add(causticVol.params, 'phaseG', 0.8, 0.99, 0.001).name('scattering mean cosine g');
  fUnder.add(params, 'reflectedLight', 0, 5, 0.01).name('reflected light (x phys)');
  fUnder.add(params, 'causticStrength', 0, 3, 0.01).name('reflected light focusing (x phys)');
  fUnder.add({ audit: () => { auditIn = 1; } }, 'audit').name('Audit caustics (console)');

  const fWind = guiL.addFolder('Waves & wind').close();
  fWind.add(sim.params, 'windSpeed', 0, 4, 0.05).name('wind speed (m/s)');
  fWind.add(sim.params, 'windAngle', 0, 360, 1).name('wind toward (deg)');
  fWind.add(sim.params, 'breeze', 0, 0.003, 0.00005).name('breeze pressure (m)');
  fWind.add(params, 'patchiness', 0, 1, 0.01).name('gust patchiness');
  fWind.add(params, 'shelter', 0, 1, 0.01).name('shelter from edge and pillars');
  fWind.add(params, 'amplitude', 0, 0.5, 0.005).name('amplitude (m)');
  fWind.add(params, 'displace').name('vertex displacement');
  fWind.add(params, 'chopMode', CHOP_MODES).name('ambient chop').onChange(() => syncControls());
  fWind.add(params, 'chop', 0, 1.5, 0.01).name('chop strength');
  fWind.add(params, 'chopChurn', 0, 3, 0.05).name('chop churn (x phys)');
  fWind.add(params, 'chopRide', 0, 3, 0.05).name('chop rides waves (x phys)');
  fWind.add(params, 'chopMod', 0, 3, 0.05).name('chop on crests (x phys)');
  fWind.add(params, 'chopScale', 0.05, 3, 0.01).name('chop scale (1/m)');
  fWind.add(params, 'chopSpeed', 0, 0.3, 0.001).name('chop scroll');
  const cPhase = fWind.add(params, 'cs2Phase', 0.2, 3, 0.01).name('CS2 phase offset');
  const cDisp = fWind.add(params, 'cs2Displace', 0, 0.6, 0.005).name('CS2 tap parallax');
  fWind.add(params, 'capillary', 0, 0.15, 0.001).name('capillary slope (rms)');

  const fScene = guiL.addFolder('Scene & camera').close();
  buttonRow(fScene, params, 'preset', ['', ...Object.keys(PRESETS)], ['free', ...Object.keys(PRESETS)], applyPreset);
  fScene.add(actions, 'eyeLevel').name('Camera: eye level');
  fScene.add(actions, 'topDown').name('Camera: top-down (debug)');
  fScene.add(params, 'pillars').onChange(applyPillars);
  fScene.add(params, 'walls').name('courtyard walls').onChange(applyPillars);
  fScene.add(params, 'stress').name('stress scene').onChange((v) => { stressGroup.visible = v; });

  const fSim = guiL.addFolder('Simulation (advanced)').close();
  fSim.add(sim.params, 'damping', 0, 5, 0.01).name('damping (1/s)');
  fSim.add(sim.params, 'longWave').name('long waves (shallow-water bulk)');
  fSim.add(sim.params, 'breakOnset', 0.1, 0.6, 0.01).name('breaking starts (slope)');
  fSim.add(sim.params, 'breakFull', 0.2, 0.8, 0.01).name('breaking limit (slope)');
  fSim.add(sim.params, 'breakRate', 0, 60, 1).name('breaking loss (1/s)');
  fSim.add(sim.params, 'breakToTurb', 0, 1, 0.05).name('breaking -> turbulence');
  fSim.add(params, 'simRate', ['auto', 60, 90, 120, 144, 165, 170, 240]).name('sim rate (Hz)').onChange(applyRate);
  fSim.add(sim.params, 'substeps', 1, 8, 1);
  fSim.add(sim.params, 'boundary', ['reflective', 'absorbing']).onChange(() => syncControls());
  const cAbsW = fSim.add(sim.params, 'absorbWidth', 1, 32, 1).name('absorb width (tx)');
  const cAbsS = fSim.add(sim.params, 'absorbStrength', 0, 1, 0.01).name('absorb strength');
  fSim.add(params, 'sleep').name('sleep when off screen').onChange((v) => { if (!v) sim.wake(); });
  const cK = fSim.add(readout, 'k').name('ω·dt (stable < 2)').listen().disable();
  fSim.add(readout, 'steps').name('steps / frame').listen().disable();
  fSim.add(readout, 'fps').listen().disable();
  fSim.add(actions, 'reset').name('Still the water');
  fSim.add({ measure: () => logSlope() }, 'measure').name('Measure slope (console)');
  fSim.add({ bench: () => logBench() }, 'bench').name('Benchmark solver (console)');

  const fDebug = guiL.addFolder('Debug & performance').close();
  fDebug.add(params, 'view', VIEWS).name('view mode');
  fDebug.add(params, 'profile').name('GPU profiler overlay').onChange((v) => {
    prof.enabled = v;
    profEl.style.display = v ? 'block' : 'none';
  });
  fDebug.add(params, 'traceMode', { 'both traced': 0, 'refraction untraced': 1, 'reflection untraced': 2, 'neither traced': 3 }).name('traces');
  fDebug.add(params, 'costOff', 0, 63, 1).name('cost off bits');
  fDebug.add(params, 'mirrorMinAngle', 0, 5, 0.1).name('reflect objects above (deg)').onFinishChange(assignMirrorLayer);
  fDebug.add(params, 'causticEvery', 1, 4, 1).name('underwater light every N frames');
  fDebug.add(params, 'underScale', 0.25, 1, 0.05).name('refraction pass resolution').onChange(() => resize());
  const scaleCtl = { renderScale };
  fDebug.add(scaleCtl, 'renderScale', 0.5, 1, 0.05).name('render scale (x pixel ratio)').onChange((v) => {
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2) * v);
    resize();
  });
  fDebug.add(actions, 'stall').name('Stall 500 ms');

  // Open or closed, remembered per folder (this browser only; the defaults
  // above when there's nothing stored or storage is blocked).
  for (const g of guis) {
    for (const f of g.foldersRecursive()) {
      const path = [];
      for (let n = f; n; n = n.parent) path.unshift(n._title);
      const key = `water-gui:${path.join('/')}`;
      try {
        const v = localStorage.getItem(key);
        if (v === 'open') f.open(); else if (v === 'closed') f.close();
      } catch { /* storage blocked: keep the default */ }
      f._storeKey = key;
    }
    g.onOpenClose((changed) => {
      if (!changed._storeKey) return;
      try { localStorage.setItem(changed._storeKey, changed._closed ? 'closed' : 'open'); } catch { /* ignore */ }
    });
  }

  // Reset buttons: a small ↺ beside every setting (back to its value at page
  // load: the default, or the URL's override), and "Reset all" at the top.
  {
    const style = document.createElement('style');
    style.textContent = `.lil-gui .rc-reset { flex: none; width: 18px; margin-left: 3px; padding: 0; border: none;
      background: none; color: var(--text-color); opacity: 0.35; cursor: pointer; font-size: 12px; line-height: 1; }
      .lil-gui .rc-reset:hover { opacity: 1; }`;
    document.head.appendChild(style);
    for (const c of allControllers()) {
      if (typeof c.initialValue === 'function' || c._disabled) continue;
      const b = document.createElement('button');
      b.className = 'rc-reset';
      b.title = `Reset to ${String(c.initialValue)}`;
      b.textContent = '↺';
      b.addEventListener('click', (e) => { e.stopPropagation(); c.reset(); });
      c.domElement.appendChild(b);
    }
    gui.add({ resetAll: () => guis.forEach((g) => g.reset()) }, 'resetAll').name('↺ Reset all settings');
    // Every setting change goes into the session log (with the value before
    // it, so a replay can start from the settings the window started with).
    const prevVal = new Map(allControllers().map((c) => [c, c.getValue()]));
    for (const g of guis) {
      g.onChange(({ controller, property, value }) => {
        if (typeof value === 'function' || typeof value === 'object') return;
        const prev = prevVal.get(controller);
        prevVal.set(controller, value);
        pushLog([+(performance.now() / 1000).toFixed(3), 's', property, value, controller._name, prev]);
      });
    }
    // Put it first.
    const all = gui.children[gui.children.length - 1];
    gui.$children.prepend(all.domElement);
  }

  // Keys 1-7: final, caustics, refraction offset, reflection, Fresnel, absorption, wetness.
  // C: copy this camera as URL parameters (eye=...&aim=...), for a capture of it.
  // H: copy the last 2 minutes of input, the camera and every changed setting
  // as JSON (scripts/sequence.mjs --replay replays it frame by frame).
  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement) return;
    if (e.key === '`') { telemetry.toggle(); return; }
    if (e.key === 'h' || e.key === 'H') {
      const f = (v) => v.toArray().map((x) => +x.toFixed(3));
      // Settings as they were when the window starts: the current ones, with
      // anything changed inside the window put back to its value before the
      // first change (the 's' events then replay the changes).
      const changed = {};
      for (const c of allControllers()) {
        const v = c.getValue();
        if (typeof v !== 'function' && typeof v !== 'object' && v !== c.initialValue) changed[c.property] = v;
      }
      const seen = new Set();
      for (const e of inputLog) {
        if (e[1] !== 's' || seen.has(e[2])) continue;
        seen.add(e[2]);
        if (e[5] !== undefined) changed[e[2]] = e[5];
      }
      // Moves thinned to 60 per second (a 165 Hz mouse makes a paste too long
      // to send); everything else kept.
      const events = [];
      let lastMove = -1;
      for (const e of inputLog) {
        if (e[1] === 'm' && e[0] - lastMove < 1 / 60) continue;
        if (e[1] === 'm') lastMove = e[0];
        events.push((e[1] === 'd' || e[1] === 'm') ? [e[0], e[1], +e[2].toFixed(2), +e[3].toFixed(2)] : e);
      }
      // The camera at the window's start (its first camera event), so the
      // replay opens where the session did.
      const firstCam = events.find((e) => e[1] === 'c');
      const eye = firstCam ? firstCam.slice(2, 5) : f(camera.position);
      const aim = firstCam ? firstCam.slice(5, 8) : f(controls.target);
      const rec = { eye, aim, endEye: f(camera.position), endAim: f(controls.target), settings: changed, events, telemetry: telemetry.log };
      const json = JSON.stringify(rec);
      const name = `water-session-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`;
      console.log(`[input] ${events.length} events over ${events.length ? (events[events.length - 1][0] - events[0][0]).toFixed(1) : 0} s -> ${name}`);
      // Saved as a file (to the browser's Downloads folder): no paste limit.
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      hintFlash = `Saved ${name} to Downloads (${events.length} inputs, ${telemetry.log.length} telemetry samples): tell Claude`;
      hintFlashUntil = performance.now() + 3000;
      hintEl.textContent = hintFlash;
      return;
    }
    if (e.key === 'c' || e.key === 'C') {
      const f = (v) => v.toArray().map((x) => x.toFixed(2)).join(',');
      const q = `eye=${f(camera.position)}&aim=${f(controls.target)}`;
      console.log(`[camera] ${q}`);
      navigator.clipboard?.writeText(q).catch(() => {});
      hintFlash = `Copied: ${q}`;
      hintFlashUntil = performance.now() + 2500;
      hintEl.textContent = hintFlash;
      return;
    }
    const i = Number(e.key) - 1;
    if (!(i >= 0 && i < VIEW_KEYS.length)) return;
    params.view = VIEW_NAMES[VIEW_KEYS[i]];
    refreshControllers();
  });

  if (params.capture) {
    guis.forEach((g) => g.hide());
    document.getElementById('hint').style.display = 'none';
  }

  function syncControls() {
    const absorbing = sim.params.boundary === 'absorbing';
    cAbsW.show(absorbing);
    cAbsS.show(absorbing);
    const cs2 = params.chopMode === CHOP_MODES.CS2;
    cPhase.show(cs2);
    cDisp.show(cs2);
  }
  syncControls();

  // ---------------------------------------------------------------- loop

  // Two stones dropped in at the start (~60 and 40 g at ~4 m/s), so there's
  // something on the water from the start.
  if (params.pulse) {
    const [px, pz, pr, pm] = params.pulse.split(',').map(Number);
    sim.addImpulse(px, pz, pr, pm);
  }
  if (params.openingDrops) {
    sim.addImpulse(-1.3, -0.5, 0.03, 0.25);
    sim.addImpulse(1.0, 1.1, 0.025, 0.16);
  }

  // Foam lifetime from the surfactants: clean water's bubbles burst in ~2 s;
  // dissolved organics and algae stabilise them for tens of seconds. The
  // water's organic load, and more of it where an algae film is present.
  function syncFoamLife() {
    const film = THREE.MathUtils.clamp(params.scum / 0.7, 0, 1);
    sim.params.foamLife = 2 + 28 * params.organics * (0.3 + 0.7 * film);
  }
  syncFoamLife();

  // The floating film, laid down before the sim starts moving it.
  sim.seedFilm(params.scum);
  sim.seedOil(params.oil);
  let filmSeeded = NaN;   // measured after the first step (the mask it reads is built there)

  // Capture mode: advance the sim a fixed amount on the fixed clock, then
  // freeze it and the animation time, so every run renders the same frame.
  syncShelter();

  // A scripted wade replays a click-drag through the same path as the mouse:
  // press at the start, pointer moves at wadeHz along the path, one sim
  // update per frame (60 Hz, as the browser gives). `wade` is a polyline,
  // x0,z0,x1,z1,...[,speed]: an odd count means the last number is the speed.
  if (params.capture) {
    const rate = sim.params.rate;
    const frames = Math.round(params.t * 60);
    const raw = params.wade ? params.wade.split(',').map(Number) : null;
    const speed = raw && raw.length % 2 === 1 ? raw.pop() : 1.0;
    const pts = [];
    for (let i = 0; raw && i + 1 < raw.length; i += 2) pts.push(new THREE.Vector2(raw[i], raw[i + 1]));
    const seg = [0];
    for (let i = 1; i < pts.length; i++) seg.push(seg[i - 1] + pts[i].distanceTo(pts[i - 1]));
    const dur = pts.length > 1 ? seg[seg.length - 1] / speed : 0;
    const at = (d) => {
      let i = 1;
      while (i < seg.length - 1 && seg[i] < d) i++;
      const f = Math.min(1, Math.max(0, (d - seg[i - 1]) / Math.max(seg[i] - seg[i - 1], 1e-9)));
      return new THREE.Vector3(pts[i - 1].x + (pts[i].x - pts[i - 1].x) * f, 0, pts[i - 1].y + (pts[i].y - pts[i - 1].y) * f);
    };
    const t0 = params.t - params.wadeAfter - dur;
    let nextMove = t0;
    let wadeCount = 0;
    let wading = false;
    for (let i = 0; i < frames; i++) {
      const time = i / 60;
      if (pts.length > 1 && time >= nextMove && time <= t0 + dur + 1e-6) {
        const pt = at(Math.min(dur, time - t0) * speed);
        if (!wading) {
          wading = true;
          sim.addImpulse(pt.x, pt.z, params.impactRadius, params.impactMomentum);
        }
        wadeTo(pt);
        wadeCount++;
        nextMove += 1 / params.wadeHz;
      } else if (wading && time > t0 + dur + 1e-6) {
        wading = false;
        wadeTo(null);
      }
      advanceLeg(1 / 60);
      sim.update(1 / 60);
      debris.update(1 / 60, i / 60, debrisLegs());
      if (i === 0) filmSeeded = sim.measureFlow().film;
    }
    // Land exactly on the capture time on the sim's own clock.
    sim.update(Math.max(0, params.t - frames / 60));
    if (pts.length > 1) console.log(`[wade] ${wadeCount} pointer moves from t=${t0.toFixed(2)} s over ${dur.toFixed(2)} s`);
  }


  // Frame cost: the whole frame (caustic volume and every pass), GPU and CPU,
  // averaged over n frames with the GPU drained on each side. The sim is
  // timed separately (sim.benchmark), per step.
  function benchFrame(n = 60) {
    const gl = renderer.getContext();
    renderFrame();
    gl.finish();
    const t0 = performance.now();
    for (let i = 0; i < n; i++) {
      causticVol.update(params.pillars ? PILLARS : []);
      renderFrame();
    }
    gl.finish();
    return (performance.now() - t0) / n;
  }

  function logBench() {
    const f = benchFrame();
    const stepMs = sim.benchmark().msPerStep;
    const rate = sim.params.rate;
    console.log(`[bench] frame (render + caustics): ${f.toFixed(2)} ms; sim ${stepMs.toFixed(3)} ms/step x ${rate} Hz `
      + `= ${(stepMs * rate / 1000 * 1000).toFixed(1)} ms per second; at ${rate} fps total ~${(f + stepMs).toFixed(2)} ms `
      + `of a ${(1000 / rate).toFixed(2)} ms frame (${renderer.domElement.width} x ${renderer.domElement.height})`);
    renderer.getContext().finish();
    const c0 = performance.now();
    for (let i = 0; i < 30; i++) causticVol.update(params.pillars ? PILLARS : []);
    renderer.getContext().finish();
    console.log(`[bench] caustic volume: ${((performance.now() - c0) / 30).toFixed(3)} ms per frame (${SLICE_DEPTHS.length} slices, dispersion ${causticVol.params.dispersion ? 'on' : 'off'})`);
    const b = sim.benchmark();
    console.log(`[bench] ${sim.width} x ${sim.height} texels: ${b.msPerStep.toFixed(3)} ms per step, `
      + `${b.msPerSecond.toFixed(1)} ms per simulated second (${sim.params.rate} Hz, ${sim.params.substeps} substep)`);
  }

  function logSlope() {
    if (params.pulse) {
      sim.measureSlope();
      const [px, pz] = params.pulse.split(',').map(Number);
      const depth = -bedHeight(px, pz);
      const j = Math.round((pz / POOL_D + 0.5) * sim.height - 0.5);
      const prof = [];
      for (let xm = px; xm <= POOL_W / 2; xm += 0.5) {
        const i = Math.round((xm / POOL_W + 0.5) * sim.width - 0.5);
        prof.push(`${xm.toFixed(1)}:${(sim.slopeBuf[(j * sim.width + i) * 4 + 3] * sim.amplitude * 1000).toFixed(2)}`);
      }
      console.log(`[profile mm] ${prof.join(' ')}`);
      console.log(`[front] ${sim.frontDistance(px, pz, 0.0005).toFixed(2)} m from the pulse after ${sim.time.toFixed(2)} s `
        + `(sqrt(g h) at the source, h ${depth.toFixed(2)} m: ${Math.sqrt(9.81 * depth).toFixed(2)} m/s)`);
    }
    const vb = new Float32Array(4);
    renderer.readRenderTargetPixels(sim.volume, 0, 0, 1, 1, vb);
    console.log(`[volume] gpu sum ${vb[0].toFixed(4)} over ${vb[1]} texels -> mean ${(vb[0] / Math.max(vb[1], 1) * sim.amplitude * 1000).toFixed(4)} mm`);
    const m = sim.measureSlope();
    console.log(`[surface] rms slope ${m.rmsSlope.toFixed(4)}, |height| max ${(m.maxHeight * 100).toFixed(2)} cm `
      + `at (${m.maxAt[0].toFixed(2)}, ${m.maxAt[1].toFixed(2)}), p99.9 ${(m.p999Height * 100).toFixed(2)} cm, p99 ${(m.p99Height * 100).toFixed(2)} cm, `
      + `mean height ${(m.meanHeight * 1000).toFixed(3)} mm, sim time ${sim.time.toFixed(1)} s`);
    // Surface velocity: for waves u = a omega and slope = a k, so rms u over
    // rms slope is a phase speed, ~sqrt(g / k): 0.6 m/s at 25 cm.
    const f = sim.measureFlow();
    console.log(`[flow] rms ${(f.rms * 100).toFixed(2)} cm/s, max ${(f.max * 100).toFixed(1)} cm/s, `
      + `mean (${(f.meanX * 1000).toFixed(2)}, ${(f.meanZ * 1000).toFixed(2)}) mm/s, rms u / rms slope ${(f.rms / m.rmsSlope).toFixed(2)} m/s, `
      + `film mean ${f.film.toFixed(4)} (seeded ${filmSeeded.toFixed(4)}: transport is conservative)`);
    {
      const st = new Float32Array(sim.width * sim.height * 4);
      renderer.readRenderTargetPixels(sim.read, 0, 0, sim.width, sim.height, st);
      let bMax = 0, bSum = 0, bN = 0;
      for (let i = 0; i < sim.width * sim.height; i++) { const v = st[i * 4 + 3]; bMax = Math.max(bMax, v); bSum += v; if (v > 1e-5) bN++; }
      console.log(`[breaking] last step: max ${bMax.toExponential(2)} m2/s2, sum ${bSum.toExponential(2)}, texels breaking ${bN}`);
    }
    const fm = sim.measureFlow();
    console.log(`[foam] mean cover ${fm.foam.toFixed(4)}, max ${fm.foamMax.toFixed(3)} at (${fm.foamAt[0].toFixed(2)}, ${fm.foamAt[1].toFixed(2)})`);
    const sl = sim.measureSilt();
    console.log(`[oil] mean thickness ${sl.oil.toFixed(1)} nm`);
    console.log(`[silt] mean ${sl.mean.toFixed(2)} g/m3, max ${sl.max.toFixed(1)} g/m3 at (${sl.at[0].toFixed(2)}, ${sl.at[1].toFixed(2)})`);
  }

  // Everything drawn per frame: the water's two views of the scene, then the
  // frame itself through bloom and output.
  // The pool volume's rectangle in a target's pixels, as seen by `cam` (null
  // if any corner is behind the camera: then the whole target). Everything
  // the refraction trace reads lies inside it.
  const poolCorners = [];
  for (const x of [-POOL_W / 2, POOL_W / 2]) {
    for (const y of [BASIN_FLOOR, UNDER_CLIP]) {
      for (const z of [-POOL_D / 2, POOL_D / 2]) poolCorners.push(new THREE.Vector3(x, y, z));
    }
  }
  const _pc = new THREE.Vector4();
  const _vp = new THREE.Matrix4();
  function poolScreenRect(cam, w, h) {
    _vp.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    let x0 = 1;
    let y0 = 1;
    let x1 = -1;
    let y1 = -1;
    for (const c of poolCorners) {
      _pc.set(c.x, c.y, c.z, 1).applyMatrix4(_vp);
      if (_pc.w <= 0.01) return null;
      x0 = Math.min(x0, _pc.x / _pc.w);
      x1 = Math.max(x1, _pc.x / _pc.w);
      y0 = Math.min(y0, _pc.y / _pc.w);
      y1 = Math.max(y1, _pc.y / _pc.w);
    }
    const px0 = Math.max(0, Math.floor((Math.max(x0, -1) * 0.5 + 0.5) * w) - 2);
    const py0 = Math.max(0, Math.floor((Math.max(y0, -1) * 0.5 + 0.5) * h) - 2);
    const px1 = Math.min(w, Math.ceil((Math.min(x1, 1) * 0.5 + 0.5) * w) + 2);
    const py1 = Math.min(h, Math.ceil((Math.min(y1, 1) * 0.5 + 0.5) * h) + 2);
    if (px1 <= px0 || py1 <= py0) return { x: 0, y: 0, w: 1, h: 1 };
    return { x: px0, y: py0, w: px1 - px0, h: py1 - py0 };
  }

  function renderFrame() {
  const debugView = params.view >= 1 && params.view <= 3;
  if (debugView) {
    // Raw buffer views: straight to the canvas, no tonemapping or bloom.
    // (The sim and underwater-light passes leave their own target bound;
    // without resetting it these views drew off screen: a blank canvas.)
    water.visible = true;
    renderer.setRenderTarget(null);
    renderer.render(scene, camera);
  } else {
    // The water's two views of the scene, both without the water: below
    // the surface for refraction, above it (mirrored) for reflection.
    // Global clip planes also clip three's shadow pass, so refresh a
    // pending shadow map unclipped first.
    prof.mark('under');
    water.visible = false;
    syncSceneCam();
    syncMirrorCam();
    if (renderer.shadowMap.needsUpdate) {
      renderer.setRenderTarget(underRT);
      renderer.render(scene, sceneCam);
    }
    // Clipping opens the pillars and walkway at the cut; their back faces
    // close it, or the mirror camera sees sky through a sliver at the
    // waterline (a bright line on every reflected pillar).
    for (const m of stoneMats) m.side = THREE.DoubleSide;
    sky.visible = false;
    waterLightU.rcLite.value = 1;
    renderer.clippingPlanes = underClip;
    renderer.setRenderTarget(underRT);
    // Only what's in the pool volume, and only where the pool can be on screen.
    sceneCam.layers.set(UNDER_LAYER);
    const rect = poolScreenRect(sceneCam, underRT.width, underRT.height);
    if (rect) {
      renderer.setScissor(rect.x, rect.y, rect.w, rect.h);
      renderer.setScissorTest(true);
    }
    renderer.render(scene, sceneCam);
    renderer.setScissorTest(false);
    sceneCam.layers.enableAll();
    // The glint draws the sun on the water; keep the disc out of the mirror.
    sky.visible = true;
    skyU.uSunDisc.value = 0;
    prof.mark('mirror');
    renderer.clippingPlanes = mirrorClip;
    renderer.setRenderTarget(mirrorRT);
    mirrorCam.layers.set(MIRROR_LAYER);
    renderer.render(scene, mirrorCam);
    renderer.clippingPlanes = [];
    waterLightU.rcLite.value = 0;
    for (const m of stoneMats) m.side = THREE.FrontSide;
    skyU.uSunDisc.value = 1;
    renderer.setRenderTarget(null);
    water.visible = true;
    composer.render();
  }
  }

  // Sim rate. 'auto' measures the display's refresh over the first frames
  // and steps the sim once per displayed frame, so no frame gets zero or two
  // steps (which reads as judder in the waves).
  let refreshSamples = [];
  function applyRate() {
    if (params.simRate !== 'auto') sim.params.rate = Number(params.simRate);
  }
  function measureRefresh(dtMs) {
    if (params.simRate !== 'auto' || params.capture || refreshSamples.length >= 90) return;
    if (dtMs > 2 && dtMs < 40) refreshSamples.push(dtMs);
    if (refreshSamples.length === 90) {
      refreshSamples.sort((x, y) => x - y);
      const hz = 1000 / refreshSamples[45];
      // Snap to the common refresh rates.
      const rates = [60, 75, 90, 100, 120, 144, 165, 170, 180, 240];
      sim.params.rate = rates.reduce((b, r) => (Math.abs(r - hz) < Math.abs(b - hz) ? r : b), 120);
      console.log(`[rate] display ~${hz.toFixed(1)} Hz: sim at ${sim.params.rate} Hz`);
    }
  }
  applyRate();

  // Compile every shader now, not lazily on the first frames (a stutter).
  // Includes the offscreen passes, by running them once.
  causticVol.update(params.pillars ? PILLARS : []);
  renderFrame();
  await renderer.compileAsync(scene, camera);

  // Profiler overlay (GPU ms per section).
  const profEl = document.createElement('pre');
  profEl.style.cssText = 'position:fixed;left:12px;bottom:12px;margin:0;font:11px/1.35 ui-monospace,Consolas,monospace;'
    + 'color:#b9c6d2;background:rgba(8,12,17,0.72);border:1px solid #22303f;border-radius:3px;padding:6px 9px;pointer-events:none;';
  profEl.style.display = params.profile && !params.capture ? 'block' : 'none';
  document.body.appendChild(profEl);
  let profShown = 0;
  prof.enabled = params.profile || params.bench;

  const poolBox = new THREE.Box3(
    new THREE.Vector3(-POOL_W / 2, BASIN_FLOOR, -POOL_D / 2),
    new THREE.Vector3(POOL_W / 2, 0.5, POOL_D / 2),
  );
  const _frustum = new THREE.Frustum();
  const _vpSleep = new THREE.Matrix4();

  let last = performance.now();
  let fpsFrames = 0;
  let fpsStart = last;
  let frame = 0;
  // How the sim's shaders are reacting (` shows it; H copies it with the inputs).
  const telemetry = window.__telemetry = createTelemetry(sim);

  // The light projected through the surface (caustic volume, ~1 ms) is
  // recomputed every `causticEvery` frames: the surface changes slowly next
  // to the frame rate, and the slices are sampled in between unchanged.
  // Captures (a frozen frame) always update.
  let causticFrame = 0;
  function causticTick() {
    if (params.capture && !params.bench) { causticVol.update(params.pillars ? PILLARS : [], prof.mark); return; }
    if (causticFrame++ % Math.max(1, params.causticEvery) === 0) causticVol.update(params.pillars ? PILLARS : [], prof.mark);
  }

  renderer.setAnimationLoop((now) => {
    if (!params.capture) telemetry.tick(now / 1000);
    measureRefresh(now - last);
    const dt = Math.max(0, (now - last) / 1000);
    last = now;
    frame++;
    // The first probe bake ran before the shadow map existed; redo it now.
    if (frame === 2) bakeProbe();
    // Ready once the shadow map, probe and caustic audit have all run.
    if (params.capture && frame === 6) {
      if (params.bench) logBench();
      logSlope();
      if (!params.bench) window.__captureReady = true;
    }
    // Bench: let the GPU timers collect ~120 frames (sim stepping), then log.
    if (params.capture && params.bench && !window.__captureReady && (prof.frames >= 400 || frame > 900)) {
      console.log(`[profile] ms per frame (${renderer.domElement.width} x ${renderer.domElement.height}, stress ${params.stress ? 'on' : 'off'}): ${prof.table()}`);
      console.log(`[profile] CPU ms per frame: ${prof.cpuTable()}; programs compiled so far: ${renderer.info.programs.length}`);
      window.__captureReady = true;
    }

    if (params.drips && Math.random() < params.dripRate * dt) {
      sim.addImpulse(
        (Math.random() - 0.5) * POOL_W,
        (Math.random() - 0.5) * POOL_D,
        0.003,                                    // a drop ~6 mm across (widened to the grid's 6 cm)
        0.0001 * (5 + Math.random() * 3),         // 0.1 g falling 2-3 m: 6-8 m/s
        7,
      );
    }

    logCamera();
    prof.mark('sim');
    // Sleep tier: off screen (the pool and its reflections can't be seen),
    // the sim stops; it catches up by damping when it comes back.
    if (!params.capture && params.sleep) {
      _frustum.setFromProjectionMatrix(_vpSleep.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      if (_frustum.intersectsBox(poolBox)) sim.wake(); else sim.sleep();
    }
    if (!params.capture) {
      advanceLeg(Math.min(dt, 0.1));
      sim.update(dt);
      if (!sim.asleep) debris.update(Math.min(dt, 0.05), sim.time, debrisLegs());
    }
    else if (params.bench && frame > 6) sim.update(1 / sim.params.rate);   // profile the sim too
    prof.mark(null);
    controls.update();

    waterU.uState.value = sim.texture;
    waterU.uTransport.value = sim.transportTexture;
    waterU.uClutter.value = sim.clutterTexture;
    waterU.uAmp.value = params.amplitude;
    sim.amplitude = params.amplitude;
    waterU.uDisplace.value = params.displace ? 1 : 0;
    waterU.uTime.value = params.capture ? params.t : now / 1000;
    waterU.uFilmTime.value = waterU.uTime.value;
    syncFoamLife();
    waterU.uFoamStreakDir.value.copy(sim.forcingMat.uniforms.uWindDir.value);
    waterU.uForm.value = 1;   // G holds the previous height
    waterU.uView.value = params.view;
    waterU.uChopMode.value = params.chopMode;
    waterU.uChop.value = params.chop;
    waterU.uChopScale.value = params.chopScale;
    waterU.uChopSpeed.value = params.chopSpeed;
    waterU.uCs2Phase.value = params.cs2Phase;
    waterU.uCs2Displace.value = params.cs2Displace;
    waterOptics(params.secchi, params.backscatter, optics, params.attenShape, params.scatterShare);
    waterU.woB.value = optics.scatter;
    waterU.woBB.value = optics.bb;
    causticVol.params.scatter = optics.scatter;
    causticVol.params.cG = optics.atten.y;
    causticVol.params.kdG = optics.kd.y;
    waterU.uRefract.value = params.refraction;
    waterU.uChroma.value = params.chroma;
    waterU.uReflMode.value = params.reflection;
    waterU.uTraceMode.value = params.traceMode;
    waterU.uCostOff.value = params.costOff;
    waterU.uSpecPower.value = params.specPower;
    waterU.uCapillary.value = params.capillary;
    waterU.uWindSpeed.value = sim.params.windSpeed;
    waterU.uWindDir.value.set(Math.cos(THREE.MathUtils.degToRad(sim.params.windAngle)), Math.sin(THREE.MathUtils.degToRad(sim.params.windAngle)));
    waterU.uSimTime.value = sim.time;
    // Captures land exactly on a step: show it, not a blend.
    waterU.uSimAlpha.value = params.capture ? params.midstep : sim.alpha;
    waterU.uWindAng.value = THREE.MathUtils.degToRad(sim.params.windAngle);
    waterU.uRideGain.value = params.chopRide;
    waterU.uModGain.value = params.chopMod;
    waterU.uPatchiness.value = params.patchiness;
    syncShelter();
    // Churn tilts the surface by ~q / (g l); the CS2 chop's rms slope is
    // ~0.052 x its strength (0.022 at 0.42), so this puts q in chop units.
    waterU.uChurnGain.value = params.chopChurn / (9.81 * sim.params.eddy * 0.0524 * Math.max(params.chop, 1e-3));
    waterLightU.rcContrast.value = params.causticStrength;
    waterLightU.rcReflStrength.value = params.reflectedLight;
    waterLightU.rcDebug.value = params.view === VIEWS['Caustics only'] ? 1 : params.view === VIEWS['Wetness mask'] ? 2
      : params.view === VIEWS['Contact shading'] ? 3 : 0;
    if (sunLight.shadow.map) waterU.uSunShadow.value = sunLight.shadow.map.depthTexture;
    camera.getWorldDirection(waterU.uCamDir.value);
    bloom.gain = params.bloom ? params.glare : 0;
    bloom.white = params.displayWhite;
    bloom.max = params.saturation;
    renderer.toneMappingExposure = params.exposure;
    if (auditIn > 0 && --auditIn === 0) runCausticAudit();
    // Before any pass that draws the stone under the water.
    causticTick();

    renderFrame();
    prof.mark(null);
    prof.endFrame();
    // Bench: keep the GPU busy (3 more full frames per display frame) so it
    // holds its clocks; at light load it drops to a power-saving state and
    // every timing inflates.
    if (params.capture && params.bench && frame > 6 && !window.__captureReady) {
      for (let k = 0; k < 3; k++) {
        prof.mark('sim');
        sim.update(1 / sim.params.rate);
        causticTick();
        renderFrame();
        prof.mark(null);
        prof.endFrame();
      }
    }
    if (prof.enabled && now - profShown > 500) {
      profShown = now;
      profEl.textContent = prof.table().replace(/, /g, '\n');
    }

    fpsFrames++;
    if (now - fpsStart > 250) {
      const k = sim.omegaDt;
      readout.k = `${k.toFixed(3)}${k > 2 ? '  UNSTABLE' : ''}`;
      readout.steps = String(sim.stepsLastFrame);
      readout.fps = (fpsFrames / ((now - fpsStart) / 1000)).toFixed(0);
      hintEl.textContent = now < hintFlashUntil ? hintFlash : `${hintBase} · ${readout.fps} fps`;
      cK.domElement.classList.toggle('unstable', k > 2);
      fpsFrames = 0;
      fpsStart = now;
    }
  });
}

function placeholderShadow() {
  const t = new THREE.DepthTexture(1, 1);
  t.compareFunction = THREE.LessEqualCompare;
  t.needsUpdate = true;
  return t;
}

function bedHeight(x, z) {
  const t = THREE.MathUtils.smoothstep(z, -2.2, 2.4);   // 0 far side, 1 near side
  return THREE.MathUtils.lerp(-0.85, -0.16, t) + 0.03 * Math.sin(x * 1.3) * Math.cos(z * 1.7);
}

// Box and plane UVs in metres, so textures tile at one scale on every face.
// `offset` is the mesh position, so neighbouring slabs line up.
function metricUVs(geometry, tile = 2, offset = [0, 0, 0]) {
  const pos = geometry.attributes.position;
  const nor = geometry.attributes.normal;
  const uv = geometry.attributes.uv;
  const [ox, oy, oz] = offset;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i) + ox;
    const y = pos.getY(i) + oy;
    const z = pos.getZ(i) + oz;
    const ax = Math.abs(nor.getX(i));
    const ay = Math.abs(nor.getY(i));
    const az = Math.abs(nor.getZ(i));
    if (ay >= ax && ay >= az) uv.setXY(i, x / tile, z / tile);
    else if (ax >= az) uv.setXY(i, z / tile, y / tile);
    else uv.setXY(i, x / tile, y / tile);
  }
  return geometry;
}

// Any key in either params object can be set from the query string.
function applyUrlOverrides(...targets) {
  const q = new URLSearchParams(window.location.search);
  for (const [key, raw] of q) {
    for (const t of targets) {
      if (!(key in t)) continue;
      const cur = t[key];
      t[key] = typeof cur === 'number' ? Number(raw)
             : typeof cur === 'boolean' ? raw !== 'false' && raw !== '0'
             : raw;
    }
  }
}
