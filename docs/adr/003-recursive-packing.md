# ADR 03 — Recursive packing and portal routing

**Recommended for M1 · December 2026 · Research prototype**

Use **height-sorted shelves with several candidate widths** for separated child fragments. Within each leaf, use a weighted conductance sweep for initial placement and keep empty slots for edits. Store a path from each child portal to its parent portal. Expand individual routes on demand up to the lowest common ancestor (LCA).

The decision favors predictable routing and space usage on mixed trees. At 1M nodes, shelves used the same root area as binary slicing on the balanced tree, 26% less on the skewed tree and 45% less on the deep tree. On the deep tree they shortened the average cross-leaf route by 31%. Slicing still won some cases, including a different balanced 100k tree. Neither approach guarantees minimum area or shortest paths.

## Consequences for M1

1. **Placement.** Normalize direct leaves of a mixed container into a synthetic leaf block with stable identity. Keep unary ancestors in the hierarchy with identical bounds. Reserve space only inside leaves. Lay out multi-cell plazas before filling single-cell rows. Preserve the existing isotropic world axes and binary64 coordinates.
2. **Edits.** Consume free slots locally. A full conductance pass on a single insertion moved 49,993 of 50,000 existing nodes in the largest skewed leaf despite unchanged dimensions. Treat rebalancing as explicit work. Reserve exhaustion, reparenting, annexes and pinned layouts need separate tests.
3. **Routing.** Use one top portal and shared horizontal and vertical lanes per fragment as the initial baseline. Each shelf link uses at most six points, so climbing to the LCA and emitting a route takes O(depth) time and scratch space with indexed endpoints. Stored links cost O(fragments). Share lanes and permit edge crossings. Revisit the portal count for measured congestion, extreme detours or side-specific ports. Obstacle-free routing here means avoiding unrelated fragment interiors and individual footprints.
4. **Delivery.** Build the pyramid in the background. At 100k the skewed Worker build alone took 189 ms, leaving little of a 250 ms progressive display budget for the rest of the application. For 1M, precompute off the interactive path and load summaries, followed by visible children and selected edges. Keep graph lookup, stable IDs and edge payloads separate from the pyramid. Measure the combined cost with indexing, transfer and rendering before setting a device cutoff.
5. **Compatibility.** Keep the prototype outside the public API. The existing [scene snapshot](../spatial-snapshots.md) consumes placed geometry and splits explicit routes across chunks. Feeding every edge to that path would change both memory and startup cost. The next integration needs visible geometry, cancellation and an end-to-end startup measurement. Visual fidelity of summary grids and transitions remains open.

## Reproduce

From the repository root, use Node 24 or the pinned environment after `make setup`. Each command prints JSON Lines. The matrix runs sequentially in fresh Node processes. Use `quick` for 10k plus the flat case.

```sh
node docs/adr/packing/run.mjs matrix
node docs/adr/packing/run.mjs control
node docs/adr/packing/run.mjs holdout

# Pinned equivalent of the first command
make exec command='node docs/adr/packing/run.mjs matrix'
```

For the dedicated Worker measurements, use the repository's Playwright image after `make setup`. The [probe](packing/worker.mjs) starts a loopback-only server in the container. Each cell launches a fresh browser, measures its Worker through the DevTools protocol and prints the final buffer hash. Compare `samples.hash.output` to `output` for the same Node matrix row.

```sh
docker run --rm --init --network none --shm-size=256m \
  --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD:/workspace:ro" -w /workspace \
  "$(sed -n 's/^PLAYWRIGHT_IMAGE := //p' Makefile)" node docs/adr/packing/worker.mjs
```

Reference run on Linux x86-64, AMD EPYC Rome, six CPU equivalents and 8 GiB workspace limit. Node 24.22.1, Chromium 156.0.8078.80. Repository base `550c5af`. The [runner](packing/run.mjs) prints a SHA-256 of the Node sources (`908f0e35d5c86fe33ee1aeb2d509827e3ea5e2da7f993d5b45744db0a3e52ca3`), paired input hashes and packed buffer hashes. Runtime and memory vary by run. Deterministic columns and buffer hashes are the reproducibility checks on this platform.

