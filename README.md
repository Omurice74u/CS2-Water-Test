# Water testbed

Vibecoded horsehit in three.js for real-time water: bounded pools and flooded interiors, seen first person, near-still, turbid algae-laden water. The look aims to be physically based where it can be (energy-conserving light, measured optics, a real wave solver) and believable where cost demands. The techniques are meant to port to game engines (Unity, Godot); nothing here depends on three.js beyond the plumbing.

`CLAUDE.md` holds the project rules and the physical constraints every change is checked against. `WATER-HANDOFF.md` and `principles.md` hold the research and design notes.

## Run it

```
npm install
npm run dev          # http://localhost:5173
```

Use a desktop browser on a real GPU (Edge, Chrome, Brave). Embedded preview panes (e.g. an editor's built-in browser) can show artifacts the real browser doesn't, and an open tab uses the GPU, which skews benchmarks.

## Controls

| Input | Does |
|---|---|
| Left-click / drag | Footfall / wade through the water |
| Right-drag | Orbit |
| Wheel | Zoom |
| Middle-drag | Pan |
| 1-7 | Debug views: final, caustics, refraction offset, reflection, Fresnel, absorption, wetness |
| C | Copy the camera as `eye=&aim=` URL parameters |
| ` | On-screen telemetry: what the sim's shaders are doing, read off the GPU |
| H | Save a session file (last 2 min of input + telemetry + camera + changed settings) to Downloads, for exact replay |

Two panels: the water on the right (Look buttons Canal / Swamp / Mud / Clean, Surface clutter, Water optics, Wading & stirring, Wet stone), lighting and wind on the left (Light, Waves & wind, Scene & camera with the camera preset buttons, Simulation (advanced), Debug & performance). Only Surface clutter and Water optics start open; each folder remembers being opened or closed. Every setting has a ↺ reset button; "Reset all settings" is at the top right. Any setting can also be set from the URL (`?secchi=1.4&look=Clean`); `view=` picks a debug view by name (`film`, `foam`, `silt`, `flow`, `oil`, `trace`, `rtrace`, `ao`, ...).

## What's in it

- **Waves**: a dispersive iWave height-field solver with shallow-water long waves, breaking, a turbulence field, a wading leg as a moving pressure source with a wake, breeze with gusts and shelter, fixed 90 Hz steps blended to the display.
- **Light**: refraction and reflection traced against the scene (planar mirror + probe), exact Fresnel, a projected caustic volume (energy-audited to mean 1.0 per depth, with dispersion and forward-scatter blur), light reflected up onto posts and walls, sun penumbra that widens with distance (PCSS), Spencer-1995 glare.
- **Water optics**: turbidity from the Secchi depth (Tyler, Kirk, Lee et al.), per-pixel silt stirred up by wading that settles out, looks: `Canal` (algae water, the default, moderate silt), `Swamp` (Canal with a deep silt bed and the algae scum on), `Mud` (mineral mud, between plain clay and iron-red: opaque orange-brown in sun, only the reflection left in shadow), `Clean` (inspection only).
- **Stirring**: turbulent water swirls as well as flows: eddies at the sim's eddy size, slow ~30 cm eddies a wake leaves turning for seconds, and vortices shed to alternate sides behind a moving leg (Strouhal 0.2), as a divergence-free stream function carried by foam, film, silt, oil and leaves (leaves feel it averaged over their length). Silt moves with the column-mean velocity (short waves' sloshing averages out over the depth). Churned water loses its surface drift to eddy mixing (u'/l).
- **Surface**: foam from air entrained by breaking, splashes, fast legs and waves slapping stone (surfaces over seconds, subtle by design), oil sheen by thin-film interference, floating leaves (maple, ovate and heart-shaped, 6-14 cm, decaying: speckled, veined, darker at the edges, with wet patches; gathered in drifts) and flecks.
- **Stone**: procedural concrete, wet darkening, biofilm staining, meniscus, contact shading.

### Work in progress

- **Algae film** is off by default (Surface clutter → Algae film (WIP) → amount). Its transport and wading response work; its look (clumps, colour variation, margins) is partway there. Open items: foam-film interaction (tint, shared coverage, light filtering), the water body reading very dark in the Canal look, distance roughness.
- **Next in the order of work**: light shafts (step 7), sharper caustics with a sub-grid filament layer, the pillar-caustics report.

### Future additions (not started)

Look:
- **Pillar and wall shadows on the water body**: they use the surface point's shadow; like the leaf shadows, they should be offset away from the sun along the refracted light and softened over the scattering depth (the leaf version in `water.frag.glsl` shows how).
- **Sky-light occlusion under leaves**: a blurred leaf mask applied to the sky light, so leaves still read as floating in shade and interiors, where they cast no sun shadow.
- **Slow silt haze**: a second, fine silt fraction (clay, organic flakes) settling 10-100x slower, leaving a faint murk for tens of minutes after the plume clears. A design choice: CLAUDE.md asks for seconds to minutes.
- **Caustic blur from local silt**: the forward-scatter blur width is pool-wide; local silt should soften the pattern under a plume.
- **Foam and algae film together**: tint, shared coverage, light filtering.
- **Canal water reads very dark**; worth a check against the references.
- **Splash spray and droplets**: fast wading could leave beads on leaves and stone (the leaf references show rain beads; a covered pool only gets them from splashes).

Behaviour:
- **Leaves still glide up to ~55 cm after a very fast wade** (slow wake eddies; `scripts/leafdrift.mjs` measures it). If it reads wrong, lower "slow wake eddies". Leaves could also clump by capillary attraction (the Cheerios effect).
- **Vortex shedding stops abruptly** when a leg stops; shed vortices could persist as particles.

Fixes:
- **The `normals` debug view renders blank** from some cameras (seen with a recorded session's camera).

Performance (now ~5.8 ms frame, ~3.7 ms water system; target 2 ms):
- Drop the refraction pass (~0.28 ms): refract from a copy of the main pass's colour and depth.
- Underwater light: its blur is the costliest part (~0.9 ms on frames it runs); 512x384 slices save ~0.5 ms at the cost of some grid pattern in clean water.
- Unity port: move the stone lighting (wet darkening, biofilm, caustics, reflected light) into the deferred lighting pass.

## Tools (`scripts/`)

| Script | Does |
|---|---|
| `npm run capture -- --presets=... --views=... --label=... --size=WxH --extra="url params"` | Headed-browser captures of fixed camera presets (grazing, waterline, topdown, shadow, edge) and debug views into `captures/<run>/`, with the console log and contact sheets. Aborts on software rendering. |
| `scripts/compare.mjs out.png x y w h scale "label=a.png" ...` | Side-by-side crops of captures |
| `SIZE=2560x1440 scripts/bench.sh <label> "<url params>" [runs]` | GPU timer benchmark, min of N runs, per pass (`stress=1` adds a level's worth of geometry) |
| `scripts/sequence.mjs <label> "<params>" ...` / `REPLAY=file.json scripts/sequence.mjs ...` | Frame-by-frame capture of a live wade, or of a recorded session (H key), with per-frame telemetry and a contact sheet |
| `scripts/leafclick.mjs` | Plants a leg on a floating leaf and logs that leaf's position every frame (it should slide off, not jump). Leaves are seeded the same on every load, so sessions replay against the same layout |
| `scripts/leafdrift.mjs "Test Sessions/<file>.json"` | Replays a session tracking every leaf; reports leaf speeds away from the legs and the longest glides (how far leaves coast once the leg has passed, and how straight: 1 = a puck's slide) |
| `scripts/sheet.mjs <outPrefix> <cols> <thumbW> files...` | Contact sheets of any images, e.g. frames extracted from a reference video with ffmpeg |
| `scripts/leafclip.mjs "Test Sessions/<file>.json"` | Replays a session and measures how often and how far leaf segments dip under the drawn water (clipping) |
| `scripts/maskflicker.mjs` | Tracks drifting flecks and measures how steady each one's shadow is in the light mask frame to frame (blinking shows as vanish/appear events) |
| `scripts/leafoverlap.mjs ["Test Sessions/<file>.json"]` | Counts overlapping leaves/flecks (contact capsules) at spawn and during a replay (or 20 s of breeze) |
| `scripts/guitest.mjs` | GUI regression: preset buttons, reset, session settings, remembered folders, URL overrides, console errors |
| `scripts/filmdrift.mjs` | How fast the algae scum drifts with nobody wading, by density (reads the flow-carried coordinates) |
| `scripts/wadetest.mjs <label> "<params>" [speed]` | A straight wade in world coordinates seen from a low camera (any camera works), for comparing wade styles in the final render |
| `scripts/lookfilm.mjs` | The algae film each look lays down, at load and after switching with the look buttons (only Swamp should have any) |
| `scripts/filmclear.mjs [speed] [params]` | How well one straight wade at a given speed clears full-coverage Swamp scum (concentration, share torn open, turbulence after) |
| `scripts/filmboil.mjs [label] [params]` | Frame-to-frame change of a still Swamp scum view (dominated by ripples; only a coarse check for boiling) |
| `scripts/timeseries.mjs`, `scripts/zoom.mjs`, `scripts/sample.mjs` | Luminance over time, captures while the camera moves, pixel sampling |

`Test Sessions/` holds recorded sessions that reproduced past bugs; replay them after sim changes.

## Performance

2560x1440, RTX 3060 Ti, stress scene, algae off: **~5.8 ms per frame** (6.6 ms with the algae scum on: the water shader goes 1.7 -> 2.5 ms, since the translucent scum no longer hides the reflection and refraction traces), of which the water system is ~3.7 ms (water shader 1.70, underwater light volume ~1.0 averaged at 768x576 slices / 448x336 grid (the finer slices remove the grid crosshatch in clean water; 512x384 saves ~0.5 ms), mirror 0.35, sim 0.48 including the stirring pass, refraction pass 0.29). Knobs in Debug & performance (left panel): "underwater light every N frames" (2), "refraction pass resolution" (0.5 x screen). The target is 2 ms; the ideas below list where the rest could come from.

Follow-up noted: the underwater caustic pattern already fades where silt is stirred up (the unscattered share uses the local turbidity), but its forward-scatter blur width is pool-wide (listed under Future additions).

### Rendering path and where time could still come from

three.js renders **single-pass forward**: every object is drawn once with all its lights in one shader. Per frame: shadow map (only when the sun or posts change), caustic volume (every other frame), **under pass** (the pool interior again, clipped below the water, for refraction), mirror pass (the scene above the water, mirrored, half resolution), main pass (everything, including the water shader), glare, output.

- **Drop the under pass (now 0.28 ms at half resolution).** The main pass already draws everything below the water before the water. Copy its colour and depth at that point (as three's transmission pass does) and refract from the copy. Costs: no guard band past the screen edge (refraction stretches at the edges), and objects above the water are in the copy (the trace's depth test keeps them out). The mirror pass can't be removed this way: a reflection needs a view the camera never has.
- **For the Unity port (deferred):** the stone lighting injected here into a forward shader (wet darkening, biofilm, meniscus, contact shading, underwater caustics, reflected light) can move into the deferred lighting pass, marking "wet stone" in a spare G-buffer channel and packing wetness/water level into unused channels, so every wall, floor and pillar gets it in one pass regardless of light count; a fully covering algae film or foam could be an opaque deferred layer.

## Pushing to GitHub

Suggested repo name `water-testbed`. Description (the line GitHub shows under the name):

> Standalone three.js testbed for physically based real-time water: turbid, near-still pools and flooded interiors, with a wave solver, caustics, refraction, reflection, silt, foam and floating debris.

Topics: `threejs` `webgl` `water` `water-rendering` `caustics` `real-time-rendering` `graphics`

Create an empty private repo (no README, .gitignore or licence), then:

```
git remote add origin https://github.com/<you>/water-testbed.git
git push -u origin main
git tag v0.1-handoff && git push --tags
```

`captures/` and `reference/` are ignored: captures are regenerable, and the reference photos are licensed (Unsplash / Unsplash+) and must not be redistributed.

## Public website

This project is deployed to GitHub Pages with the Vite build workflow in `.github/workflows/deploy.yml`. The published site is built from `dist/`.
