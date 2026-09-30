import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

// Floating debris: fallen leaves and small flecks (seed husks, twig bits),
// as GPU particles on the water.
//   Motion: each one moves with the surface where it is: the water's velocity
//     (sim.js transport, whose orbital motion integrated along the path is
//     the waves' Stokes drift) plus the wind's drag on the top millimetres,
//     and turns with the flow's vorticity (half the curl). Walls and posts
//     stop it; a wading leg pushes it aside.
//   Look: matte, drawn on the displaced surface and tilted with it, lit by
//     the sun (with the sun's shadows) and sky; wet leaves have a faint gloss.
//   Light: each one blocks the light going into the water under it (a
//     coverage mask the caustic surface pass reads).
// Particle state (float texture, one texel each): xy position in pool metres
// (centred), z heading (radians), w seed (0-1): the kind and size come from it.

const SIDE = 32;                 // 1024 particles max
const quadVert = 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }';

const stepFrag = /* glsl */ `
  precision highp float;
  uniform sampler2D uParticles;
  uniform sampler2D uTransport;
  uniform sampler2D uShelter;
  uniform vec2 uPoolSize;
  uniform vec2 uWindDir;
  uniform float uWindSpeed;
  uniform float uWindDrift;
  uniform float uPatchiness;
  uniform float uShelterAmount;
  uniform float uTime;
  uniform float uDt;
  uniform int uCount;
  uniform vec4 uPosts[16];        // (x, z, cos, sin), (hw, hd, top, present)
  uniform vec4 uLegs[4];          // xy leg position (pool metres from the corner), z radius, w presence
  #include <water_noise>

  vec2 flowAt(vec2 xz) {
    vec2 uv = xz / uPoolSize + 0.5;
    vec2 u = textureLod(uTransport, uv, 0.0).rg;
    float gust = wsGust(xz, uWindDir, uWindSpeed, uTime);
    float g = mix(1.0, mix(0.35, 1.922, gust), uPatchiness);
    float shelter = mix(1.0, textureLod(uShelter, uv, 0.0).r, uShelterAmount);
    return u + uWindDir * (uWindDrift * uWindSpeed * g * shelter);
  }

  void main() {
    ivec2 c = ivec2(gl_FragCoord.xy);
    vec4 p = texelFetch(uParticles, c, 0);
    if (c.y * ${SIDE} + c.x >= uCount) { gl_FragColor = p; return; }
    float size = p.w < 0.35 ? mix(0.035, 0.075, fract(p.w * 7.3)) : mix(0.008, 0.02, fract(p.w * 5.1));
    float rad = 0.5 * size;

    // Midpoint step along the drift.
    vec2 v1 = flowAt(p.xy);
    vec2 v2 = flowAt(p.xy + 0.5 * uDt * v1);
    vec2 x = p.xy + uDt * v2;
    // Turn with the flow: omega = curl / 2.
    const float e = 0.05;
    float curl = ((flowAt(x + vec2(e, 0.0)).y - flowAt(x - vec2(e, 0.0)).y)
                - (flowAt(x + vec2(0.0, e)).x - flowAt(x - vec2(0.0, e)).x)) / (2.0 * e);
    float heading = p.z + 0.5 * curl * uDt;

    // A wading leg pushes it aside.
    for (int i = 0; i < 4; i++) {
      vec4 l = uLegs[i];
      if (l.w <= 0.0) continue;
      vec2 lp = l.xy - 0.5 * uPoolSize;
      vec2 d = x - lp;
      float r = l.z + rad;
      float dl = length(d);
      if (dl < r) x = lp + (dl > 1e-4 ? d / dl : vec2(1.0, 0.0)) * r;
    }
    // Posts: out to the nearest face (square posts, rotated).
    for (int i = 0; i < 8; i++) {
      vec4 a = uPosts[2 * i];
      vec4 b = uPosts[2 * i + 1];
      if (b.w < 0.5) continue;
      vec2 rel = x - a.xy;
      vec2 loc = vec2(rel.x * a.z + rel.y * a.w, -rel.x * a.w + rel.y * a.z);
      vec2 h = b.xy + rad;
      if (abs(loc.x) < h.x && abs(loc.y) < h.y) {
        if (h.x - abs(loc.x) < h.y - abs(loc.y)) loc.x = sign(loc.x) * h.x; else loc.y = sign(loc.y) * h.y;
        x = a.xy + vec2(loc.x * a.z - loc.y * a.w, loc.x * a.w + loc.y * a.z);
      }
    }
    // Walls.
    x = clamp(x, -0.5 * uPoolSize + rad, 0.5 * uPoolSize - rad);
    gl_FragColor = vec4(x, heading, p.w);
  }`;

