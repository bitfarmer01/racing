# Frame time

## How it is measured

`cargo run --release -p runtime --bin shot -- --bench <w> <h>` loads each
track, lets the race run for 8 s with the player on autopilot, then times 30
frames end to end (simulation, effects, culling, GPU submit and a blocking
wait for the GPU). It uses the same renderer and WebGL2-level device limits as
the browser build. `RENDER_SCALE=0.5` sets the internal resolution the way the
page's dynamic resolution does under load; `WGPU_BACKEND=gl` uses the GLES
path the WebGL2 bundle uses.

The numbers below come from a GPU-less container, so they are **software
rendering on the CPU** (Mesa llvmpipe over Vulkan). They show relative cost
and scaling, not what a real GPU does; a discrete or recent integrated GPU is
one to two orders of magnitude faster.

## After (this branch), llvmpipe, 2026-11

| Resolution | Golden Coast | Alpine Lake | Dusk Canyon |
|---|---|---|---|
| 640×360 | 54 ms | 58 ms | 51 ms |
| 1280×720 | 98 ms | 113 ms | 106 ms |
| 1920×1080 | 174 ms | 192 ms | 200 ms |
| 1920×1080 at 0.5 render scale | 80 ms | 95 ms | 90 ms |

Per frame: 79–92 draw calls, 155–241 k triangles (27–100 k of them scenery
instances), 12–23 k shadow-pass triangles, 650–3,100 visible props.
Simulation plus effects: about 0.05 ms per frame.

Scenery level of detail and dropping terrain from the shadow pass took Alpine
Lake from 99 ms to 58 ms at 640×360 (605 k to 238 k triangles).

The design-system pass (ink outlines, speed lines, impact frames, split tone,
grain) runs inside the existing composite pass. Re-measured afterwards:
640×360 54–61 ms, 1280×720 108–117 ms, same draw and triangle counts.

## Round 2: new bike and rider, contact shadows, combat (2026-11)

Measured the same way at 1280×720, alternating three runs of `main` (75b7ca9)
and this branch on the same machine, averaged:

| | Golden Coast | Alpine Lake | Dusk Canyon |
|---|---|---|---|
| main | 97 ms | 104 ms | 101 ms |
| this branch | 104 ms (+7 %) | 114 ms (+9 %) | 129 ms (+29 %) |

Where it goes:

- The bike and rider are now about 8,400 triangles each (lofted fairing,
  round tyres, a jointed rider), drawn instanced in one call per pass for all
  eight bikes. That is about 50 k more triangles in the main pass.
- The vertex shader poses the rig (suspension, steering on the rake axis,
  hang-off, tuck, kick and guard).
- The contact shadow under each bike runs in the ground shader, only within
  70 m of the camera and only for bikes in that range; turning it off saves a
  few milliseconds on llvmpipe.
- The bench frame is no longer the same picture: the race plays out
  differently by the 8 s mark (launch control, combat, difficulty), and on
  Dusk Canyon eight more draw calls are in view. So part of that track's
  jump is a different scene, not just cost.

This is CPU software rendering, where every vertex and pixel costs the same
CPU time; on a real GPU this much geometry is small.

## Round 3: traffic, weapons, hunters, season (2026-11)

Same method at 1280×720, alternating two runs of `main` (e4c17e3) and this
branch:

| | Golden Coast | Alpine Lake | Dusk Canyon |
|---|---|---|---|
| main | 96 ms | 102 ms | 117 ms |
| this branch | 98 ms (+2 %) | 105 ms (+3 %) | 101 ms (−13 %) |

- Traffic adds 6 to 30 cars per track, drawn through the bike's instanced
  pipeline: one extra draw per vehicle kind in view (hatch, saloon, van,
  truck), about 40 k more triangles at the bench frame, culled past 320 m.
- Clubs and chains are extra parts of the rider mesh, collapsed to nothing
  in the vertex shader unless carried, so they cost no draw calls.
- Lane paint is a few instructions in the road shader.
- The simulation (traffic, hunting AI, contacts) went from about 0.05 ms to
  0.07 ms per frame.
- The Dusk Canyon drop is a different scene at the bench mark, not a
  speed-up: the race plays out differently by 8 s.
