uniform sampler2D uState;
uniform float uSimAlpha;     // between the last two sim steps
uniform vec2 uPoolSize;
uniform float uAmp;          // metres per unit of simulated height
uniform float uDisplace;     // 0 or 1

varying vec3 vWorld;
varying vec2 vSimUv;

void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  // Sim UVs from world XZ, so V runs along +Z. The gradient-normal signs in
  // the fragment shader depend on that.
  vSimUv = wp.xz / uPoolSize + 0.5;
  vec4 st = textureLod(uState, vSimUv, 0.0);
  wp.y += mix(st.g, st.r, uSimAlpha) * uAmp * uDisplace;
  vWorld = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
