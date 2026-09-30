import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

// Glare: the light a bright source scatters in the eye (and lens), with the
// point-spread function Spencer, Shirley, Zimmerman and Greenberg measured
// ("Physically-Based Glare Effects for Digital Images", 1995). Photopic,
// theta in degrees:
//   P = 0.384 f0 + 0.478 f1 + 0.138 f2
//   f0 = 2.61e6 exp(-(theta / 0.02)^2)   the sharp core
//   f1 = 20.91 / (theta + 0.02)^3
//   f2 = 72.37 / (theta + 0.02)^2         the long inverse-square tail
// Most of the energy stays in the core; the tail sheds ~1.5-2% per doubling
// of radius out to tens of degrees. That's the look of real glare: a bright
// point with a faint, far-reaching falloff, not a Gaussian blob.
//
// Only light above display white is spread. The viewer's own eye already
// scatters whatever the screen shows; what the screen can't show (a sun
// glint thousands of times brighter than white) is the glare it has to add.
// Energy is conserved: what goes into the tail is taken from the pixel.
//
// Implementation: a mip pyramid of the excess (13-tap downsample), each level
// i standing for the PSF's annulus between 2^(i-1) and 2^i pixels, weighted by
// the PSF's energy in that annulus (integrated for the current pixels per
// degree), summed back up with tent-filtered upsampling. Levels are plain
// half-float targets: no MSAA.

const LEVELS = 8;

function spencer(t) {
  const f0 = 2.61e6 * Math.exp(-((t / 0.02) ** 2));
  const f1 = 20.91 / (t + 0.02) ** 3;
  const f2 = 72.37 / (t + 0.02) ** 2;
  return 0.384 * f0 + 0.478 * f1 + 0.138 * f2;
}
function annulus(a, b) {
  const n = 2000;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const t = a + (b - a) * (i + 0.5) / n;
    s += spencer(t) * 2 * Math.PI * t;
  }
  return s * (b - a) / n;
}
const TOTAL = annulus(0, 30);

const vert = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';

const excessGLSL = /* glsl */ `
  uniform float uWhite;     // display white: only light above it is spread
  uniform float uMax;       // sensor full well: brighter is clipped (keeps hue)
  vec3 excess(vec3 c) {
    float peak = max(max(c.r, c.g), c.b);
    c *= min(1.0, uMax / max(peak, 1e-6));
    return max(c - vec3(uWhite), vec3(0.0));
  }
`;

// 13-tap downsample (Jimenez, "Next Generation Post Processing in Call of
// Duty: Advanced Warfare"): a smooth, alias-free half-resolution copy.
const downFrag = (prefilter) => /* glsl */ `
  uniform sampler2D tSrc;
  uniform vec2 uTexel;      // source texel
  varying vec2 vUv;
  ${prefilter ? excessGLSL : ''}
  vec3 tap(vec2 o) {
    vec3 c = texture2D(tSrc, vUv + o * uTexel).rgb;
    ${prefilter ? 'return excess(c);' : 'return c;'}
  }
  void main() {
    vec3 a = tap(vec2(-2.0, -2.0)), b = tap(vec2(0.0, -2.0)), c = tap(vec2(2.0, -2.0));
    vec3 d = tap(vec2(-1.0, -1.0)), e = tap(vec2(1.0, -1.0));
    vec3 f = tap(vec2(-2.0, 0.0)), g = tap(vec2(0.0, 0.0)), h = tap(vec2(2.0, 0.0));
    vec3 i = tap(vec2(-1.0, 1.0)), j = tap(vec2(1.0, 1.0));
    vec3 k = tap(vec2(-2.0, 2.0)), l = tap(vec2(0.0, 2.0)), m = tap(vec2(2.0, 2.0));
    vec3 s = (d + e + i + j) * 0.125 + g * 0.125
           + (a + c + k + m) * 0.03125 + (b + f + h + l) * 0.0625;
    gl_FragColor = vec4(s, 1.0);
  }
`;

// acc_i = w_i x level_i + tent(acc_{i+1})
const upFrag = /* glsl */ `
  uniform sampler2D tLevel;
  uniform sampler2D tCoarse;
  uniform vec2 uCoarseTexel;
  uniform float uWeight;
  uniform float uHasCoarse;
  varying vec2 vUv;
  vec3 tent(sampler2D t, vec2 uv, vec2 d) {
    vec3 s = texture2D(t, uv).rgb * 4.0;
    s += (texture2D(t, uv + vec2(d.x, 0.0)).rgb + texture2D(t, uv - vec2(d.x, 0.0)).rgb
        + texture2D(t, uv + vec2(0.0, d.y)).rgb + texture2D(t, uv - vec2(0.0, d.y)).rgb) * 2.0;
    s += texture2D(t, uv + d).rgb + texture2D(t, uv - d).rgb
       + texture2D(t, uv + vec2(d.x, -d.y)).rgb + texture2D(t, uv + vec2(-d.x, d.y)).rgb;
    return s / 16.0;
  }
  void main() {
    vec3 c = uWeight * texture2D(tLevel, vUv).rgb;
    if (uHasCoarse > 0.5) c += tent(tCoarse, vUv, uCoarseTexel);
    gl_FragColor = vec4(c, 1.0);
  }
`;

// out = image - W x excess + tent(acc_1)
const compositeFrag = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform sampler2D tGlare;
  uniform vec2 uGlareTexel;
  uniform float uSpread;     // total weight moved into the levels
  uniform float uGain;       // x the measured PSF (1 = physical)
  varying vec2 vUv;
  ${excessGLSL}
  void main() {
    vec4 img = texture2D(tDiffuse, vUv);
    // The summed glare is already smooth at half resolution: one bilinear read.
    vec3 g = texture2D(tGlare, vUv).rgb;
    vec3 c = img.rgb + uGain * (g - uSpread * excess(img.rgb));
    gl_FragColor = vec4(c, img.a);
  }
