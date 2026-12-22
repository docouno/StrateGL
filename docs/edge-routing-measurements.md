# Edge routing measurements

The [quality comparison](../packages/strategl/examples/route-quality.mjs) measures routes before chunk splitting. The [cost probe](../packages/strategl/examples/route-cost.mjs) times the public Node entry point. Both use the built package. The two probes exclude scene packing, drawing and data delivery. Additional measurements below cover installation and packing separately.

```sh
make setup
make build package=strategl
make exec command='node docs/adr/packing/run.mjs quick'
make exec command='node packages/strategl/examples/route-quality.mjs'
make exec command='node packages/strategl/examples/route-cost.mjs'
```

The three Node commands print JSON Lines.

## Routes with leaf-local placement

The current control used clean tree `9ff15949e4582a9f983eb40b531c2412cb8c23e5`, Node 24.22.1 and Linux x86-64 with eight CPU equivalents and 16 GiB. The previous router ran on tree `ce8dd997c292b305bde692d5939319ec7fab124b` with the **same placements** for each input and mode. The ADR column uses the original study router. Only its 1,024-object control is aligned to the package placements. The 10k ADR input differs in all 73 primary rectangles and 9,996 object positions.

The quality probe found zero blocked requests across the two balanced inputs. Each pair below gives **total Manhattan length / total segments** after folding, before chunk splitting. Each generator uses seed 9 and three edges per node.

| Objects and scope | Edges | ADR | Previous | Current |
| --- | ---: | ---: | ---: | ---: |
| 10,000 local | 20,000 | 250,224 / 79,794 | 215,164 / 83,358 | 190,920 / 83,440 |
| 10,000 cross | 10,000 | 3,613,716 / 117,484 | 3,491,812 / 121,916 | 2,297,672 / 80,574 |
| 1,024 local | 2,048 | 20,252 / 8,444 | 18,268 / 8,444 | 16,624 / 8,444 |
| 1,024 cross | 1,024 | 116,220 / 8,900 | 117,952 / 8,900 | 76,218 / 5,818 |

On the 10k separated map, total distance between leaves fell by 34.2% from the previous router and segment count fell by 33.9%. The worst cross-leaf ratio of routed to direct distance fell from 25.55 to 3.50. The new worst case `e23282` still travels 189 units for a separation of 54. Within a leaf, some shorter routes add turns. The 20,000 local requests saved 24,244 units but added 82 segments.

The [diagonal control](../packages/strategl/test/route-transit.test.ts) illustrates a frequent detour. The upper and lower boxes have no common column, yet the next shelf is close enough to rule out another row between them. The router can descend directly to the free lane above the lower shelf. Three balanced examples (`e3293`, `e11039` and `e19025`) now travel 26, 82 and 54 units for endpoint separations of 25, 81 and 53. Both ports face up, which accounts for one extra unit.

### Distribution across maps

Run the [distribution probe](../packages/strategl/examples/route-distribution.mjs) with the shape, mode, size and profile. Use a fresh process for each timing or memory run.

```sh
make exec command='node packages/strategl/examples/route-distribution.mjs balanced docked 10000 quality'
make exec command='node packages/strategl/examples/route-distribution.mjs balanced docked 10000 time'
make exec command='node --expose-gc packages/strategl/examples/route-distribution.mjs balanced docked 10000 memory'
```

The 10k controls use the same generator and preserve mixed direct ownership. Each branched input has 20,000 local edges and 10,000 cross-leaf edges. All 30,000 edges in the flat input are local. The local rows use separated placement. All three modes agree on local length and turns, but shifts across chunk boundaries can change the number of sections. For example, the maximum for deep local routes drops to 12 in either touching mode. Compare previous and current within a row, since changing the mode can also move the endpoints.

Current values show p50/p95/p99/maximum using nearest ranks. The last column counts routes at least four times as long as their endpoint separation. Sections count nonempty spans after cutting at 16-unit chunk boundaries.