## Experimental design

The [generator](packing/fixture.mjs) uses seed 9 and contiguous numeric node IDs per leaf. Each node has three outgoing arcs. Two stay local on a shuffled ring with short chords. The third leaves the leaf, choosing a hub with probability 0.2 and otherwise sampling outside the leaf. The flat case keeps all three local. This is a synthetic locality model with a fixed one-third cross-leaf ratio. A common direct-leaf block counts as one leaf. Every 50th position of each shuffled ring reserves a 3×2 or 3×1 footprint, alternating from 3×2. All others are 1×1.

- **Balanced** splits into up to eight similar children per level until leaves have at most 256 nodes.
- **Zipf** repeats groups with up to eight ranked siblings of size 50,000 divided by rank, plus small 20-node siblings. The final group is truncated. The 10k case has a 9,700-node leaf and fifteen tiny neighbors.
- **Deep** uses branches of depth 6–8 with unary runs, two mixed levels holding 80 and 160 direct nodes, and a 760-node terminal leaf.
- **Flat** places 50,000 nodes in the root. Both methods run the same leaf code, providing a negative control for composite differences.

The [partitioner](packing/partition.mjs) constructs a local undirected adjacency table with weights 3, 2 and 1 in arc order. It sweeps breadth-first prefixes of each induced graph, minimizing cut weight divided by the smaller side's weighted volume. Each side must have at least a third of the vertices. Recursion stops at eight. This adapts the [conductance sweep](https://www.cs.cmu.edu/afs/cs/user/glmiller/public/Scientific-Computing/F-11/RelatedWork/local_partitioning_full.pdf) with a cheap ordering. The breadth-first order is heuristic. Rows snake through the resulting order. The plaza uses four-unit pitches and the single-cell rows use two. The latter have at least 10% spare capacity, rounded up. Root gap and padding are 4 and 2, then 2 and 1 below the root, both zero for unary parents.

