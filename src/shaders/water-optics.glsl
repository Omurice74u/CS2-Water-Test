// The water's optics at a point ("water_optics" chunk): the base water's
// absorption a and scattering b (main.js waterOptics, from the Secchi depth)
// plus whatever silt is suspended there. Mineral silt scatters strongly and
// about equally at every wavelength, backscatters ~2% of it (Petzold's
// turbid-water ratio), and absorbs a little, most in the blue (iron oxides):
// a plume is murkier, paler and browner than the water around it.
//   c   = a + b                        beam attenuation
//   Kd  = sqrt(a^2 + 0.256 a b)        diffuse attenuation (Kirk)
//   rrs = (0.089 + 0.125 u) u,  u = bb / (a + bb)   (Lee et al.)

uniform vec3 woA;          // base water absorption, 1/m
uniform float woB;         // base water scattering, 1/m
uniform float woBB;        // base water backscattering, 1/m
uniform float woSiltB;     // silt mass-specific scattering, m^2/g
uniform vec3 woSiltA;      // silt mass-specific absorption, m^2/g
uniform float woSiltBBR;   // silt backscatter ratio

void woLocal(float silt, out vec3 c, out vec3 kd, out vec3 rrs) {
  vec3 a = woA + woSiltA * silt;
  float b = woB + woSiltB * silt;
  float bb = woBB + woSiltBBR * woSiltB * silt;
  c = a + b;
  kd = sqrt(a * a + 0.256 * a * b);
  vec3 u = bb / (a + bb);
  rrs = (0.089 + 0.125 * u) * u;
}
