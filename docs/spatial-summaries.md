# Selectable spatial summaries

Use `lod.maxInstances` to let neighboring regions of a grid scene show different levels of detail under a per-view rendering limit. Try the [two-region Workbench scene](workbench.md#selectable-spatial-summaries) or mount your own layout.

```ts
import { mount } from 'strategl';
import { layoutGraph, packScene } from 'strategl/layout';

const layout = layoutGraph({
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
const snapshot = packScene(layout);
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

The engine accepts a local snapshot, an in-memory graph or a [precomputed map](precomputed-maps.md). The following installation rules apply to snapshots. Pass a positive safe integer on each installation, for example `engine.setScene(snapshot, { lod: { maxInstances: 32_000 } })`. The engine copies the limit. In a read-only scene, updating the limit or container accents on the same snapshot keeps the last successful expansion order, selection and focus intent. A different snapshot or switching between adaptive and direct rendering resets expansion history and pending focus restoration. Omitting `lod` selects [direct rendering](engine.md#retained-data-and-diagnostics).

Use the integer grid produced by [layoutGraph](graph-layout.md) with a single root. Direct objects start at ground level. Their footprints and child primaries must fit their parent with disjoint interiors. Logical parents and spatial hosts must agree. Empty regions, unary chains and edges without routes are valid. Invalid limits, unsupported layouts, explicit corridors and static edge paths throw before replacing the current scene.

### Shared edges in local scenes

Pass `packScene(layout)` for all three [placement modes](graph-layout.md#placement-modes). A collapsed parent has no internal walls. A continuous field stays open as siblings appear or disappear. For a docked contact the renderer shows a solid wall when only one side is represented, except where an admitted route crosses. Two represented sides always share one wall with a centered opening. An unshared edge leading to free ground is passable. Prisms draws it at 1.25 CSS px and a shared wall at 2.5 CSS px. The opening spans `min(1, (end - start) / 2)` world units.

A primary counts even at summary detail. A direct block counts while its parent is open and the physical block reaches the view, including the stroke margin. Its occupied slots can be entirely off screen. Neither the block nor a technical group becomes a target.

On maps with contacts, coincident primaries share the outermost primary's outline. Hover, selection and focus trace the full perimeter even where the normal outline is absent. A translucent contour on a docked neighbor preserves the opening and wall contrast under selection. Coincident wrappers on that side share one selection stroke and keep distinct target IDs.

## Progressive opening

When [mounting a graph](engine.md), supply `lod.maxInstances` with the graph and omit `placementMode`. Progressive opening uses separated shelves. It resolves [local slot groups](graph-layout.md#weighted-placement-and-progressive-opening) early when they cross overview cells or contain the peak. The first delivery covers the entire root with its final ground, support runs, cell statistics, promoted object (when the graph has nodes or landmarks; otherwise `null`) and picking index. A zoom or pan during layout keeps that summary at the new pose. The root and its visible peak, if any, are the only interaction targets at this stage. When present, the peak already has its final ID, owner, primary fragment and footprint, with detail address `null`.

Both deliveries normally group progressive primary fields (root and child primaries) and near summary blocks into 64 × 64 world-unit render pages. On very large extents, the adaptive `groundTileStep` increases ground and grid tiles beyond 64 × 64 world units to bound the tile count. Far summary blocks batch up to 64 occupied far cells per page (or 1 per page when a region exceeds the Float32 volume extent cap). This reduces setup work, draw calls, and GPU buffer allocations while keeping the same cells and exact support geometry. A page at the viewport edge can include offscreen rows, which still count toward the instance limit. Explicitly placed scenes keep their smaller pages.

For progressive graphs, the engine stages the root ground (without guides) and root summary for the active projection eagerly in sliced batches, and for complete deliveries cooperatively pre-stages the visible initial summary frontier (matching the viewport frustum and opening pitch threshold) up to a fixed cap so the first `ready` frame avoids synchronous GPU upload stalls. Offscreen or deeper child ground, guides, alternate-projection summaries and terminal Coarse/Full detail pages build and upload lazily on demand as the camera or LOD selector requests them, while budget pricing evaluates candidate detail costs without allocating GPU buffers. On a successful handoff to `ready`, the peak acquires its detail address and the last displayed root becomes the starting level for a transition toward the current camera's choice. If detail is ready before the first draw, the engine can show that choice immediately. A valid initial graph snapshot also starts with the full hierarchy available.

The engine borrows input records for the lifetime of the graph. Keep them immutable until replacement, revocation or disposal. To change attributes or layout, supply a new graph version through `setGraph`. The in-place attribute edits below apply to explicitly placed scenes.

## Loading visible regions

A precomputed map opens with one packet. If the root contains summaries of A and B, both can appear before either child packet arrives. A camera pose that exposes more detail can trigger reads immediately after the first interactive frame. The engine considers the full projected height and the largest possible child extent before requesting a missing part. The reserve band alone never triggers a read.

Opening A replaces its summary with **all** its visible immediate summaries or, for a terminal, all its visible Coarse objects. A child summary already contains enough geometry and picking data to stand on its own. If B is slow, damaged or too expensive, it keeps its current coverage while A expands. An elevated roof alone can be visible above ground. The engine can look through intermediate summaries that miss the viewport to find a complete view of that roof.

A successful frame publishes geometry, CPU picks, keyboard targets and accessible parents together. Receiving another packet preserves the current transition. When a region leaves view, another consumer such as an explicit [return to an ID](precomputed-maps.md#return-to-an-id) can keep its read active. Waiting for I/O alone leaves the frame loop idle.

## Choosing detail

The engine begins with the root summary and its ground. A step replaces a summary with **all** its visible children or all visible Coarse objects in a terminal part. Open containers retain their ground. Local scenes and complete in-memory graphs can then acquire Full geometry and decoration together, so a single frame can contain all three levels. Precomputed terminals stop at Coarse with exact object IDs and positions. A proposed replacement that exceeds the limit leaves the previous representation in place.

| Step | Measure in CSS pixels | Enter at | Leave below |
| --- | --- | ---: | ---: |
| Composite to child summaries | Largest side of any visible immediate child | 6 | 5.1 |
| Leaf to Coarse | Distance between slot origins, two world units | 6 | 5.1 |
| Coarse to Full | One world unit | 10 | 8 |

Use `camera.cellPitchCss(extent)` for these measures. A visible child contributes its full side even if just an edge touches the viewport. Direct objects in a mixed container form a separate branch measured by slot pitch. Visibility uses the projected height envelope, with a closed intersection test in camera-relative coordinates. Only the last successful frame supplies history inside a band. Device pixel ratio, optional strokes and offscreen neighbors have no effect on eligibility.

The queue tries the explicit focus path first, then retained steps in their last acceptance order. New steps prefer larger projected measures, then nearer screen centers and finally a stable spatial key. An explicit focus on a large leaf keeps its chosen eligible part across small camera movements. Repeating the command chooses again. Selection, hover and automatic focus fallback have no priority.

New steps that increase cost reserve space for incoming coverage in a band of `1 + 0.011 * max(widthCss, heightCss)` CSS pixels, with a floor of 2% of the limit rounded up. Retained and focused steps can use the reserve. A cheaper replacement can make a deferred step feasible in the same frame.

For docked siblings the engine prices the shared sections once for both the visible view and the wider band. Opening a neighbor can make an earlier step affordable even if the total instance count grew. The selector checks that step again. Each side of a transition gets its own wall geometry and instance count.

## Interrupting a transition

With motion enabled, the first complete view appears immediately. A change of levels then takes 180 ms from A to B. Each side can contain a different combination of summaries, Coarse and Full objects. The selector remembers its last successful decision for hysteresis, even while the screen still shows mostly A.

Reverse a zoom a quarter of the way through and the next frame still shows 25% B, with 45 ms left to return to A. View B keeps its name when the direction reverses. If a pan or another zoom calls for a third combination, the engine first finishes the side that currently controls interaction. It then heads to the latest eligible combination, carrying over any unused frame time. This adds at most 90 ms of travel. At equal weights the previously active side keeps control.

Both views follow the current camera. Under an open parent, a newly visible child enters at the selector's current level or as a summary if the destination has closed that parent. A closed parent already covers the incoming area. When only a primary's empty field remains visible it keeps its ground and address. A pan that leaves both cuts identical ends the blend. Level changes can still trigger a transition when all IDs stay the same.

Installing a scene or pack, accepting a move, swap or undo, changing projection, losing the graphics context or shrinking the surface to zero ends the pair. The next usable frame shows the latest choice immediately. A nonzero resize, a theme change or an attribute edit updates both sides together. With reduced motion all switches happen in one view. The frame loop stops once movement and pending changes finish.

## Label ownership

On a local snapshot or [precomputed map](precomputed-maps.md#publish-names), only a primary region in summary shows its [container title](engine.md#map-labels). Opening it gives the space to visible child summaries and named objects in Coarse or Full parts. Promoted peaks, density blocks and technical groups get no separate names. An open parent stays untitled even when the host supplied no child names. During a reversal the active view controls both input and names, including the tie at half weight. On a precomputed map the parent carries each child title. Evicting a terminal removes its object names while the resident parent can still label the closed region. A single terminal follows the same rule when the root itself is in summary. Use direct scenes for prepared corridors and routes.

## Budget and recovery

The limit counts actual main-view instance rows, including complete intersecting pages, ground, outlines, supports, peaks, assemblies, Full decorations and selection or focus contours. Remaining capacity admits optional layers in order of placement markers, the requested edge, hover, [target highlights](engine.md#highlight-target-sets), guides and diagnostic marks. Target highlights fit one at a time and cover exact `COARSE` or `FULL` objects and visible primary containers. Summary peaks never receive target highlights. The remaining rows of the active view admit labels in priority order. The stroke margin for page selection uses CSS pixels, so rounding the drawing buffer cannot change the cost at a fractional viewport width. A word that costs too much is skipped whole and a shorter one can still fit. A screen name such as `AB` needs four rows including the plaque and pointer. Labels never change the selected detail or the price of required coverage. Specimen windows have separate submissions. Changing a selection or a peak can change the price at the same zoom.

The engine reprices both sides before drawing, including space for selection and the visible representative of the original focus on each. Hover and diagnostics apply only to the active side. Guides appear on both sides when they fit on both. If a needed old view becomes too expensive, the latest complete choice replaces it immediately. Use [frame statistics](engine.md#retained-data-and-diagnostics) to distinguish the total from each side's cost.

On a [precomputed map](precomputed-maps.md#trace-one-edge), the chosen line follows the active view. Each end can fall back to a visible physical entrance. If both would use the same temporary entrance the line disappears until they separate. Collapsing a region or evicting its packet leaves the original request intact. Neither lookup nor tracing changes the expansion order or protects a packet.

On a routable snapshot, a [requested edge](engine.md#highlight-one-edge) needs both endpoints in the active view. A node or landmark must be visible in a Coarse or Full part. A promoted peak alone is insufficient. A container endpoint uses flat `z = 0` ground bounds and needs its own visible open, Coarse or Full primary, except an empty leaf container, which is revealed once its parent opens. The route has no influence on detail selection.

Each route section costs one instance, including sections clipped by the viewport. On the active side, the remaining budget must cover all sections plus the difference between open and closed costs for the visible one-sided walls crossed by the route. An opening at a chunk boundary can replace two sections without increasing their count. During a transition, the other image must cover its own opening costs. The line itself is charged once to the active side and drawn after mixing, above hover contours and diagnostic marks.

For example, 60 mandatory instances, 12 route sections and two extra wall sections require a cap of 74. At 73 the engine omits the whole path and leaves both walls in their ordinary state. Admitting the line or clearing it changes neither the underlying cut nor the available targets.

When coverage costs too much, the main view clears and ignores object and background clicks. The backend remains ready and the frame loop can idle. A numeric `engine.getStats().requiredInstances` gives the minimum for a fresh attempt at this pose, including mandatory highlights and any reserve needed to show the only visible surface. For example, a new step costing 50 rows with no incoming neighbors needs a limit of 52. You can raise the limit with `setScene`.

On a precomputed map, an expanded roof can remain in view above the last overview block. At a pitch of at least 5.1 but less than 6 CSS px, only a previously opened step can show that roof. If it exceeds the budget, `requiredInstances` can be `null` because a fresh attempt at this pitch cannot open the step at any limit. Changing focus or selection reprices the retained step. Press Escape to clear focus, then again to clear selection if needed. To try a fresh expansion, zoom in until the measure reaches 6 CSS px.

## What the overview preserves

Sets of more than eight child regions and read-only leaves with more than 256 direct objects are partitioned by lower footprint corner into occupied squares relative to the primary. The bottom side is 16 world units and doubles at each level. Groups use the full bounds of their members, including overhangs. They introduce no application IDs or selectable ground. A landmark spanning a boundary remains a single object in its original slot. When overhangs would cause groups to overlap, shelf gaps provide separating cuts. In a mixed container, groups above, below, left and right of the direct block stay separate from it. Manually positioned snapshots retain exact supports where cuts are impossible.

Each nonempty summarized part promotes its tallest object, breaking ties by smallest ID in JavaScript string order. The peak retains its original position, owner, footprint and ID. It uses its Coarse shell in isometric view. In plan it wins over the block beneath it. Clicking a block selects the nearest presented container. Several parts of that container can promote distinct objects. [Selection, focus and announcements](picking-and-focus.md#mounted-summaries) follow the same frame.

The summary counts each node and landmark once, including the peak. Density divides occupied area by the area of the region's physical bounds. A primary includes all reserved space. A direct or group region uses the enclosing rectangle of its members or the [fixed slot range](#editable-fields) of an editable grid. Mean height divides the sum of [resolved heights](world-packs.md) by object count. Empty regions have zero density and mean height. Culling uses the full height envelope, including descendants and ports.

Cells count each object at its footprint center. A center on an internal boundary belongs to the cell with the larger coordinate. Exact intersections contribute occupied area to every cell the footprint touches. The block excludes the peak. Its `blockCount` counts remaining centers in a near cell and remaining intersecting objects in a far cell. Edge cells use their clipped area. Prisms tints blocks by cell density and mean height. Custom materials need a tint mask on the first material to show this variation.

- **Near.** A part with at most 256 objects fitting within 16 × 16 cells of the primary's eight-unit grid preserves individual footprints and gaps. Runs compress repeated rectangles. An instanced mesh can draw two to four unit supports at two-unit spacing. A plan cell with residual members can have a base under its peak.
- **Far.** The grid begins at the part's corner. The square step is `max(8, ceil(max(spanU, spanV) / 16))`. The renderer bounds the occupied intersections within each cell, excluding the peak, so small gaps inside the block can merge. It cuts out the peak footprint, leaving up to four rectangles. A single intersecting object keeps its exact clipped rectangle and height. A block uses the mean height of nonpeak objects centered in its cell. If only intersections remain it averages the intersecting nonpeak objects. The CPU tests the same supports. Outer margins, empty cells and gaps between displayed physical regions stay open.

On a placed snapshot, an attribute edit within the envelope updates the affected group and the chain of ancestor totals through bounded reductions. A change of peak can also affect a second group. The placement, geometry revision, detail index and overview index stay fixed. Only the source chunk's attribute revision advances.

## Editable fields

Pass `placement` with `lod` on a resident grid packed with `packScene(layout)`. A new installation always starts from the supplied layout and optional `placement.initial`. To keep an arrangement across installations, save it with `engine.placement.save()` while the editor is active and pass the result as the new initial state.

The unit grid has fixed rectangular sections including its reserve. Splits follow a gap in the longer direction until a terminal owns at most 256 possible slots. Large objects stay on their shelves. A section spanning `c` columns and `r` rows covers the rectangle from the first slot's lower corner through the last one's far corner. At a pitch of two its area is `(2c - 1) × (2r - 1)`. Empty positions contribute no occupied area. An entirely empty section has no object supports, peak or detail cost. The primary ground remains available.

A move, swap or undo updates both affected slots before reducing the touched terminals and their paths to the root. Shared ancestors see the final positions together. The current population and dimensions determine near or far coverage, including when a section crosses 256 objects. Counts, density, heights, clipped supports, CPU hits and the elected peak agree with the new arrangement in the first displayed frame. A selected object stays selected while hidden. Zoom in to reveal it at its accepted slot. To move it with the pointer, first expose its Coarse or Full geometry. A summary peak alone cannot start a move or serve as a swap target.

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
| 100k, limit 32,000 | 0.8 | 2,174 / 2,174 | 1 | 0 |

The smaller scenes use a 1280 × 720 viewport. The 100k scene uses 1440 × 900 centered at (332.5, 332.5). At that pose direct rendering makes 3,524 instanced calls in each projection, with 203,864 / 1,203,864 triangles. The overview makes 1,933 calls per projection with 4,348 / 6,768 triangles. The instance reduction alone implies no GPU timing guarantee. At (332.5, 300) and pitch 3 the same budget shows both Coarse and summarized parts. See `flat-costs.json` in the Playwright output for the full series.

## Worker probe

Run `make test-transfer` after setup. A Chromium Worker builds the unlabelled [36-node fixture](../packages/strategl/test/summary-fixture.ts) once using the [public pyramid format](precomputed-maps.md). A single client opens the root, follows B, then A and then B again. Each reply transfers one independent buffer. The original overview remains usable. The receiver builds zero indexes. The [mounted graph](#progressive-opening) uses the same summary and placement model, delivering the root overview and the complete hierarchy in two deliveries.

| Part | Bytes including index | Records | Index bytes |
| --- | ---: | ---: | ---: |
| Root with A and B summaries | 5,572 | 207 | 844 |
| B with 24 exact objects | 6,244 | 208 | 1,732 |
| A with A1 and A2 summaries | 3,400 | 126 | 424 |

The opening including the root descriptor costs 5,642 bytes and 213 records with the probe's version strings. In both projections B resolves n12 and n15. A resolves n0 and a block representing A1. The probe checks sender detachment and rejects damaged sections, stale identities, shifted terminal intervals and incorrect parent or index bindings. This Worker is a test provider. Storage and transport belong to the host application.
