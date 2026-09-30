# Interactive water prototype: handoff

Everything needed to pick this up cold. A standalone water project: bounded pools
and flooded interiors, first person, near-still water. Prototyped in three.js; the
techniques should port to Unity and Godot.

Nothing here has shipped. The Unity code is untested. The three.js demo runs and
was verified headless, but only under software rendering at 1 fps, so its *look*
was tuned nearly blind.

---

## 1. What already exists

| Artifact | What it is | State |
|---|---|---|
| CS2 Water Teardown (Claude artifact) | How Valve's water works, from the Bluesky thread plus the reverse-engineered shader | Research, high confidence |
| Persistent Water Buffer (Claude artifact) | The adaptation design: world-space persistent buffer, fog coupling, LOD | Design, unbuilt |
| Water in Shader Graph (Claude artifact) | Unity 6 build guide, Custom Render Texture solver | Design, unbuilt |
| `WaveSimulator-Pools/` | Modified Mirza Beig compute shader + C# driver | Written, never compiled |
| Pool Wave Sandbox (Claude artifact) | three.js demo, full render path | Runs, verified headless |

The three.js demo is the reference implementation. When something in Unity looks
wrong, compare against it.

---

## 2. Wave model

### The equation

Two equivalent forms. Use whichever the engine makes convenient.

**Velocity form** (Mirza Beig / evanw webgl-water, what the demo uses):

```
v += avg(neighbours) - h        // avg = (hL+hR+hD+hU) * 0.25
v *= decay
h += v * speed
```

**Leapfrog form** (textbook, what the design note uses):

```
h_new = (2h - h_prev + k^2 * lap) * damping
k     = c * dt / dx
lap   = hL + hR + hD + hU - 4h
```

Same family. Velocity form stores `(h, v)`; leapfrog stores `(h, h_prev)`.

### Stability

CFL bound in 2D: `c * dt / dx <= 1/sqrt(2)`.

Shallow-water wave speed is `c = sqrt(g * depth)`:

| Depth | c (m/s) | Max dt at 16 tex/m (dx = 6.25 cm) |
|---|---|---|
| 0.15 m | 1.21 | 36.4 ms |
| 0.50 m | 2.22 | 20.0 ms |
| 1.50 m | 3.84 | 11.5 ms |

`FixedDt = 1/120` (8.33 ms) is safe to `c = 5.3 m/s` at 16 tex/m.

**This is the single most likely way it ships broken.** The buffer is persistent,
so one frame past the bound turns it NaN permanently and nothing clears it.
Never step on raw `deltaTime`. Use `FixedUpdate` (Unity owns the fixed loop and
caps catch-up at `Time.maximumDeltaTime`) with a `solverIterations` counter for
substeps. Add a NaN guard in the kernel regardless:

```hlsl
h = (isnan(h) || isinf(h)) ? 0.0 : clamp(h, -8.0, 8.0);
```

In the velocity form, `speed` above ~2.0 goes unstable. That is the empirical
face of the same bound. If you need faster or finer, raise substeps, not speed.

### Grid sizing

Pick texels/metre from the smallest ripple wanted. Nyquist limit is two texels.

- 16 tex/m, 256² covers a 16 x 16 m pool at 6.25 cm/texel
- Smallest resolvable wavelength: 12.5 cm. Finer detail comes from normal maps.
- Memory: 256² RGBA16F = 512 KB; ping-pong = **1 MB per pool**

---

## 3. State layout

Demo and Unity variant use RGBA16F. Half float matters: the height channel is
signed, small, and feeds back into itself, so 8-bit stair-steps within seconds.

| Channel | Holds | Decay |
|---|---|---|
| R | Height, signed | via `damping` |
| G | Vertical velocity (or previous height) | via `damping` |
| B | Foam, unsigned | ~0.945/step |
| A | Silt, unsigned | ~0.993/step |

Mirza's original puts the gradient in B/A instead and has no transport. If you
keep his layout, foam and silt need a second texture.

