# Opening inputs and route audit

The [browser benchmark](opening-benchmark.md) and this audit start with the same six in-memory graphs. A seventh input exercises mixed and unary containers.

```sh
make setup
make opening-inputs
make opening-routes
```

[The input generator](adr/packing/opening.mjs) writes UTF-8 JSON files under `.artifacts/25/inputs/`. Each contains exactly one [LayoutGraph](graph-layout.md). The adjacent manifest lists the file names, SHA-256 digests, graph sizes, seed and input generation times in milliseconds. Generation covers the fixture and its conversion to public rows. File I/O, JSON encoding and hashing are separate.

- The [ADR 03 fixture](adr/packing/fixture.mjs) uses seed 9. Flat, balanced and Zipf each run at 50,000 and 100,000 nodes. Deep runs at 100,000 with 200 direct blocks and 399 unary parents.
- Containers, nodes and directed edges use IDs `c`, `n` and `e` followed by their zero-based source index. A direct block contributes nodes to its owning container. The logical input omits the physical block. Each node has a ring edge, a short chord and a third arc, with weights 3, 2 and 1 in that order.
- Every vertex is a node. Its footprint preserves the fixture dimensions, including 3 × 1 and 3 × 2 sites. The fixture's `z` becomes `heightEnvelope`. Rendering uses the default Prisms stage. Input creation runs independently of the library, with no placement, summaries, indices or cached views.

## What the route audit checks

`make opening-routes` rebuilds the package and writes one JSON record per input to `.artifacts/25/routes.jsonl`. Each fresh Node process regenerates its graph, calls `layoutGraph` and runs the [ADR 03 shelf control](adr/003-recursive-packing.md). Check `sha256` against the manifest and `fixture` against the original study's column digest for the matching size and shape. `placements` hashes the ordered JSON placement rows. These three digests allow independent comparisons of the input, underlying fixture and result.

The [adapter](adr/packing/opening-routes.mjs) takes absolute leaf, primary and object coordinates from the public result. It converts them to relative coordinates for the [original route verifier](adr/packing/routes.mjs). Both methods reserve two-unit pitches for unit slots. The control fits sites into four-by-three pitches. The public layout reserves a one-unit gap after each site and above the next row. With three-unit-wide sites the resulting horizontal pitch is four, and the vertical pitch follows the tallest site in each row. Portal paths follow the actual upper and left lanes at each branch.

Routes exit at the upper edge midpoint. Local routes share horizontal lanes and turn on a free vertical lane. Cross-leaf routes follow child portals up to the lowest common ancestor. The verifier checks each local segment against a summed-area occupancy grid, including a filled reserve slot. It checks every child-to-parent segment against all sibling rectangles. It then folds collinear runs and backtracking along verified segments. The first invalid route fails the command. A missing category is `null`. These research routes stay outside the package.

`layoutMs` measures one synchronous public layout. `shelfMs` measures the study's placement, portals and boundary traffic using its compact tables. Both exclude the route audit. Use the [browser benchmark](opening-benchmark.md) for time to a selectable view.

## Route results

These measurements predate [leaf-local slot assignment](graph-layout.md#weighted-placement-and-progressive-opening). Running the commands with the current package can change object positions, path lengths and segment counts.

Each pair gives **ADR shelf / layoutGraph**. Local length adds a third value for the same public layout with all weights set to zero. This control retains the original arcs for measurement. Fill is occupied footprint area as a percentage of the entire root. Lengths are means in world units. Segments count all expanded routes before chunk splitting.

| Graph | Root area | Fill % | Local length | Cross-leaf length | Segments |
| --- | ---: | ---: | ---: | ---: | ---: |
| Flat 50k | 229918 / 229764 | 23.27 / 23.28 | 248.40 / 127.51 / 312.94 | — | 694410 / 663800 |
| Flat 100k | 456975 / 458664 | 23.41 / 23.33 | 348.81 / 176.49 / 440.46 | — | 1389018 / 1326372 |
| Balanced 50k | 393984 / 392704 | 14.06 / 14.10 | 12.05 / 10.82 / 18.68 | 832.53 / 904.26 | 1211588 / 1201788 |
| Balanced 100k | 654080 / 652800 | 16.38 / 16.42 | 12.98 / 11.16 / 23.29 | 1091.62 / 1184.72 | 2388090 / 2397264 |
| Zipf 50k | 237584 / 240128 | 22.54 / 22.30 | 30.40 / 25.55 / 301.22 | 1043.43 / 1055.39 | 765100 / 864522 |
| Zipf 100k | 537579 / 544476 | 19.92 / 19.66 | 28.01 / 22.58 / 245.85 | 1279.71 / 1301.59 | 1528382 / 1722456 |
| Deep 100k | 916965 / 898872 | 11.75 / 11.98 | 14.91 / 12.09 / 36.47 | 1151.41 / 1162.27 | 2353976 / 2437930 |

All three methods completed the audit with **zero invalid routes in 1,650,000 edges each**. Weighted walks follow strong local links before resolving the last slots within each cell. The fixture favors this choice because its strongest links form rings. Mean local lengths fell by 10.2–49.4% versus the shelf control. Different link distributions can change that result.

Two costs are visible even where the layouts have similar area.

- On balanced 100k, the different site rows change leaf dimensions and the shelf arrangement. A 584 × 1120 root becomes 1088 × 600. Longer trips through the left and upper lanes raise cross-leaf length by 8.5%. Changing the public layout's edge weights to zero shifts that mean by only 0.1%.
- On Zipf 100k, a cell-local snake breaks more shared rows. The local routes take 827,474 segments versus 633,400 for the shelf control. Both use 894,982 cross-leaf segments. Total segments rise 12.7% even as mean local length falls 19.4%.
