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
//     the sun (with the sun's shadows) and sky; wet patches carry a gloss.
//   Light: each one blocks the light going into the water under it (a
//     coverage mask the caustic surface pass reads).
// Particle state (float texture, one texel each): xy position in pool metres
// (centred), z heading (radians), w seed (0-1): the kind and size come from it.

const SIDE = 32;                 // 1024 particles max
const quadVert = 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }';

// JS mirror of LEAF_GLSL's dIsLeaf / dSize / dCapsule, for seeding without
// overlaps: keep in step with the GLSL. Returns the capsule's segment ends
// and radius in pool metres for a particle at (x, z) with heading h, seed s.
const fract = (v) => v - Math.floor(v);
function capsuleOf(x, z, h, s) {
  const leaf = s < 0.45;
  const size = leaf ? 0.06 + 0.08 * fract(s * 7.3) : 0.008 + 0.012 * fract(s * 5.1);
  const k = fract(s * 13.7);
  const [cx, hl, r] = !leaf ? [0, 0, 0.5] : k < 0.4 ? [-0.05, 0, 0.49] : k < 0.75 ? [0.135, 0.155, 0.33] : [0.135, 0.045, 0.44];
  const dx = Math.cos(h), dz = Math.sin(h);
  return { a: [x + dx * (cx - hl) * size, z + dz * (cx - hl) * size], b: [x + dx * (cx + hl) * size, z + dz * (cx + hl) * size], r: r * size,
    half: 0.5 * (leaf ? 1.35 * size : size) };
}
// Distance between segments p1-q1 and p2-q2 (Ericson 5.1.9), as the shader.
function segDist(p1, q1, p2, q2) {
  const d1 = [q1[0] - p1[0], q1[1] - p1[1]], d2 = [q2[0] - p2[0], q2[1] - p2[1]], r = [p1[0] - p2[0], p1[1] - p2[1]];
  const A = d1[0] * d1[0] + d1[1] * d1[1], E = d2[0] * d2[0] + d2[1] * d2[1], F = d2[0] * r[0] + d2[1] * r[1];
  let s = 0, t = 0;
  if (A > 1e-10 || E > 1e-10) {
    if (A <= 1e-10) t = Math.min(Math.max(F / E, 0), 1);
    else {
      const C = d1[0] * r[0] + d1[1] * r[1];
      if (E <= 1e-10) s = Math.min(Math.max(-C / A, 0), 1);
      else {
        const B = d1[0] * d2[0] + d1[1] * d2[1], den = A * E - B * B;
        s = den > 1e-10 ? Math.min(Math.max((B * F - C * E) / den, 0), 1) : 0;
        t = (B * s + F) / E;
        if (t < 0) { t = 0; s = Math.min(Math.max(-C / A, 0), 1); } else if (t > 1) { t = 1; s = Math.min(Math.max((B - C) / A, 0), 1); }
      }
    }
  }
  return Math.hypot(p1[0] + d1[0] * s - p2[0] - d2[0] * t, p1[1] + d1[1] * s - p2[1] - d2[1] * t);
}