**Ping-pong policy.** The demo ping-pongs everything. Mirza writes the height
texture in place, which is formally a race (neighbour reads may see this step or
last step depending on thread scheduling) but visually invisible because the
error is diffusive. Half the memory, no cross-GPU determinism. Advection is
different: it gathers from a distant texel, where half-updated data smears
visibly, so **transport channels must ping-pong** even if height does not.

---

## 4. Boundaries

The reason to do any of this. CS2 cannot do it at all.

```hlsl
// Reflective (Neumann): an obstacle neighbour mirrors this texel's own height,
// sending the wave back instead of swallowing it.
float NeighbourHeight(int2 n, int2 c) {
    return IsWater(n) ? height[n].x : height[c].x;
}
```

Mask is a baked single-channel texture, 1 = water, 0 = obstacle, generated from
level geometry. Out-of-range `RWTexture2D` reads return zero in D3D, so an
unmasked border *absorbs* rather than reflects.

For a channel draining off-screen, use an absorbing edge instead: over the last
few texels, lerp `h_new` toward zero. Müller's paper calls this a perfectly
matched layer; a linear ramp is enough at pool scale.

---

## 5. Transport (foam and silt)

Do not use full Stable Fluids. Incompressible Navier-Stokes has no wave
propagation; an impulse gives a vortex, not an expanding ring. Keijiro's solver
is ~44 full-target passes (20 Jacobi diffusion + 20 Jacobi pressure + 4). It is
the right tool for a signature current set piece and the wrong one for ripples.

Cheap version, one pass, what the demo does:

```glsl
vec2 grad = vec2(hR - hL, hU - hD) * 0.5;     // free if normals already cached
vec2 back = clamp(uv - grad * advectStrength * texel, 0.0, 1.0);
vec4 t = texture(state, back);                 // bilinear, so sample not Load
foam = t.b * foamDecay;
silt = t.a * siltDecay;
```

`advectStrength` around 260 in the demo's units (uv-space, texel-scaled).

Crest-break foam, so whitewater appears without an artist placing it. Müller's
three conditions are steep + rising + locally convex. The demo drops the third
(it costs four more reads and changes little at pool scale):

```glsl
if (length(grad) > 0.012 && v > 0.0018) foam += length(grad) * 1.4;
```

---

## 6. Injection

`StructuredBuffer<Impulse>` consumed by **its own kernel, dispatched once per
fixed step**, before the solver loop.

```hlsl
struct Impulse { int2 coord; float radius; float strength; float foam; float silt; };
float f = smoothstep(1.0, 0.0, distance(uv, im.coord) / max(im.radius, 1e-3));
h    += f * im.strength;      // signed: negative for a footfall
foam += f * im.foam;
silt += f * im.silt;
```

MAX 32 is generous for single player.

Demo values that read correctly:

| Event | radius (uv) | strength | foam | silt |
|---|---|---|---|---|
| Click / impact | 0.035 | -0.55 | 0.075 | 0.50 |
| Drag / wade | 0.026 | -0.30 | 0.035 | 0.58 |
| Ambient drip | 0.012-0.022 | -0.20 to -0.38 | 0.015 | 0.0 |

**Foam saturates fast.** First pass used foam 0.16-0.22 per drag impulse and the
wake turned into an opaque white blob within a second. Keep per-impulse foam
under ~0.08 and let the crest term do the work.

---

## 7. Normals

World-space gradient, not `Normal From Height` / screen derivatives. The texel
step is a known world distance, so the normal stays correctly scaled at any
viewing angle. Screen-derivative normals go soft exactly when the camera is
low and near the surface, which is most of the time in first person.

```glsl
vec2 g = vec2(hL - hR, hD - hU) * amplitude / (2.0 * metresPerTexel);
vec3 n = normalize(vec3(g.x, 1.0, g.y));
```

**Ambient chop** on top. Near-still pool water still needs fine surface detail or
it reads as plastic. Three octaves of one tiling normal map, rotated and scrolled:

