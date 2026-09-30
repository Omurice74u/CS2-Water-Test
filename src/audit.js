// Energy check for the caustics (principles.md). The projected light
// (causticVolume.js) recomputed without shadows or occlusion and read back per
// slice: under the water by depth, above it (reflected) by height. Light is
// only moved around, so each slice must average 1.0 away from the walls.
export function createCausticAudit(renderer, uniforms, volume, getPillars) {
  return function run() {
    // Under water: the unscattered share of the light, w = exp(-(c - Kd) path)
    // in green, carries the sharp pattern and the rest the blurred one; "on
    // stone" is that mix, the contrast to judge against the 10-30 cm band.
    const sun = uniforms.rcSunDir.value.clone().normalize();
    const cosW = Math.sqrt(1 - (1 - sun.y * sun.y) / (1.333 * 1.333));
    const cG = uniforms.rcAtten.value.y;
    const kdG = uniforms.rcKd.value.y;
    volume.params.auditMode = true;
    volume.update([]);
    const slices = volume.readSlices((d) => Math.exp(-(cG - kdG) * d / cosW));
    const refl = volume.readReflected();
    volume.params.auditMode = false;
    volume.update(getPillars());
    const lines = slices.map((r) => `transmitted ${r.depth.toFixed(2)} m: mean ${r.mean.toFixed(4)}, `
      + `min ${r.min.toFixed(3)}, max ${r.max.toFixed(3)} | on stone ${r.stoneMin.toFixed(3)}..${r.stoneMax.toFixed(3)}`);
    for (const r of refl) {
      lines.push(`reflected   ${r.height.toFixed(2)} m up: mean ${r.mean.toFixed(4)}, min ${r.min.toFixed(3)}, max ${r.max.toFixed(3)}`);
    }
    console.log(`[caustic audit]\n${lines.join('\n')}`);
    return slices;
  };
}
