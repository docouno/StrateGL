# Edge access on precomputed maps

The last known edge at a million-object hub took **one direct index probe and one row read** on each map. Neither lookup walked the adjacency list, loaded a detail packet or called `locate`. The two complete scans matched independent traversals of the input graphs.

## Reproduce

```sh
make setup
make benchmark-edges
```

The [runner](../apps/workbench/benchmark/edges.mjs) writes a new `report.json`, input columns, packet stores and indexes under `.artifacts/29/edges/run.*/`. Check `status`, `source` and both entries in `cases`. Each entry has a host build and three independent trials. Plan includes pagination. Isometric repeats the direct reads and navigation. The memory trial replays plan with sampling enabled. The [smaller protocol checks](../apps/workbench/webgl/workbench-edge-index.spec.mjs) also exercise prefixes that fit exactly or miss either budget by one.

This run used clean tree `8a0d167798601d02d737de09919e2a3b3b0fec77` on Linux with 6 CPU equivalents and 8 GiB of memory, the pinned Playwright 1.64.1 image, Node 26.13.0 and Chromium 156.0.8078.80 with SwiftShader. Timings are single observations over loopback HTTP. They include validation and instrumentation. Software rendering gives functional evidence only.

## Host preparation

The first process generates the original [ADR 03](adr/003-recursive-packing.md) balanced input with seed 9 and one million nodes. It reads the study files through a read-only mount. The tree and unmodified input columns match SHA-256 `c45ecaa14ad52fb6ec8e08d6adc88cc12173d87d36b26c2e666762604f9b66ca`. The other input uses the [star fixture](../apps/workbench/benchmark/pyramid-host-fixture.mjs) at the same size and seed.

The [builder](../apps/workbench/benchmark/edge-build.mjs) records real terminal addresses during layout, streams packets to disk and walks the original graph before building the edge indexes. The [provider](../apps/workbench/benchmark/edge-provider.mjs) runs in its own Node process. For these dense numeric IDs it keeps a direct table, adjacency offsets and source-order row positions in typed arrays. A row is six Uint32 words on disk. A direct hit reads one 24-byte body. A page reads two range boundaries and one position per row. The [general example](../packages/strategl/examples/precomputed.mjs) prices variable-length IDs and ports.

| Input | Edges | Parts | Part bytes | Index bytes | Row bytes | Host build (s) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Balanced | 3,000,000 | 4,681 | 287,364,964 | 40,000,008 | 72,000,000 | 13.42 |
| Star | 999,999 | 21,196 | 377,547,820 | 15,999,996 | 23,999,976 | 10.58 |

Host elapsed time includes preparing the graph, writing the pyramid, verifying the reference and writing the indexes and row store. It excludes the separate study generator. The report breaks out construction, emission and I/O.

## Browser checks

Each fresh context opens one root on an 8 × 8 CSS px surface to avoid speculative reads from the automatic fit. Before the first lookup the browser presents an idle 1280 × 720 view at DPR 1 with Prisms and reduced motion. A pitch of 0.012 CSS px per unit opens the balanced root (extent 1,208) and keeps all eight children summarized (extent 312). The star starts collapsed. The instance limit is 32,000. The packet cache allows 32 MiB and 1,048,576 records. Each packet or edge message is limited to 2,097,152 bytes and 32,768 records.

The [client](../apps/workbench/benchmark/edge-client.mjs) looks up the last adjacent ID before any page, checks a miss and looks up `e500000`. The miss reads one index slot and zero bodies. It then pages through `n0` in groups of up to 64. Each step hashes the previous hexadecimal SHA-256 digest (initially empty) followed by the UTF-8 JSON array of ordered rows. Each row includes ID, direction and both triples of entity ID, terminal and nullable port. No second list is sent or accumulated. The first, middle and last queries are repeated with the same inputs. Their replies must match exactly. They count toward traffic and stay out of the digest.

| Input | Last adjacent ID | Distinct rows | Pages | Retried rows | Scan (s) | Digest |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| Balanced | `e2999990` | 199,652 | 3,120 | 164 | 6.18 | `9b80fbd04537f6965f49ee9823100fed0e10d27ca2f51b291e5f53a9bd88ecf1` |
| Star | `e999999` | 999,999 | 15,625 | 191 | 31.76 | `049d0a5c4efe5415fab1be698797dbeda81114f82e83d31115a19362990c2a20` |

