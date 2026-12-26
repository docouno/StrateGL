# Move and undo measurements

Run the following from the repository root, with other browser and build jobs stopped.

```sh
make setup
make benchmark-placement placement_smoke=1
make benchmark-placement
```

Each invocation builds the package and runs Chromium with SwiftShader in the pinned Playwright image. The terminal prints the path to `report.json` in a fresh directory under `.artifacts/44/proof/`. The smoke run checks the protocol with one warm-up and one measured pair on small scenes. Use the full run for comparisons. It keeps all raw observations, including warm-up, and reports nearest-rank p50, p95 and maximum for the 30 pairs after five warm-up pairs. A failed operation stops the experiment. No attempts are discarded or retried.

## What stays fixed

The scene has 123 local nodes, including A at (15, 9) and B at (15, 7). Two empty slots are each two units from A. The slot at (13, 9) stays in A's chunk, while (17, 9) crosses a boundary. The fixture checks alignment, local chunk contents (60 and 63 rows), the named port and the route length (5 across all three positions) before mounting. Prisms renders at 352 × 224 CSS pixels, DPR 1, with labels off and the A–B link highlighted. Plan uses zoom 40 and isometric uses 80.

The full matrix varies four factors.

| Factor | Values |
| --- | --- |
| Unrelated nodes and edges | 100, 10,000, 100,000 of each |
| Location of unrelated nodes | A sibling branch or the same field |
| Projection | Plan, isometric |
| Detail | Direct, adaptive with a 48,000-instance budget |

An additional direct plan series holds the 10,000-node background fixed and starts with 0, 1, 100 or 10,000 unrelated pins at their original coordinates. Each unpinned configuration includes a control with the same camera and placement disabled. The control pans by one pixel and back, then switches projections. The editor switches projections after a move to catch deferred page uploads.

## Reading the report

The report records the commit, tree, dirty flag, digest of the served production ESM, browser, renderer, seed, camera and scene metadata. Compare runs from clean trees. For each profile, inspect the `within` and `across` summaries for both native mouse drags and direct editor commands.

- **Latency** uses real browser clocks and the public API. The page leaves animation frames and WebGL untouched. `toFrame` starts at the trusted pointer event's timestamp or the start of the command. It ends on entry to the first successful `onFrame` for that preview or revision. This measures application submission. Physical presentation and display scanout are outside the measurement.
- **Phase timings** separate event dispatch, synchronous handling, time to the publication callback, frame preparation and submission. Intervals overlap. The host calls `save()`, serializes the state and undo record, and writes local storage after the frame. Those three costs are reported separately. Scene preparation and initial mount are single observations in each trial.
- **Replay** uses a fresh page with the same build and inputs. It checks matching operations, first-frame pixels and public hits on the moved and restored node. Idle windows last at least 500 ms after settling, including a held preview and cancellation. The frame ID must stay fixed with `idle` true. Replay also counts animation-frame requests.
- **GPU work** sums `chunkUploads` over every submitted frame of an operation. This counts renderer pages. The replay measures actual `bufferData` and `bufferSubData` ranges. `allocBytes` counts newly allocated storage and `uploadBytes` counts payload. A data-backed allocation contributes to both. The breakdown separates volume, ground, overlay and undrawn line data. `changed` reports the camera-relative origins of written volume buffers used for drawing. A full installation serves as a negative control for the locality check.

The direct plan replay then clears the link and holds the pointer still over a node while the host moves and restores it. It checks hover at the center and edge of the field, pans along the perimeter and clears the pointer. The largest field repeats role changes with 1, 100, 10,000 and 99,000 selected nodes, all but one offscreen. Inspect `hover` for cold and warm records, dynamic line uploads and releases.

Use the replay alongside the package tests that count reads and writes to spatial indexes, summaries, routing, pins and selection. GPU observations alone cannot detect a CPU scan of unchanged data. Software rendering supports functional comparisons and transfer counts. Hardware frame-rate targets require a separate run on the target device.
