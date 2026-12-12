# Visual Workbench

Run `make setup`, then `make up app=workbench headless=1`. Open the URL from `make info`. The default scene has 10,000 nodes, 9,900 routed edges and a landmark, with the camera fitted to the root fragment. Drag to pan, scroll to zoom, or focus the graph and use the arrow and zoom keys.

**Nested graph** uses the [headless layout example](graph-layout.md). Open `/?scene=nested-graph&mode=plan&motion=reduce` or choose it under **Controls**. Select the small node directly below the 3×2 marker in plan view. Zoom and switch to isometric. The selection stays on `direct` in `root`. The weighted link to `peer` is present in the data without a drawn route.

**Assets** displays the Prisms catalog on the same WebGL 2 canvas as the graph. The initial comparison shows isometric and plan projections with physical ports. Scroll to compare growth stages, footprints and the landmark fallback. Choose a preview theme or switch on emissive materials, footprint outlines, ports and origins. Activate a card to frame its first matching instance in the scene. When a preset lacks an instance, the card explains why its action is unavailable. The drawer closes if it covers the destination at the center of the viewport.

**Controls** selects the preset, projection, color and motion preference. The two small-scene presets at the origin and at (+1,000,000, −1,000,000) use the same graph with matching sub-cell offsets. Multi-footprint presents a 1×1 node, a 3×1 node, and a 3×2 landmark. Press D to toggle the drawer or Escape to close it.

Expand **Performance and state** to compare the last presented detail, exact visible objects, submitted instances, the per-view limit and deferred expansions. During a blend the HUD shows the total submitted, the two view counts and which one controls interaction. An unsupported budget shows both the required and available instance counts. FPS and p95 use up to 60 frame intervals from the current movement. A held drag that stops moving returns to **IDLE 0 FPS**. The first frame after a pause starts a new sample window.

For the [summary and LOD experiment](adr/004-spatial-summaries.md), open `/?spike=lod` to compare two synchronized views.

## Selectable spatial summaries

Open `/?scene=lod-regions&mode=plan&motion=allow&debug=none` with Prisms. Reverse a zoom before and after the midpoint. Watch the active side and submitted rows in **Performance and state**. A blend can exceed 154 rows in total while each view stays within the limit. Once settled the HUD returns to **IDLE 0 FPS**. Choose **Reduce** under **Reduced motion** for immediate changes or load `/?scene=lod-regions&mode=plan&motion=reduce`.

The two regions start as summaries at a pitch of 2 CSS pixels per world unit. At 1280 × 720, focus the surface and press Home and then `]` to focus L. Zoom in about twice over the center. L opens while R keeps its peak. Select an ordinary object in L. Press Escape once to clear focus, then pan slightly right. L retains its detail. Press End to focus the right peak. R opens and the left selection stays stored. Repeat with `mode=isometric`.

| Preset | Instance limit | What to inspect |
| --- | ---: | --- |
| `spatial-summaries` | 48,000 | Zoom out from the 36 objects to see the peaks in A1, A2 and B, then A and B, then the root. Zoom in to restore focus. |
| `lod-regions` | 154 | Two equally sized leaves compete for room. One opens at a time. |
| `lod-uneven` | 48,000 | Pan from a 9,000-object region to its one-object neighbor. The hidden region drops out of the expansion measure. |
| `lod-deep` | 48,000 | Follow 64 nested containers with extra siblings at every eighth level. |
| `lod-flat-100k` | 32,000 | At 1440 × 900, zoom to a pitch just above 3 near the center, pick an object, pan across group boundaries and return to the overview. |

The neighboring pair starts centered on the root. The other presets fit the root with 24 CSS pixels of padding. See [summary rules and measurements](spatial-summaries.md).

Switching to a different scene preset clears focus, selection and hover so a reused ID cannot highlight an unrelated object. Opening and closing a drawer preserves the camera and pending focus restoration. An Assets action can frame a resident object inside a closed region. Choosing a different specimen clears graph focus and cancels restoration while preserving the selection. Returning from a benchmark restores the overview.

## Reproduce a view

Copy the address bar to share the controls and the preset's initial framing. For example, open `/?scene=prisms-100&mode=plan&night=0&drawer=assets&previewTheme=light` to see the small scene in plan with the light gallery. Free camera movement, scroll position and pill expansion are local to the current view.

| Query | Values | Default |
| --- | --- | --- |
| `scene` | `prisms-100`, `prisms-10k`, `multi-footprint`, `nested-graph`, `spatial-summaries`, `lod-regions`, `lod-uneven`, `lod-deep`, `lod-flat-100k`, `far-coords` | `prisms-10k` |
| `mode` | `isometric`, `plan` | `isometric` |
| `pack` | `prisms` | `prisms` |
| `drawer` | `closed`, `assets`, `controls` | `closed` |
| `night`, `mono` | `1` or `0` for dark theme and monochrome respectively | `1`, `0` |
| `motion` | `system`, `reduce`, `allow` | `system` |
| `preview` | `iso`, `plan`, `both` | `both` |
| `previewTheme` | `inherit`, `dark`, `light` | `inherit` |
| `lit` | `1` enables emission, `0` uses normal lighting | `0` |
| `debug` | Comma-separated subset of `footprint,ports,origin` or `none` | `ports` |

