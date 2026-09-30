import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

// Obstacle mask for the solver: 1 = water, 0 = obstacle. The handoff bakes it
// from level geometry; here the only geometry is the pillars, so it is stamped
// from the same list the pillar meshes are built from.
//
// Pillars are square-section concrete posts (reference/Pillars, the _fave
// shots): x, z centre; hw, hd half width and depth (m); rot about the
// vertical (radians); top, height of the top above the water (m). Pillar A
// stays where the camera presets aim.

export const PILLARS = [
  { x: -1.7, z: -0.7, hw: 0.24, hd: 0.24, rot: 0.08, top: 2.6 },   // A
  { x: 1.9, z: 0.8, hw: 0.2, hd: 0.2, rot: -0.12, top: 1.9 },       // B
  { x: 0.5, z: -1.7, hw: 0.14, hd: 0.14, rot: 0.3, top: 0.55 },     // a stub
  { x: -2.8, z: 1.7, hw: 0.12, hd: 0.17, rot: -0.05, top: 1.1 },  // out of the presets' sightlines
  { x: 2.7, z: -1.5, hw: 0.15, hd: 0.15, rot: 0.18, top: 2.2 },
];

// Is (x, z) inside pillar p, grown by `pad` metres?
export function insidePillar(p, x, z, pad = 0) {
  const c = Math.cos(p.rot);
  const s = Math.sin(p.rot);
  const dx = x - p.x;
  const dz = z - p.z;
  const u = dx * c + dz * s;
  const v = -dx * s + dz * c;
  return Math.abs(u) < p.hw + pad && Math.abs(v) < p.hd + pad;
}

export function createMask(width, height, poolWidth, poolDepth) {
  const data = new Uint8Array(width * height);
  const texture = new THREE.DataTexture(data, width, height, THREE.RedFormat, THREE.UnsignedByteType);
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  texture.unpackAlignment = 1;

  function setPillars(pillars) {
    for (let j = 0; j < height; j++) {
      // Row j runs along +Z, matching the water shader's world-XZ UVs.
      const z = ((j + 0.5) / height - 0.5) * poolDepth;
      for (let i = 0; i < width; i++) {
        const x = ((i + 0.5) / width - 0.5) * poolWidth;
        let water = 255;
        for (const p of pillars) {
          if (insidePillar(p, x, z)) { water = 0; break; }
        }
        data[j * width + i] = water;
      }
    }
    texture.needsUpdate = true;
  }

  setPillars([]);
  return { texture, setPillars };
}

// Slightly oversized so the mesh covers the mask's stair-stepping. Edges
// rounded a little: cast concrete worn at the arrises.
export function createPillarMeshes(pillars, material, bottom, uvTile = 1.2) {
  const group = new THREE.Group();
  const pad = 0.015;
  for (const p of pillars) {
    const w = 2 * (p.hw + pad);
    const d = 2 * (p.hd + pad);
    const h = p.top - bottom;
    const geo = new RoundedBoxGeometry(w, h, d, 3, Math.min(0.025, 0.25 * Math.min(w, d)));
    // Planar UVs in metres per face (by normal), so the texture keeps its
    // scale on every face and height.
    const pos = geo.attributes.position;
    const nor = geo.attributes.normal;
    const uv = geo.attributes.uv;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i) + bottom + h / 2;
      const z = pos.getZ(i);
      const ax = Math.abs(nor.getX(i));
      const ay = Math.abs(nor.getY(i));
      const az = Math.abs(nor.getZ(i));
      if (ay >= ax && ay >= az) uv.setXY(i, (x + p.x) / uvTile, (z + p.z) / uvTile);
      else if (ax >= az) uv.setXY(i, (z + p.z * 1.7) / uvTile, y / uvTile);
      else uv.setXY(i, (x + p.x * 1.3) / uvTile, y / uvTile);
    }
    const mesh = new THREE.Mesh(geo, material);
    mesh.position.set(p.x, bottom + h / 2, p.z);
    mesh.rotation.y = -p.rot;
    group.add(mesh);
  }
  return group;
}