| Shape and scope | Previous length p95 | Length | Turns | Sections | ≥4× previous → current |
| --- | ---: | ---: | ---: | ---: | ---: |
| balanced local | 35 | 5/31/41/51 | 4/4/4/6 | 5/7/8/10 | 0 → 0 |
| balanced separated | 578 | 216/432/478/516 | 6/10/12/12 | 21/36/39/45 | 987 → 0 |
| balanced continuous | 714 | 198/352/422/462 | 6/8/8/8 | 19/29/33/37 | 1,808 → 0 |
| balanced docked | 714 | 233/415/457/516 | 10/14/16/18 | 24/37/40/47 | 1,808 → 6 |
| deep local | 55 | 5/51/87/114 | 4/4/4/6 | 5/8/10/13 | 0 → 0 |
| deep separated | 727 | 219/407/461/530 | 6/8/10/14 | 21/34/38/42 | 884 → 0 |
| deep continuous | 735 | 203/367/411/502 | 8/8/10/10 | 21/32/35/43 | 1,033 → 0 |
| deep docked | 735 | 252/473/526/558 | 10/16/16/20 | 27/42/46/52 | 1,033 → 7 |
| zipf local | 23 | 5/21/282/383 | 4/4/4/6 | 5/7/23/29 | 51 → 18 |
| zipf separated | 694 | 199/337/385/431 | 6/6/6/6 | 19/27/31/35 | 2,293 → 0 |
| zipf continuous | 464 | 192/327/381/430 | 6/6/6/8 | 18/27/30/34 | 290 → 0 |
| zipf docked | 464 | 199/336/390/436 | 8/8/8/10 | 21/29/32/37 | 290 → 0 |
| flat local | 263 | 9/243/315/394 | 4/4/4/6 | 5/20/25/30 | 81 → 20 |

For continuous cross-leaf routes, the median and p95 ratios of length to endpoint separation were 1.09 and 1.76 on balanced, 1.01 and 1.39 on deep. Long detours remain. Local edge `e14246` on flat takes 217 units for a separation of 12 and `e18313` on zipf takes 232 for 37. The separated router cannot assume an unseen part of the shelf is empty. On deep docked, `e26165` crosses leaves in 187 units and 12 turns for a separation of 32.

A separate control places one unit object at the center of each 3×3 room in a 9×9 square with a two-unit outer margin and no reserve. Each unordered pair has one zero-weight edge between the default ports. The reference uses the center of every empty unit cell, tracks the arrival axis and costs one per step and per turn. Both ends include a half-unit normal. In docked mode only the middle step across each shared side is open. All 3,240 continuous routes matched its cost. On docked shelves 2,956 matched, with a total score of 126,726 against 126,154 and a maximum ratio of 1.08. The search can miss a shorter alternative.

A 3×3 grid of these rooms has four interior junctions. For perpendicular container ports, four orientations and seven offsets from the corner per port (1, 2, 4, 8, 10, 12 and 15 sixteenths of a unit) gave 784 pairs. Every continuous path turned once. Docked placement blocked all 784 because the ports missed the doors.

In the [three-room crossings](../packages/strategl/test/route-transit.test.ts), equal or opposite normals reached the same lane between large footprints. With half-unit approaches, the route took 11 units and two turns along either axis. Extending one or both approaches gave 13 or 16 units with two turns. Both touching modes kept those costs after shifting the crossing axis by 2⁵². Perpendicular normals took one turn and covered 9.5 units from the object or 8.5 from its room. In 48 tests with upward-facing or side ports, turning on zero, one or both approaches gave 13, 14.5 and 16 units with two, three and four turns respectively. Both ID orders matched the reference at ordinary and large origins.

### Cost of the path search

The [cost probe](../packages/strategl/examples/route-cost.mjs) repeats a **single pair** and reports elapsed time per call within a batch. Each row runs in its own process. Live index estimates subtract heap after layout from heap after router construction in a second process with explicit collections. RSS is the timing process high-water mark.

| Series | Points before → after | Previous median µs | Current median / p95 µs | Live index MiB | Peak RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| depth 1 | 8 → 4 | 1.41 | 61.70 / 80.67 | 0.05 | 95.7 |
| depth 8 | 38 → 6 | 6.78 | 96.03 / 139.47 | 0.11 | 81.3 |
| depth 64 | 262 → 6 | 46.13 | 153.59 / 396.07 | 0.18 | 73.2 |
| depth 512 | 2054 → 6 | 305.67 | 243.03 / 444.77 | 0.79 | 88.7 |
| unary 20,000 | 8 → 4 | 155.72 | 393.18 / 529.30 | 10.08 | 210.3 |
| unrelated 0 | 10 → 6 | 1.69 | 51.79 / 68.88 | 0.05 | 93.8 |
| unrelated 1,000 | 10 → 6 | 1.70 | 53.74 / 71.78 | 0.41 | 94.2 |
| unrelated 10,000 | 10 → 6 | 1.55 | 51.84 / 69.16 | 3.95 | 109.0 |
| unrelated 100,000 | 10 → 6 | 1.71 | 53.11 / 66.26 | 23.86 | 319.0 |
| siblings 100,000 | 8 → 4 | 1.39 | 56.36 / 78.36 | 34.10 | 390.5 |
| degree 100,000 | 8 → 4 | 1.31 | 59.15 / 65.94 | 9.65 | 170.8 |