// Instanced quad per particle, on the displaced surface.
const drawVert = /* glsl */ `
  uniform sampler2D uParticles;
  uniform sampler2D uState;
  uniform vec2 uPoolSize;
  uniform vec2 uTexel;
  uniform float uAmp;
  uniform float uMPT;
  uniform float uSimAlpha;
  uniform float uDisplace;
  attribute float aIndex;
  varying vec2 vLocal;
  varying float vSeed;
  varying vec3 vWorld;
  varying vec3 vN;
  float hAt(vec2 uv) { vec4 s = texture2D(uState, uv); return mix(s.g, s.r, uSimAlpha) * uAmp * uDisplace; }
  void main() {
    vec4 p = texture2D(uParticles, (vec2(mod(aIndex, ${SIDE}.0), floor(aIndex / ${SIDE}.0)) + 0.5) / ${SIDE}.0);
    float leaf = p.w < 0.35 ? 1.0 : 0.0;
    float size = leaf > 0.5 ? mix(0.035, 0.075, fract(p.w * 7.3)) : mix(0.008, 0.02, fract(p.w * 5.1));
    vec2 ext = leaf > 0.5 ? vec2(size, size * 0.55) : vec2(size, size * mix(0.4, 1.0, fract(p.w * 3.7)));
    vec2 local = position.xy * ext;
    float cr = cos(p.z), sr = sin(p.z);
    vec2 xz = p.xy + vec2(local.x * cr - local.y * sr, local.x * sr + local.y * cr);
    vec2 uv = xz / uPoolSize + 0.5;
    float h = hAt(uv);
    vec2 g = vec2(hAt(uv - vec2(uTexel.x, 0.0)) - hAt(uv + vec2(uTexel.x, 0.0)),
                  hAt(uv - vec2(0.0, uTexel.y)) - hAt(uv + vec2(0.0, uTexel.y))) / (2.0 * uMPT);
    vN = normalize(vec3(g.x, 1.0, g.y));
    vec3 wp = vec3(xz.x, h + 0.001, xz.y);
    vWorld = wp;
    vLocal = position.xy;
    vSeed = p.w;
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }`;

const drawFrag = /* glsl */ `
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform vec3 uSkyIrr;
  uniform sampler2DShadow uSunShadow;
  uniform mat4 uSunShadowMatrix;
  uniform float uShadowBias;
  #include <sun_pcss>
  varying vec2 vLocal;
  varying float vSeed;
  varying vec3 vWorld;
  varying vec3 vN;

  float hash(float n) { return fract(sin(n) * 43758.5453); }

  void main() {
    bool leaf = vSeed < 0.35;
    vec2 q = vLocal;   // -0.5..0.5
    vec3 albedo;
    if (leaf) {
      // Leaf: a pointed ellipse (both ends taper), stem at one end, midrib.
      float x = q.x * 2.0;
      float w = 0.5 * pow(max(1.0 - x * x, 0.0), 0.7) * (1.0 - 0.25 * x);
      if (abs(q.y) > w && !(x < -0.85 && abs(q.y) < 0.03)) discard;
      // Decaying leaves: brown to ochre to a dull green, darker at the rib.
      float k = hash(vSeed * 91.7);
      albedo = mix(mix(vec3(0.13, 0.07, 0.03), vec3(0.22, 0.14, 0.04), k), vec3(0.09, 0.10, 0.04), step(0.8, k));
      albedo *= 1.0 - 0.3 * smoothstep(0.03, 0.0, abs(q.y)) - 0.15 * step(0.9, hash(floor((q.x + q.y) * 9.0) + vSeed));
    } else {
      // Fleck: a rounded blob (husk, twig bit).
      if (length(q * vec2(1.0, 1.4)) > 0.5) discard;
      albedo = mix(vec3(0.06, 0.05, 0.03), vec3(0.16, 0.13, 0.08), hash(vSeed * 13.1));
    }
    vec3 L = normalize(uSunDir);
    vec3 V = normalize(vWorld - cameraPosition);
    vec4 sc = uSunShadowMatrix * vec4(vWorld, 1.0);
    vec3 c = sc.xyz / sc.w;
    c.z += uShadowBias;
    float vis = sunPcss(uSunShadow, c, vec3(0.0, 1.0, 0.0), sunIGN(gl_FragCoord.xy) * 6.2831853);
    float ndl = max(dot(vN, L), 0.0);
    // Faint broad gloss (wet leaf).
    vec3 H = normalize(L - V);
    float spec = leaf ? 0.04 * (20.0 + 2.0) * 0.159 * pow(max(dot(vN, H), 0.0), 20.0) : 0.0;
    vec3 col = albedo * 0.31830989 * (uSunColor * (ndl * vis) + uSkyIrr) + uSunColor * (spec * ndl * vis);
    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }`;