Both [packers](packing/layout.mjs) score a rectangle by `area + 0.08 × longerSide²`. Shelves try widths 0.625, 0.75, 1, 1.25 and 1.5 times the square root of padded area, bounded below by the largest width. The score and width set were tuned on the main shapes. Binary slicing orders by area, splits near half the area and chooses the cheaper horizontal or vertical join at each merge. Its portal path can grow with the number of cuts at each ancestor. Unlike [treemap tiling](https://d3js.org/d3-hierarchy/treemap), both keep child dimensions fixed. A uniform grid would charge every tiny child for the largest sibling. Reserving lanes lets this experiment avoid a general [obstacle router](https://www.adaptagrams.org/documentation/libavoid.html).

## Node results

All times in ms. Layout includes partitioning, placement, portal construction and boundary traffic. Write includes aggregation and serialization. Total sums the two cold times, excluding fixture generation, instrumentation between stages, hashes and the separate audit. Warm shows the median and maximum of nine more builds after two warm-ups on the same input. Each warm output matched the cold hash. RSS is process high-water memory through serialization in MiB. Heap is the largest observed V8 usage in MiB at input, layout, serialization and pre-GC samples from `--trace-gc-nvp`. The runner reports the stage maximum, pre-GC maximum and sample count separately. It accepts both `start_object_size` and `total_size_before` and rejects unknown trace lines. Sampling can miss short peaks and excludes external buffers. Each larger case has one cold measurement per method. The two flat runs use identical algorithms and outputs yet differ by 51 ms. Use these timings as budget probes and avoid ranking methods by small differences.

Fill divides occupied footprint area by root area, including all lanes, padding and reserves in the denominator. Local and cross are mean routed lengths per edge in world units. Audit includes route expansion, collision and summary checks and the insertion experiment. It is separate from build latency.

| Input | Method | Layout | Write | Total | Warm med / max | RSS | Heap | Fill % | Local | Cross | Audit |
|---|---|---|---|---|---|---|---|---|---|---|---|
| balanced 10k | shelf | 15.5 | 5.6 | 21.1 | 7.4 / 8.2 | 64.9 | 7.6 | 16.38 | 12.5 | 361.4 | 37.8 |
| balanced 10k | slice | 18 | 6.2 | 24.2 | 7.1 / 10.5 | 64.3 | 7.6 | 13.38 | 12.5 | 411.2 | 42.6 |
| balanced 100k | shelf | 76.5 | 23.5 | 100.0 | – | 74.7 | 8.1 | 16.38 | 13.0 | 1091.6 | 243.5 |
| balanced 100k | slice | 70.9 | 26.7 | 97.6 | – | 73.8 | 8.1 | 16.38 | 13.0 | 1145.6 | 236 |
| balanced 1M | shelf | 625.4 | 77.6 | 703.0 | – | 142.9 | 12.4 | 17.62 | 13.5 | 3469.1 | 2755.6 |
| balanced 1M | slice | 657.8 | 83.9 | 741.7 | – | 142.3 | 13.4 | 17.62 | 13.5 | 3451.6 | 2663.8 |
| zipf 10k | shelf | 23.9 | 3.8 | 27.7 | 11.7 / 12.6 | 63.6 | 7.5 | 20.75 | 21.6 | 506.5 | 46.7 |
| zipf 10k | slice | 23.9 | 4.6 | 28.5 | 12.0 / 13.8 | 63.6 | 7.5 | 18.59 | 21.6 | 471.5 | 47.1 |
| zipf 100k | shelf | 163.7 | 11.1 | 174.8 | – | 71.6 | 7.7 | 19.92 | 28.0 | 1279.7 | 225.9 |
| zipf 100k | slice | 174.7 | 14.5 | 189.2 | – | 72.8 | 7.7 | 20.17 | 28.0 | 1280.5 | 256.2 |
| zipf 1M | shelf | 1449.3 | 77.4 | 1526.7 | – | 157.8 | 7.7 | 16.10 | 26.5 | 3377.6 | 1782.6 |
| zipf 1M | slice | 1432.1 | 73.9 | 1506.0 | – | 151.7 | 7.7 | 11.91 | 26.5 | 3504.1 | 1884.3 |
| deep 10k | shelf | 20.5 | 6.7 | 27.2 | 10.8 / 16.7 | 64.8 | 7.6 | 12.33 | 15.0 | 386.9 | 52 |
| deep 10k | slice | 20.3 | 5.5 | 25.8 | 9.1 / 11.7 | 65.1 | 7.6 | 12.33 | 15.0 | 417.7 | 61.9 |
| deep 100k | shelf | 88 | 16.5 | 104.5 | – | 74.4 | 8.3 | 11.75 | 14.9 | 1151.4 | 277.4 |
| deep 100k | slice | 94 | 18.3 | 112.3 | – | 74.2 | 8.3 | 6.85 | 14.9 | 1549.9 | 291.5 |
| deep 1M | shelf | 782.2 | 98.1 | 880.3 | – | 153.3 | 18.2 | 12.23 | 15.0 | 3731.3 | 2509.2 |
| deep 1M | slice | 1262.4 | 193.8 | 1456.2 | – | 153.3 | 18.2 | 6.76 | 15.0 | 5445.4 | 4642.5 |
| flat 50k | shelf | 215.9 | 12.2 | 228.1 | – | 69.1 | 7.7 | 23.27 | 248.4 | – | 457.9 |
| flat 50k | slice | 270.9 | 7.8 | 278.7 | – | 69.0 | 7.7 | 23.27 | 248.4 | – | 407.6 |

Both candidates fit the 80–100 ms 10k layout allowance on this machine. The 150 ms warm engine target still needs a complete engine run. The [route audit](packing/routes.mjs) exercised **20,280,000 edges** in this matrix with zero invalid routes. It checks every local leg against a summed-area occupancy grid and every serialized child-to-parent leg against all immediate siblings, including the source rectangle. Each route concatenates these legs through its LCA and folds collinear runs within their union. It also checks orthogonality, bounds, mass, promoted coordinates, maximum height and boundary weights. The exhaustive sibling check is quadratic in fan-out for shelves and belongs only to the audit.

## Pyramid cost

The [writer](packing/pyramid.mjs) creates one buffer with a 16-byte header. Node columns use 23 bytes per node for two parent-relative Float64 coordinates, a Uint32 owner and three bytes of dimensions and height. Fragment rows use 48 bytes for relative bounds, parent, direct range and block flag. Each summary uses 40 bytes plus eight per grid cell for count and maximum height. It includes one promoted node with exact center, maximum height and weighted boundary traffic. The longer grid dimension is eight. Rebinning child cell centers preserves mass and peak height but approximates spatial distribution. Portal links use eight bytes per fragment and 16 per point, including repeated junctions. Totals include the header.

| Input | Method | Fragments | Nodes | Fragments (B) | Summaries | Portals | Total bytes | Segments | Output SHA-256 prefix |
|---|---|---|---|---|---|---|---|---|---|
| balanced 100k | shelf | 585 | 2300000 | 28080 | 306280 | 60744 | 2695120 | 2388090 | b99572cdad46 |
| balanced 100k | slice | 585 | 2300000 | 28080 | 306280 | 65416 | 2699792 | 2626448 | cb15d5a10c5c |
| balanced 1M | shelf | 4681 | 23000000 | 224688 | 2184488 | 486728 | 25895920 | 27334792 | 8084def05423 |
| balanced 1M | slice | 4681 | 23000000 | 224688 | 2184488 | 524168 | 25933360 | 30393896 | 8101ca7d43bb |
| zipf 100k | shelf | 21 | 2300000 | 1008 | 9992 | 2008 | 2313024 | 1528382 | 9790ed99d9b2 |
| zipf 100k | slice | 21 | 2300000 | 1008 | 10120 | 3256 | 2314400 | 1530310 | 5410236e1ac4 |
| zipf 1M | shelf | 186 | 23000000 | 8928 | 93200 | 19248 | 23121392 | 18123810 | a67ae657214b |
| zipf 1M | slice | 186 | 23000000 | 8928 | 93776 | 30880 | 23133600 | 19890196 | c76ab52312ee |
| deep 100k | shelf | 900 | 2300000 | 43200 | 419872 | 61584 | 2824672 | 2353976 | cfe21279ed0e |
| deep 100k | slice | 900 | 2300000 | 43200 | 420000 | 62480 | 2825696 | 2600378 | 7779300cd276 |
| deep 1M | shelf | 9000 | 23000000 | 432000 | 4200000 | 615984 | 28248000 | 23651836 | bfd083b80ed6 |
| deep 1M | slice | 9000 | 23000000 | 432000 | 4199744 | 648688 | 28280448 | 28120002 | d8f2bb915501 |

Segments counts all expanded routes before chunk splitting. Storing only Float64 points for every shelf route would take **338–485 MB** at 1M, calculated as 16 bytes times segments plus one point per edge. The pyramid omits those routes, the input graph, string dictionaries, R-tree and GPU resources. The benchmark stores targets separately in 12 bytes per node with implicit sources and weights. The buffer schema is specific to these fixtures.

**Large-leaf limit.** The stress cases deliberately retain one summary per fragment, even for an entire 50k leaf. M1 must also group large leaves spatially within their existing local grid for bounded level-of-detail expansion. For example, with `maxDirectChildren = 200`, flat 50k needs at least 250 groups. In Zipf 1M the 57 leaves above that limit contain 997,600 nodes and need at least 5,006 groups between them. The 186 measured fragments exclude these extra groups. Before setting production budgets, measure the grouped pyramid’s size, Worker memory use and time to first expansion.

## Chromium Worker at 100k

Each output matched the Node buffer byte for byte by SHA-256. Build covers layout and serialization. V8 used and backing storage are separate maxima of Worker `Runtime.getHeapUsage` samples after input, layout and serialization. Ready and built give the Linux RSS high-water mark of the single renderer process before input and after serialization. The renderer includes the host page. Do not add these columns or interpret their difference as exact Worker-only RSS.

| 100k | Method | Build ms | V8 used B | Backing B | Ready KiB | Built KiB | Buffer B |
|---|---|---|---|---|---|---|---|
| balanced | shelf | 96.3 | 1226696 | 6220383 | 94828 | 117072 | 2695120 |
| balanced | slice | 106.3 | 1155076 | 6224275 | 93744 | 115868 | 2699792 |
| zipf | shelf | 189.4 | 1374896 | 6228923 | 93768 | 115796 | 2313024 |
| zipf | slice | 191.7 | 1240764 | 6230299 | 93948 | 115184 | 2314400 |
| deep | shelf | 104.9 | 1533940 | 6377055 | 93844 | 117276 | 2824672 |
| deep | slice | 119.8 | 1519232 | 6378079 | 94164 | 117844 | 2825696 |

The observed renderer high-water increase was about 21–23 MiB. All six builds completed. This supports a 100k desktop Worker prototype under these conditions. It leaves mobile memory limits, simultaneous live snapshots and user payload sizes untested.

## Stability and counterexamples

All unary parent-to-child area ratios were exactly 1.00. For each shape, the probe appends one 1×1 node with three local links to the first largest leaf. It compares old coordinates inside that leaf after using a verified free slot and after rebuilding the leaf. The two composite methods share the leaf results. The occupancy audit also fills one reserved slot in every leaf while checking the original routes. No insertion here exhausted capacity.

| Input | Unary | Blocks | Leaf size | Moved in reserve | Moved on rebuild | Resized | Input SHA-256 prefix |
|---|---|---|---|---|---|---|---|
| balanced 10k | 0 | 0 | 157 | 0 | 151 | No | c01c0848f14c |
| balanced 100k | 0 | 0 | 196 | 0 | 189 | No | 88e06a567940 |
| balanced 1M | 0 | 0 | 245 | 0 | 238 | No | c45ecaa14ad5 |
| zipf 10k | 1 | 0 | 9700 | 0 | 9698 | No | 065fe8ac42c1 |
| zipf 100k | 1 | 0 | 50000 | 0 | 49993 | No | 0d2c93b1265b |
| zipf 1M | 0 | 0 | 50000 | 0 | 49993 | No | 8599f0efdc56 |
| deep 10k | 39 | 20 | 760 | 0 | 757 | No | 7e22efdac786 |
| deep 100k | 399 | 200 | 760 | 0 | 757 | No | 5bf9b60ea65d |
| deep 1M | 3999 | 2000 | 760 | 0 | 757 | No | d7daa3fde5d4 |
| flat 50k | 0 | 0 | 50000 | 0 | 44238 | No | 418c2b903aac |

The `control` run skips conductance and preserves input order. At 10k, mean local distance fell from 21.3 to 12.5 on balanced, 133.1 to 21.6 on Zipf and 36.5 to 15.0 on deep with conductance. On flat 50k it fell from 313.1 to 248.4, at a cold build cost of 228.1 ms against 67.5 ms in this run. Conductance helps local proximity most when the graph contains useful neighborhoods. The current composite ordering ignores cross-leaf affinity.

The `holdout` run uses seed 73, fan-out up to seven, four Zipf ranks and 500-node deep branches with 80, 320 and 100 nodes. It repeats all checks. Changing fan-out to seven exposed a weakness at balanced 100k where slicing improved both density and distance. The repeated gap at 1M on deep and skewed inputs and the constant-size shelf links favor shelves as a default. Reopen this choice if real fan-out and edge distributions reproduce the exception or if routing needs independent lanes per link.

| Holdout | Shelf % | Slice % | Shelf cross | Slice cross |
|---|---|---|---|---|
| balanced 10k | 13.19 | 10.51 | 360.5 | 370.7 |
| balanced 100k | 9.26 | 13.67 | 1273.2 | 1139.2 |
| balanced 1M | 8.63 | 5.41 | 4389.1 | 5035.3 |
| zipf 10k | 20.75 | 18.59 | 506.1 | 471.8 |
| zipf 100k | 19.92 | 20.17 | 1281.7 | 1282.5 |
| zipf 1M | 18.22 | 12.47 | 3272.5 | 3479.5 |
| deep 10k | 10.93 | 11.48 | 414.3 | 400.7 |
| deep 100k | 10.99 | 6.38 | 1211.5 | 1623.0 |
| deep 1M | 11.22 | 6.29 | 3867.7 | 5526.9 |
| flat 50k | 23.27 | 23.27 | – | – |