```glsl
float sc = 1.0, ang = 0.9;
for (int i = 0; i < 3; i++) {
    vec2 dir = vec2(cos(ang), sin(ang));
    n += (texture(waterN, p * sc + dir * time * (0.035 * sc)).xyz * 2.0 - 1.0) / float(i + 1);
    sc *= 2.17; ang += 2.4;    // non-integer scale + rotation breaks the tiling
}
```

CS2 does the equivalent with a normal+height texture, 3 octaves, scale multiplied
by `g_flWavesPhaseOffset` (0.4) per octave and direction rotated by `3.5/(i+1)`
radians. It samples twice per octave, using the first tap's normal to displace
the second tap's UV, which is cheap Gerstner-style choppiness. The demo does one
tap per octave.

Do NOT layer large ambient waves at pool scale. Gerstner swell is open-ocean.
Starting from zero ambient and adding only as much as needed is the right order.

---

## 8. Refraction

Screen-space against a scene target rendered before the water. The important
engineering is the guards, not the offset.

```glsl
float surfDepth  = linearize(gl_FragCoord.z);
float sceneDepth = linearize(texture(sceneDepth, screenUv).x);
float column     = max(sceneDepth - surfDepth, 0.0);

// Clamp by water column depth: stops shallow edges dragging above-water pixels
// down through the surface. This is the most visible correctness fix in the
// whole surface shader.
vec2 off = n.xz * refractStrength * min(column, 1.6);
vec2 ruv = clamp(screenUv + off, 0.002, 0.998);

// Re-read depth at the offset. If it landed in front of the surface, reject.
if (linearize(texture(sceneDepth, ruv).x) < surfDepth) ruv = screenUv;
```

`refractStrength` 0.055 in the demo (screen-uv units).

Chromatic split, the cheap version of CS2's five-tap blurred refraction:

```glsl
bed.r = texture(sceneColor, ruv + off * 0.35).r;
bed.g = texture(sceneColor, ruv).g;
bed.b = texture(sceneColor, ruv - off * 0.35).b;
```

CS2's full version does 5 taps at increasing offsets with per-channel weights,
gated behind `F_BLUR_REFRACTION`.

**Unity note.** URP's opaque texture contains only opaque geometry, so anything
transparent behind the water does not refract and does not receive water fog.
For overlapping pools, sort them and accept it, or render the far one opaque.

---

## 9. Depth colouring

Two separate things. Do not conflate them.

**Absorption** tints what you see through the water, per channel, with depth:

```glsl
float ext = murk + silt * 2.4;
vec3 decay = exp(-vec3(ext * 0.62, ext * 0.36, ext * 0.48) * columnDepth);
vec3 col = mix(deepColour, refractedBed, decay);
```

Red falls off fastest, which is what makes deep water go green/blue. Demo uses
`deepColour = #17240f` (canal green) and `murk` 0.55 default.

**In-scattering** blends toward the fog colour as the column accumulates:

```glsl
float fogAlpha = 1.0 - exp(-depth * fogStrength);
```

CS2 takes `max(fogStrength, siltFromBuffer)`, so kicking up sediment genuinely
reduces how far you see into the water.

**Shoreline.** Fade the water out where the column goes to nothing, or the
surface shows a hard line against the bed:

```glsl
col = mix(sceneColour, col, clamp(columnDepth * 7.0, 0.0, 1.0));
```

---

## 10. Reflection

Three tiers, matching CS2's `F_REFLECTION_TYPE` (0 sky colour, 1 cubemap,
2 SSR over cubemap).

Fresnel: `pow(1.0 - dot(-V, n), 5.0)`. CS2's exponent is `g_flFresnelExponent`,
default 5.0.

SSR march in the demo, 18 steps:

```glsl
vec3 p = worldPos; vec3 stepv = reflect(V, n) * 0.30;
for (int i = 0; i < 18; i++) {
    p += stepv; stepv *= 1.18;            // geometric growth
    vec4 cp = viewProj * vec4(p, 1.0);    // see gotcha 11.1
    vec2 u = cp.xy / cp.w * 0.5 + 0.5;
    if (outside(u)) break;
    float sd = linearize(texture(sceneDepth, u).x);
    float pd = linearize(cp.z / cp.w * 0.5 + 0.5);
    if (pd - sd > 0.015 && pd - sd < 0.45) { hit = u; break; }
}
```