// Leaves (reference/Leaves, insung-yoon): 6-14 cm, of three kinds (a lobed
// maple, a serrated ovate leaf, a heart with a drip tip), on a thin stem.
// Flecks (seed husks, twig bits): 1-2 cm blobs. Shared by the particle step
// (size), the draw and the light mask.
const LEAF_GLSL = /* glsl */ `
  bool dIsLeaf(float s) { return s < 0.45; }
  float dSize(float s) {
    return dIsLeaf(s) ? mix(0.06, 0.14, fract(s * 7.3)) : mix(0.008, 0.02, fract(s * 5.1));
  }
  vec2 dExt(float s) {
    float size = dSize(s);
    return dIsLeaf(s) ? vec2(1.35 * size, size) : vec2(size, size * mix(0.4, 1.0, fract(s * 3.7)));
  }
  // Leaf shape at the quad's local coords q (-0.5..0.5). Returns how far inside
  // the blade (0 at the edge, 1 at the middle, < 0 outside). kind: 0 maple,
  // 1 ovate, 2 heart; bc: blade coords (maple: radius, angle; others: 0 base
  // .. 1 tip, across); stem: x how far inside the stem across it (half
  // width 0.012 minus the distance to its line), y how far along it;
  // edge: distance inside the outline (continuous, for edge antialiasing).
  float dLeaf(vec2 q, float s, out float kind, out vec2 bc, out vec2 stem, out float edge) {
    float X = q.x * 1.35;
    float Y = q.y;
    const float XB = -0.35;
    const float XT = 0.62;
    float k = fract(s * 13.7);
    kind = k < 0.4 ? 0.0 : k < 0.75 ? 1.0 : 2.0;
    float xs = kind == 0.0 ? -0.2 : XB + 0.02;
    float yc = Y + 0.03 * (X - xs) * (X - xs) * sign(fract(s * 3.1) - 0.5);
    stem = vec2(0.012 - abs(yc), min(xs - X, X + 0.66));
    if (kind == 0.0) {
      // Maple: five pointed lobes around a centre near the base, toothed.
      vec2 d = vec2(X + 0.05, Y);
      float r = length(d);
      float th = atan(d.y, d.x);
      // Broad lobes (sinuses about halfway in), pointed tips, a few teeth.
      float lobe = abs(cos(th * 2.5));
      float R = 0.25 + 0.24 * pow(lobe, 0.45) * mix(0.8, 1.0, pow(lobe, 8.0));
      R *= mix(0.5, 1.0, smoothstep(3.1, 2.5, abs(th)));
      R *= 1.0 - 0.07 * lobe * abs(sin(th * 20.0 + s * 40.0));
      bc = vec2(r / 0.5, th);
      edge = R - r;
      return (R - r) / R;
    }
    float b = (X - XB) / (XT - XB);
    bc = vec2(b, Y);
    float bb = clamp(b, 0.0, 1.0);
    float w;
    if (kind == 1.0) {
      w = 0.33 * pow(max(sin(3.14159 * pow(bb, 0.75)), 0.0), 0.9);
      w *= 1.0 - 0.08 * abs(sin(bb * 48.0));
    } else {
      w = 0.44 * max(sin(3.14159 * pow(bb, 0.55)), 0.0) * (1.0 - 0.55 * smoothstep(0.7, 1.0, bb));
    }
    edge = min(w - abs(Y), min(X - XB, XT - X));
    if (b <= 0.0 || b >= 1.0) return -1.0;
    return (w - abs(Y)) / max(w, 1e-3);
  }
  // Contact shape (particles don't overlap): a capsule along the heading
  // covering the blade (not the stem), in units of the size: x centre along
  // the heading, y half-length of its segment, z radius. Mirrored in JS
  // (capsuleOf) for seeding: keep the two in step.
  vec3 dCapsule(float s) {
    if (!dIsLeaf(s)) return vec3(0.0, 0.0, 0.5);
    float k = fract(s * 13.7);
    return k < 0.4 ? vec3(-0.05, 0.0, 0.49) : k < 0.75 ? vec3(0.135, 0.155, 0.33) : vec3(0.135, 0.045, 0.44);
  }
  float dHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float dNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(dHash(i), dHash(i + vec2(1.0, 0.0)), f.x), mix(dHash(i + vec2(0.0, 1.0)), dHash(i + vec2(1.0, 1.0)), f.x), f.y);
  }
`;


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
  uniform int uContactOnly;       // 1: an extra constraint pass (legs, contact, posts, walls), no drift
  uniform vec4 uPosts[16];        // (x, z, cos, sin), (hw, hd, top, present)
  uniform vec4 uLegs[4];          // xy leg position (pool metres from the corner), z radius, w presence
  uniform sampler2D uEddyPsi;     // sim stirring: stream function at cell corners (eddy.frag.glsl)
  uniform vec2 uSimSize;          // sim grid, texels
  #include <water_noise>
  ${LEAF_GLSL}

  // The eddies' stirring felt by a floating thing of half-size a: v = (dpsi/dz,
  // -dpsi/dx), differenced across its extent, which is the stirring averaged
  // over it: eddies smaller than a leaf push its two ends opposite ways and
  // largely cancel; the slow wake eddies carry it round.
  float uAvgHalf;
  vec2 eddyAt(vec2 xz) {
    vec2 t = 1.0 / uSimSize;
    vec2 uv = ((xz / uPoolSize + 0.5) * uSimSize + 0.5) * t;
    float dx = uPoolSize.x * t.x;
    float n = max(uAvgHalf / dx, 1.0);   // half-width in texels
    float px = textureLod(uEddyPsi, uv + vec2(n * t.x, 0.0), 0.0).r - textureLod(uEddyPsi, uv - vec2(n * t.x, 0.0), 0.0).r;
    float pz = textureLod(uEddyPsi, uv + vec2(0.0, n * t.y), 0.0).r - textureLod(uEddyPsi, uv - vec2(0.0, n * t.y), 0.0).r;
    return vec2(pz, -px) / (2.0 * n * dx);
  }

  // Closest points between segments a0-a1 and b0-b1 (Ericson 5.1.9).
  void segSeg(vec2 a0, vec2 a1, vec2 b0, vec2 b1, out vec2 ca, out vec2 cb) {
    vec2 d1 = a1 - a0, d2 = b1 - b0, r = a0 - b0;
    float A = dot(d1, d1), E = dot(d2, d2), F = dot(d2, r);
    float s = 0.0, t = 0.0;
    if (A <= 1e-10 && E <= 1e-10) { ca = a0; cb = b0; return; }
    if (A <= 1e-10) { t = clamp(F / E, 0.0, 1.0); }
    else {
      float C = dot(d1, r);
      if (E <= 1e-10) { s = clamp(-C / A, 0.0, 1.0); }
      else {
        float B = dot(d1, d2), den = A * E - B * B;
        s = den > 1e-10 ? clamp((B * F - C * E) / den, 0.0, 1.0) : 0.0;
        t = (B * s + F) / E;
        if (t < 0.0) { t = 0.0; s = clamp(-C / A, 0.0, 1.0); }
        else if (t > 1.0) { t = 1.0; s = clamp((B - C) / A, 0.0, 1.0); }
      }
    }
    ca = a0 + d1 * s;
    cb = b0 + d2 * t;
  }

  vec2 flowAt(vec2 xz) {
    vec2 uv = xz / uPoolSize + 0.5;
    vec2 u = textureLod(uTransport, uv, 0.0).rg;
    float gust = wsGust(xz, uWindDir, uWindSpeed, uTime);
    float g = mix(1.0, mix(0.35, 1.922, gust), uPatchiness);
    float shelter = mix(1.0, textureLod(uShelter, uv, 0.0).r, uShelterAmount);
    return u + eddyAt(xz) + uWindDir * (uWindDrift * uWindSpeed * g * shelter);
  }

  void main() {
    ivec2 c = ivec2(gl_FragCoord.xy);
    vec4 p = texelFetch(uParticles, c, 0);
    if (c.y * ${SIDE} + c.x >= uCount) { gl_FragColor = p; return; }
    float rad = 0.5 * dExt(p.w).x;   // the leaf's half-length, stem included

    uAvgHalf = 0.5 * dExt(p.w).x;
    vec2 x = p.xy;
    float heading = p.z;
    if (uContactOnly == 0) {
      // Midpoint step along the drift.
      vec2 v1 = flowAt(p.xy);
      vec2 v2 = flowAt(p.xy + 0.5 * uDt * v1);
      x = p.xy + uDt * v2;
      // Turn with the flow: omega = curl / 2.
      const float e = 0.05;
      float curl = ((flowAt(x + vec2(e, 0.0)).y - flowAt(x - vec2(e, 0.0)).y)
                  - (flowAt(x + vec2(0.0, e)).x - flowAt(x - vec2(0.0, e)).x)) / (2.0 * e);
      heading = p.z + 0.5 * curl * uDt;
    }

    // A wading leg pushes it aside: out of the leg as it plants (its radius
    // grows with its presence), eased over ~0.1 s and no faster than 1.5 m/s,
    // so a leaf stepped on slides off instead of jumping. The leg's own flow
    // (the transport above) carries it the rest of the way.
    for (int i = 0; i < 4; i++) {
      vec4 l = uLegs[i];
      if (l.w <= 0.0) continue;
      vec2 lp = l.xy - 0.5 * uPoolSize;
      vec2 d = x - lp;
      float r = l.z * l.w + 0.35 * dSize(p.w);
      float dl = length(d);
      if (dl < r) {
        float push = min((r - dl) * min(uDt / 0.1, 1.0), 1.5 * uDt);
        x += (dl > 1e-4 ? d / dl : vec2(cos(p.w * 40.0), sin(p.w * 40.0))) * push;
      }
    }
    // Contact: leaves and flecks don't pass through each other (floating
    // things touch and are held apart; a stack of them clipped). Each capsule
    // moves out of any it overlaps by half the overlap, eased over ~0.05 s and
    // no faster than 1.5 m/s (as fast as a wading leg can shove one into
    // another), so they bump and slide past rather than jump. No torque.
    // Against the others' positions from the last step.
    {
      int self = c.y * ${SIDE} + c.x;
      vec3 me = dCapsule(p.w) * dSize(p.w);
      vec2 dir = vec2(cos(heading), sin(heading));
      vec2 a0 = x + dir * (me.x - me.y), a1 = x + dir * (me.x + me.y);
      float reachA = abs(me.x) + me.y + me.z;
      vec2 push = vec2(0.0);
      for (int j = 0; j < ${SIDE * SIDE}; j++) {
        if (j >= uCount) break;
        if (j == self) continue;
        vec4 q = texelFetch(uParticles, ivec2(j % ${SIDE}, j / ${SIDE}), 0);
        vec3 ot = dCapsule(q.w) * dSize(q.w);
        float reachB = abs(ot.x) + ot.y + ot.z;
        if (length(q.xy - x) > reachA + reachB) continue;
        vec2 od = vec2(cos(q.z), sin(q.z));
        vec2 ca, cb;
        segSeg(a0, a1, q.xy + od * (ot.x - ot.y), q.xy + od * (ot.x + ot.y), ca, cb);
        vec2 dv = ca - cb;
        float dist = length(dv);
        float overlap = me.z + ot.z - dist;
        if (overlap <= 0.0) continue;
        vec2 nrm = dist > 1e-5 ? dv / dist : normalize(vec2(cos(float(self) * 2.4 + 1.0), sin(float(self) * 2.4 + 1.0)));
        push += nrm * (0.5 * overlap);
      }
      float pl = length(push);
      if (pl > 0.0) x += push / pl * min(pl * min(uDt / 0.05, 1.0), 1.5 * uDt);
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
  // The height of the surface the water mesh actually draws: flat triangles
  // between its vertices, one per sim cell corner (PlaneGeometry split along
  // the (0,1)-(1,0) diagonal, u along x, v along z). The smooth height at a
  // leaf's own vertex sits below those triangles in a trough by up to
  // A (k dx)^2 / 8, ~5 mm under a wading wave, which put leaves under water.
  float hWater(vec2 xz) {
    vec2 g = (xz / uPoolSize + 0.5) / uTexel;
    vec2 i = floor(g);
    vec2 f = g - i;
    float ha = hAt(i * uTexel);
    float hb = hAt((i + vec2(0.0, 1.0)) * uTexel);
    float hc = hAt((i + 1.0) * uTexel);
    float hd = hAt((i + vec2(1.0, 0.0)) * uTexel);
    return f.x + f.y <= 1.0 ? ha + f.x * (hd - ha) + f.y * (hb - ha)
                            : hc + (1.0 - f.x) * (hb - hc) + (1.0 - f.y) * (hd - hc);
  }
  ${LEAF_GLSL}
  void main() {
    vec4 p = texture2D(uParticles, (vec2(mod(aIndex, ${SIDE}.0), floor(aIndex / ${SIDE}.0)) + 0.5) / ${SIDE}.0);
    vec2 local = position.xy * dExt(p.w);
    float cr = cos(p.z), sr = sin(p.z);
    vec2 xz = p.xy + vec2(local.x * cr - local.y * sr, local.x * sr + local.y * cr);
    vec2 uv = xz / uPoolSize + 0.5;
    // A leaf is flat segments (1/8 of it each way); where one spans a sharp
    // crest of the water mesh (the steep fold round a leg's crater), its
    // straight edge passed under the crest (up to 10 mm, measured). Each
    // vertex sits on the highest water within half a segment of it, so every
    // segment clears the crests it spans; the extra float is a few mm at most
    // and only where the water folds.
    vec2 ext = dExt(p.w);
    vec2 ax = vec2(cr, sr) * (0.5 * ext.x / 8.0);
    vec2 ay = vec2(-sr, cr) * (0.5 * ext.y / 8.0);
    float h = max(max(hWater(xz), max(hWater(xz + ax), hWater(xz - ax))),
                  max(hWater(xz + ay), hWater(xz - ay)));
    vec2 g = vec2(hAt(uv - vec2(uTexel.x, 0.0)) - hAt(uv + vec2(uTexel.x, 0.0)),
                  hAt(uv - vec2(0.0, uTexel.y)) - hAt(uv + vec2(0.0, uTexel.y))) / (2.0 * uMPT);
    vN = normalize(vec3(g.x, 1.0, g.y));
    // Each at its own sub-mm height, so overlapping ones don't z-fight.
    vec3 wp = vec3(xz.x, h + 0.001 + 0.001 * fract(p.w * 97.0), xz.y);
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
  ${LEAF_GLSL}

  void main() {
    bool leaf = dIsLeaf(vSeed);
    vec2 q = vLocal;   // -0.5..0.5
    vec3 albedo;
    float cov = 1.0;
    float wet = 0.0;
    vec2 crinkle = vec2(0.0);
    if (leaf) {
      float kind, edge;
      vec2 bc, stem;
      float inside = dLeaf(q, vSeed, kind, bc, stem, edge);
      // Edge coverage from the distance over its screen-space rate, turned
      // into MSAA coverage (alpha to coverage): smooth outlines, no sorting.
      float bladeCov = clamp(edge / max(fwidth(edge), 1e-5) + 0.5, 0.0, 1.0);
      // The stem is thinner than a pixel from a few metres: drawn at least a
      // pixel wide, with its coverage scaled by how much thinner it really
      // is, so it stays a faint continuous line instead of breaking into dots.
      float fwA = max(fwidth(stem.x), 1e-5);
      float halfW = max(0.012, 0.5 * fwA);
      float stemCov = clamp((halfW - (0.012 - stem.x)) / fwA + 0.5, 0.0, 1.0) * (0.012 / halfW)
                    * clamp(stem.y / max(fwidth(stem.y), 1e-5) + 0.5, 0.0, 1.0);
      cov = max(bladeCov, stemCov);
      if (cov <= 0.0) discard;
      bool onStem = stemCov > bladeCov;
      // Fallen and decaying: ochre, tan-orange, brown, bleached, yellow-green.
      float c = fract(vSeed * 29.3);
      bool pale = c >= 0.75 && c < 0.9;
      albedo = c < 0.3 ? vec3(0.30, 0.17, 0.03) : c < 0.55 ? vec3(0.24, 0.11, 0.035)
             : c < 0.75 ? vec3(0.10, 0.05, 0.017) : pale ? vec3(0.26, 0.20, 0.12) : vec3(0.17, 0.17, 0.035);
      vec2 nq = q * vec2(1.35, 1.0) + vSeed * 17.0;
      albedo *= mix(0.78, 1.15, dNoise(nq * 5.0));                             // mottling
      albedo *= 1.0 - 0.5 * smoothstep(0.7, 0.8, dNoise(nq * 24.0));           // fungal speckles
      albedo *= mix(0.55, 1.0, smoothstep(0.0, 0.25, inside));                // rotting edge
      // Veins: darker lines (paler on bleached leaves).
      float vein;
      if (kind == 0.0) {
        float phi = floor(bc.y / 1.2566 + 0.5) * 1.2566;
        vein = (abs(phi) < 2.6 && bc.x * 0.5 * abs(sin(bc.y - phi)) < 0.008) ? 1.0 : 0.0;
      } else {
        float y = abs(bc.y);
        vein = y < 0.012 ? 1.0 : (fract(bc.x * 7.0 - y * 2.4) < 0.07 && inside > 0.1) ? 0.6 : 0.0;
      }
      albedo *= mix(1.0, pale ? 1.25 : 0.7, vein);
      if (onStem) albedo = vec3(0.12, 0.07, 0.03);                             // stem
      // Where a water film sits (reference/Leaves): a floating leaf rides a
      // little into the water, so ripples lap over its rim and wet a band a
      // few mm wide along the edge, uneven; now and then a small pool in the
      // blade. The rest dries matte. The film at the edge curves down into
      // the meniscus, so little of it faces the sun's mirror direction: it
      // mostly darkens the leaf there, with a faint sheen.
      float band = 0.04 + 0.08 * dNoise(nq * 4.0 + 1.3);
      float rim = 0.35 * (1.0 - smoothstep(0.5 * band, band, inside));
      float pool = 0.4 * smoothstep(0.75, 0.9, dNoise(nq * 3.0 + 5.3));
      float film = max(rim / 0.35, pool / 0.4);
      wet = onStem ? 0.0 : max(rim, pool) * (0.5 + 0.5 * dNoise(nq * 20.0 + 2.9));
      albedo *= 1.0 - 0.2 * film;                                             // wet darkening
      // The leaf's crinkle and vein relief, which breaks a glint on it into
      // streaks and sparkle (for the gloss only).
      crinkle = vec2(dNoise(nq * 16.0 + 0.5), dNoise(nq * 16.0 + 7.1)) - 0.5;
    } else {
      // Fleck: a rounded blob (husk, twig bit).
      float e = 0.5 - length(q * vec2(1.0, 1.4));
      cov = clamp(e / max(fwidth(e), 1e-5) + 0.5, 0.0, 1.0);
      if (cov <= 0.0) discard;
      albedo = mix(vec3(0.06, 0.05, 0.03), vec3(0.16, 0.13, 0.08), hash(vSeed * 13.1));
    }
    vec3 L = normalize(uSunDir);
    vec3 V = normalize(vWorld - cameraPosition);
    vec4 sc = uSunShadowMatrix * vec4(vWorld, 1.0);
    vec3 c = sc.xyz / sc.w;
    c.z += uShadowBias;
    float vis = sunPcss(uSunShadow, c, vec3(0.0, 1.0, 0.0), sunIGN(gl_FragCoord.xy) * 6.2831853);
    float ndl = max(dot(vN, L), 0.0);
    // Gloss only where a water film still sits on the leaf: a sharp glint
    // near the sun's mirror direction, as the water's own (Schlick, F0 of
    // water). The damp rest is matte: a broad sheen there washed every leaf
    // out to a milky grey away from the glint.
    vec3 H = normalize(L - V);
    const float n = 300.0;
    vec3 Ns = normalize(vN + 0.15 * vec3(crinkle.x, 0.0, crinkle.y));
    float F = 0.02 + 0.98 * pow(1.0 - max(dot(H, -V), 0.0), 5.0);
    float spec = leaf ? wet * F * (n + 8.0) * 0.0398 * pow(max(dot(Ns, H), 0.0), n) : 0.0;
    vec3 col = albedo * 0.31830989 * (uSunColor * (ndl * vis) + uSkyIrr) + uSunColor * (spec * ndl * vis);
    gl_FragColor = vec4(col, cov);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }`;

// Coverage for the light into the water: the particles drawn from above into
// a pool-sized mask (1 = covered), added up and capped at 1. The mask's
// texels are ~1.6 cm and flecks 0.8-2 cm: drawn as their exact shape, a
// drifting fleck covered a texel centre on some frames and not others, so
// its shadow blinked. Flecks are drawn instead as a smooth blob at least 2.5
// texels across whose total equals the fleck's real area (the shadow slides
// smoothly and keeps its strength on average); leaves keep their outline,
// antialiased.
const maskVert = /* glsl */ `
  uniform sampler2D uParticles;
  uniform vec2 uPoolSize;
  uniform vec2 uMaskTexel;         // m per mask texel
  attribute float aIndex;
  varying vec2 vLocal;
  varying float vSeed;
  varying float vBlobGain;         // flecks: blob peak so its integral is the fleck's area
  ${LEAF_GLSL}
  void main() {
    vec4 p = texture2D(uParticles, (vec2(mod(aIndex, ${SIDE}.0), floor(aIndex / ${SIDE}.0)) + 0.5) / ${SIDE}.0);
    vec2 ext = dExt(p.w);
    vBlobGain = 0.0;
    if (!dIsLeaf(p.w)) {
      vec2 drawn = max(ext, vec2(2.5 * max(uMaskTexel.x, uMaskTexel.y)));
      // Fleck area pi/5.6 ext.x ext.y; blob (1 - (2r)^2)^2 over the drawn
      // quad integrates to pi/12 of its area.
      vBlobGain = (12.0 / 5.6) * (ext.x * ext.y) / (drawn.x * drawn.y);
      ext = drawn;
    }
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
  varying float vBlobGain;
  ${LEAF_GLSL}
  void main() {
    vec2 q = vLocal;
    float cov;
    if (dIsLeaf(vSeed)) {
      float kind, edge;
      vec2 bc, stem;
      dLeaf(q, vSeed, kind, bc, stem, edge);
      cov = clamp(edge / max(fwidth(edge), 1e-5) + 0.5, 0.0, 1.0);
    } else {
      float r2 = 4.0 * dot(q, q);
      cov = vBlobGain * pow(max(1.0 - r2, 0.0), 2.0);
    }
    if (cov <= 0.0) discard;
    gl_FragColor = vec4(cov, 0.0, 0.0, 0.0);   // R only: G carries the wake memory (churnMat)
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
      uContactOnly: { value: 0 },
      uPosts: { value: posts },
      uLegs: { value: legs },
      uEddyPsi: sim.eddyUniform,
      uSimSize: { value: new THREE.Vector2(sim.width, sim.height) },
    },
    depthTest: false,
    depthWrite: false,
  });
  const quad = new FullScreenQuad(stepMat);

  // Seed: most in a dozen drifts (leaves gather where wind and flow leave
  // them, overlapping), the rest scattered; the first step pushes any that
  // start inside a post out.
  function seed(n) {
    const data = new Float32Array(SIDE * SIDE * 4);
    // A fixed seed (mulberry32), so every load lays the leaves out the same
    // and a recorded session replays against the leaves it was recorded on.
    let st = 0x9e3779b9;
    const rand = () => {
      st = (st + 0x6d2b79f5) | 0;
      let t = Math.imul(st ^ (st >>> 15), 1 | st);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const drifts = Array.from({ length: 12 }, () => [(rand() - 0.5) * poolW * 0.9, (rand() - 0.5) * poolD * 0.9]);
    const gauss = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
    // No overlaps: each particle tries up to 30 spots (in its drift, then
    // anywhere) until its capsule clears every one already placed (a 0.25 m
    // grid finds the neighbours). Drifts come out as touching clusters.
    const cell = 0.25, grid = new Map();
    const key = (x, z) => `${Math.floor(x / cell)},${Math.floor(z / cell)}`;
    const clear = (cap) => {
      const cx = (cap.a[0] + cap.b[0]) / 2, cz = (cap.a[1] + cap.b[1]) / 2;
      for (let gx = -1; gx <= 1; gx++) for (let gz = -1; gz <= 1; gz++) {
        for (const o of grid.get(key(cx + gx * cell, cz + gz * cell)) || []) {
          if (segDist(cap.a, cap.b, o.a, o.b) < cap.r + o.r) return false;
        }
      }
      return true;
    };
    for (let i = 0; i < SIDE * SIDE; i++) {
      const d = drifts[i % drifts.length];
      const inDrift = rand() < 0.75;
      const s = Math.fround(rand());
      let x = 0, z = 0, h = 0, cap = null;
      for (let t = 0; t < 30; t++) {
        const drift = inDrift && t < 20;
        h = rand() * Math.PI * 2;
        const half = capsuleOf(0, 0, h, s).half;
        const mx = poolW / 2 - half, mz = poolD / 2 - half;
        x = drift ? THREE.MathUtils.clamp(d[0] + 0.2 * gauss(), -mx, mx) : (rand() * 2 - 1) * mx;
        z = drift ? THREE.MathUtils.clamp(d[1] + 0.2 * gauss(), -mz, mz) : (rand() * 2 - 1) * mz;
        cap = capsuleOf(x, z, h, s);
        if (clear(cap)) break;
      }
      const k = key((cap.a[0] + cap.b[0]) / 2, (cap.a[1] + cap.b[1]) / 2);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(cap);
      data[i * 4] = x;
      data[i * 4 + 1] = z;
      data[i * 4 + 2] = h;
      data[i * 4 + 3] = s;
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

  // Draw mesh: one instanced quad per particle, subdivided near the sim's
  // grid spacing (a 14 cm leaf spans ~9 texels) so it bends with the ripples
  // instead of the water poking through its middle.
  const base = new THREE.PlaneGeometry(1, 1, 8, 8);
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
    alphaToCoverage: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const mesh = new THREE.Mesh(geo, drawMat);
  mesh.frustumCulled = false;

  const maskMat = new THREE.ShaderMaterial({
    vertexShader: maskVert,
    fragmentShader: maskFrag,
    uniforms: {
      uParticles: drawMat.uniforms.uParticles,
      uPoolSize: { value: pool },
      uMaskTexel: { value: new THREE.Vector2(poolW / 512, poolD / 384) },
    },
    depthTest: false,
    depthWrite: false,
    // Coverage adds up; the 8-bit mask caps it at 1.
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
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
    // update() stops drawing the coverage mask with no particles; clear it
    // so the last ones' shadows don't stay on the light into the water.
    if (n <= 0) {
      const prev = renderer.getRenderTarget();
      const prevClear = renderer.getClearColor(new THREE.Color());
      const prevAlpha = renderer.getClearAlpha();
      renderer.setClearColor(0x000000, 0);
      renderer.setRenderTarget(maskRT);
      renderer.clear(true, false, false);
      renderer.setClearColor(prevClear, prevAlpha);
      renderer.setRenderTarget(prev);
    }
  }

  // One step of dt seconds. `legList`: [{x, z (pool metres from the corner), r, presence}].
  // The mask's G channel: a copy of the sim's slow wake-eddy speed
  // (eddy.frag.glsl A = E, stored as sqrt(E) x 10), seconds of memory of a
  // wade, which the water shader uses to let shredded scum linger. Carried
  // here because the water shader has no texture unit left for the eddy
  // texture itself.
  const churnMat = new THREE.ShaderMaterial({
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: `
      uniform sampler2D uEddyPsi;
      varying vec2 vUv;
      void main() { gl_FragColor = vec4(0.0, clamp(10.0 * sqrt(max(texture2D(uEddyPsi, vUv).a, 0.0)), 0.0, 1.0), 0.0, 0.0); }`,
    uniforms: { uEddyPsi: sim.eddyUniform },
    depthTest: false,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
  });
  const churnQuad = new FullScreenQuad(churnMat);
  function drawMask(withLeaves) {
  const prev = renderer.getRenderTarget();
  const prevClear = renderer.getClearColor(new THREE.Color());
  const prevAlpha = renderer.getClearAlpha();
  const prevAuto = renderer.autoClear;
  renderer.autoClear = false;
  renderer.setClearColor(0x000000, 0);
  renderer.setRenderTarget(maskRT);
  renderer.clear(true, false, false);
  if (withLeaves) renderer.render(maskScene, maskCam);
  churnQuad.render(renderer);
  renderer.autoClear = prevAuto;
  renderer.setClearColor(prevClear, prevAlpha);
  renderer.setRenderTarget(prev);
}
  }

  function update(dt, time, legList = []) {
    if (geo.instanceCount === 0) { drawMask(false); return; }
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
    // The step, then two constraint-only passes: a leg shoving into a dense
    // drift pushes a whole cluster, and one contact pass per frame only moved
    // it partway (transient overlaps while wading).
    for (let pass = 0; pass < 3; pass++) {
      u.uContactOnly.value = pass === 0 ? 0 : 1;
      u.uParticles.value = read.texture;
      renderer.setRenderTarget(write);
      quad.render(renderer);
      [read, write] = [write, read];
    }
    drawMat.uniforms.uParticles.value = read.texture;
    renderer.setRenderTarget(prev);
    // Coverage mask for the light going into the water (R), wake memory (G).
    drawMask(true);
  }

  // Particle state read back (x, z, heading, seed per particle), for tests.
  function read_() {
    const out = new Float32Array(SIDE * SIDE * 4);
    renderer.readRenderTargetPixels(read, 0, 0, SIDE, SIDE, out);
    return out;
  }

  // The coverage mask read back (512 x 384 RGBA8), for tests.
  function readMask() {
    const out = new Uint8Array(512 * 384 * 4);
    renderer.readRenderTargetPixels(maskRT, 0, 0, 512, 384, out);
    return out;
  }

  seed(count);
  return { mesh, update, seed, setCount, read: read_, readMask, mask: maskRT.texture };
}
