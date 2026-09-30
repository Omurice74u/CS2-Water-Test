// Advected texture coordinates for the surface film's detail (Neyret 2003),
// once per fixed step:
//   RG  layer A: where the film here was when layer A last reset (pool m)
//   BA  layer B: the same, reset half a period later
//
// A flow map assumes a uniform flow and fades between two sliding copies;
// here the coordinates themselves are carried along the actual surface
// drift (semi-Lagrangian), including the eddies' stirring, so the film's
// fine detail is stretched into streaks and folded into swirls by the real
// motion (reference/cs2 algea: pale strands drawn out along the flow). Each
// layer resets to the identity once per period, staggered, and the film
// blends them by age (sim.js filmCoordWeights), so no layer is ever shown
// stretched for long.

precision highp float;
precision highp int;

uniform sampler2D uCoords;      // previous step
uniform sampler2D uTransport;   // B film concentration
uniform sampler2D uClutter;     // BA surface drift smoothed over ~1 s and 31 cm, wind included (clutter.frag.glsl)
uniform sampler2D uEddyPsi;     // R stirring stream function at cell corners
uniform sampler2D uForcing;     // G water mask
uniform ivec2 uSize;
uniform vec2 uPoolSize;
uniform float uTexelM;
uniform float uDt;
uniform vec2 uWindDrift;        // m/s: the wind's drag on the top millimetres
uniform vec2 uReset;            // 1 where layer A / B resets this step
uniform float uInit;            // 1: start both layers at the identity
uniform float uFilmGrip;        // share of the wind drift a dense scum mat keeps (transport.frag.glsl)

#include <water_eddy>

bool isWater(ivec2 p) {
  if (p.x < 0 || p.y < 0 || p.x >= uSize.x || p.y >= uSize.y) return false;
  return texelFetch(uForcing, p, 0).g > 0.5;
}

void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  vec2 uv = (vec2(c) + 0.5) / vec2(uSize);
  vec2 xz = (uv - 0.5) * uPoolSize;
  if (uInit > 0.5 || !isWater(c)) { gl_FragColor = vec4(xz, xz); return; }
  // Surface drift at the cell centre: the water, the wind's drag, and the
  // stirring (v = (dpsi/dz, -dpsi/dx) from the four corners).
  float p00 = eddyPsi(c), p10 = eddyPsi(c + ivec2(1, 0)), p01 = eddyPsi(c + ivec2(0, 1)), p11 = eddyPsi(c + ivec2(1, 1));
  vec2 stir = vec2((p01 + p11) - (p00 + p10), -((p10 + p11) - (p00 + p01))) / (2.0 * uTexelM);
  // The net drift, not the instantaneous surface velocity: that includes
  // every wave's to-and-fro orbital motion, and carried by it the scum's
  // texture wobbled back and forth with each wave like jelly (and torn
  // edges flickered as the grain slid under them). Real scum rides a wave
  // by millimetres with no net travel. The wind's share reduced for a dense
  // mat, as the scum itself moves (transport.frag.glsl filmMobility).
  float g = texelFetch(uTransport, c, 0).b;
  float mob = mix(1.0, uFilmGrip, smoothstep(0.3, 0.9, g));
  vec2 v = texelFetch(uClutter, c, 0).ba - uWindDrift * (1.0 - mob) + stir;
  vec2 from = uv - v * uDt / uPoolSize;
  vec4 prev = texture(uCoords, from);
  vec4 o = prev;
  if (uReset.x > 0.5) o.xy = xz;
  if (uReset.y > 0.5) o.zw = xz;
  if (any(isnan(o)) || any(isinf(o))) o = vec4(xz, xz);
  gl_FragColor = o;
}
