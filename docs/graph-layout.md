# Nested graph layout

Use `layoutGraph(graph, options?)` from `strategl/layout` to place a tree without a camera, theme or browser. It returns a `GraphLayout`. Read `leaves` to inspect space for direct objects and pass the layout to [packScene](spatial-snapshots.md) when you need chunks for indexing, transfer or display with on-demand routing.

```js
import { layoutGraph, packScene } from 'strategl/layout';

const layout = layoutGraph({
  containers: [
    { id: 'root', parentId: null },
    { id: 'child', parentId: 'root' },
  ],
  nodes: [{ id: 'direct', containerId: 'root' }],
  landmarks: [{ id: 'marker', kind: 'fixture', containerId: 'root', footprint: [3, 2] }],
  edges: [],
});
const snapshot = packScene(layout);
```

The [complete Node example](../packages/strategl/examples/nested-graph.mjs) adds a wrapper, a second group and an edge between named ports. Run it from the repository root after `make setup`.

```sh
make build package=strategl
make exec package=strategl command='node examples/nested-graph.mjs'
```

Open [Workbench](workbench.md) at `/?scene=nested-graph&mode=plan` to inspect the same input. The example prints the original owner `root`, primary fragment `p:root`, physical block `b:root` and one free cell. The block is 5×6. Relative to its corner, the marker starts at (1, 1), the direct node at (1, 4) and the free cell at (3, 4).

## Input and ownership

`LayoutGraph` requires four dense arrays. All IDs are nonempty strings. Containers, nodes and landmarks share an ID namespace. Edge IDs are unique among edges and port IDs within their owner.

