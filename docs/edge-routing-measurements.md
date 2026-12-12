# Edge routing measurements

The [quality comparison](../packages/strategl/examples/route-quality.mjs) measures routes before chunk splitting. The [cost probe](../packages/strategl/examples/route-cost.mjs) times the public Node entry point. Both use the built package. The measurements exclude scene packing, drawing and data delivery.

```sh
make setup
make build package=strategl
make exec command='node docs/adr/packing/run.mjs quick'
make exec command='node packages/strategl/examples/route-quality.mjs'
make exec command='node packages/strategl/examples/route-cost.mjs'
```

The three Node commands print JSON Lines. We measured the router built on `dc79884` with Node 24.22.1 on Linux x86-64 (kernel 7.0.0-42) under an eight-CPU quota and a 16 GiB limit.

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

Each row runs in a fresh Node process, sequentially. Every graph has a node in each of two leaves and opposite directed edges between them.

- **Depth** counts levels on each side below the common root. Each non-root branch has an empty side leaf. The unary case replaces those forks with wrappers of identical size. Links count the two physical chains up to the common ancestor. The zero column counts links with coincident portals.
- **Unrelated** keeps those leaves under a fixed common parent and adds a separate subtree with the stated number of nodes and ring edges. The probe checks identical route points after removing the common translation.
- **Siblings** adds empty leaves at the common ancestor. **Degree** adds parallel outgoing edges at the source. These vary independently.

Input creation, layout, router construction and first request are single elapsed times in ms. The warm loop alternates the two edge IDs, reading every returned point into a checksum. After 20 warm-up batches the probe measures 80 batches of the size shown. Warm median and nearest-rank p95 use **batch means in µs per request**. The read column times just the checksum loop over a precomputed pair, also as a median per result. Warm times include consumption.

| Series | Links / zero | Points | Batch | Input ms | Layout ms | Router ms | First ms | Warm median / p95 µs | Read µs |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| depth 1 | 2 / 0 | 8 | 512 | 0.19 | 1.94 | 1.32 | 0.60 | 1.27 / 1.70 | 0.032 |
| depth 8 | 16 / 0 | 38 | 64 | 0.18 | 5.14 | 3.20 | 1.10 | 6.08 / 10.83 | 0.086 |
| depth 64 | 128 / 0 | 262 | 8 | 0.39 | 7.25 | 3.69 | 1.64 | 37.75 / 73.10 | 0.492 |
| depth 512 | 1,024 / 0 | 2,054 | 8 | 1.61 | 47.35 | 52.65 | 16.49 | 344.13 / 1094.77 | 3.505 |
| unary 20,000 | 40,000 / 39,998 | 8 | 4 | 17.26 | 130.07 | 217.37 | 2.03 | 134.08 / 181.01 | 0.210 |
| unrelated 0 | 2 / 0 | 10 | 512 | 0.21 | 2.03 | 1.41 | 0.67 | 1.54 / 2.25 | 0.036 |
| unrelated 1,000 | 2 / 0 | 10 | 512 | 1.96 | 17.12 | 8.87 | 0.77 | 1.79 / 2.42 | 0.054 |
| unrelated 10,000 | 2 / 0 | 10 | 512 | 9.05 | 66.15 | 32.94 | 0.85 | 1.41 / 1.82 | 0.035 |
| unrelated 100,000 | 2 / 0 | 10 | 512 | 62.55 | 494.90 | 296.92 | 0.89 | 1.72 / 4.71 | 0.035 |
| siblings 100,000 | 2 / 0 | 8 | 512 | 29.99 | 355.76 | 751.24 | 0.79 | 1.13 / 1.66 | 0.032 |
| degree 100,000 | 2 / 0 | 8 | 512 | 39.88 | 72.84 | 133.19 | 0.88 | 1.56 / 4.42 | 0.053 |

