# Screenshot capture and debug views

## Why this exists
Claude Code cannot see the rendered WebGL canvas on its own. It reads and writes files and runs commands, but has no way to view what's on screen unless something captures it as an image file first. A capture script (e.g. Playwright, or whatever browser-automation approach is already set up in this project) opens a real, headed browser, renders the scene on the GPU, and saves screenshots that can then be read back as files.

## Screenshot capture
- The capture must run in a real, headed browser so it renders on the GPU, not headless/software rendering.
- Log the WebGL renderer string (WEBGL_debug_renderer_info) and abort if it contains "SwiftShader", "llvmpipe", or "Software". Software rendering results are not valid for judging the look.
- Fixed camera presets, selectable by URL parameter, captured every run:
  - `grazing`: low eye height, looking across the pool toward the posts and walkway (Fresnel, reflections, apparent depth)
  - `waterline`: close-up of a pillar where it enters the water (meniscus, wet band, refraction offset)
  - `topdown`: looking steeply down at the floor near a pillar base (caustics, refraction, contact)
  - `shadow`: pillar shadow falling across submerged floor (shadow distortion, refraction inside shadow)
- Fixed sun direction and fixed animation time for captures, so runs are comparable.
- Save each run's screenshots to a dedicated folder per run so past and current runs can be compared.

## Debug views
Keyboard toggles and/or URL parameters for: final, caustics only, refraction offset only, reflection only, Fresnel factor (grayscale), water attenuation only, wetness mask.
Capture the relevant debug view alongside the final view whenever working on that term, isolating it makes it far easier to tell which term is causing a problem.

## Rule
Never report a visual change as done without having viewed the screenshots from that run. Never tune colors, intensities, or contrast without looking at a screenshot.