Building and searching the local lane graph increases the fixed cost of short cross-leaf requests. The unrelated series keeps the same six points as unrelated nodes grow from zero to 100,000. A separate [access test](../packages/strategl/test/route-index.test.ts) checks which records the query reads. At depth 512, shared clearances near a common corner collapse many successive transitions. Other deeply nested arrangements can still require work at each level.

In the [long-wall test](../packages/strategl/test/contact-routing.test.ts), the first of 2,048 small rooms connects to a port at the far end of a wide room. The largest visited set held two tiles for adjacent rooms and three with one intervening wide room. With the wide endpoint last and then first in ID order, median times for adjacent rooms were 66 and 121 µs in continuous mode, 92 and 55 µs in docked mode. With one intervening room they were 284 and 259 µs, 115 and 98 µs respectively (21 calls per order after four warmups, alternating directions in the second test). A separate route to an exposed port at the other end of the row visited none of the 2,048 intervening rooms in either order or mode.

Across all walks, tile insertions (`Set.add`) count the same tile again in different sets. With 0, 1, 2, 3, 4, 7, 8 or 15 intervening wide rooms, counts stayed constant as the row grew from 32 to 256 to 2,048 small rooms in both ID orders. One intervening room took 6 insertions in continuous mode and 9 in docked mode. With 15 the totals were 34 and 68.

For a port on the far side of the next room, leaving the upper room intact or splitting off one or two pieces gave the same 39 units and three turns in continuous mode, with 13, 16 and 19 insertions. Docked routes took 41, 103 and 101 units with five turns and 16, 24 and 27 insertions respectively. Neither ID order visited an unrelated room in 240 cases with up to 12 splits and 15 rooms before the obstruction. For two blocked approaches between container ports, searching from both ends took 14–17 insertions and skipped all 2,048 unrelated rooms.

For [diagonally offset rooms](../packages/strategl/test/contact-routing.test.ts), the walks visited at most one unrelated room in rows of 32, 256 and 2,048. On the small docked map with 32 neighbors, both ID orders gave 140.5 units and 12 turns. With the source ID last, an earlier walk visited all 32 and found 142.5 units and eight turns. It scored two points better when counting both length and turns.

Around a blocked crossing, a competing walk can finish one more step after the first connection. Compared with stopping immediately, peak insertions rose from 40 to 41 in 1,536 tests with 4 or 32 neighbors and from 29 to 31 in 1,536 tests with 32 or 256 neighbors. In the second series, the walks visited at most two unrelated neighbors, up from one.

With an outer connection, each walk gets 16 attempts in total for an interior shortcut, matching two intervals per side at each end. Across 83,760 pairs at shifted origins, budgets of 8, 16 and unlimited attempts each routed 34,988 in the original ID order. Reversing the ID order exposed no missed paths. Halving the budget added two units to 12 of the 96 wide-room routes. Removing the limit saved two units in continuous mode with 16, 32, 63 or 127 intervening rooms. Turn counts stayed the same. At 127 rooms, insertions rose from 34 in either mode to 258 in continuous and 516 in docked.