// Coverage for the light into the water: the particles drawn from above into
// a pool-sized mask (1 = covered).
const maskVert = /* glsl */ `
  uniform sampler2D uParticles;
  uniform vec2 uPoolSize;
  attribute float aIndex;
  varying vec2 vLocal;
  varying float vSeed;
  void main() {
    vec4 p = texture2D(uParticles, (vec2(mod(aIndex, ${SIDE}.0), floor(aIndex / ${SIDE}.0)) + 0.5) / ${SIDE}.0);
    float leaf = p.w < 0.35 ? 1.0 : 0.0;
    float size = leaf > 0.5 ? mix(0.035, 0.075, fract(p.w * 7.3)) : mix(0.008, 0.02, fract(p.w * 5.1));
    vec2 ext = leaf > 0.5 ? vec2(size, size * 0.55) : vec2(size, size * mix(0.4, 1.0, fract(p.w * 3.7)));
    vec2 local = position.xy * ext;
    float cr = cos(p.z), sr = sin(p.z);
    vec2 xz = p.xy + vec2(local.x * cr - local.y * sr, local.x * sr + local.y * cr);
    vLocal = position.xy;
    vSeed = p.w;
    gl_Position = vec4(xz / uPoolSize * 2.0, 0.0, 1.0);
  }`;
const maskFrag = /* glsl */ `
  varying vec2 vLocal;
  varying float vSeed;
  void main() {
    vec2 q = vLocal;
    if (vSeed < 0.35) {
      float x = q.x * 2.0;
      float w = 0.5 * pow(max(1.0 - x * x, 0.0), 0.7) * (1.0 - 0.25 * x);
      if (abs(q.y) > w) discard;
    } else if (length(q * vec2(1.0, 1.4)) > 0.5) discard;
    gl_FragColor = vec4(1.0);
  }`;

