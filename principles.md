# Water rendering constraints

Target: turbid, algae-laden standing water (flooded stone pools). Suspended particles and algae scatter light inside the water column, so what is under the surface fades into the water's own colour within a short, finite depth. The surface itself (ripples, reflection, floating debris) carries most of the look. Clear, see-to-the-bottom pool water is not the target.

## Working loop (required for every visual change)

- Change one term at a time (e.g. caustics, then refraction). Do not bundle unrelated shader changes.
- Check the screenshots against the constraints below and against the images in /reference (see reference/INDEX.md for which image shows what).
- Report which constraints pass, which fail, and what you saw. Do not report a step as done without having viewed the screenshots from that run.
- Never tune colors, intensities, or contrast without looking at a screenshot.

## Energy

- No submerged surface may be brighter than the same material dry and in full sun.
- Light entering the water loses surface reflection (about 2% at steep angles, more at shallow sun angles), absorption and scattering. Nothing adds light.
- The water body's own colour (light scattered back out of the water column) in full sun is darker than the dry stone in full sun: turbid water sends back a few percent of the light, up to roughly 15% for very muddy water. In shadow it is darker still.

## Turbidity and visibility

- Light along any path through the water is removed by absorption and scattering together (attenuation = absorption + scattering). Along the view path, what is under the water fades toward the water body's colour: seen = object × T + body × (1 − T), with T = exp(−attenuation × path length).
- Visibility is shallow and finite, measured as the Secchi depth: where a white disc straight down vanishes, z = 8.7 / (c + Kd) (Tyler), counting both the light going down and the view coming back. Beyond it the floor, submerged objects and the submerged parts of pillars are indistinguishable from the body colour. Because the path is slanted, visibility along a shallow view is shorter than straight down.
- Radiance leaving the water into the air keeps L / n^2 and loses the Fresnel share: what's under the surface reaches the eye at (1 - F) / n^2, about 0.55 of its radiance in the water. A bed that reflects like the water itself must be invisible.
- Colour: suspended algae and dissolved organic matter absorb blue as well as red, so the body and the transmitted light go green to yellow-brown. Pure-water ordering (red absorbed most, blue least) does not apply here.
- The body colour depends on the light reaching the water: sunlit water is brighter than water in shadow. The shadow of a pillar or wall is visible on the water body itself, not only on the floor.
- Disturbed sediment (silt from impulses) makes the water locally more turbid: shorter visibility, body colour shifted toward brown. It settles back over seconds to minutes.

## Caustics

- Caustics multiply direct sunlight. The pattern's average must be 1.0. Verify numerically (compute the mean of the pattern over a tile and log it).
- Zero in shadow.
- Use the refracted sun direction (Snell, n = 1.333) and scale by N·L with that direction. Vertical surfaces receive much less than the floor; surfaces facing away from the sun receive none. Patterns on vertical surfaces stretch vertically.
- Visible only in a thin band below the surface: zero contrast at the waterline, rising briefly, then blurred away by scattering within about 10-30 cm at the target turbidity. Below that band the floor receives smooth, dim, absorbed light with no pattern.
- Contrast scales with surface curvature. Near-still water gives soft, low-contrast caustics.
- Caustics, refraction, and reflection distortion all derive from the same surface normal/height field, with matching scale and motion.

## Refraction

- Snell's law at the interface is unchanged by turbidity. It only matters within the visible band; below the visibility depth there is nothing left to refract.
- Independent of lighting. Floor inside a shadow is distorted exactly as much as floor outside it.
- Apparent depth is about 0.75x real depth at steep view angles and less at shallow angles. Submerged parts of objects appear compressed and shifted, with a visible offset at the waterline, and fade into the body colour with depth.
- Objects above the water must not leak into the refracted image (depth-test the refraction sample).

## Light shafts

- Visible in turbid water: scattering along the sun's path is what makes them visible.
- They run along the refracted sun direction (Snell, n = 1.333), not the in-air direction.
- They come from the shadows of things above the surface (pillars, walls, overhangs) cutting through lit water, and from caustic focusing just below the surface. Lit water between shadows is the shaft; it is never brighter than the sunlit body colour plus its focusing.
- They fade with depth on the same scale as visibility.

## Reflection and Fresnel

- Unchanged by turbidity: the interface math still applies.
- Water F0 = 0.02. Use exact dielectric Fresnel or Schlick. Reference values: about 2% at 0°, 35% at 80°, 58% at 85°, 100% at grazing.
- Because the water body is dark, reflections read clearly even at moderate angles.
- In the grazing view, the far water should mostly mirror the posts and the walkway.
- Prefer planar reflection for flat bounded water. If screen-space reflection is used, its fallback must blend smoothly: no hard edges, outlines, or isolated patches.
- Reflect only what exists above the water in this scene. No sky unless the space is open to the sky.

## Surface clutter

- Floating debris (leaves, duckweed, algae film, scum) sits on the surface and moves with it: displaced by the ripples, carried by the flow.
- Where it covers the water it replaces the water's reflection. It is mostly matte (wet leaves have a faint gloss), receives direct sun and shadows like stone, and has no mirror reflection.
- Coverage breaks up and is pushed aside where the water is disturbed, then drifts back.
- Oil films change only the colour of the reflection (thin-film interference), never the albedo. No sheen where nothing is reflected.
- Silt patches and sediment plumes break up an otherwise clean mirror; see Turbidity for their effect below the surface.

## Shadows

- Shadow edges on submerged surfaces are distorted by the water surface, the same way caustics are, and fade into the body colour with depth like everything else under the water.
- Shadows also fall on the water body itself (see Turbidity and Light shafts).
- A penumbra is a gradient between full shadow and full light. No part of it may be brighter than the fully lit area.

## Waterline and wet surfaces

- Meniscus: a thin bright line a few millimeters high where water meets stone.
- Above the waterline, stone carries algae/biofilm staining: patchy green-brown discoloration that climbs unevenly (not a clean gradient), often with a darker algae line at the waterline. The film is slimy: lower roughness, sharper highlights than wet bare stone.
- Wet stone, above or below water, is darker and more saturated than dry stone.
- Contact shading where pillars meet the floor.

## Light reflected from the water

- Sunlit rippled water projects faint moving light patterns onto nearby surfaces above it (pillars, walls, undersides of ledges), driven by the same surface normals. Low intensity. None where floating debris covers the water.

## Materials

- Stone needs detail at several scales: large shape variation, chisel marks or pitting, grain, edge wear, grime concentrated near the waterline. Normal and roughness maps, not only albedo.
