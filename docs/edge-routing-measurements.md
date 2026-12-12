# Edge routing measurements

The [quality comparison](../packages/strategl/examples/route-quality.mjs) measures routes before chunk splitting. The [cost probe](../packages/strategl/examples/route-cost.mjs) times the public Node entry point. Both use the built package. The measurements exclude scene packing, drawing and data delivery.

```sh
make setup
make build package=strategl
make exec command='node docs/adr/packing/run.mjs quick'
make exec command='node packages/strategl/examples/route-quality.mjs'
make exec command='node packages/strategl/examples/route-cost.mjs'
```

The three Node commands print JSON Lines. We measured the routing changes on top of `dc79884` with Node 24.22.1 on Linux x86-64 (kernel 7.0.0-42). The host shared an eight-CPU quota and a 16 GiB limit with other workloads.

## Route lengths and segments

Both controls use the [ADR 03 generator](adr/003-recursive-packing.md) on balanced trees with seed 9, shelf packing, conductance enabled and the original fan-out. Fragment IDs become `c<i>` in preorder, objects become `n<i>` with their original owner, footprint and height. Arc `e<i>` goes from `n<floor(i/3)>` to `n<target[i]>` with repeating weights 3, 2, 1. Both routers use the midpoint of the top side. The package uses default layout settings. Local edges share a leaf. Cross edges connect different leaves.

- **10,000 nodes, same graph.** The reference is the original shelf row from the quick run. Positions differ for 9,986 of 10,000 objects and positions or sizes differ for all 73 primary rectangles. Differences include the effect of placement.
- **1,024 nodes, same geometry.** This separate control sets all footprints to 1×1 before layout. It checks primary bounds and the occupied slots within each leaf. The two layouts assign 977 objects to different slots. In a copy of the experiment the probe gives each object its package slot within the same leaf, retaining the graph and hierarchy. The original `serialize` and `verify` run on the aligned copy.

Each count is the number of requests and successes **per router**. There were zero blocked requests. Length is Manhattan distance in world units along the route. Segments count nonzero spans after folding. Pairs below show total / mean per edge. Changes use the reference total as denominator.

| Nodes and scope | Count | ADR length | Package length | Change | ADR segments | Package segments | Change |
|---|---:|---:|---:|---:|---:|---:|---:|
| 10,000 local | 20,000 | 250,224 / 12.511 | 236,710 / 11.836 | -5.40% | 79,794 / 3.990 | 80,124 / 4.006 | +0.41% |
| 10,000 cross | 10,000 | 3,613,716 / 361.372 | 3,650,160 / 365.016 | +1.01% | 117,484 / 11.748 | 121,904 / 12.190 | +3.76% |
| 1,024 local | 2,048 | 23,552 / 11.500 | 21,612 / 10.553 | -8.24% | 8,244 / 4.025 | 8,244 / 4.025 | 0% |
| 1,024 cross | 1,024 | 115,930 / 113.213 | 117,662 / 114.904 | +1.49% | 8,900 / 8.691 | 8,900 / 8.691 | 0% |

On identical geometry the local routes save 1,940 units. For 485 edges between grid rows, the lane beside the leftmost endpoint is two units closer than the four-unit pitch used in the experiment. This saves two units on each horizontal leg. Crossing between leaves on different shelves costs two extra units for each of 866 edges. The package uses the root's left lane at `u = 0.5`. After folding, the reference turns at `u = 1.5` inside the root's two-unit inset. Neither change adds turns on this input.

Averages hide large detours. The probe reports the greatest ratio of routed length to direct Manhattan distance for each group.

- On the aligned graph, `e2294` from `n764` to `n515` spans seven units horizontally. It travels 92 units through the two top portals, including a trip to the far side of the target leaf at `u = 2.5`.
- On the 10k graph, `e18605` connects `n6201` to `n5555`. Its endpoints are 12 units apart. The route crosses between shelves via `u = 2.5`, travelling 88 units out and 88 back in a total of 249. Even within one leaf, `e10618` takes 16 units to cover a separation of three, via the left lane clear of multi-cell sites.

