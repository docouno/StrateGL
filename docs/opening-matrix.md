# Opening a graph before placement finishes

Run `make setup` and `make test-opening`. The latter builds a test-only browser bundle and runs Chromium with SwiftShader. Each launch writes successful cases to `report.json` in a fresh directory printed by Make. The run stops at the first failure. Repeat one case or a subset with a regular expression.

```sh
OPENING_CASES='^zipf-100000/isometric/custom$' make test-opening
OPENING_CASES='^balanced-.*/plan/(main|worker)$' make test-opening
```

The [packing study](opening-study.md) supplies the raw graphs and SHA-256 manifest. The matrix covers 50,000 and 100,000 nodes with flat, balanced and Zipf hierarchies, a balanced 10,000-node startup control and the 100,000-node deep control with unary containers and mixed owners. Each graph runs in plan and isometric views with three launch paths. The default module Worker and forced startup failure use DPR 1. The application module Worker calls `installLayoutWorker()` at DPR 2. Every case uses Prisms, 1280 × 720 CSS pixels and a 200,000 instance budget. The browser reports the actual execution path. A Worker case that silently falls back fails. The Workbench browser tests also exercise the flat 100,000-node graph without edges.

## What the pause proves

Only the test bundle has the barrier. Its producer records the number of unassigned IDs and occupied slots by group size. The Worker waits after transferring the overview. The fallback waits before scheduling the continuation. Entering `packGraphColumns` before release, exceeding the two-minute barrier limit or finding no groups of size two or more fails the test. The test arms the 30-second final reply timer at release so that software rendering of the scripted gestures does not consume the producer's deadline. The production package and the timing benchmark run without this pause.

While paused, Playwright checks that the fitted view contains the entire root. It clicks an occupied location claimed by a hidden member, selects the root and the promoted object with the keyboard, checks hover and the active ARIA entry, zooms and pans, and clicks the promoted object. A small compositor screenshot samples its top face. After release the object acquires a row address while its bounds, selection, focus and camera remain stable. The driver then clears selection, hover and focus, and moves the camera off the graph for one empty frame. This removes any detail levels retained by zoom hysteresis. It fits the same root again and checks the original pose and resident root even when the displayed level has changed.

## Reading the evidence

- Node computes final placements with `layoutGraph`. The oracle resolves physical heights from the public Prisms silhouettes and builds either the near 8-unit cell grid or, for large roots, the bounded 16×16 far summary grid matching `gridFor`. On near grids it counts every unit square of each footprint, gives one vote to the cell containing the centre, and reduces sorted heights per cell excluding the peak from the residual. On far grids it aggregates each intersected cell and independently applies the same four-rectangle peak cutout rule excluding the peak footprint in both projections. Cells are ordered by row and column. The initial and final roots must agree with this oracle, including peak rank and ownership, clipped areas, density, counts, heights and bounds.
- `grid` hashes the ordered cell values and expanded support rectangles. `positions` hashes every final row in source order. The inputs have integer geometry; near grids use identical summation order without tolerance, while far-grid height sums and means are normalized to 12 significant digits to tolerate Float64 reduction order differences across streamed sub-cells.
- `membership` hashes each cell's coordinates and sorted source ranks. The browser reads the overview's member list before release and groups final rows by cell afterward. Both must match Node. Moving two equal-height objects between cells changes this digest even if all the occupied rectangles and height statistics stay the same.
- `primaries` hashes every primary fragment in preorder, including its identity, owner, spatial host, role, origin and size. The worker sends primary owners and rectangles over the probe channel so the page can attach container IDs and hash them; only the digest is returned to Node. `primaryBounds` checks the final bounds in the snapshot and summary tree against Node, including the maximum height envelope of each primary's direct objects and descendants.
- `overviewRows` and `readyRows` count submitted instances in the same initial pose with no highlights. `readyVisible` and `readyDetail` report the visible instance count and detail level for the latter frame. `focusedRows` measures the intervening close-up with the peak selected.
- The probe decodes the ground and volume pages submitted in the first successful frame. It checks every ground scanline for gaps or overlaps and matches every visible rectangle, copy and height to the published cells (including the plan base under the peak on near cells, and peak-excluded runs on far cells). The delivery unit tests independently corrupt a peak, omit a cell and substitute an index.
- `input`, `overview` and `complete` report unique backing bytes, useful view lengths, transfer counts, detached buffers and backing bytes copied by structured clone. `overviewReceived` and `completeReceived` separate decoded data from indexes. The local path reports the edge columns it actually allocates and zero transfer bytes. Counts exclude JavaScript object overhead and GPU memory. The producer must build two overview indexes and one spatial index in total. The Worker receiver must build none.

The functional run intentionally holds work and instruments transfers. Use [the opening benchmark](opening-benchmark.md) for cold-start timing and memory measurements.

## Silent Worker shutdown

Run `make test-webgl WEBGL_OPTIONS=runtime-graph-timeout.spec.ts` to check a Worker that calls `self.close()` after receiving the job, either before sending the overview or immediately after sending it. Playwright advances the page clock to one millisecond before each 30-second deadline, then across it. The failed installation keeps the last published overview or stays empty. The host can retry with the same version and a fresh Worker.