- `containers` describes one tree. Set exactly one `parentId` to `null`. Parents may follow children. A container can have `ports`, direct objects, children or no contents.
- `nodes` and `landmarks` specify `id`, `containerId` and optional `footprint`, `heightEnvelope`, `ports` and `attributes`. A landmark also needs a nonempty `kind`. A footprint defaults to `[1, 1]` and accepts two positive Uint32 spans. The height defaults to 1 and must be finite and nonnegative. It must remain finite when rounded to Float32, and a positive height must stay positive. All placements have `baseZ: 0`. Check [world pack](world-packs.md) support for the sizes you intend to display.
- `edges` specify `id`, `source`, `target`, a boolean `directed` and optional `weight` and `metadata`. Weights must be finite and nonnegative. Metadata is a record whose values are strings, finite numbers or booleans. Each end names an `entityId` and optionally a `portId` on that entity. [Local ports](spatial-snapshots.md#placed-input) must fit the actual face and object height. Container ports are checked against the computed primary rectangle. The layout preserves loops, parallel edges, direction, weights and endpoints. It leaves `routes` and `corridors` empty. Request an individual path when needed.

The four scene tables retain input order. Placements follow nodes then landmarks. Fragments follow tree preorder, visiting siblings in table order. Each container has one primary with ID `p:` followed by its ID. A single child without direct siblings shares the exact bounds of its parent. Both primaries keep their identity.

Each `LayoutLeaf` describes the space for one container's direct objects. A childless container gets its whole primary, even when empty. A mixed container gets a separate block with ID `b:` followed by the container ID, packed alongside its children. Composite containers with only child containers have no leaf. Leaves follow their owners' preorder. Join using `logicalContainerId` and `containerId`. Physical IDs live in their own namespace and can match user IDs. The generated block creates no entity, ground fragment, edge endpoint or interaction target. [Picking](picking-and-focus.md) a direct node returns its original ID, owner and primary.

## Route one edge

Pass the complete result of `layoutGraph`, including `leaves`, to `createEdgeRouter`. Keep that layout and its borrowed records immutable. The [Node example](../packages/strategl/examples/nested-graph.mjs) routes the edge from the direct block to its sibling.

```js
import { createEdgeRouter } from 'strategl/layout';

const router = createEdgeRouter(layout);
const result = router.route('cross');
if (result.status === 'routed') {
  console.log(result.route.edgeId, result.route.points);
} else {
  console.log('Blocked', result.edge.id);
}
```

Both results borrow the original layout edge, including its direction, named ports, weight and metadata. The factory captures validated endpoints once during preparation so later `route()` calls never re-read external getters. The points are absolute ground coordinates in source-to-target order, even for an undirected edge. Each call produces an independent answer. An unknown ID throws. The factory checks physical ownership, addresses, integer footprints, spacing and occupied slots. It rejects layouts with supplied paths. Use [explicit scene paths](spatial-snapshots.md#placed-input) for custom geometry. Both `strategl/layout` and `strategl` export the `EdgeRouter` and `EdgeRouteResult` types.

The first step leaves the source along its port's outward normal. The last step approaches the target from outside. A corner uses its named side. A raised port uses its plan position. An unnamed end uses the midpoint of the minimum-v side. Each object reaches the clear lane above its shelf. The router can go straight across this lane or use a clear column between rows. For separate regions it follows parent links to the lowest common physical ancestor. Each transit boundary has one portal half a unit from the left on its minimum-v edge. Coincident wrappers share the crossing. An addressed container uses its own exit through all coincident boundaries.

The router folds collinear runs and returns `blocked` without points if no usable path remains. Examples include an enclosing container connected to its descendant, a loop using the same entrance twice and a path that loses a required offset or a nonzero chunk section to rounding. Different ports on one object can form a loop. Edges can overlap and cross. A single portal can produce long detours even between nearby objects.

At large origins a fractional offset can round to a different position even inside the same face. A fractional exit must stay fractional after adding the world origin of the object. Its recovered offset may differ by at most 2⁻²⁴ world units, allowing for decimal rounding. At chunk cuts the router checks both directions using the same interpolation and high and low Float32 words as the renderer.

Preparation takes linear space and at most O(N log N) time for the input records, including ports and edges. A request looks up one edge and two owners. It walks only their branches up to the meeting point. With h traversed links and s returned segments, expected query time and temporary space are O(1 + h + s). The headless check uses only the extreme cells of each segment. [Rendering](engine.md#highlight-one-edge) adds work proportional to the number of submitted sections. See [measurements and ADR 03 controls](edge-routing-measurements.md).

## Spacing and free cells

All corners and spans use absolute world units with equal scale on both axes. Coordinates identify lower corners. The grid uses integer units. Use [explicit placements](spatial-snapshots.md#placed-input) for fractional object sizes. A unit footprint occupies one world unit and adjacent slot origins are two units apart. Pass `lod: { maxInstances: 32_000 }` when mounting the packed scene for [adaptive detail](spatial-summaries.md). The engine groups packed rows by their primary and spatial position. A direct block and child containers can expand independently.

| LayoutOptions field | Default | Meaning |
| --- | --- | --- |
| `origin` | `{ u: 0, v: 0 }` | Root corner and chunk grid origin, both coordinates safe integers |
| `gap` | 4 at the first branch, then 2 | Positive integer between sibling rectangles |
| `padding` | 2 at the first branch, then 1 | Positive integer around the group of siblings |
| `reserveRatio` | 0.1 | Finite nonnegative fraction of the number of unit objects in each leaf |
| `minFreeSlots` | 1 | Nonnegative integer minimum reserve per leaf |

Explicit gap and padding apply at every branch. Wrappers add no spacing and consume no branching level. At each branch the layout sorts rectangles by descending height then width, retaining input order for ties with the direct block last among equals. It tries five [shelf widths](adr/003-recursive-packing.md) and scores actual area with a penalty for a long side.

Multi-cell objects keep their size and orientation on shelves above the unit grid. A one-unit lane surrounds each leaf's contents, separates the two fields and separates adjacent objects. These lanes remain open space. A leaf with `n` unit objects requests `n + max(minFreeSlots, ceil(n * reserveRatio))` slots. Rounding up to complete rows can leave extra slots. Set both reserve options to zero to disable the requested reserve. Zero capacity yields `grid: null`. The minimum size of an empty leaf is 3×3. For example, `minFreeSlots: 2` expands it to 5×3.

For a non-null `grid`, slots start at its world corner and advance in steps of two, reversing direction every row. Slots from `grid.occupied` to `grid.columns * grid.rows - 1` are free. To locate any valid zero-based index `i` use

```js
const row = Math.floor(i / grid.columns);
const column = i % grid.columns;
const u = grid.u + 2 * (row % 2 ? grid.columns - 1 - column : column);
const v = grid.v + 2 * row;
```

## Weighted order and limits

Only links between distinct direct objects of the same leaf influence placement. Each contributes in both directions. Omitted weights contribute 1 and zero weights contribute nothing. A local interval of more than eight objects is ordered by breadth-first traversal and split at the lowest weighted conductance among prefixes leaving at least one third of the objects on each side. Conductance divides the crossing weight by the smaller sum of incident weights on either side. The first minimum wins. An empty cut has exactly zero crossing weight. Nonempty sums use binary64 arithmetic. When all denominators vanish the split is at the midpoint. The two sides repeat this process independently. Smaller intervals keep their current order. The resulting order is preserved within each size class. Changing a weight can move objects, but an individual edge has no guarantee of moving its endpoints closer.

The same ordered inputs and settings reproduce the geometry and physical IDs on the same platform. Changes to order, topology, dimensions or weights can move objects. The function leaves its input untouched and can share edge ends with the result. Keep those values immutable while using it.

Validation fails synchronously on bad references, invalid geometry, non-finite weight sums, unsafe integer extents or an unrepresentable chunk count. Layout measures subtrees iteratively and stores grid dimensions without allocating empty cells. Packing expands every primary into all intersecting chunks, including coincident wrappers. Budget memory for that separate step.
