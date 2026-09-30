import * as THREE from 'three';
import waterSurface from './shaders/water-surface.glsl?raw';
import causticsChunk from './shaders/stone-caustics.glsl?raw';
import sunPcss from './shaders/sun-pcss.glsl?raw';
import waterFilm from './shaders/water-film.glsl?raw';
import waterOptics from './shaders/water-optics.glsl?raw';

THREE.ShaderChunk.water_surface = waterSurface;
THREE.ShaderChunk.sun_pcss = sunPcss;
THREE.ShaderChunk.water_film = waterFilm;
THREE.ShaderChunk.water_optics = waterOptics;

// three's directional-light loop, with the sun switched off below the
// waterline: there, all sunlight arrives through the water (rcWaterLight).
const lightsBegin = THREE.ShaderChunk.lights_fragment_begin.replace(
  'getDirectionalLightInfo( directionalLight, directLight );',
  'getDirectionalLightInfo( directionalLight, directLight );\n\t\tdirectLight.color *= rcAirSun;',
);
if (lightsBegin === THREE.ShaderChunk.lights_fragment_begin) {
  throw new Error('three.js lights_fragment_begin changed: cannot gate the sun under water');
}
// ...and its sun shadow lookup swapped for one with the sun's penumbra (sun-pcss.glsl).
const DIR_SHADOW = 'getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] )';
if (!lightsBegin.includes(DIR_SHADOW)) {
  throw new Error('three.js lights_fragment_begin changed: cannot replace the sun shadow lookup');
}
const lightsBeginPcss = lightsBegin.replace(DIR_SHADOW,
  'rcSunShadowPcss( directionalShadowMap[ i ], directionalLightShadow.shadowBias, vDirectionalShadowCoord[ i ], normalize( inverseTransformDirection( nonPerturbedNormal, viewMatrix ) ) )');

// Adds water-borne sunlight (transmitted below the waterline, reflected above)
// to a MeshStandardMaterial. `uniforms` is shared by every material, so
// updating it once per frame drives them all.
export function addWaterLight(material, uniforms) {
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = 'varying vec3 rcWorld;\n' + shader.vertexShader.replace(
      '#include <project_vertex>',
      '#include <project_vertex>\n  rcWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;',
    );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nuniform float uRideGain;\nuniform float uModGain;\nuniform float uPatchiness;\nuniform float uShelterAmount;\nuniform float uSimAlpha;\n#include <water_surface>\n${causticsChunk}`)
      // Wet stone: darker (wet albedo), stained at the waterline, glossy where
      // a film sits on it.
      .replace('#include <map_fragment>', `#include <map_fragment>
  float rcFilm;
  float rcWet = rcWetness(rcWorld, rcWaterLevel(rcWorld.xz), rcFilm);
  diffuseColor.rgb = mix(diffuseColor.rgb, rcWetAlbedo(diffuseColor.rgb), rcWet) * rcBiofilmTint(rcWorld, rcWet);`)
      // The water's own scene passes (mirror, under) skip the normal map:
      // its detail doesn't survive a rippled, blurred reflection or turbid water.
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
  if (rcLite > 0.5) normal = nonPerturbedNormal;`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
  // A water film is smooth; damp stone stays as rough as dry.
  roughnessFactor = mix(roughnessFactor, 0.25, rcFilm * step(rcLevel0(rcWorld), rcWorld.y));`)
      .replace('#include <lights_fragment_begin>', `float rcLevel = rcWaterLevel(rcWorld.xz);
  float rcAirSun = rcWorld.y < rcLevel ? 0.0 : 1.0;\n${lightsBeginPcss}`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
  reflectedLight.indirectDiffuse *= rcIndirectUnderwater(rcWorld, rcLevel)
    * rcContactShade(rcWorld, normalize(inverseTransformDirection(normal, viewMatrix)));
  reflectedLight.directDiffuse += BRDF_Lambert(diffuseColor.rgb)
    * rcWaterLight(rcWorld, normalize(inverseTransformDirection(normal, viewMatrix)), rcLevel);`)
      // Debug views. Caustics only: grey 0.5 = unfocused (1.0), black = none
      // (shadow), dark blue = no water-borne light reaches here. Wetness mask:
      // blue = submerged; above it, white = saturated fading to black = dry,
      // green where a film sits on it.
      // The meniscus: a thin bright strip of water climbing the wall.
      .replace('#include <opaque_fragment>', `if (rcLite < 0.5) {
    outgoingLight = rcMeniscus(rcWorld, normalize(inverseTransformDirection(nonPerturbedNormal, viewMatrix)), rcLevel, outgoingLight);
  }
  #include <opaque_fragment>
  if (rcDebug == 1) {
    gl_FragColor = vec4(rcDbgFocus < 0.0 ? vec3(0.02, 0.02, 0.05) : vec3(rcDbgFocus * 0.5), 1.0);
  } else if (rcDebug == 3) {
    gl_FragColor = vec4(vec3(rcContactShade(rcWorld, normalize(inverseTransformDirection(nonPerturbedNormal, viewMatrix)))), 1.0);
  } else if (rcDebug == 2) {
    gl_FragColor = vec4(rcWorld.y < rcLevel ? vec3(0.1, 0.3, 1.0) : mix(vec3(0.04) + vec3(rcWet), vec3(0.2, 0.9, 0.3), 0.5 * rcFilm), 1.0);
  }`);
  };
}