export function createDebris(renderer, { poolW, poolD, waterU, sim, posts, count = 400 }) {
  const opts = { type: THREE.FloatType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter };
  let read = new THREE.WebGLRenderTarget(SIDE, SIDE, opts);
  let write = new THREE.WebGLRenderTarget(SIDE, SIDE, opts);
  const maskRT = new THREE.WebGLRenderTarget(512, 384, { depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
  const pool = new THREE.Vector2(poolW, poolD);
  const legs = [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()];
  const tu = sim.transportMat.uniforms;

  const stepMat = new THREE.ShaderMaterial({
    vertexShader: quadVert,
    fragmentShader: stepFrag,
    uniforms: {
      uParticles: { value: null },
      uTransport: { value: null },
      uShelter: tu.uShelter,
      uPoolSize: { value: pool },
      uWindDir: tu.uWindDir,
      uWindSpeed: tu.uWindSpeed,
      uWindDrift: tu.uWindDrift,
      uPatchiness: tu.uPatchiness,
      uShelterAmount: tu.uShelterAmount,
      uTime: { value: 0 },
      uDt: { value: 0 },
      uCount: { value: count },
      uPosts: { value: posts },
      uLegs: { value: legs },
    },
    depthTest: false,
    depthWrite: false,
  });
  const quad = new FullScreenQuad(stepMat);

  // Seed: random over the water, outside the posts (the first step pushes
  // any that start inside one out).
  function seed(n) {
    const data = new Float32Array(SIDE * SIDE * 4);
    for (let i = 0; i < SIDE * SIDE; i++) {
      data[i * 4] = (Math.random() - 0.5) * poolW * 0.97;
      data[i * 4 + 1] = (Math.random() - 0.5) * poolD * 0.97;
      data[i * 4 + 2] = Math.random() * Math.PI * 2;
      data[i * 4 + 3] = Math.random();
    }
    const tex = new THREE.DataTexture(data, SIDE, SIDE, THREE.RGBAFormat, THREE.FloatType);
    tex.needsUpdate = true;
    const copy = new FullScreenQuad(new THREE.ShaderMaterial({
      vertexShader: quadVert,
      fragmentShader: 'precision highp float; uniform sampler2D t; void main() { gl_FragColor = texelFetch(t, ivec2(gl_FragCoord.xy), 0); }',
      uniforms: { t: { value: tex } },
    }));
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(read);
    copy.render(renderer);
    renderer.setRenderTarget(prev);
    copy.material.dispose();
    tex.dispose();
    setCount(n);
  }

  // Draw mesh: one instanced quad per particle.
  const base = new THREE.PlaneGeometry(1, 1);
  const geo = new THREE.InstancedBufferGeometry();
  geo.index = base.index;
  geo.setAttribute('position', base.getAttribute('position'));
  const idx = new Float32Array(SIDE * SIDE);
  for (let i = 0; i < idx.length; i++) idx[i] = i;
  geo.setAttribute('aIndex', new THREE.InstancedBufferAttribute(idx, 1));
  geo.instanceCount = count;
  const drawMat = new THREE.ShaderMaterial({
    vertexShader: drawVert,
    fragmentShader: drawFrag,
    uniforms: {
      uParticles: { value: read.texture },
      uState: waterU.uState,
      uPoolSize: { value: pool },
      uTexel: waterU.uTexel,
      uAmp: waterU.uAmp,
      uMPT: waterU.uMPT,
      uSimAlpha: waterU.uSimAlpha,
      uDisplace: waterU.uDisplace,
      uSunDir: waterU.uSunDir,
      uSunColor: waterU.uSunColor,
      uSkyIrr: waterU.uSkyIrr,
      uSunShadow: waterU.uSunShadow,
      uSunShadowMatrix: waterU.uSunShadowMatrix,
      uShadowBias: waterU.uShadowBias,
      uSunDepth: waterU.uSunDepth,
      uSunRight: waterU.uSunRight,
      uSunUp: waterU.uSunUp,
      uSunFwd: waterU.uSunFwd,
      uSunExtent: waterU.uSunExtent,
      uSunPcssOff: waterU.uSunPcssOff,
    },
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const mesh = new THREE.Mesh(geo, drawMat);
  mesh.frustumCulled = false;

  const maskMat = new THREE.ShaderMaterial({
    vertexShader: maskVert,
    fragmentShader: maskFrag,
    uniforms: { uParticles: drawMat.uniforms.uParticles, uPoolSize: { value: pool } },
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const maskMesh = new THREE.Mesh(geo, maskMat);
  maskMesh.frustumCulled = false;
  const maskScene = new THREE.Scene();
  maskScene.add(maskMesh);
  const maskCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  function setCount(n) {
    stepMat.uniforms.uCount.value = Math.min(n, SIDE * SIDE);
    geo.instanceCount = Math.min(n, SIDE * SIDE);
    mesh.visible = n > 0;
  }

  // One step of dt seconds. `legList`: [{x, z (pool metres from the corner), r, presence}].
  function update(dt, time, legList = []) {
    if (geo.instanceCount === 0) return;
    for (let i = 0; i < 4; i++) {
      const l = legList[i];
      legs[i].set(l ? l.x : 0, l ? l.z : 0, l ? l.r : 0, l ? l.presence : 0);
    }
    const u = stepMat.uniforms;
    u.uParticles.value = read.texture;
    u.uTransport.value = sim.transportTexture;
    u.uTime.value = time;
    u.uDt.value = dt;
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(write);
    quad.render(renderer);
    [read, write] = [write, read];
    drawMat.uniforms.uParticles.value = read.texture;
    // Coverage mask for the light going into the water.
    const prevClear = renderer.getClearColor(new THREE.Color());
    const prevAlpha = renderer.getClearAlpha();
    renderer.setClearColor(0x000000, 0);
    renderer.setRenderTarget(maskRT);
    renderer.clear(true, false, false);
    renderer.render(maskScene, maskCam);
    renderer.setClearColor(prevClear, prevAlpha);
    renderer.setRenderTarget(prev);
  }

  seed(count);
  return { mesh, update, seed, setCount, mask: maskRT.texture };
}