- Traffic was taken out again in round 6.

## Round 4: ramps, wide straights, hairpins, fight waves (2026-11)

Same method at 1280×720, alternating two runs of the round 3 build
(c2203dc) and this one. The machine ran slower than in round 3, so compare
the rows with each other, not with the tables above:

| | Golden Coast | Alpine Lake | Dusk Canyon |
|---|---|---|---|
| round 3 | 126 ms | 138 ms | 133 ms |
| this build | 128 ms (+1 %) | 136 ms (−1 %) | 141 ms (+6 %) |

- Kickers are a few dozen triangles each in the road chunk they sit in, so
  they add no draw calls.
- The road's width now varies along the track; it is carried in each road
  vertex rather than a uniform, which costs nothing per pixel.
- Dusk Canyon's top straight and hairpin are new, so the bench frame there
  is a different scene; the change is within run-to-run noise elsewhere.
- The simulation is unchanged at about 0.08 ms per frame.

## Round 5: rival fighting, imperfect driving, no fixed timers (2026-11)

Same method at 1280×720, alternating two runs of the round 4 build
(e838e09) and this one:

| | Golden Coast | Alpine Lake | Dusk Canyon |
|---|---|---|---|
| round 4 | 131–143 ms | 141–149 ms | 155–156 ms |
| this build | 131–136 ms | 142 ms | 151–155 ms |

- Rendering is unchanged; frame times are within run-to-run noise.
- The simulation went from about 0.09 ms to about 0.10 ms per frame: each
  rival now reads the nearest foe every tick and draws a few random numbers.

Two ignored probes in `crates/game/src/race.rs` measure the racing itself,
with a bot in the player's seat (`cargo test --release -p game probe --
--ignored --nocapture`):

- Lasting passes (held 5 s) per minute after the first, over 36 races:
  6.7 in round 4, 8.5 now (6.1 within 250 m of the player, up from 5.0).
- How often fights flare and what rivals do in them.

## Before (main @ 53aa156)

The previous build was a 2D sprite scaler (two draw calls), measured by its
authors in headless Chrome on SwiftShader (also CPU rendering), recorded in
the old `docs/perf-baselines.md`:

| Resolution | Median frame |
|---|---|
| 640×360 | 16.7 ms (p95 66.6 ms) |
| 1920×1080 | 383–517 ms (p95 467–633 ms) |

The two harnesses differ (headless Chrome + SwiftShader vs native llvmpipe),
so these are not a like-for-like comparison. The page now holds frame rate
with dynamic resolution (`web/hud.js`, `ResolutionGovernor`): it lowers the
internal render scale in 5 % steps, down to 50 %, when frames run over
~17.6 ms and climbs back after three calm seconds. The device pixel ratio is
capped at 1.5.

## Not measured

No browser run was possible in this environment (no browser or GPU), so
in-browser frame times on real hardware are still to be recorded.

## three.js renderer: roadsides, new bike and rider, rain and night (2026-12)

Measured in headless Chrome with software rendering at 960x540, high
quality, the race camera at 12, 20 and 30 s of the same race, `main`
(5670f6b) against this branch. Draw calls and triangles cover every pass
(shadows and water reflection too).

| | Golden Coast | Alpine Lake | Dusk Canyon |
|---|---|---|---|
| draw calls, main | 1,206-2,123 | 2,033-2,716 | 2,096-2,731 |
| draw calls, branch | 296-370 | 304-346 | 259-277 |
| triangles, main | 1.8-3.5 M | 3.3-4.0 M | 4.8-6.1 M |
| triangles, branch | 1.5 M | 1.5-1.9 M | 1.0-1.2 M |
| software frame, main | 5.4 s | 5.0 s | 5.8 s |
| software frame, branch | 6.1 s (+14 %) | 7.4 s (+49 %) | 4.3 s (-25 %) |

Software frames are nearly all pixel shading, so they say what the picture
costs per pixel, not how fast a graphics card is. Alpine Lake pays for
foliage over most of the screen and for cliff-scale rock on the mountains.
The draw calls are what a browser's CPU side pays for, and those fell by
70 to 90 %: a bike is eight draws and its rider one, where it was over a
hundred. Rain adds one full-screen reflection pass.