All 96 [three-room crossings](../packages/strategl/test/route-transit.test.ts) succeeded, including 64 at shifted origins. When half steps disappeared in a one-unit margin, [searching free intervals](graph-layout.md#route-one-edge) found paths of 20.5 units and five turns or 27 units and six turns. With a two-unit margin the docked search could settle on an outer path of 33 units and four turns despite the cheaper six-turn crossing. On 2,112 shifted pairs in small contact maps, all 1,203 returned paths passed geometry checks. A separate grid search found no path for any of the 909 blocked pairs. Across 81,000 requests on 750 maps, choosing a room or its coincident wrapper as the port owner gave identical routes and refusals. All 20,988 returned routes passed geometry checks.

In a continuous map with 2,048 small neighbors, shifting the origin from zero to `u = 2⁵² − 6,152` raised median query times from 0.13–0.21 to 0.41–0.69 ms across two trials and both ID orders (five calls after two warmups). The shifted paths took 6,156 units with five or seven turns. Neither order read any neighbor's contact data. Another 36 units of shift raised the maximum to 1,946 reads of tile and side references across 19 neighbors. Tile insertions alone stayed at six.

In a second layout, the extra step shortened a 6,153-unit route to 2,058 with the same five turns. At `v = 2⁵² − 8,195` the router kept the shorter path. Neither ID order read a tile reference from the 2,048 unrelated rooms. The earlier search, restricted along just the shifted axis, read all 2,048. A further 252 verified crossings, including shifts on both axes, required no such reads.

When half steps disappear and the local lanes fail, the router now searches reachable free intervals before comparing shortcuts. Once it verifies a path, the [sweep](../packages/strategl/test/route-transit.test.ts) for a cheaper shared lane gets 18 checks per explored region or free cell, accounting for three record types at entry and exit on each of three legs. Without a verified path this limit does not apply. Of 687 crossings, 640 matched the cost of a verified two-turn path and 47 cost less. Doubling or removing this limit gave the same results. At 12 checks, 416 routes cost more than the reference. At six, 632 cost more. All settings connected every pair.

In a line of four continuous rooms with no usable outer turn, the search found a path through free intervals first. With five staggered rows in each middle room, the subsequent sweep used 58 checks to find a route of 51 units and two turns. At 512 rows it used 2,086 checks for 5,121 units and two turns. Counts exclude the initial search and the final check of the selected path.

The following samples time **individual calls**. The first call uses `e2`. For M edges, take k = min(M, 12,000) calls at indices floor(i × M / k), warming up with the last 2,000 first. Values are medians across three fresh processes per cell, except the last column, which shows the slowest warm call across all three. Scheduling and collection pauses affect the tails. For 10,000 balanced objects in docked mode the three cold calls took 9.6, 7.8 and 12.5 ms. The longest warm call was 49.81 ms on the 10k balanced separated map (edge `e8195`). The other two processes peaked at 1.43 and 45.84 ms on different edges.

| Shape / mode | Previous p95 µs | Current p50 / p95 / p99 µs | First ms | Slowest warm ms |
| --- | ---: | ---: | ---: | ---: |
| balanced 1,024 separated | 4.4 | 2.8/157.1/244.7 | 5.13 | 6.62 |
| balanced 1,024 continuous | 7.5 | 3.4/228.2/378.6 | 9.53 | 40.14 |
| balanced 1,024 docked | 5.4 | 3.0/234.1/369.9 | 8.01 | 42.54 |
| balanced 10,000 separated | 6.6 | 3.9/276.9/406.9 | 5.94 | 49.81 |
| balanced 10,000 continuous | 8.9 | 3.5/187.2/282.8 | 7.84 | 45.72 |
| balanced 10,000 docked | 8.9 | 3.9/242.1/345.6 | 9.61 | 44.41 |
| balanced 100,000 separated | 8.2 | 5.5/318.1/454.7 | 5.47 | 43.98 |
| balanced 100,000 continuous | 9.1 | 5.2/223.4/318.8 | 1.46 | 43.71 |
| balanced 100,000 docked | 9.8 | 5.4/243.1/350.0 | 5.43 | 40.00 |
| deep 10,000 separated | 7.7 | 3.7/219.2/325.2 | 4.66 | 42.77 |
| deep 10,000 continuous | 10.3 | 4.5/477.8/632.9 | 6.64 | 44.36 |
| deep 10,000 docked | 10.3 | 4.6/384.4/575.6 | 5.39 | 41.33 |
| zipf 10,000 separated | 5.9 | 4.0/180.3/264.0 | 5.25 | 40.87 |
| zipf 10,000 continuous | 5.8 | 4.1/172.9/230.3 | 5.36 | 44.78 |
| zipf 10,000 docked | 5.4 | 4.0/152.7/225.8 | 5.64 | 42.68 |
| flat 10,000 separated | 8.3 | 2.4/8.7/80.0 | 1.15 | 36.01 |

On the 10k balanced separated map, warm p95 rose from 6.6 to 276.9 µs. The three current processes gave 270.5, 276.9 and 286.3 µs. Cross-leaf requests can build a lane graph and compare complete paths. The index retains no per-edge routes. The engine reuses the active path on camera changes and need not repeat the search on each frame.

The following balanced inputs include phase timing in milliseconds. Post-collection samples come from a separate process holding the input graph, layout and router. The index column in MiB estimates retained heap growth at construction. Array buffers are included in external memory. Timing-run RSS includes packing and opening the snapshot for edits.

| Objects / mode | Input / layout / index / pack ms | Index heap MiB | External / buffers after queries MiB | Peak RSS MiB |
| --- | ---: | ---: | ---: | ---: |
| 1,024 separated | 6.4/23.2/13.2/15.1 | 0.69 | 2.0/0.2 | 84.4 |
| 1,024 continuous | 6.1/20.3/13.0/14.9 | 0.76 | 2.0/0.2 | 84.7 |
| 1,024 docked | 8.1/21.4/13.5/13.6 | 0.55 | 2.0/0.2 | 84.7 |
| 10,000 separated | 29.7/85.1/91.6/95.0 | 3.60 | 2.0/0.2 | 154.6 |
| 10,000 continuous | 57.8/119.4/118.1/91.3 | 4.63 | 2.0/0.2 | 158.0 |
| 10,000 docked | 34.9/80.0/97.1/63.3 | 4.63 | 2.0/0.2 | 157.7 |
| 100,000 separated | 262.0/611.7/755.8/655.9 | 46.77 | 2.0/0.2 | 591.7 |
| 100,000 continuous | 242.1/721.7/783.6/585.8 | 48.55 | 2.0/0.2 | 590.9 |
| 100,000 docked | 260.9/619.2/743.4/611.2 | 48.59 | 2.0/0.2 | 574.6 |

The following observations time the synchronous `setScene` call on the 10k balanced graph in Chromium 156 with SwiftShader. Each of three browser runs uses five installations per mode and routing setting, at 960×600 CSS px, DPR 1.5, Plan, reduced motion and a 4,096-instance cap. A fresh snapshot is packed before each measurement. Each installation reaches idle before the next. The table shows medians of 15 observations in milliseconds. These software measurements include CPU validation and page preparation and cannot establish a hardware frame rate.

| Mode | Previous off / on | Current off / on |
| --- | ---: | ---: |
| separated | 353.4/394.8 | 256.4/262.0 |
| continuous | 308.8/322.2 | 239.9/225.1 |
| docked | 342.7/346.9 | 234.2/237.0 |

### Highlighting in Chromium

The table reports synchronous `setEdgeHighlight` times from one run per build with the same viewport and graph, direct rendering and routing enabled. Sixteen individual requests started at `e2` and advanced by 1,725 edges, waiting for idle between calls. All reached `shown`. The batch trial started at `e2` and advanced by 12 edges for 22 consecutive groups of 100 calls. It dropped the first two groups and divided each elapsed time by 100. Batch p95 describes group averages. Only the last request in the burst needed a frame. Both runs returned to idle.

| Mode | Individual median ms, previous → current | Current individual max ms | Batch median / p95 µs, previous → current |
| --- | ---: | ---: | ---: |
| separated | 0.20 → 0.80 | 4.6 | 24.5/77 → 339.5/767 |
| continuous | 0.20 → 0.70 | 31.4 | 33/380 → 165.5/537 |
| docked | 0.10 → 0.50 | 1.3 | 69/523 → 287.5/785 |

Across the main run and two repeats in the same order, individual-call medians ranged from 0.40 to 0.95 ms. The slowest calls took 6.1 ms in separated, 31.4 ms in continuous and 1.4 ms in docked. Continuous peaked at 5.0 and 3.9 ms in the repeats. Running docked first gave a peak of 6.7 ms.

[Frame preparation](../packages/strategl/src/runtime/engine.ts) is measured separately. The `cpuFramePrepMs` timer stops before `renderer.draw`. In separated → continuous → docked order, 0, 18 and 47 of 48 frames per mode exceeded 100 ms across the three runs. The maximum was 697.9 ms in continuous mode. The previous build also had long frames in this order (0, 9 and 16 of 16). Reversing the order on the current build gave 0 of 16 in docked, 6 in continuous and 15 in separated. These delays varied with run order. The measurements do not identify their cause.

## Historical study

The sections below preserve the earlier study and its original placement and routing behavior. They report the results of that version only.

We measured the earlier routing changes on top of `4f998eb` with Node 24.22.1 on Linux x86-64 (kernel 7.0.0-42). The container ran with an eight-CPU quota and a 16 GiB memory limit.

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
