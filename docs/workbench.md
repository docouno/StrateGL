# Visual Workbench

Run `make setup`, then `make up app=workbench headless=1`. Open the URL from `make info`. The default scene has 10,000 nodes, 9,900 routed edges and a landmark, with the camera fitted to the root fragment. Drag to pan, scroll to zoom, or focus the graph and use the arrow and zoom keys.

**Nested graph** uses the [headless layout example](graph-layout.md). Open `/?scene=nested-graph&mode=plan&motion=reduce` or choose it under **Controls**. Select the small node directly below the 3×2 marker in plan view. Zoom and switch to isometric. The selection stays on `direct` in `root`. The weighted link to `peer` is present in the data without a drawn route.

**Assets** displays the Prisms catalog on the same WebGL 2 canvas as the graph. The initial comparison shows isometric and plan projections with physical ports. Scroll to compare growth stages, footprints and the landmark fallback. Choose a preview theme or switch on emissive materials, footprint outlines, ports and origins. Activate a card to frame its first matching instance in the scene. When a preset lacks an instance, the card explains why its action is unavailable. The drawer closes if it covers the destination at the center of the viewport.

**Controls** selects the preset, projection, color and motion preference. The two small-scene presets at the origin and at (+1,000,000, −1,000,000) use the same graph with matching sub-cell offsets. Multi-footprint presents a 1×1 node, a 3×1 node, and a 3×2 landmark. Press D to toggle the drawer or Escape to close it.

The performance pill expands to show the last presented view, instance count and Full or Coarse detail. FPS and p95 use up to 60 frame intervals from the current movement. A held drag that stops moving returns to **IDLE 0 FPS**. The first frame after a pause starts a new sample window.

For the [summary and LOD experiment](adr/004-spatial-summaries.md), open `/?spike=lod` to compare two synchronized views.

## Selectable spatial summaries

Open `/?scene=spatial-summaries&mode=plan&motion=reduce` or change `mode` to `isometric`. The two regions start at a pitch of up to 5 CSS pixels. In plan, A lies below B. The gap belongs to the root. Hover a muted block to outline its region. Click either bright peak to select the original object.

Zoom in about twice near A. The HUD count rises from 2 to 13 as A reveals its 12 objects and B keeps one peak. Select an ordinary object in A and focus another with the bracket keys. Zoom back out. Focus moves to A and the selection remains stored. Zooming in restores focus unless you intervened, for example by pressing Enter to select A. [Summary rules and measurements](spatial-summaries.md)

Opening and closing a drawer preserves the camera and pending focus restoration. An Assets action can frame a resident object inside a closed region. Choosing a different specimen clears graph focus and cancels restoration while preserving the selection. Returning from a benchmark restores the overview.

## Reproduce a view

Copy the address bar to share the controls and the preset's initial framing. For example, open `/?scene=prisms-100&mode=plan&night=0&drawer=assets&previewTheme=light` to see the small scene in plan with the light gallery. Free camera movement, scroll position and pill expansion are local to the current view.

| Query | Values | Default |
| --- | --- | --- |
| `scene` | `prisms-100`, `prisms-10k`, `multi-footprint`, `nested-graph`, `spatial-summaries`, `far-coords` | `prisms-10k` |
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