### Message costs

Each pair is **request / response** for one plan trial. Logical costs use the [message contract](precomputed-maps.md#pricing-a-message). Body sizes count UTF-8 JSON without HTTP headers. There is no content coding. Both ends check the declared and received sizes. The report includes all sums and per-message maxima, even for retries.

| Input and phase | Logical bytes | Logical records | Body bytes |
| --- | ---: | ---: | ---: |
| Balanced direct | 100 / 162 | 7 / 10 | 174 / 271 |
| Balanced scan | 327,234 / 12,567,472 | 21,840 / 620,796 | 600,421 / 24,860,075 |
| Balanced largest scan message | 106 / 4,092 | 7 / 199 | 193 / 8,018 |
| Balanced retries | 298 / 9,686 | 21 / 513 | 573 / 20,029 |
| Star direct | 90 / 140 | 7 / 10 | 169 / 257 |
| Star scan | 1,527,764 / 61,361,048 | 109,375 / 3,109,372 | 2,951,386 / 124,283,667 |
| Star largest scan message | 98 / 3,956 | 7 / 199 | 189 / 8,014 |
| Star retries | 276 / 10,712 | 21 / 594 | 562 / 23,063 |

### Following the target

The engine highlights the returned row before any detail read. It then follows the original target object with `map.reveal(edge.target)`. Both projections confirmed keyboard focus on the exact object row with no `locate` calls. Each cold level required one packet. The probe checks the ordered part IDs against the host path and verifies the camera stayed at overview pitch during the address reads.

| Input and edge | Frame before → after | Cold parts | Address bytes | Later visible parts in plan / isometric | Extra isometric bytes |
| --- | --- | ---: | ---: | ---: | ---: |
| Balanced `n999996 → n0` | portal → portal | 4 | 971,348 | 0 / 2 | 102,648 |
| Star `n0 → n500000` | hidden → portal | 8 | 1,509,460 | 0 / 2 | 28,848 |

The balanced trace begins between the entrances of `c4096` and `c1`. Its cold path is `c1 → c2 → c3 → c4`. After the move the source lies outside the view and the trace runs from the root entrance to `n0`. The star uses `e500000` for navigation because the final edge leads to nearby `n1`. The middle edge separates the two ends in both projections.

## Memory

MiB, rounded. Host peaks use the Linux process high-water RSS. The builder samples Node memory at stage boundaries and every 256 parts. The separate replay starts with an empty browser shell and the provider indexes loaded. It samples at phase boundaries and every 25 ms, skipping a tick if the previous sample is outstanding. A short timing mark identifies the renderer process before measurement. Tracing ends before the map opens. The replay reads Linux renderer RSS and CDP heap and backing storage, and tracks logical WebGL storage at allocation and deletion.

| Observation | Balanced | Star |
| --- | ---: | ---: |
| Builder peak RSS | 1,448.4 | 1,261.2 |
| Builder sampled peak heap / external / ArrayBuffer | 1,106.7 / 185.3 / 177.3 | 591.8 / 84.3 / 78.2 |
| Provider RSS, initial → peak | 120.0 → 188.8 | 98.2 → 212.3 |
| Provider sampled peak heap / external / ArrayBuffer | 40.5 / 49.5 / 41.6 | 58.2 / 27.1 / 19.3 |
| Renderer RSS, initial → observed peak | 91.7 → 205.1 | 92.1 → 380.9 |
| JS heap, initial → sampled peak | 1.5 → 13.0 | 1.5 → 31.2 |
| Sampled peak backing storage | 24.9 | 25.1 |
| Peak logical WebGL storage | 9.84 | 9.74 |

The renderer includes browser and HTTP allocations. In an additional diagnostic, a bare Chromium fetch and JSON loop over the same 15,625 star pages grew process RSS by about 185 MiB after forced collection. The mounted scan grew it by about 186 MiB, with about 0.52 MiB of additional live JS heap. This control is separate from the timed trials. The numbers cannot isolate the engine's exact cost. Samples can miss short peaks, categories overlap and process RSS excludes other browser processes. Logical WebGL storage returned to zero on disposal. It excludes driver overhead and framebuffer storage owned by the browser.
