# Selectable spatial summaries

Use `lod.maxInstances` to let neighboring regions of a grid scene show different levels of detail under a per-view rendering limit. Try the [two-region Workbench scene](workbench.md#selectable-spatial-summaries) or mount your own layout.

```ts
import { mount } from 'strategl';
import { layoutGraph, packScene } from 'strategl/layout';

const { scene } = layoutGraph({
  containers: [
    { id: 'root', parentId: null },
    { id: 'A', parentId: 'root' },
    { id: 'B', parentId: 'root' },
  ],
  nodes: Array.from({ length: 8 }, (_, i) => ({
    id: 'n' + i,
    containerId: i < 4 ? 'A' : 'B',
    heightEnvelope: i % 4 === 0 ? 3 : 2,
    attributes: { metric: i === 1 ? 1 : 0 },
  })),
  landmarks: [],
  edges: [],
});
const snapshot = packScene(scene);
const engine = mount(document.querySelector<HTMLElement>('#graph')!, {
  scene: snapshot,
  lod: { maxInstances: 32_000 },
  viewMode: 'plan',
});
const root = snapshot.fragments[0]!;
engine.flyTo({ centerU: root.spanU / 2, centerV: root.spanV / 2, zoom: 2 }, 0);
// Promote n0 in A without moving it or changing B.
engine.patchAttribute('n0', 'metric', 1);
```

## Scene contract

Pass a positive safe integer on each installation, for example `engine.setScene(snapshot, { lod: { maxInstances: 32_000 } })`. The engine copies the limit. Updating the limit or container accents on the same snapshot keeps the last successful expansion order, selection and focus intent. A different snapshot or switching between adaptive and direct rendering resets expansion history and pending focus restoration. Omitting `lod` selects [direct rendering](engine.md#retained-data-and-diagnostics).

Use the integer grid produced by [layoutGraph](graph-layout.md) with a single root. Direct objects start at ground level. Their footprints and child primaries must fit their parent with disjoint interiors. Logical parents and spatial hosts must agree. Empty regions, unary chains and edges without routes are valid. Invalid limits, unsupported layouts, explicit corridors and routed edges throw before replacing the current scene.

## Progressive opening

When [mounting a graph](engine.md), supply `lod.maxInstances` with the graph. The first delivery covers the entire root with its final ground, support runs, cell statistics, promoted object and picking index. A zoom or pan during layout keeps that summary at the new pose. The root and its visible peak are the only interaction targets at this stage. The peak already has its final ID, owner, primary fragment and footprint. Its detail address is `null`.

Both deliveries group progressive primary fields (root and child primaries) and root blocks into 64 × 64 world-unit render pages. This reduces setup work, draw calls, and GPU buffer allocations while keeping the same cells and exact support geometry. A page at the viewport edge can include offscreen rows, which still count toward the instance limit. Explicitly placed scenes keep their smaller pages.

For progressive graphs, the engine stages the root ground (without guides) and root summary for the active projection eagerly in sliced batches, and for complete deliveries cooperatively pre-stages the visible initial summary frontier (matching the viewport frustum and opening pitch threshold) up to a fixed cap so the first `ready` frame avoids synchronous GPU upload stalls. Offscreen or deeper child ground, guides, alternate-projection summaries and terminal Coarse/Full detail pages build and upload lazily on demand as the camera or LOD selector requests them, while budget pricing evaluates candidate detail costs without allocating GPU buffers. On a successful handoff to `ready`, the peak acquires its detail address and the last displayed root becomes the starting level for a transition toward the current camera's choice. If detail is ready before the first draw, the engine can show that choice immediately. A valid initial graph snapshot also starts with the full hierarchy available.

The graph owns an immutable version of its attributes and layout. Supply a new graph version through `setGraph` to change them. The in-place attribute edits below apply to explicitly placed scenes.

## Choosing detail

The engine begins with the root summary and its ground. A step replaces a summary with **all** its visible children or all visible Coarse objects in a terminal part. Open containers retain their ground. Coarse objects can then acquire Full geometry and decoration together. A single frame can contain all three levels. A proposed replacement that exceeds the limit leaves the previous representation in place.

| Step | Measure in CSS pixels | Enter at | Leave below |
| --- | --- | ---: | ---: |
| Composite to child summaries | Largest side of any visible immediate child | 6 | 5.1 |
| Leaf to Coarse | Distance between slot origins, two world units | 6 | 5.1 |
| Coarse to Full | One world unit | 10 | 8 |

Use `camera.cellPitchCss(extent)` for these measures. A visible child contributes its full side even if just an edge touches the viewport. Direct objects in a mixed container form a separate branch measured by slot pitch. Visibility uses the projected height envelope, with a closed intersection test in camera-relative coordinates. Only the last successful frame supplies history inside a band. Device pixel ratio, optional strokes and offscreen neighbors have no effect on eligibility.

The queue tries the explicit focus path first, then retained steps in their last acceptance order. New steps prefer larger projected measures, then nearer screen centers and finally a stable spatial key. An explicit focus on a large leaf keeps its chosen eligible part across small camera movements. Repeating the command chooses again. Selection, hover and automatic focus fallback have no priority.

New steps that increase cost reserve space for incoming coverage in a band of `1 + 0.011 * max(widthCss, heightCss)` CSS pixels, with a floor of 2% of the limit rounded up. Retained and focused steps can use the reserve. A cheaper replacement can make a deferred step feasible in the same frame.

## Interrupting a transition

With motion enabled, the first complete view appears immediately. A change of levels then takes 180 ms from A to B. Each side can contain a different combination of summaries, Coarse and Full objects. The selector remembers its last successful decision for hysteresis, even while the screen still shows mostly A.

Reverse a zoom a quarter of the way through and the next frame still shows 25% B, with 45 ms left to return to A. View B keeps its name when the direction reverses. If a pan or another zoom calls for a third combination, the engine first finishes the side that currently controls interaction. It then heads to the latest eligible combination, carrying over any unused frame time. This adds at most 90 ms of travel. At equal weights the previously active side keeps control.

Both views follow the current camera. Under an open parent, a newly visible child enters at the selector's current level or as a summary if the destination has closed that parent. A closed parent already covers the incoming area. When only a primary's empty field remains visible it keeps its ground and address. A pan that leaves both cuts identical ends the blend. Level changes can still trigger a transition when all IDs stay the same.

Installing a scene or pack, changing projection, losing the graphics context or shrinking the surface to zero ends the pair. The next usable frame shows the latest choice immediately. A nonzero resize, a theme change or an attribute edit updates both sides together. With reduced motion all switches happen in one view. The frame loop stops once movement and pending changes finish.

## Budget and recovery

The limit counts actual main-view instance rows, including complete intersecting pages, ground, outlines, supports, peaks, assemblies, Full decorations and selection or focus contours. Remaining capacity admits whole optional layers in order of hover, guides and diagnostic marks. Specimen windows have separate submissions. Changing a selection or a peak can change the price at the same zoom.

The engine reprices both sides before drawing, including space for selection and the visible representative of the original focus on each. Hover and diagnostics apply only to the active side. Guides appear on both sides when they fit on both. If a needed old view becomes too expensive, the latest complete choice replaces it immediately. Use [frame statistics](engine.md#retained-data-and-diagnostics) to distinguish the total from each side's cost.

When even the root costs too much, the main view clears. `engine.getStats().requiredInstances` gives the minimum for the current pose and mandatory highlights. The backend remains ready and the frame loop can idle. No object or background can be activated in this state. Move the camera, reinstall the source with a higher limit, or press Escape to cancel pending focus and its contour. A successful view at exactly the minimum is supported.

## What the overview preserves

Large sibling sets and direct leaves above 256 entries are partitioned by lower footprint corner into occupied squares relative to the primary. The bottom side is 16 world units and doubles at each level. Groups use the full bounds of their members, including overhangs. They introduce no application IDs or selectable ground. A landmark spanning a boundary remains a single object in its original slot.

Each nonempty summarized part promotes its tallest object, breaking ties by smallest ID in JavaScript string order. The peak retains its original position, owner, footprint and ID. It uses its Coarse shell in isometric view. In plan it wins over the block beneath it. Clicking a block selects the nearest presented container. Several parts of that container can promote distinct objects. [Selection, focus and announcements](picking-and-focus.md#mounted-summaries) follow the same frame.

The summary counts each node and landmark once, including the peak. Density divides occupied area by the full primary area, including reserved space. Mean height divides the sum of [resolved heights](world-packs.md) by object count. Empty regions have zero density and mean height. Culling uses the full height envelope, including descendants and ports.

The renderer groups objects by footprint center in an 8 × 8 world-unit grid anchored at the region corner. Edge cells are clipped. Exact intersections contribute area to each cell they touch. Each object casts one height vote in its center cell. Prisms tints blocks by cell density and mean height. The renderer uses the pack's first material for blocks, so custom materials need a tint mask to show this variation.

Blocks use the mean height of the remaining group after promotion, drawn only over its occupied footprints. Free slots and real gaps stay open. Rows of repeated rectangles share a coverage record. One instanced mesh can draw two to four unit supports at two-unit spacing. The mesh contains separate boxes or quads. In isometric view it excludes the peak footprint. A plan cell with residual members can have a base under its peak. This saves instance rows while preserving the number of triangles.

An edit within the envelope updates the affected group and the chain of ancestor totals through bounded reductions. A change of peak can also affect a second group. The placement, geometry revision, detail index and overview index stay fixed. Only the source chunk's attribute revision advances.

## Grid measurements

[ADR 04](adr/004-spatial-summaries.md) measured the outer span of a synthetic region. An outer threshold of 69 CSS pixels would keep a 23-unit leaf closed at a pitch of 2.99 and open it at 3. This happens to agree with the grid rule for that leaf. A 665-unit leaf would already open at a pitch of 0.8, even though its slots are only 1.6 pixels apart. Measuring the slots keeps the full 100k scene summarized there.

Run `make test-webgl` for the [neighbor comparison](../apps/workbench/webgl/runtime-lod-regions.spec.ts), [100k measurements](../apps/workbench/webgl/runtime-lod-flat.spec.ts) and [Workbench camera sequences](../apps/workbench/webgl/workbench-regions.spec.ts). The probes record the actual draw arguments in Chromium with software WebGL. Each pair below gives **plan / isometric**. Pitch is CSS pixels per world unit. Main views have no previews.

| Fixture and view | Pitch | Submitted rows | Visible objects | Deferred |
| --- | ---: | ---: | ---: | ---: |
| 36 objects, root summary | 0.25 | 29 / 29 | 1 | 0 |
| Same scene, A and B | 0.5 | 43 / 46 | 2 | 0 |
| Same scene, A1, A2 and B | 2.4 | 54 / 58 | 3 | 0 |
| Same scene, Coarse | 5 | 74 / 74 | 36 | 0 |
| Same scene, Full | 11.25 | 218 / 290 | 36 | 0 |
| Two neighbors, limit 154 | 2 | 92 / 96 | 2 | 0 |
| One open, no highlights | 4 | 130 / 132 | 65 | 1 |
| One open, left selection visible | 4 | 134 / 138 | 65 | 1 |
| Focus on R, left selection hidden | 4 | 138 / 140 | 65 | 1 |
| Three neighbors, all three levels, limits 494 / 634 | 10 | 474 / 614 | 129 | 2 |
| 100k, direct rendering | 0.8 | 101,932 / 101,932 | 100,000 | 0 |
| 100k, limit 32,000 | 0.8 | 26,933 / 26,935 | 1 | 0 |

The smaller scenes use a 1280 × 720 viewport. The 100k scene uses 1440 × 900 centered at (332.5, 332.5). At that pose direct rendering makes 3,524 instanced calls in each projection, with 203,864 / 1,203,864 triangles. The overview makes 3,525 / 3,526 calls with 203,866 / 1,203,864 triangles. The extra plan quad is the promoted object over a base. The instance reduction alone implies no GPU timing guarantee. At (332.5, 300) and pitch 3 the same budget shows both Coarse and summarized parts. See `flat-costs.json` in the Playwright output for the full series.

## Worker probe

Run `make setup` and `make test-transfer`. The command builds private test entries and starts a dedicated Worker in Chromium. The Worker lays out the [36-node fixture](../packages/strategl/test/summary-fixture.ts) once. A single client asks for the overview, follows its link to B, then asks the same producer for A and reuses the original overview. Each reply owns its buffers. The client validates and queries the received index without rebuilding a tree. The probe checks sender detachment, invalid sections, an index from another part and a stale dataset. This experiment measures requests for individual parts. The [mounted graph](#progressive-opening) receives the whole root and the complete hierarchy in two deliveries.

| Payload | Data bytes | Index bytes | Total bytes | Unique buffers |
| --- | ---: | ---: | ---: | ---: |
| Complete snapshot and detail index | 1,744 | 1,632 | 3,376 | 10 |
| Overview with two peaks | 672 | 544 | 1,216 | 5 |
| A with 12 nodes | 636 | 680 | 1,316 | 10 |
| B with 24 nodes | 1,012 | 928 | 1,940 | 10 |

Each total counts distinct backing `ArrayBuffer` lengths once. Strings, object records, scalar statistics and other structured-clone metadata are excluded. The full snapshot is a separate control. Its two binary64 span columns use 16 bytes per object. Run `make test package=strategl` for the grid, path, numerical and patch checks and `make test-webgl` for pixel and interaction checks.

The transfer fixture has three accessible primaries, four groups and 14 coverage runs. With both regions in view, plan covers 36 supports and two peaks. Isometric covers 34 supports and two peaks. These are footprint counts before GPU packing. The client picks n0 and n12 in overview, A at n6's position, and the root between regions. Detailed A resolves n0, n6 and n10 across two chunks. B resolves n12 and n21. The checks run in both projections.