The thickness window matters. 1.4 produced false hits that smeared bright wall
pixels across the water; 0.45 fixed it.

Edge fade by screen position, then blend toward the cubemap. CS2 additionally
scales step count by `saturate((cameraDir.z + 0.75) * 4.0)`, so looking down
disables SSR entirely (nothing above the surface to reflect). Free win, not yet
in the demo.

CS2 uses parallax-corrected cubemaps in a texture array. The demo bakes one
`WebGLCubeRenderTarget` with a `CubeCamera` at startup and re-bakes when the mask
changes. In Unity use reflection probes.

---

## 11. Foam and pond scum

### Foam

Two samples of one texture at different scales and scroll speeds, combined with
`max`. That is CS2's trick for hiding tiling and costs one extra sample.

```glsl
float fmask = max(texture(foamTex, p * 0.42 + g * 1.6).a,
                  texture(foamTex, p * 0.19 - g * 1.1 + 0.37).a);
float fa = clamp(smoothstep(0.18, 0.86, foamChannel) * fmask * 1.35, 0.0, 0.95);
```

The B channel says *where*; the texture supplies all the high-frequency shape.
The buffer is far too coarse to draw foam edges directly.

### Pond scum (the debris layer)

This is the part that makes it look like CS2 rather than a clean pool.

Colour+height texture with its own normal map. Hard-edged so it reads as a film
with a boundary rather than a wash:

```glsl
vec2 duv = worldXZ * 0.19 - siltGradient * push * 0.01 + heightGradient * 0.9;
vec4 deb = texture(debrisTex, duv);

float cover = scumAmount * (1.0 - clamp(silt * 2.6, 0.0, 1.0));  // silt thins it
cover *= 1.0 - smoothstep(0.05, 0.38, foam);                     // splashes clear it
float film = clamp((deb.a - (1.0 - cover)) * edgeSharpness, 0.0, 1.0);
```

**The silt channel does two jobs and both matter.** It thins the film, AND its
gradient shoves the film's UVs apart so a wake carves a visible path rather than
just fading. The second one is what sells movement through standing water. In
CS2 this is `g_flDebrisEdgeSharpness` (default 10) plus the silt normal pushing
debris UVs.

Perturb the surface normal by the debris normal, weighted by `film`, before
lighting.

**Oil iridescence.** Hue from fresnel + debris height + a slow time drift,
modulating the *reflection*, not the albedo, so the sheen only appears where the
surface is actually reflecting something:

```glsl
vec3 irid(float h) { return 0.5 + 0.5 * cos(6.28318 * (h + vec3(0.0, 0.33, 0.67))); }
float hue = fract(time * 0.04 + fresnel * 2.2 + deb.a * 2.1);
reflection *= mix(vec3(1.0), irid(hue) * 1.9, oiliness * film);
```

Reflectance drops on the film (`fres * 0.95` open water, `fres * 0.26` under
film) and specular broadens (`pow` exponent 420 open, 34 on film).

### Authoring channel

CS2 paints roughness / foam amount / debris amount into vertex colour
(`vTEXCOORD4` .x/.y/.z) across the water mesh. That is the mapper's interface:
stagnant corner gets scum, water under a grate gets chop. Needs an equivalent
per-vertex channel in your tooling, or a mask texture.

---

## 12. Caustics

Demo version, cheap: Laplacian of the wave field resampled where the refracted
ray lands, brightening the bed.

```glsl
float lap = (cL + cR + cD + cU) - 4.0 * cC;
float caustic = clamp(-lap * 30.0, 0.0, 4.0);
bed *= 1.0 + caustic * causticStrength * sunColour;
```

CS2's version is more correct and worth copying later: march from the refracted
scene hit position toward the sun by the water column depth, sample the wave
texture there over 3 octaves, AND reproject the interaction buffer to that
position for interaction caustics. Its screen-edge fade is literal:

