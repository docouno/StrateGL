# Measuring map labels

After `make setup`, run `make benchmark-labels`. The command builds the production Workbench and prints a fresh path to `report.json`. It runs in the pinned Playwright container on Chromium with ANGLE SwiftShader. These are software-renderer diagnostics. Use the [hardware protocol](../apps/workbench/benchmark/README.md) for hardware performance claims.

## Paired camera traces

Each case starts in dark Prisms at 800 × 500 CSS pixels and DPR 1, with the drawer closed, debug overlays off and labels disabled. The runner exercises both `plan` and `isometric` on these presets.

- [Dense streets](./workbench.md) uses `?scene=labels-dense&mode=isometric&motion=reduce&debug=none&labels=0`. The camera approaches and retreats on opposite sides of the street. The isometric replay checks the pointer tip at the projected midpoint of Bay Springs.
- Neighboring regions use `?scene=labels-regions&mode=plan&motion=allow&debug=none&labels=0`. The first approach reverses after two commands. A longer approach lets the children take over before zooming out.

Each wheel burst targets a sequence of projected unit lengths in CSS pixels. Its off-center anchor pans the camera as it zooms. The frame observer dispatches the next input before returning, so there is no idle gap or host round trip between commands. Each burst returns to the starting pose. The harness warms and repeats the sequence without labels, enables the preset's names through URL navigation, then warms and repeats it with labels. It repeats the pair in reverse order (`onAgain`, `offAgain`) to expose order effects, then enables names once more to check resource reuse.

## Reading the report

- `source` records the commit, tree, dirty flag and digest of the bytes served to Chromium. Each case includes the preset, mode, viewport, motion preference, initial pose, commands and successful frames. The projected origin and unit pitch identify each actual camera pose. Real animation timestamps can differ between runs.
- `measured` uses normal animation frames. `summary` gives nearest-rank p50 and p95 of engine frame intervals and CPU preparation times pooled over both bursts per setting, excluding the first frame of each burst. It excludes warmup, idle, startup and any settling frames beyond the commands. `delta` is on minus off. CPU preparation ends before backend drawing. `measured.first` includes the synchronous settings update and the wall time to the first labeled submission, including scheduling and shader setup.
- A separate `replay` instruments WebGL. Each frame has the instance count, glyph count, pointer positions and write ranges. `uploads` totals the calls and transferred bytes in each phase, with allocation bytes separate. A size-only `bufferData` reserves capacity. A typed `bufferData` also transfers data. `bufferSubData` charges only the specified source range. The label VAO identifies the dynamic text buffers independently of scene data. The closed drawer and idle pointer keep preview and hover writes out of this workload.
- `font` reports the single resident linear RGBA8 texture and CPU pixel array at four bytes per texel. The [font table sizes](./map-font.md) are calculated from the retained typed arrays. This logical byte count excludes encoded source, temporary allocations, per-label data, driver overhead and JS object storage. The replay's storage totals include the render targets.

The command fails on mismatched poses, discontinuous command frames, an absent blend, missing text, a budget or draw count mismatch, an extra atlas or geometry upload, or a failure to stay idle for 200 ms. The raw report retains every successful frame, including the tail of each transition.
