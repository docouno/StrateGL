# Edge routing measurements

The [quality comparison](../packages/strategl/examples/route-quality.mjs) measures routes before chunk splitting. The [cost probe](../packages/strategl/examples/route-cost.mjs) times the public Node entry point. Both use the built package. The measurements exclude scene packing, drawing and data delivery.

```sh
make setup
make build package=strategl
make exec command='node docs/adr/packing/run.mjs quick'
make exec command='node packages/strategl/examples/route-quality.mjs'
make exec command='node packages/strategl/examples/route-cost.mjs'
```

The three Node commands print JSON Lines. We measured the routing changes on top of `4f998eb` with Node 24.22.1 on Linux x86-64 (kernel 7.0.0-42). The container ran with an eight-CPU quota and a 16 GiB memory limit.

## Route lengths and segments

These measurements predate [leaf-local slot assignment](graph-layout.md#weighted-placement-and-progressive-opening). Running the commands with the current package can change object positions, path lengths and segment counts.

Both controls use the [ADR 03 generator](adr/003-recursive-packing.md) on balanced trees with seed 9, shelf packing, conductance enabled and the original fan-out. Fragment IDs become `c<i>` in preorder, objects become `n<i>` with their original owner, footprint and height. Arc `e<i>` goes from `n<floor(i/3)>` to `n<target[i]>` with repeating weights 3, 2, 1. Both routers use the midpoint of the top side. The package uses default layout settings. Local edges share a leaf. Cross edges connect different leaves.

- **10,000 nodes, same graph.** The reference is the original shelf row from the quick run. Positions differ for 9,993 of 10,000 objects and positions or sizes differ for all 73 primary rectangles. Differences include the effect of placement.
- **1,024 nodes, same geometry.** This separate control sets all footprints to 1×1 before layout. It checks primary bounds and the occupied slots within each leaf. The two layouts assign 1,021 objects to different slots. In a copy of the experiment the probe gives each object its package slot within the same leaf, retaining the graph and hierarchy. The original `serialize` and `verify` run on the aligned copy.

Each count is the number of requests and successes **per router**. There were zero blocked requests. Length is Manhattan distance in world units along the route. Segments count nonzero spans after folding. Pairs below show total / mean per edge. Changes use the reference total as denominator.

| Nodes and scope | Count | ADR length | Package length | Change | ADR segments | Package segments | Change |
|---|---:|---:|---:|---:|---:|---:|---:|
| 10,000 local | 20,000 | 250,224 / 12.511 | 213,988 / 10.699 | -14.48% | 79,794 / 3.990 | 83,872 / 4.194 | +5.11% |
| 10,000 cross | 10,000 | 3,613,716 / 361.372 | 3,488,206 / 348.821 | -3.47% | 117,484 / 11.748 | 121,916 / 12.192 | +3.77% |
| 1,024 local | 2,048 | 20,778 / 10.146 | 18,598 / 9.081 | -10.49% | 8,538 / 4.169 | 8,538 / 4.169 | 0% |
| 1,024 cross | 1,024 | 115,796 / 113.082 | 117,528 / 114.773 | +1.50% | 8,900 / 8.691 | 8,900 / 8.691 | 0% |

On identical geometry the local routes save 2,180 units. For 545 edges between grid rows, the lane beside the leftmost endpoint is two units closer than the four-unit pitch used in the experiment. This saves two units on each horizontal leg. Crossing between leaves on different shelves costs two extra units for each of 866 edges. The package uses the root's left lane at `u = 0.5`. After folding, the reference turns at `u = 1.5` inside the root's two-unit inset. Neither change adds turns on this input.

Averages hide large detours. The probe reports the greatest ratio of routed length to direct Manhattan distance for each group.

- On the aligned graph, `e1478` from `n492` to `n654` travels 140 units via the left lane at `u = 0.5` for a direct distance of 17.
- On the 10k graph, `e6734` connects `n2244` to `n4123`. Its endpoints are 20 units apart. The route crosses between shelves via `u = 0.5`, travelling 539 units. Even within one leaf, `e3351` takes 17 units to cover a separation of four, via the left lane clear of multi-cell sites.

The probe checks both endpoints, then hashes the ordered points of every route as consecutive JSON arrays `[edgeId, [[u, v], ...]]` in arc order with no separators. Rebuilding the layout and router reproduced the same digest and totals. Input hashes use the same column order and binary encoding as the ADR runner (source SHA-256 `908f0e35d5c86fe33ee1aeb2d509827e3ea5e2da7f993d5b45744db0a3e52ca3`).

| Nodes | Input SHA-256 | Route SHA-256 |
|---|---|---|
| 10,000 | `c01c0848f14c748ef55a99e51a394c3de2c90572fb90828ba69b1db0b9f5454e` | `9083e2b1b024e5db03d184a9f4510df44975e574521efe5ffcb228e69b72774d` |
| 1,024 | `7af0afd78065b7c79795f408bb670bb3f9376505f2a81916a216bac607fa0c1e` | `5eb5ee3a33223b028bc05d3197ee5dfbcbbfb517dba5a8f3a66759674742ddfc` |

## Cost of one request

The tables report the first of two runs. Each row runs in a fresh Node process, sequentially. Every graph has a node in each of two leaves and opposite directed edges between them.

- **Depth** counts levels on each side below the common root. Each non-root branch has an empty side leaf. The unary case replaces those forks with wrappers of identical size. Links count the two physical chains up to the common ancestor. The zero column counts links with coincident portals.
- **Unrelated** keeps those leaves under a fixed common parent and adds a separate subtree with the stated number of nodes and ring edges. The probe checks identical route points after removing the common translation.
- **Siblings** adds empty leaves at the common ancestor. **Degree** adds parallel outgoing edges at the source. These vary independently.

Input creation, layout, router construction and first request are single elapsed times in ms. The warm loop alternates the two edge IDs, reading every returned point into a checksum. After 20 warm-up batches the probe measures 80 batches of the size shown. Warm median and nearest-rank p95 use **batch means in µs per request**. The read column times just the checksum loop over a precomputed pair, also as a median per result. Warm times include consumption.

| Series | Links / zero | Points | Batch | Input ms | Layout ms | Router ms | First ms | Warm median / p95 µs | Read µs |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| depth 1 | 2 / 0 | 8 | 512 | 0.16 | 3.42 | 1.93 | 0.59 | 1.21 / 1.85 | 0.034 |
| depth 8 | 16 / 0 | 38 | 64 | 0.25 | 9.13 | 3.41 | 1.02 | 5.44 / 9.36 | 0.086 |
| depth 64 | 128 / 0 | 262 | 8 | 0.31 | 14.03 | 4.55 | 2.57 | 37.33 / 62.36 | 0.562 |
| depth 512 | 1,024 / 0 | 2,054 | 8 | 1.35 | 22.49 | 17.64 | 4.21 | 300.25 / 510.80 | 3.598 |
| unary 20,000 | 40,000 / 39,998 | 8 | 4 | 15.19 | 106.73 | 170.45 | 2.00 | 155.59 / 176.51 | 0.203 |
| unrelated 0 | 2 / 0 | 10 | 512 | 0.16 | 3.64 | 2.04 | 0.68 | 1.51 / 1.77 | 0.035 |
| unrelated 1,000 | 2 / 0 | 10 | 512 | 4.36 | 18.00 | 12.03 | 0.84 | 1.50 / 2.31 | 0.035 |
| unrelated 10,000 | 2 / 0 | 10 | 512 | 9.17 | 40.39 | 49.50 | 0.71 | 1.42 / 1.85 | 0.035 |
| unrelated 100,000 | 2 / 0 | 10 | 512 | 52.03 | 242.83 | 410.70 | 0.94 | 1.56 / 3.49 | 0.035 |
| siblings 100,000 | 2 / 0 | 8 | 512 | 35.53 | 437.47 | 620.95 | 0.76 | 1.18 / 2.25 | 0.033 |
| degree 100,000 | 2 / 0 | 8 | 512 | 38.92 | 51.49 | 65.43 | 0.97 | 1.15 / 3.25 | 0.033 |

Increasing depth increases both the number of links traversed and the result size. At depth 512 the two warm medians were 300.25 and 284.94 µs. Unary wrappers still cost a visit even when the path stays at eight points (155.59 and 165.35 µs for 40,000 links). Adding 100,000 unrelated nodes and edges increases setup cost while preserving all ten points. Across two runs the median for the unrelated series ranged over 1.37–1.62 µs. The independent [index access test](../packages/strategl/test/route-index.test.ts) checks which records are read.

A cold sample includes JIT, allocation and scheduling effects. Across both runs of the unrelated series the first request took 0.66–1.02 ms. To repeat a single timing cell, run `make exec command='node packages/strategl/examples/route-cost.mjs unrelated 10000'`.

## Memory

A second process repeats each row with explicit garbage collection at the phase boundaries. It keeps the input, layout and router live once created and discards individual responses after consumption. Live V8 heap columns are MiB. The difference from layout to router estimates retained index cost and includes runtime noise. Peak RSS is the process high-water mark through warm requests **in the timing run**, in MiB.

| Series | Containers | Nodes | Edges | After layout | After router | After warm | Heap change | Peak RSS |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| depth 1 | 3 | 2 | 2 | 5.01 | 5.05 | 5.21 | +0.04 | 64.4 |
| depth 8 | 31 | 2 | 2 | 5.11 | 5.19 | 5.35 | +0.08 | 63.0 |
| depth 64 | 255 | 2 | 2 | 5.31 | 5.43 | 5.60 | +0.13 | 63.2 |
| depth 512 | 2,047 | 2 | 2 | 6.72 | 7.20 | 7.30 | +0.48 | 81.2 |
| unary 20,000 | 40,001 | 2 | 2 | 22.84 | 29.87 | 29.99 | +7.03 | 185.4 |
| unrelated 0 | 5 | 2 | 2 | 5.01 | 5.06 | 5.21 | +0.05 | 64.3 |
| unrelated 1,000 | 5 | 1,002 | 1,002 | 5.74 | 6.24 | 6.19 | +0.50 | 65.7 |
| unrelated 10,000 | 5 | 10,002 | 10,002 | 11.62 | 15.65 | 13.61 | +4.03 | 106.0 |
| unrelated 100,000 | 5 | 100,002 | 100,002 | 61.93 | 85.78 | 85.91 | +23.86 | 317.6 |
| siblings 100,000 | 100,003 | 2 | 2 | 84.32 | 100.88 | 101.03 | +16.56 | 389.5 |
| degree 100,000 | 3 | 2 | 100,002 | 33.40 | 43.05 | 43.19 | +9.65 | 168.0 |

Small heap differences are sensitive to collection of earlier allocations. At 100,000 unrelated nodes the two runs gave +23.86 and +23.86 MiB. At 100,000 parallel edges the changes were +9.65 and +9.65 MiB. Both the standalone router and a mounted engine capture validated endpoint IDs once during preparation so subsequent queries never re-read external getters. The standalone router also retains references to the original layout edges for its return value. This probe excludes the mounted engine's memory. Temporary validation storage, including the portal index and occupied-slot flags, is eligible for collection after preparation. The separate ADR experiment serialized 279,264 bytes for the original graph and 29,552 bytes for the aligned graph.

The JSON reports all phase samples for both runs. For example, the timing run with 100,000 unrelated nodes gave the following process readings. Array buffers are included in external memory. RSS includes heap and native allocations. These columns overlap and sampling can miss transient allocations.

| Phase | Heap used MiB | External bytes | Array buffer bytes | RSS MiB |
|---|---:|---:|---:|---:|
| base | 5.48 | 2,368,727 | 424,896 | 49.50 |
| input | 34.46 | 2,144,421 | 137,535 | 102.96 |
| layout | 85.41 | 9,295,219 | 6,239,721 | 180.21 |
| router | 131.54 | 8,346,607 | 6,339,721 | 305.73 |
| first | 131.64 | 8,346,607 | 6,339,721 | 305.73 |
| warm | 138.12 | 8,246,607 | 6,239,721 | 316.42 |