Invalid and repeated parameters fall back to their individual defaults.

## Verify the build

Run `make test` for deterministic fixtures, URL parsing, metric boundaries and the public-import check. Run `make test-webgl` for library and app browser tests. After the pinned image and dependencies are available, the browser suite runs offline with SwiftShader and read-only baselines. It checks real input and projection changes, camera-only buffer writes, context recovery, idle rendering and specimen pixels.

For an intentional visual change, run `make update-workbench-snapshots`, inspect the changed PNGs in `apps/workbench/webgl/baselines`, then rerun `make test-webgl`. Actual and diff images from failed comparisons go under `.artifacts/webgl/`. The update target uses the same pinned browser, viewport and device scale as the comparison.

## Measure performance

**Run benchmark** in Controls starts three fresh 10k warm initializations and five 120-command camera trajectories on the current context. The app closes the drawer and clears interaction highlights for the run, then restores the selected preset and controls with the camera fitted. **Download report** saves the measurements, environment and completion status. A cancelled run retains its completed measurements.

A warm initialization spans main-thread graph construction, snapshot packing, scene installation with buffer upload, camera fit and submission of the first frame. Each trajectory reports p50, p95 and maximum intervals between successive successful draw submissions. It also reports CPU frame preparation, runtime frame-start intervals, upload counts and detail level. Submission timing includes main-thread work and scheduling. GPU completion is asynchronous.

The headless suite validates the runner and its invariants. At DPR 2, all three warm runs must finish under 150 ms and p95 must be at most 16.6 ms in **each** pan, zoom and projection-switch series. Run the [hardware benchmark](../apps/workbench/benchmark/README.md) on a desktop or laptop to verify those thresholds for its active GPU and record the machine and display profile.

## Transition measurements

Run `make benchmark-detail` for the [timing and memory protocol](../apps/workbench/benchmark/README.md#local-detail-transitions) and raw JSON. This sample used build `37c9292`, Chromium 156.0.8078.80 with ANGLE SwiftShader, 1280 × 720 CSS and backing pixels, DPR 1, dark Prisms and no debug overlays. The 10k Controls benchmark uses reduced motion and stays separate.

Each row covers all successful frames after warmup, from the first command through idle. The second frame count is the reduced-motion control. Each interval starts at a mixed frame and ends at the next continuous frame. The two nearest-rank p95 values use the engine and submission callback clocks, respectively. A, B and total are independent maxima in submitted rows during the motion run.

| Scene | View | Frames allow / reduce | Interruptions | Intervals | p95 ms frame / submission | Max A / B / total | Peak GL bytes | Sampled JS heap MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| lod-regions | plan | 78 / 22 | 4 | 48 | 113.0 / 112.0 | 140 / 140 / 268 | 17,732,672 | 8.3 |
| lod-regions | isometric | 74 / 22 | 4 | 44 | 103.5 / 104.0 | 144 / 144 / 274 | 17,732,672 | 8.3 |
| spatial-summaries | plan | 114 / 24 | 4 | 74 | 103.6 / 103.5 | 218 / 218 / 292 | 17,610,664 | 7.1 |
| spatial-summaries | isometric | 118 / 24 | 4 | 78 | 100.0 / 100.0 | 290 / 290 / 364 | 17,610,664 | 7.2 |
| lod-flat-100k | plan | 13 / 8 | 0 | 3 | 710.9 / 710.6 | 7,360 / 28,096 / 35,456 | 78,141,344 | 259.9 |
| lod-flat-100k | isometric | 19 / 12 | 0 | 1 | 815.4 / 815.4 | 30,969 / 31,359 / 62,328 | 78,141,344 | 262.0 |

The 100k pan is a coverage and budget check. SwiftShader often skipped straight to the end of the 180 ms transition. Its one and three intervals only describe the observed samples. None of these timings establish hardware frame rates. Each side stayed within its cap of 154, 48,000 or 32,000 rows, respectively. Warm replays recorded zero chunk uploads and zero attribute upload bytes.

Separate replays tracked simultaneous logical GL storage with three bytes per D24 pixel. Peak growth over a warm single view was 7,375,104 bytes for the neighbors and 7,372,800 elsewhere. The extra RGBA16F color alone accounted for 7,372,800 bytes. Repetition after warmup did not increase the peak. The transition controller adds four level arrays with one byte per region in each, totaling 12, 20 and 8,588 bytes across the respective scenes. JS lists, the page and the recorder contribute to the observed heap peak sampled via `performance.memory.usedJSHeapSize` at each successful frame. These peaks have distinct scopes and cannot be added to estimate VRAM or RSS.