```glsl
fade = clamp(uv.y * (1.0 - uv.y) * uv.x * (1.0 - uv.x) * 40.0, 0.0, 1.0);
```

`g_bUseTriplanarCaustics` swaps the sun direction for a blended axis-aligned one
so caustics do not vanish on near-vertical underwater surfaces.

---

## 13. Specular and post

CS2's sun glint is not a BRDF lobe. Two powers of a Blinn cosine summed, with an
explicit boost above a threshold, multiplied by `g_flSpecularBloomBoostStrength`
(default 100). They deliberately push values far past 1.0 so the bloom pass picks
them up. The sparkle is a post-process being fed on purpose.

Demo chain: bright pass (threshold 1.40, knee 0.7) → separable gaussian at half
res → composite with ACES filmic (Narkowicz fit) → gamma 2.2 → TPDF dither.

The dither is INSIDE's trick: two hashes summed minus one, divided by 255, added
before the 8-bit write. Triangular-PDF noise makes the quantisation error
independent of the signal. Animate it so TAA absorbs it.

INSIDE's volumetric budget is the anchor if you add fog: 3-9 samples at half
resolution, blue noise, depth-aware upsample, ~0.75 ms on 2016 hardware.

---

## 14. Volumetric fog coupling (designed, unbuilt)

Three couplings, in order of value:

1. **Murk as volume, not a surface term.** Write water extinction into the froxel
   grid for every froxel below the surface. Because you have a height field,
   "below the surface" is not a flat plane: sample the state texture at the
   froxel XZ and compare against R. The boundary undulates with the waves, and
   the camera crossing it needs no branch.
2. **Shafts** are the volumetric system's shadow term. Render the displaced water
   surface into the sun's shadow map and they come free.
3. **Caustics in the volume.** INSIDE: "Caustics: animated textures in volume
   lights." Project along the sun direction, add as emission inside the froxels.

Godot makes 1 easy: a fog shader gets `WORLD_POSITION` per froxel and writes
`DENSITY` / `ALBEDO` / `EMISSION`. Caveats: Forward+ only, fog EMISSION does not
light surfaces (you still need surface caustics separately), and temporal
reprojection ghosts on fast-changing density.

Unity HDRP Local Volumetric Fog takes a static 3D mask, so the boundary cannot
follow waves without a custom pass. URP has no froxel system at all.

Bonus, nearly free: drive fog density *above* the surface from the foam channel,
so mist gathers where the water was disturbed.

---

## 15. Engine notes

**Unity pipeline situation.** Unity's published 2026 strategy freezes HDRP
("no new features are planned for HDRP", maintenance limited to stability and
Switch 2) and advances URP as primary. Built-in deprecated from 6.5. Unity 7
previews Dec 2026, ships Q1 2027; its keynote announced Surface Cache GI, SSR and
GTAO for URP and did not mention volumetric fog or water.

Consequence: **do not put load-bearing water tech on HDRP-only features.** The
interaction buffer does not care about the pipeline (a MonoBehaviour, a
ComputeShader, two RenderTextures). Only the surface shader and the fog coupling
are pipeline-specific. Build the buffer once, treat those two as adapters.

If prototyping on HDRP anyway, the useful hooks are: Texture deformer accepting a
RenderTexture updated by compute, the Pool surface type, and
`ProjectPointOnWaterSurface` / `WaterSimulationSearchJob` for CPU height queries.
Documented limitation: masks do not affect CPU simulations, so buoyancy is wrong
on masked surfaces.

**Shader Graph.** The solver CAN be a graph:
`Create > Shader Graph > Custom Render Texture`, with the
`Custom Render Texture Self` node returning the previous frame and `Double
Buffered` enabled. Set Update Mode to **On Demand**, not Realtime, or the
timestep is whatever the frame took. The CRT update loop runs before any
rendering, so it has no access to scene depth or colour: the mask must be baked.
Shader Graph has no array property, so impulses need either an impulse render
texture or a StructuredBuffer via a Custom Function file.

