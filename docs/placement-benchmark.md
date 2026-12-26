# Move, swap and undo measurements

Run the following from the repository root, with other browser and build jobs stopped.

```sh
make setup
make benchmark-placement placement_smoke=1
make benchmark-placement
```

Each invocation builds the package and runs Chromium with SwiftShader in the pinned Playwright image. The terminal prints the path to `report.json` in a fresh directory under `.artifacts/placement/`. The smoke run checks the protocol with one warm-up and one measured pair on small scenes. Use the full run for comparisons. It keeps all raw observations, including warm-up, and reports nearest-rank p50, p95 and maximum for the 30 pairs after five warm-up pairs. A failed operation stops the experiment. No attempts are discarded or retried.

## What stays fixed

The scene has 123 local nodes. A starts at (15, 9) with a lit indicator and a named port. Each operation has two destinations.

| Operation | Within A's chunk | Across the chunk boundary |
| --- | --- | --- |
| Move | Free (13, 9) | Free (17, 9) |
| Swap | B at (15, 7) | C at (17, 7) |

Prisms renders at 352 × 224 CSS pixels, DPR 1, with labels off and the A–B link highlighted. Plan uses zoom 40 and isometric uses 80. The camera stays centered on (15.5, 8.5) relative to the field. The fixture checks alignment and local chunk contents (60 and 63 rows). For each destination it computes the expected route against the resulting layout before mounting. Swapping A and B changes the direction of the route even if its length stays the same.

Each full series varies the unrelated background between 100, 10,000 and 100,000 nodes with as many edges, in either a sibling branch or the same field. The same-field series uses a fixed 320 × 320 grid with only the local nodes in its first 40 × 40 slots. The sibling series keeps the edited grid at 16 × 16 and separates the fields by 127 units so their shared root always uses far summaries. These controls matter because editable regions split at grid boundaries even when the extra slots are empty.

Packing can translate the whole field. Compare `normalized` for field size, local positions, camera, screen points and camera-relative chunk origins. See `metadata` and `participants` for the absolute field, cells and original public addresses.

- Moves cover both projections with direct and adaptive rendering. Swaps at scale use direct plan and adaptive isometric rendering. Smoke runs exercise both operations in both projections and both detail modes. Adaptive runs use a 48,000-instance budget.
- The direct plan field with 10,000 unrelated nodes also tests 1, 100 and 10,000 unrelated pins for moves. Swap profiles add 100 or 5,000 pins paired with as many displaced automatic nodes. Compare each to the matching run with both arrays empty.
- Selected profiles include a control with placement disabled. It pans one pixel and back, then switches projections. The editor switches projections after each lane's last command to catch deferred page uploads.

## Reading the report

The report records the commit, tree, dirty flag, digest and byte counts of the served production ESM, browser, renderer, seed, camera and scene metadata. Compare runs from clean trees. For each profile, inspect the `within` and `across` summaries for both native mouse drags and direct editor commands.

- **Latency** uses real browser clocks and the public API. The page leaves animation frames and WebGL untouched. `toFrame` starts at the trusted pointer event's timestamp or the start of the command. It ends on entry to the first successful `onFrame` for that preview or revision. This measures application submission. Physical presentation and display scanout are outside the measurement.
- **Phase timings** separate event dispatch, synchronous handling, time to the publication callback, frame preparation and submission. Intervals overlap. The host calls `save()`, serializes the state and undo record, and writes local storage after the frame. Those three costs are reported separately. Scene preparation and initial mount are single observations in each trial.
- **Replay** uses a fresh page with the same build and inputs. It checks matching operations, both arrow tips, first-frame pixels, public hit IDs, addresses and pin status through acceptance and undo. It checks that the WebGL line sections cover every leg in the expected direction without gaps or overlaps, including where a route crosses a chunk boundary. Idle windows last at least 500 ms after settling, including a held preview and cancellation. The frame ID must stay fixed with `idle` true. Replay also counts animation-frame requests.
- **GPU work** sums `chunkUploads` over every submitted frame of an operation. This counts renderer pages. The replay measures actual `bufferData` and `bufferSubData` ranges. `allocBytes` counts newly allocated storage and `uploadBytes` counts payload. A data-backed allocation contributes to both. The breakdown separates volume, ground, overlay and undrawn line data. `changed` reports the camera-relative origins of written volume buffers used for drawing. The driver compares maximum upload counts, volume pages, volume bytes and total payload across each normalized series. Switching projection after the edit must not trigger delayed ground or volume uploads. A full installation serves as a negative control for the locality check.

The direct plan move replay in the unpinned field then clears the link and holds the pointer still over a node while the host moves and restores it. It checks hover at the center and edge of the field, pans along the perimeter and clears the pointer. The largest field repeats role changes with 1, 100, 10,000 and 99,000 selected nodes, all but one offscreen. Inspect `hover` for cold and warm records, dynamic line uploads and releases.

Use the replay alongside the package tests that count reads and writes to spatial indexes, summaries, routing, stored positions and selection. GPU observations alone cannot detect a CPU scan of unchanged data. Software rendering supports functional comparisons and transfer counts. Hardware frame-rate targets require a separate run on the target device.