Increasing depth increases both the number of links traversed and the result size. Unary wrappers still cost a visit even when the path stays at eight points. Adding 100,000 unrelated nodes and edges increases setup cost while preserving all ten points. Across two runs the median for the unrelated series ranged from 1.53 to 2.35 µs. At depth 512 the second run measured 311.78 µs median and 491.43 µs p95. The independent [index access test](../packages/strategl/test/route-index.test.ts) checks which records are read.

A cold sample includes JIT, allocation and scheduling effects. Across both runs of the unrelated series the first request took 0.71–1.21 ms. At depth 512 the first request took 30.07 ms and 5.19 ms respectively. To repeat a single timing cell, run `make exec command='node packages/strategl/examples/route-cost.mjs unrelated 10000'`.

## Memory

A second process repeats each row with explicit garbage collection at the phase boundaries. It keeps the input, layout and router live once created and discards individual responses after consumption. Live V8 heap columns are MiB. The difference from layout to router estimates retained index cost and includes runtime noise. Peak RSS is the process high-water mark through warm requests **in the timing run**, in MiB.

| Series | Containers | Nodes | Edges | After layout | After router | After warm | Heap change | Peak RSS |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| depth 1 | 3 | 2 | 2 | 4.68 | 4.71 | 4.85 | +0.03 | 62.5 |
| depth 8 | 31 | 2 | 2 | 4.72 | 4.76 | 4.96 | +0.05 | 63.0 |
| depth 64 | 255 | 2 | 2 | 4.83 | 4.97 | 5.11 | +0.15 | 62.6 |
| depth 512 | 2,047 | 2 | 2 | 5.46 | 5.98 | 6.14 | +0.52 | 80.0 |
| unary 20,000 | 40,001 | 2 | 2 | 15.36 | 23.31 | 23.42 | +7.95 | 181.6 |
| unrelated 0 | 5 | 2 | 2 | 4.68 | 4.71 | 4.86 | +0.03 | 61.9 |
| unrelated 1,000 | 5 | 1,002 | 1,002 | 5.69 | 5.69 | 5.82 | -0.00 | 70.3 |
| unrelated 10,000 | 5 | 10,002 | 10,002 | 10.20 | 13.30 | 13.42 | +3.10 | 110.8 |
| unrelated 100,000 | 5 | 100,002 | 100,002 | 59.59 | 88.05 | 88.20 | +28.46 | 383.3 |
| siblings 100,000 | 100,003 | 2 | 2 | 43.37 | 62.25 | 62.38 | +18.88 | 350.0 |
| degree 100,000 | 3 | 2 | 100,002 | 33.15 | 49.68 | 49.80 | +16.53 | 173.4 |

Small heap differences can even be negative as the collector frees earlier allocations. The second run gave +15.49 MiB at 100,000 unrelated nodes and +3.56 MiB for 100,000 parallel edges. The standalone router retains JavaScript records and maps and borrows immutable layout edges. A mounted engine captures validated endpoints so subsequent frames cannot call application getters. This probe excludes the mounted engine's memory. The routing index has no numeric buffers for links or results. For 100,000 unrelated nodes, process array buffers stayed at 137,499 bytes after collection across layout, router and query samples in the first run. In the repeat, 800,000 bytes were released between layout and router samples. The separate ADR experiment serialized 279,264 bytes for the original graph and 29,552 bytes for the aligned graph.

The JSON reports all phase samples for both runs. For example, the timing run with 100,000 unrelated nodes gave the following process readings. Array buffers are included in external memory. RSS includes heap and native allocations. These columns overlap and sampling can miss transient allocations.

| Phase | Heap used MiB | External bytes | Array buffer bytes | RSS MiB |
|---|---:|---:|---:|---:|
| base | 5.14 | 2,173,590 | 229,759 | 48.68 |
| input | 34.15 | 2,144,421 | 137,535 | 102.68 |
| layout | 159.78 | 3,444,385 | 1,437,499 | 312.75 |
| router | 193.88 | 3,444,385 | 1,437,499 | 371.00 |
| first | 193.91 | 3,444,385 | 1,437,499 | 371.00 |
| warm | 150.34 | 3,444,385 | 137,499 | 345.23 |