URP Shader Graph has no tessellation option in Unity 6 (HDRP does). Pre-subdivide
the plane: a vertex every 12-25 cm over a 16 m pool is 4k-16k verts, which is
nothing.

**Godot 4.** SubViewport with `render_target_clear_mode = CLEAR_MODE_NEVER`,
ping-ponged, Forward+ only. `CompositorEffect` (4.3+) is the hook for custom
`RenderingDevice` compute passes.

---

## 16. Bugs and gotchas already hit

### In Mirza Beig's original

1. **Impulses scaled with `solverIterations`.** The input loop sat inside
   `Kernel_WaveSimulator`, dispatched N times, so raising iterations silently
   multiplied splash strength. Fixed by moving injection to its own kernel.
2. **`dispatchSize` used integer division.** `Mathf.CeilToInt(size / THREAD_COUNT)`
   truncates before the ceiling, so `size = 200` simulated 192 and left the last
   rows dead. Needs `size / (float)THREAD_COUNT`.
3. **Neighbour offset macros had trailing semicolons**, expanding to
   `id_C + int2(-1,0);;`. Compiled by luck.
4. `WaveSimulatorRigidbody` maps collisions via `hit.textureCoord`, which needs a
   MeshCollider with a read/write mesh, and calls `ReadPixels` per collision (a
   GPU-to-CPU stall in a physics callback). Replaced with world-to-texel mapping.

### In the three.js build

1. **`projectionMatrix` and `viewMatrix` are injected into vertex shaders only.**
   Using them in a fragment shader fails to compile. Pass an explicit
   `uniform mat4 uViewProj` and set it from
   `projectionMatrix * matrixWorldInverse`.
2. **A full floor slab covering the pool hides the water.** The surrounding floor
   has to be a frame with the pool area open.
3. **Planar UVs stretch on the basin walls** when the bed is one plane displaced
   in the vertex shader. Cheap hide: pass the mask as a varying and darken where
   `fwidth(mask)` is high, which is exactly the bevel faces.
4. **Foam saturates to an opaque white blob** if per-impulse foam is too high on
   a drag. See §6.
5. Artifact CSP blocks all external images, so textures must be embedded as
   base64 data URIs. Budget: 16 MB page limit; six 512² PNGs came to ~2.1 MB.
6. three.js is pinned to **0.147.0**, the last version with a UMD build
   (`build/three.min.js`) that the CSP will load. jsdelivr mirrors npm exactly,
   so verify a path exists in the npm tarball before relying on it.
7. WebGL2 needs `EXT_color_buffer_float` to render to half-float targets. Check
   it and fall back gracefully.

---

## 17. Source links

- Matthew Wilde (Valve) reply thread: https://bsky.app/profile/skilful.bsky.social/post/3lrjdpb7gas24
- Hillsguy frame capture: https://bsky.app/profile/hillsguy.bsky.social/post/3lrc7446dzs2j
- Reverse-engineered CS2 water shader: https://github.com/ValveResourceFormat/ValveResourceFormat — `Renderer/Shaders/water_csgo.frag.slang`, `Renderer/Renderer.cs`
- Mirza Beig Wave Simulator: https://github.com/MirzaBeig/Wave-Simulator ("do whatever you want with this")
- evanw webgl-water (the propagation step it credits): https://github.com/evanw/webgl-water
- keijiro StableFluids: https://github.com/keijiro/StableFluids
- Müller et al., height-field water: https://matthias-research.github.io/pages/publications/hfFluid.pdf
- INSIDE rendering talk (slide text): https://archive.org/stream/GDC2016Gjoel/GDC2016-Gjoel_djvu.txt
- Halo 3 graphics breakdown: https://halotupolev.wordpress.com/2016/04/21/sixth-and-eighth-the-graphics-of-halo-3/4/
- Unity render pipeline strategy 2026: https://unity.com/topics/render-pipelines-strategy-for-2026
- Shader Graph Custom Render Texture: https://docs.unity3d.com/Packages/com.unity.shadergraph@17.0/manual/Custom-Render-Texture-Example.html
- Godot fog shaders: https://docs.godotengine.org/en/4.4/tutorials/shaders/shader_reference/fog_shader.html

