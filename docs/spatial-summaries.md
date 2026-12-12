# Selectable spatial summaries

Use `summaryRegions` to let a mounted scene show an overview of some grid subtrees while neighboring regions remain detailed. Try the [two-region Workbench scene](workbench.md#selectable-spatial-summaries) or mount your own layout.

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
  summaryRegions: ['A', 'B'],
  viewMode: 'plan',
});
const root = snapshot.fragments[0]!;
engine.flyTo({ centerU: root.spanU / 2, centerV: root.spanV / 2, zoom: 10 }, 0);
// Promote n0 in A without moving it or changing B.
engine.patchAttribute('n0', 'metric', 1);
```

## Choosing regions

Pass a dense array of distinct logical container IDs. Array order has no effect. An absent or empty array exposes the entire scene. The list applies to one scene installation. Include it again with `engine.setScene(snapshot, { summaryRegions: ['A', 'B'] })`. The current step keeps all detail in memory and switches each requested region independently.

Use the integer grid geometry produced by [layoutGraph](graph-layout.md). A requested region must have a disjoint interior from every other requested region. Selecting both a container and its descendant is invalid. Within each region, direct objects lie at ground level. Their footprints and child primaries must fit the parent with no overlapping interiors. Empty regions and unary wrappers are allowed. The scene may contain edges without routes. Explicit corridors or nonempty route spans prevent enabling summaries.

A region starts closed. The engine measures the largest side of any immediate child primary, or one world unit for a leaf, in CSS pixels. A pitch of at least 69 opens the region. It closes below 58.65. These internal thresholds use the last presented state inside the band. Display pixel ratio and panning do not change the accessible set. Ordinary objects still follow [Full and Coarse detail](engine.md#retained-data-and-diagnostics).

## What the overview preserves

Each nonempty region promotes its tallest object, breaking ties by smallest ID in JavaScript string order. The peak retains its original position, owner, footprint and ID. It uses its Coarse shell in isometric view. In plan it wins over the block beneath it. Clicking a block selects the region. [Selection, focus and announcements](picking-and-focus.md#mounted-summaries) follow the same frame.

The summary counts each node and landmark once, including the peak. Density divides occupied area by the full primary area, including reserved space. Mean height divides the sum of [resolved heights](world-packs.md) by object count. Empty regions have zero density and mean height. Culling uses the full height envelope, including descendants and ports.

The renderer groups objects by footprint center in an 8 × 8 world-unit grid anchored at the region corner. Edge cells are clipped. Exact intersections contribute area to each cell they touch. Each object casts one height vote in its center cell. Prisms tints blocks by cell density and mean height. The renderer uses the pack's first material for blocks, so custom materials need a tint mask to show this variation.

Blocks use the mean height of the remaining group after promotion, drawn only over its occupied footprints. Free slots and real gaps stay open. Rows of repeated rectangles share a coverage record. The GPU still draws individual supports. This preserves gaps without imposing a recursive instance budget.

An edit within the envelope updates the affected group and the chain of ancestor totals through bounded reductions. A change of peak can also affect a second group. The placement, geometry revision, detail index and overview index stay fixed. Only the source chunk's attribute revision advances.

## Worker probe

Run `make setup` and `make test-transfer`. The command builds private test entries and starts a dedicated Worker in Chromium. The Worker lays out the [36-node fixture](../packages/strategl/test/summary-fixture.ts) once. A single client asks for the overview, follows its link to A, then asks the same producer for B and reuses the original overview. Each reply owns its buffers. The client validates and queries the received index without rebuilding a tree. The probe checks sender detachment, invalid sections, an index from another part and a stale dataset. This is a transport experiment. The mounted engine uses a local snapshot.

| Payload | Data bytes | Index bytes | Total bytes | Unique buffers |
| --- | ---: | ---: | ---: | ---: |
| Complete snapshot and detail index | 1,744 | 1,632 | 3,376 | 18 |
| Overview with two peaks | 672 | 544 | 1,216 | 5 |
| A with 12 nodes | 636 | 680 | 1,316 | 13 |
| B with 24 nodes | 1,012 | 928 | 1,940 | 10 |

Each total counts distinct backing `ArrayBuffer` lengths once. Strings, object records, scalar statistics and other structured-clone metadata are excluded. The full snapshot is a separate control. Its two binary64 span columns use 16 bytes per object. Run `make test package=strategl` for the grid, path, numerical and patch checks and `make test-webgl` for pixel and interaction checks.

The overview has three accessible primaries, four groups and 14 coverage runs. With both regions in view, plan draws 36 supports and two peaks. Isometric draws 34 supports and two peaks. Both views report two visible exact objects. The client picks n0 and n12 in overview, A at n3's position, and the root between regions. Detailed A resolves n0, n3 and n10 across two chunks. B resolves n12 and n15. The checks run in both projections.
