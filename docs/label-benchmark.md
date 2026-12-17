# Measuring map labels

After `make setup`, run `make benchmark-labels`. The command builds the production Workbench, runs Chromium with ANGLE SwiftShader in the pinned offline Playwright image and prints the path to a fresh `report.json`. Set `LABELS_ARTIFACTS_DIR` to choose another output directory. These are software-renderer diagnostics. Use the [hardware protocol](../apps/workbench/benchmark/README.md) for hardware performance claims.

## Paired camera traces

Each case starts in dark Prisms at 800 × 500 CSS pixels and DPR 1, with the drawer closed, debug overlays off and labels disabled. Both projections run twice, once with `names=multilingual` and once with the embedded-font control dictionary. Try the same [views in Workbench](./workbench.md) with `labels=1`.

- Dense streets use `?scene=labels-dense&mode=isometric&motion=reduce&debug=none&labels=0&names=multilingual`. The camera approaches and retreats on opposite sides of the street. The isometric replay checks the pointer tip at the projected midpoint of the central corridor.
- Neighboring regions use `?scene=labels-regions&mode=plan&motion=allow&debug=none&labels=0&names=multilingual`. The first approach reverses after two commands. A longer approach lets the children take over before zooming out.

Each wheel burst targets a sequence of projected unit lengths in CSS pixels. Its off-center anchor pans the camera as it zooms. The frame observer dispatches the next input before returning, so there is no idle gap or host round trip between commands. Each burst returns to the starting pose. The harness warms and repeats the sequence without labels, enables the preset's names through URL navigation, then warms and repeats it with labels. It repeats the pair in reverse order (`onAgain`, `offAgain`) to expose order effects, then enables names once more. Every phase ends with at least 200 ms of idle time with no new animation request or frame ID.

The `hide` phase calls `engine.setLabelsVisible(false)` through the Workbench preference. The dictionary stays installed. These paired trials fit in the atlas, so the replay rejects duplicate glyph and shaped run uploads across the entire sequence, including the first frame after showing names again.

The multilingual street trial finally supplies a local copy of Liberation Mono under the first family in the Workbench stack. This changes the raster of the mixed Arabic and Latin street name. The harness waits for the face and the next submission before checking idle again. This phase stays outside the paired samples.

## Reading the report

- `source` records the commit, tree, dirty flag and digest of the bytes served to Chromium. The root also records the command, browser, image digest and delayed font hash. The projected origin and unit pitch identify each actual camera pose. Real animation timestamps can differ between runs.
- `measured` uses normal animation frames. `summary` gives nearest-rank p50 and p95 of engine frame intervals and CPU preparation times pooled over both bursts per setting, excluding the first frame of each burst. It excludes warmup, idle, startup and any settling frames beyond the commands. `delta` is on minus off. CPU preparation ends before backend drawing. `measured.first` includes the synchronous settings update and wall time to the first labeled submission. `measured.font` records the time from font readiness to submission and the CPU preparation time.
- A separate `replay` instruments WebGL. Each frame has view counts, pointers, row kinds, sampled slots and writes. The probe reads label buffers using the label VAO and identifies each texture by its active sampler. It checks row totals, the active side of a blend and the per-view cap. `uploads` totals calls and transferred bytes in each phase, separating storage allocation from data transfer. The closed drawer and idle pointer keep preview and hover writes out of this workload.
- `compared` counts camera commands whose timed submissions were checked against actual replay draws in each burst. The checks match the command position, camera pose, visible detail and active side. Different animation timing can put the same command on opposite sides of a transition. Each burst must have matching frames, and every match must agree on instance counts.
- `font` summarizes the peak logical CPU and GPU bytes per engine. The GPU count covers the [three atlas textures](./map-font.md). Replay storage totals also include render targets. Look in `replay.cpu.events` for the CPU peak, including temporary pixels. The probe observes buffer and typed array construction, charges the full backing store once across views, checks mirror identities at upload and records the decoder, distance transform, staging, offscreen canvas and image reads. Two images overlap during a CJK comparison. The logical count excludes garbage awaiting collection, browser font storage, JS object overhead and driver allocations.
- The [encoded module and measurement tables](./map-font.md), per-owner metadata and instance buffers sit outside the pixel budget. `scene` gives the number of submitted names and their UTF-16 code units. Buffer writes record allocation, source capacity and transferred ranges.

## CPU probe coverage

The untimed browser probe follows the renderer's known pixel buffers through typed array constructors in the instrumented page (including the view’s constructor), `TypedArray.from`, `set`, `slice`, `map`, `filter`, `with`, `toReversed`, `toSorted`, `ArrayBuffer.slice` and direct `structuredClone`. A copy into an unaccounted store invalidates the run regardless of the source view's size. Repeated writes to the same destination and aliases of an existing store add no bytes. The stress page checks these rules with small synthetic copies before starting a fresh measurement.

The probe also rejects unclassified allocations of at least 1 MiB and unclassified byte buffers of at least 4 KiB during text processing. Its scope excludes arbitrary JavaScript copy loops, nested object graphs, other realms and internal browser allocations.

## Stress and limits

The untimed `stress` run uses the production package entry points on a 1360 × 768 plan view at DPR 1. Its own digest covers the served package modules. The camera visits 34 stops with eight distinct Han glyphs and eight distinct two-cell Latin runs per stop. Each stop repeats the first glyph and run across ground and screen, plus a Cyrillic control. All 272 keys of each dynamic kind stay authorized during the trip.

| Resource | Limit | Stress working set |
| --- | ---: | ---: |
| Embedded RGBA8 MSDF | 1 MiB | 451,584 bytes |
| R8 distance fields | 1 MiB | 256 one-cell glyphs |
| RGBA8 shaped runs | 4 MiB | 128 two-cell runs |
| CPU pixels and workspace | 8 MiB | 7,377,928 bytes at the first decode |

The probe tracks the texture generation, slot rectangle and a fingerprint of the actual uploaded bytes with row pitch and source offset applied. It checks each MSDF transfer against the decoded RGB source with opaque alpha, including the first upload after context restoration. For dynamic text, the probe fingerprints each named raster before atlas packing. It checks the sampled slot against that independent shape using the 50% contour in R8 or the corresponding alpha threshold in RGBA. The stress set must yield distinct masks.

The camera returns to a resident stop and then an evicted one, substitutes a still-resident glyph and a new run and revokes the screen names during a real context loss. Only current corridor entries may return on the first restored frame. A final warm pan, clear and disposal check for stale rows, repeated transfers and live textures. The report retains the successful frames for inspection.

A failed comparison, absent label class, missing blend, unexplained upload, memory mismatch, budget overrun or idle failure fails the command. Use the [WebGL suite](./workbench.md) for visual composition, font coverage and pixel-level behavior.