The probe checks both endpoints, then hashes the ordered points of every route as consecutive JSON arrays `[edgeId, [[u, v], ...]]` in arc order with no separators. Rebuilding the layout and router reproduced the same digest and totals. Input hashes use the same column order and binary encoding as the ADR runner (source SHA-256 `908f0e35d5c86fe33ee1aeb2d509827e3ea5e2da7f993d5b45744db0a3e52ca3`).

| Nodes | Input SHA-256 | Route SHA-256 |
|---|---|---|
| 10,000 | `c01c0848f14c748ef55a99e51a394c3de2c90572fb90828ba69b1db0b9f5454e` | `ad84461c25b3e7541e33c8042329bad38a81da86fee5f0d9ba4360f74a6cf626` |
| 1,024 | `7af0afd78065b7c79795f408bb670bb3f9376505f2a81916a216bac607fa0c1e` | `9fa88a3cda1c5f036300df3e374038751f1e23b3dd96fb2e4fba5459b865fabe` |

## Cost of one request

The tables report the first of two runs. Each row runs in a fresh Node process, sequentially. Every graph has a node in each of two leaves and opposite directed edges between them.

- **Depth** counts levels on each side below the common root. Each non-root branch has an empty side leaf. The unary case replaces those forks with wrappers of identical size. Links count the two physical chains up to the common ancestor. The zero column counts links with coincident portals.
- **Unrelated** keeps those leaves under a fixed common parent and adds a separate subtree with the stated number of nodes and ring edges. The probe checks identical route points after removing the common translation.
- **Siblings** adds empty leaves at the common ancestor. **Degree** adds parallel outgoing edges at the source. These vary independently.

Input creation, layout, router construction and first request are single elapsed times in ms. The warm loop alternates the two edge IDs, reading every returned point into a checksum. After 20 warm-up batches the probe measures 80 batches of the size shown. Warm median and nearest-rank p95 use **batch means in µs per request**. The read column times just the checksum loop over a precomputed pair, also as a median per result. Warm times include consumption.

| Series | Links / zero | Points | Batch | Input ms | Layout ms | Router ms | First ms | Warm median / p95 µs | Read µs |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| depth 1 | 2 / 0 | 8 | 512 | 0.17 | 1.96 | 2.07 | 0.74 | 1.30 / 1.89 | 0.032 |
| depth 8 | 16 / 0 | 38 | 64 | 0.20 | 3.49 | 3.95 | 1.02 | 5.90 / 10.38 | 0.089 |
| depth 64 | 128 / 0 | 262 | 8 | 0.62 | 10.33 | 3.86 | 3.50 | 44.85 / 87.05 | 0.762 |
| depth 512 | 1,024 / 0 | 2,054 | 8 | 1.71 | 16.68 | 15.00 | 4.90 | 292.96 / 406.89 | 3.682 |
| unary 20,000 | 40,000 / 39,998 | 8 | 4 | 13.13 | 101.11 | 130.83 | 2.99 | 224.57 / 277.47 | 0.251 |
| unrelated 0 | 2 / 0 | 10 | 512 | 0.16 | 2.06 | 1.32 | 0.70 | 1.59 / 2.00 | 0.056 |
| unrelated 1,000 | 2 / 0 | 10 | 512 | 1.68 | 15.26 | 6.06 | 0.66 | 1.53 / 1.92 | 0.035 |
| unrelated 10,000 | 2 / 0 | 10 | 512 | 12.07 | 76.11 | 36.27 | 0.82 | 1.53 / 2.23 | 0.059 |
| unrelated 100,000 | 2 / 0 | 10 | 512 | 51.37 | 487.69 | 376.41 | 1.01 | 1.98 / 5.56 | 0.087 |
| siblings 100,000 | 2 / 0 | 8 | 512 | 36.81 | 487.63 | 1108.57 | 36.92 | 1.15 / 1.90 | 0.060 |
| degree 100,000 | 2 / 0 | 8 | 512 | 47.60 | 66.09 | 139.48 | 1.12 | 1.15 / 2.43 | 0.032 |

