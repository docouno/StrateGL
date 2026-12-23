# Edge access on precomputed maps

The last known edge at a million-object hub took **one ID probe, one byte-cost lookup and one row read** on each map. Neither lookup walked the adjacency list, loaded a detail packet or called `locate`. The two complete scans matched independent traversals of the input graphs.

## Reproduce

```sh
make setup
make benchmark-edges
```

The [runner](../apps/workbench/benchmark/edges.mjs) writes a new `report.json`, input columns, packet stores and indexes under `.artifacts/29/edges/run.*/`. Check `status`, `source` and both entries in `cases`. Each entry has a host build and three independent trials. Plan includes pagination. Isometric repeats the direct reads and navigation. The memory trial replays plan with sampling enabled. The [smaller protocol checks](../apps/workbench/webgl/workbench-edge-index.spec.mjs) also exercise prefixes that fit exactly or miss either budget by one.

## Separated routes on the current grid

A repeat on clean tree `d53e90f287ec559baf6358d329c61e311f0221b5` used build SHA-256 `02f68e8c03e0d06ec8be262084e9e59fda4c1d465a22e2868e8fe8eb9653f145`, Node 26.13.0 and Chromium 156.0.8078.80 with SwiftShader on Linux, with eight CPU equivalents and 16 GiB. Both one-million-object cases passed. This checks [precomputed separated maps](precomputed-maps.md#trace-one-edge). It gives no estimate for a full map with a million objects and touching siblings.

The host and browser followed the same protocol as the earlier trial below. Each direct hit read one address, one price and one body. The missing ID read one address and zero bodies. Neither lookup nor highlight requested a detail packet. All [message totals](#message-costs) matched the earlier trial. Both plan scans matched the current builder's independent digests. The balanced digest stayed the same across trials. The star digest changed to `75c00953c016e468734ddf427c5c1a88c3ae14650c9828fe0763ff6d991a4ee9`. The digest includes the terminal addresses of both endpoints.

| Case | Parts / bytes | Build s | Unique rows / pages | Scan s | Logical response bytes / records | Response body bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Balanced | 4,681 / 287,402,412 | 20.66 | 199,652 / 3,120 | 7.89 | 12,567,472 / 620,796 | 24,860,075 |
| Star | 21,196 / 377,684,364 | 12.13 | 999,999 / 15,625 | 37.61 | 61,361,048 / 3,109,372 | 124,283,667 |

The scan totals exclude three repeated pages per case. Those repeats returned another 164 and 191 rows respectively. In both projections `reveal` focused the exact target with one cold packet per level and zero `locate` calls.

| Case and edge | Trace before → after reveal | Address path below root | Address bytes / records | Later visible packets in plan / isometric | Extra isometric bytes / records |
| --- | --- | --- | ---: | ---: | ---: |
| Balanced `e2999990` | portal → portal | 1, 2, 3, 4 | 971,380 / 21,739 | 0 / 3 | 153,724 / 4,282 |
| Star `e500000` | hidden → portal | 1, 2, 3939, 4963, 5134, 5198, 5199, 5203 | 1,508,804 / 31,673 | 0 / 6 | 86,592 / 3,588 |

Balanced reached `n0` at row 24 of part 4. Star reached `n500000` at row 63 of part 5203. The other end still used a temporary entrance. The [route tests](../packages/strategl/test/pyramid-route.test.ts) also cover exact endpoints. Both routers use the two physical branches, site counts and slot grids. An ungrouped parent exposes the bounds of all its children, including a separate block of direct objects. With technical groups, both routers rely on the outer shelf bounds and the two known paths. When half steps disappear and local lanes fail, the same data supports a search for turns. A 1×1 object always belongs to the grid, so it cannot hide in a one-unit square on a shelf. Reserved slots and any space that could hold an unseen sibling stay closed. A path can still be missed if proving it clear requires more information.

Across 2,400 maps at ordinary and large origins, the router took all 16,896 verified straight paths in both directions. Checking the branches at ordinary origins removed 2,224 detours. The router avoided all 3,384 invalid straight crossings. A sample of 267 maps gave identical results with exact endpoints in the pyramid. On 3,780 additional maps with nested shelves, all 21,252 verified crossings stayed straight. On a sample of 146 maps, exact endpoints in partially loaded pyramids gave the same points as the full layout.

In 3,888 layouts with two nested children per branch, all 42,309 legal straight crossings stayed straight. Across 2,880 larger layouts the full layout router took all 2,760 verified straight paths with ungrouped children. Of 908 verified with grouped children, 176 stayed straight, 366 took detours and 366 were blocked. On another 1,296 partially loaded maps, including 672 with groups, both routers agreed on all exact routes and refusals before and after 55,752 packet evictions and reloads.

In a separate test on 160 maps, the routers found paths for all 1,440 pairs with a verified crossing beyond an occupied or reserved slot. A further 2,880 comparisons across 320 maps gave identical points or refusals before and after eviction and reloading. On 272 maps, loading only the two endpoint paths left other packets unopened. Tracing read no extra packets and left the eviction order unchanged.

Builder high-water RSS reached 1,469.1 MiB on balanced and 1,184.4 MiB on star. The separate memory replays observed provider high-water RSS of 191.2 and 211.0 MiB, renderer high-water RSS of 205.2 and 352.2 MiB and sampled JS heap peaks of 14.1 and 17.9 MiB. The processes and samples overlap. Times are single functional observations over loopback HTTP.

## Earlier measurements

The following host, browser and memory tables describe the earlier run on clean tree `ca66dc913a1de683efc8f28495cf8272ee2f2104` on Linux with 6 CPU equivalents and 8 GiB of memory, the pinned Playwright 1.64.1 image, Node 26.13.0 and Chromium 156.0.8078.80 with SwiftShader. Timings are single observations over loopback HTTP. They include validation and instrumentation. Software rendering gives functional evidence only.

## Host preparation

The first process generates the original [ADR 03](adr/003-recursive-packing.md) balanced input with seed 9 and one million nodes. It reads the study files through a read-only mount. The tree and unmodified input columns match SHA-256 `c45ecaa14ad52fb6ec8e08d6adc88cc12173d87d36b26c2e666762604f9b66ca`. The other input uses the [star fixture](../apps/workbench/benchmark/pyramid-host-fixture.mjs) at the same size and seed.

The [builder](../apps/workbench/benchmark/edge-build.mjs) records real terminal addresses during layout, streams packets to disk and walks the original graph before building the edge indexes. The [provider](../apps/workbench/benchmark/edge-provider.mjs) runs in its own Node process. For these dense numeric IDs it keeps a direct table, adjacency offsets, source-order row positions and one byte of logical size per edge in typed arrays. The builder prices each row once. A direct hit reads one address, checks the price against both budgets and reads one 24-byte body (six Uint32 words) from disk. A page reads two range boundaries, then one position and one price per row. A candidate that exceeds either budget costs no body read. The [general example](../packages/strategl/examples/precomputed.mjs) prices variable-length IDs and ports.

| Input | Edges | Parts | Part bytes | Index bytes | Row bytes | Host build (s) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Balanced | 3,000,000 | 4,681 | 287,364,964 | 43,000,008 | 72,000,000 | 19.05 |
| Star | 999,999 | 21,196 | 377,547,820 | 16,999,995 | 23,999,976 | 12.47 |

Host elapsed time includes preparing the graph, writing the pyramid, verifying the reference and writing the indexes and row store. It excludes the separate study generator. The report breaks out construction, emission and I/O.

## Browser checks

Each fresh context opens one root on an 8 × 8 CSS px surface to avoid speculative reads from the automatic fit. Before the first lookup the browser presents an idle 1280 × 720 view at DPR 1 with Prisms and reduced motion. A pitch of 0.012 CSS px per unit opens the balanced root (extent 1,208) and keeps all eight children summarized (extent 312). The star starts collapsed. The instance limit is 32,000. The packet cache allows 32 MiB and 1,048,576 records. Each packet or edge message is limited to 2,097,152 bytes and 32,768 records.

The [client](../apps/workbench/benchmark/edge-client.mjs) looks up the last adjacent ID before any page, checks a miss and looks up `e500000`. The miss reads one empty slot (`e3000000` on balanced, `e0` on star), zero prices and zero bodies. The client then pages through `n0` in groups of up to 64. Each step hashes the previous hexadecimal SHA-256 digest (initially empty) followed by the UTF-8 JSON array of ordered rows. Each row includes ID, direction and both triples of entity ID, terminal and nullable port. No second list is sent or accumulated. The first, middle and last queries are repeated with the same inputs. Their replies must match exactly. They count toward traffic and stay out of the digest.

| Input | Last adjacent ID | Distinct rows | Pages | Retried rows | Scan (s) | Digest |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| Balanced | `e2999990` | 199,652 | 3,120 | 164 | 7.58 | `9b80fbd04537f6965f49ee9823100fed0e10d27ca2f51b291e5f53a9bd88ecf1` |
| Star | `e999999` | 999,999 | 15,625 | 191 | 34.65 | `049d0a5c4efe5415fab1be698797dbeda81114f82e83d31115a19362990c2a20` |

### Message costs

Each pair is **request / response** for one plan trial. Logical costs use the [message contract](precomputed-maps.md#pricing-a-message). Body sizes count UTF-8 JSON without HTTP headers. There is no content coding. Both ends check the declared and received sizes. The report includes all sums and per-message maxima, even for retries.

| Input and phase | Logical bytes | Logical records | Body bytes |
| --- | ---: | ---: | ---: |
| Balanced direct | 100 / 162 | 7 / 10 | 174 / 271 |
| Balanced miss | 100 / 100 | 7 / 7 | 174 / 144 |
| Balanced scan | 327,234 / 12,567,472 | 21,840 / 620,796 | 600,421 / 24,860,075 |
| Balanced largest scan message | 106 / 4,092 | 7 / 199 | 193 / 8,018 |
| Balanced retries | 298 / 9,686 | 21 / 513 | 573 / 20,029 |
| Star direct | 90 / 140 | 7 / 10 | 169 / 257 |
| Star miss | 80 / 80 | 7 / 7 | 164 / 134 |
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
| Builder peak RSS | 1,440.0 | 1,223.2 |
| Builder sampled peak heap / external / ArrayBuffer | 1,114.3 / 185.3 / 177.7 | 584.6 / 85.2 / 79.2 |
| Provider RSS, initial → peak | 123.2 → 182.7 | 98.2 → 210.7 |
| Provider sampled peak heap / external / ArrayBuffer | 31.3 / 52.0 / 44.2 | 55.2 / 28.0 / 20.2 |
| Renderer RSS, initial → observed peak | 90.9 → 201.8 | 91.3 → 369.9 |
| JS heap, initial → sampled peak | 1.5 → 14.3 | 1.5 → 30.1 |
| Sampled peak backing storage | 25.1 | 25.3 |
| Peak logical WebGL storage | 9.84 | 9.74 |

The renderer includes browser and HTTP allocations. In a separate diagnostic we compared the mounted scan with a bare Chromium fetch and JSON loop over the same 15,625 star pages. After forced collection, process RSS had grown by about 184 MiB in each run. Live JS heap grew by 0.53 MiB in the mounted scan and 0.03 MiB in the bare loop. These figures cannot isolate the engine's exact cost.

Samples can miss short peaks, categories overlap and process RSS excludes other browser processes. Logical WebGL storage returned to zero on disposal. It excludes driver overhead and framebuffer storage owned by the browser.