---

## 18. Key CS2 parameter values

From the decompiled shader. Useful as starting points even in a different engine.

```
g_nWaveIterations        3          wave octaves
g_flWavesPhaseOffset     0.4        scale multiplier per octave
                                    (direction rotates by 3.5/(i+1) radians)
g_flFresnelExponent      5.0
g_flDebrisEdgeSharpness  10.0       hard edge on the scum film
g_flRefractionLimit      0.1        refraction offset clamp
g_flWaterDecayStrength   8.0        Beer-Lambert per-channel exponent
g_flWaterMaxDepth        100.0
g_flSpecularPower        300.0
g_flSpecularBloomBoostThreshold  0.7
g_flSpecularBloomBoostStrength   100.0
g_nSSRMaxForwardSteps    20
g_flSSRMaxThickness      4.0
g_flCausticsStrength     40.0
buffer resolution        1/4 horizontal, 1/2 vertical (1/6 x 1/3 on low)
buffer format            RGBA16, neutral 0.5, border addressing
```

---

## 19. Open questions

1. **Does the analytic-vs-screen-space refraction difference matter at pool
   scale?** The demo raymarches against a flat floor plane in one version and
   samples a scene target in another. The scene target is correct but costs an
   extra scene draw. Measure before committing in Unity.
2. **Simulation LOD thresholds are guesses.** Active within 12 m, Warm to 45 m,
   3 s grace. Never profiled with more than one pool.
3. **Catch-up damping on wake** uses `damping^framesAsleep` clamped at 4000
   frames. Untested whether that reads as natural or as a visible settle.
4. **Does the in-place height write actually cause visible artefacts** on any
   real GPU? Mirza's version has shipped in demos; nobody has reported it. Worth
   a side-by-side before spending memory on ping-pong.
5. **Vertex displacement amplitude at pool scale.** Centimetres. Unclear whether
   it earns its cost outside ripple-ring silhouettes and the waterline.
6. **Fog coupling is entirely unbuilt.** The froxel density injection is designed
   but has never been compiled in either engine.
7. **Unity 7 pipeline.** User's understanding is it will be one pipeline.
   Unity's own wording says "unify graphics around URP" and freezes HDRP, but
   never says HDRP is removed. Get a definitive source before betting on it.

---

## 20. What to build first

Ordered so each step is visible before the next starts, and the risky parts come
early.

1. **Fixed-timestep solver on one pool, visualised raw.** Height field to screen
   as greyscale, one impulse on click. Do not touch the water shader yet. Prove
   it survives frame-rate spikes. Start from `WaveSimulator-Pools/`, which
   already does the solver and the `FixedUpdate` stepping.
2. **Obstacle mask and reflective boundaries.** The moment ripples bounce off a
   wall is the moment this stops being CS2 and starts being what the game needs.
3. **Impulse queue from gameplay.** Footsteps first, with height queries so
   impulses land on the actual surface.
4. **Surface shader: gradient normals plus three-octave ambient chop.** One
   world-space sample; no reprojection chain needed, that was solving a
   screen-space problem you no longer have.
5. **Depth colouring and screen-space refraction**, with the column-depth clamp.
   Biggest single jump in believability.
6. **Foam and silt channels, advection pass, crest detection.**
7. **The scum layer.** Debris texture, hard edge, silt-driven UV push, foam
   clearing it, oil sheen on the reflection. This is what makes it read as CS2.
8. **Simulation LOD tiers.** Before there are ten pools, not after.
9. **Reflections.** Probe first, SSR only if the scene has something worth
   reflecting.
10. **Fog coupling.** Density first (changes the look most), then shafts via the
    shadow map, then caustic emission.

Steps 1-5 already beat CS2 on the axes that matter for this game. Steps 6-10 are
where it starts looking like the game rather than a technique demo.