`;

export class GlarePass extends Pass {
  constructor({ camera, white = 1.2, max = 16, gain = 1 } = {}) {
    super();
    this.camera = camera;
    this.white = white;
    this.max = max;
    this.gain = gain;
    this.weights = new Array(LEVELS).fill(0);
    const opts = { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter };
    this.levels = [];
    this.acc = [];
    for (let i = 0; i < LEVELS; i++) {
      this.levels.push(new THREE.WebGLRenderTarget(1, 1, opts));
      this.acc.push(new THREE.WebGLRenderTarget(1, 1, opts));
    }
    const mk = (fragmentShader, uniforms) => new THREE.ShaderMaterial({
      vertexShader: vert, fragmentShader, uniforms, depthTest: false, depthWrite: false,
    });
    this.prefilterMat = mk(downFrag(true), {
      tSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uWhite: { value: white }, uMax: { value: max },
    });
    this.downMat = mk(downFrag(false), { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() } });
    this.upMat = mk(upFrag, {
      tLevel: { value: null }, tCoarse: { value: null }, uCoarseTexel: { value: new THREE.Vector2() },
      uWeight: { value: 0 }, uHasCoarse: { value: 0 },
    });
    this.compositeMat = mk(compositeFrag, {
      tDiffuse: { value: null }, tGlare: { value: null }, uGlareTexel: { value: new THREE.Vector2() },
      uSpread: { value: 0 }, uGain: { value: gain }, uWhite: { value: white }, uMax: { value: max },
    });
    this.quad = new FullScreenQuad(null);
    this.height = 1;
  }

  // Weights from the PSF for this many pixels per degree: level i (1-based)
  // is the annulus 2^(i-1) .. 2^i pixels.
  _weights() {
    const fov = this.camera ? this.camera.fov : 60;
    const ppd = this.height / fov;
    let sum = 0;
    for (let i = 0; i < LEVELS; i++) {
      const w = annulus(2 ** i / ppd, 2 ** (i + 1) / ppd) / TOTAL;
      this.weights[i] = w;
      sum += w;
    }
    this.spread = sum;
    this._ppd = ppd;
    this._fov = fov;
  }

  setSize(width, height) {
    this.height = height;
    let w = width;
    let h = height;
    for (let i = 0; i < LEVELS; i++) {
      w = Math.max(1, Math.ceil(w / 2));
      h = Math.max(1, Math.ceil(h / 2));
      this.levels[i].setSize(w, h);
      this.acc[i].setSize(w, h);
    }
    this._weights();
  }

  _draw(renderer, mat, target) {
    this.quad.material = mat;
    renderer.setRenderTarget(target);
    this.quad.render(renderer);
  }

  render(renderer, writeBuffer, readBuffer) {
    if (this.camera && this.camera.fov !== this._fov) this._weights();
    // Off (gain 0): pass the frame through; still a pass, so the composer's
    // buffer order doesn't change.
    if (this.gain <= 0) {
      const cu0 = this.compositeMat.uniforms;
      cu0.tDiffuse.value = readBuffer.texture;
      cu0.tGlare.value = readBuffer.texture;
      cu0.uGain.value = 0;
      this._draw(renderer, this.compositeMat, this.renderToScreen ? null : writeBuffer);
      return;
    }
    // Down: excess of the frame, then halvings.
    const pf = this.prefilterMat.uniforms;
    pf.tSrc.value = readBuffer.texture;
    pf.uTexel.value.set(1 / readBuffer.width, 1 / readBuffer.height);
    pf.uWhite.value = this.white;
    pf.uMax.value = this.max;
    this._draw(renderer, this.prefilterMat, this.levels[0]);
    const du = this.downMat.uniforms;
    for (let i = 1; i < LEVELS; i++) {
      du.tSrc.value = this.levels[i - 1].texture;
      du.uTexel.value.set(1 / this.levels[i - 1].width, 1 / this.levels[i - 1].height);
      this._draw(renderer, this.downMat, this.levels[i]);
    }
    // Up: weighted sum, coarse to fine.
    const uu = this.upMat.uniforms;
    for (let i = LEVELS - 1; i >= 0; i--) {
      uu.tLevel.value = this.levels[i].texture;
      uu.uWeight.value = this.weights[i];
      uu.uHasCoarse.value = i < LEVELS - 1 ? 1 : 0;
      if (i < LEVELS - 1) {
        uu.tCoarse.value = this.acc[i + 1].texture;
        uu.uCoarseTexel.value.set(1 / this.acc[i + 1].width, 1 / this.acc[i + 1].height);
      }
      this._draw(renderer, this.upMat, this.acc[i]);
    }
    // Composite onto the frame.
    const cu = this.compositeMat.uniforms;
    cu.tDiffuse.value = readBuffer.texture;
    cu.tGlare.value = this.acc[0].texture;
    cu.uGlareTexel.value.set(1 / this.acc[0].width, 1 / this.acc[0].height);
    cu.uSpread.value = this.spread;
    cu.uGain.value = this.gain;
    cu.uWhite.value = this.white;
    cu.uMax.value = this.max;
    this._draw(renderer, this.compositeMat, this.renderToScreen ? null : writeBuffer);
  }

  dispose() {
    for (const t of [...this.levels, ...this.acc]) t.dispose();
    this.quad.dispose();
  }
}