Increasing depth increases both the number of links traversed and the result size. Unary wrappers still cost a visit even when the path stays at eight points. Adding 100,000 unrelated nodes and edges increases setup cost while preserving all ten points. Across two runs the median for the unrelated series ranged from 1.53 to 1.98 µs. At depth 512 the second run measured 287.94 µs median and 553.67 µs p95. The independent [index access test](../packages/strategl/test/route-index.test.ts) checks which records are read.

A cold sample includes JIT, allocation and scheduling effects. Across both runs of the unrelated series the first request took 0.66–2.36 ms. At depth 512 the first request took 4.90 ms in the first run and 9.57 ms in the repeat. With 100,000 siblings the first request varied from 36.92 ms to 0.80 ms while the warm medians were 1.15 and 1.10 µs. To repeat a single timing cell, run `make exec command='node packages/strategl/examples/route-cost.mjs unrelated 10000'`.

## Memory

A second process repeats each row with explicit garbage collection at the phase boundaries. It keeps the input, layout and router live once created and discards individual responses after consumption. Live V8 heap columns are MiB. The difference from layout to router estimates retained index cost and includes runtime noise. Peak RSS is the process high-water mark through warm requests **in the timing run**, in MiB.

| Series | Containers | Nodes | Edges | After layout | After router | After warm | Heap change | Peak RSS |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| depth 1 | 3 | 2 | 2 | 4.68 | 4.71 | 4.86 | +0.03 | 61.6 |
| depth 8 | 31 | 2 | 2 | 4.70 | 4.82 | 4.96 | +0.12 | 62.0 |
| depth 64 | 255 | 2 | 2 | 4.83 | 4.96 | 5.11 | +0.14 | 63.1 |
| depth 512 | 2,047 | 2 | 2 | 5.45 | 5.98 | 6.15 | +0.53 | 79.1 |
| unary 20,000 | 40,001 | 2 | 2 | 15.54 | 23.31 | 23.42 | +7.77 | 159.0 |
| unrelated 0 | 5 | 2 | 2 | 4.68 | 4.71 | 4.86 | +0.03 | 61.6 |
| unrelated 1,000 | 5 | 1,002 | 1,002 | 5.69 | 5.56 | 5.70 | -0.13 | 69.6 |
| unrelated 10,000 | 5 | 10,002 | 10,002 | 10.20 | 12.00 | 12.13 | +1.80 | 110.8 |
| unrelated 100,000 | 5 | 100,002 | 100,002 | 59.59 | 75.08 | 75.23 | +15.48 | 385.9 |
| siblings 100,000 | 100,003 | 2 | 2 | 43.37 | 62.24 | 62.38 | +18.88 | 349.7 |
| degree 100,000 | 3 | 2 | 100,002 | 33.15 | 36.71 | 36.84 | +3.56 | 176.5 |

Small heap differences are sensitive to collection of earlier allocations. The second run gave +15.49 MiB at 100,000 unrelated nodes and +3.56 MiB for 100,000 parallel edges. The standalone router retains JavaScript records and maps and borrows immutable layout edges. A mounted engine captures validated endpoints so subsequent frames cannot call application getters for routing. This probe excludes the mounted engine's memory. The routing index has no numeric buffers for links or results. For 100,000 unrelated nodes the process reported 1,037,499, 137,499, 137,499 bytes in array buffers after collection at layout, router and warm phases respectively. The repeat gave 137,499 bytes at all three phases. The separate ADR experiment serialized 279,264 bytes for the original graph and 29,552 bytes for the aligned graph.

The JSON reports all phase samples for both runs. For example, the timing run with 100,000 unrelated nodes gave the following process readings. Array buffers are included in external memory. RSS includes heap and native allocations. These columns overlap and sampling can miss transient allocations.

| Phase | Heap used MiB | External bytes | Array buffer bytes | RSS MiB |
|---|---:|---:|---:|---:|
| base | 5.14 | 2,173,629 | 229,798 | 48.69 |
| input | 34.12 | 2,144,421 | 137,535 | 102.58 |
| layout | 167.89 | 3,444,385 | 1,437,499 | 313.47 |
| router | 118.02 | 3,444,385 | 137,499 | 346.09 |
| first | 118.05 | 3,444,385 | 137,499 | 346.09 |
| warm | 118.44 | 2,144,385 | 137,499 | 348.59 |
