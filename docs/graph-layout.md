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
  edges: [{ id: 'cross', source: { entityId: 'direct' }, target: { entityId: 'child' }, directed: true }],
});
const snapshot = packScene(layout);
```

The [complete Node example](../packages/strategl/examples/nested-graph.mjs) adds a wrapper, a second group and an edge between named ports. Run it from the repository root after `make setup`.

```sh
make build package=strategl
make exec package=strategl command='node examples/nested-graph.mjs'
```

Open [Workbench](workbench.md) at `/?scene=nested-graph&mode=plan` to inspect the same input. The example prints the original owner `root`, primary fragment `p:root`, physical block `b:root` and one free cell. The block is 5×6. Relative to its corner, the marker starts at (1, 1), the direct node at (1, 4) and the free cell at (3, 4).

## Physical connections

`GraphLayout.portalLinks` connects each child primary and each separate block of direct objects to its physical parent. The root has no outgoing link. `childId` and `parentId` identify physical rectangles. Use `fragmentId` for a primary and `id` for a leaf block. Logical entity IDs occupy a separate namespace.

The points are Float64 offsets from the parent's top left. For a child at `(x, y)`, the link starts at `(x + 0.5, y)`, crosses the free lane above its shelf at `y - 0.5`, then follows the left inset at `x = 0.5` to `(0.5, 0)`. Coincident unary rectangles share one point. Each connection is stored once regardless of edge count. [Precomputed maps](precomputed-maps.md) preserve these links across technical group boundaries.

## Input and ownership

`LayoutGraph` requires four dense arrays. All IDs are nonempty strings. Containers, nodes and landmarks share an ID namespace. Edge IDs are unique among edges and port IDs within their owner.

- `containers` describes one tree. Set exactly one `parentId` to `null`. Parents may follow children. A container can have `ports`, direct objects, children or no contents.
- `nodes` and `landmarks` specify `id`, `containerId` and optional `footprint`, `heightEnvelope`, `ports` and `attributes`. A landmark also needs a nonempty `kind`. A footprint defaults to `[1, 1]` and accepts two positive Uint32 spans. The height defaults to 1 and must be finite and nonnegative. It must remain finite when rounded to Float32, and a positive height must stay positive. All placements have `baseZ: 0`. Check [world pack](world-packs.md) support for the sizes you intend to display.
- `edges` specify `id`, `source`, `target`, a boolean `directed` and optional `weight` and `metadata`. Weights must be finite and nonnegative. Metadata is a record whose values are strings, finite numbers or booleans. Each end names an `entityId` and optionally a `portId` on that entity. [Local ports](spatial-snapshots.md#placed-input) must fit the actual face and object height. Container ports are checked against the computed primary rectangle. The layout preserves loops, parallel edges, direction, weights and endpoints. It leaves `routes` and `corridors` empty. Request an individual path when needed.

The four scene tables retain input order. Placements follow nodes then landmarks. Fragments follow tree preorder, visiting siblings in table order. Each container has one primary with ID `p:` followed by its ID. A single child without direct siblings shares the exact bounds of its parent. Both primaries keep their identity.

Each `LayoutLeaf` describes the space for one container's direct objects. A childless container gets its whole primary, even when empty. A mixed container gets a separate block with ID `b:` followed by the container ID, packed alongside its children. Composite containers with only child containers have no leaf. Leaves follow their owners' preorder. Join using `logicalContainerId` and `containerId`. Physical IDs live in their own namespace and can match user IDs. The generated block creates no entity, ground fragment, edge endpoint or interaction target. [Picking](picking-and-focus.md) a direct node returns its original ID, owner and primary.

## Supply an entire diagram

For one flat container with measured step text and known paths, use [`layoutDiagram(input, strategy)`](plan-diagrams.md). The strategy receives your input and `measure(text)`, and returns both the shapes and the ordered strokes of each connection. Pass its checked `PlanDiagram` directly to the engine. A shared segment has one ID across all its connections.

Choose the input by the kind of route you need. A [placed scene](spatial-snapshots.md#placed-input) can draw fixed `EdgeRoute` lines. A grid layout supports querying one physical path between endpoints. A plan diagram can show all authored paths together and highlight any subset by connection ID.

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

Both results borrow the original layout edge, including its direction, named ports, weight and metadata. The factory captures validated endpoints once during preparation so later `route()` calls never re-read external getters. The points are absolute ground coordinates in source-to-target order, even for an undirected edge. Each call produces an independent answer. An unknown ID throws. The factory checks physical ownership, addresses, integer footprints, spacing and occupied slots. Both `createEdgeRouter(layout)` and `packScene(layout)` check each portal link against the physical rectangles. The snapshot keeps enough geometry to derive these links again, so it needs no separate point arrays for them. The router rejects layouts with supplied paths. Use [explicit scene paths](spatial-snapshots.md#placed-input) for custom geometry. Both `strategl/layout` and `strategl` export the `EdgeRouter` and `EdgeRouteResult` types.

The first step leaves the source along its port's outward normal. The last step approaches the target from outside. A corner uses its named side. A raised port uses its plan position. An unnamed end uses the midpoint of the minimum-v side. Each object reaches the clear lane above its shelf. The router can go straight across this lane or use a clear column between rows. For separate regions it follows parent links to the lowest common physical ancestor. Each transit boundary has one portal half a unit from the left on its minimum-v edge. Coincident wrappers share the crossing. An addressed container uses its own exit through all coincident boundaries.

The router folds collinear runs and returns `blocked` without points if no usable path remains. Examples include an enclosing container connected to its descendant, a loop using the same entrance twice and a path that loses a required offset or a nonzero chunk section to rounding. Different ports on one object can form a loop. Edges can overlap and cross. A single portal can produce long detours even between nearby objects.

At large origins a fractional offset can round to a different position even inside the same face. A fractional exit must stay fractional after adding the world origin of the object and after encoding its chunk-local position as two Float32 words. Its recovered offset may differ by at most 2⁻²⁴ world units, allowing for decimal rounding. At chunk cuts the router checks both directions using the same interpolation and high and low Float32 words as the renderer.

Preparation takes linear space and at most O(N log N) time for the input records, including ports and edges. A request looks up one edge and two owners. It walks only their branches up to the meeting point. With h traversed links and s returned segments, expected query time and temporary space are O(1 + h + s). The headless check uses only the extreme cells of each segment. [Rendering](engine.md#highlight-one-edge) adds work proportional to the number of submitted sections. See [measurements and ADR 03 controls](edge-routing-measurements.md).

[Precomputed maps](precomputed-maps.md#trace-one-edge) use the same physical links and endpoint rules. The two terminal addresses select the relevant branches. A grouping step can partition a leaf or group siblings without adding a physical portal. A temporary entrance on an enclosing region is approached from inside, so the trace stays within the common ancestor. When the destination opens, the path extends to its real port. This does not turn an edge addressed to an enclosing container into a valid exact route.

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

Multi-cell objects keep their size and orientation on shelves above the unit grid. Their shelves use at least the width already reserved by unit rows. A one-unit lane surrounds each leaf's contents, separates the two fields and separates adjacent objects. These lanes remain open space. A leaf with `n` unit objects requests `n + max(minFreeSlots, ceil(n * reserveRatio))` slots. Rounding up to complete rows can leave extra slots. Set both reserve options to zero to disable the requested reserve. Zero capacity yields `grid: null`. The minimum size of an empty leaf is 3×3. For example, `minFreeSlots: 2` expands it to 5×3.

For a non-null `grid`, `occupied` counts the unit nodes and landmarks in that leaf. A fresh `layoutGraph` result fills the first `occupied` slots. A complete `GraphLayout` can have gaps anywhere. Both `packScene(layout)` and `createEdgeRouter(layout)` check that each unit object occupies a distinct slot of its owner and the count matches. Find free slots by comparing actual placements with the grid, including all positions in the final row.

Slots start at the world corner of the grid and advance in steps of two, reversing direction every row. To locate a zero-based index `i` in the range `0 <= i < grid.columns * grid.rows`, use

```js
const row = Math.floor(i / grid.columns);
const column = i % grid.columns;
const u = grid.u + 2 * (row % 2 ? grid.columns - 1 - column : column);
const v = grid.v + 2 * row;
```

## Weighted placement and progressive opening

The synchronous `layoutGraph` call runs both stages of the same calculation used by [the engine](engine.md). Only links between distinct direct objects of the same leaf influence placement. Each contributes in both directions. Parallel weights add in input order using binary64 arithmetic. An omitted weight contributes 1 and zero contributes nothing. Object ranks follow source order, with landmarks after nodes.

1. Begin each leaf at its lowest unused rank. Follow the strongest total link to another unused object, breaking ties by lower rank. Restart at the lowest unused rank when no such link remains. Use this walk to place multi-cell objects and distribute unit objects among 8-unit sub-cells aligned inside each occupied cell of the root [summary grid](spatial-summaries.md) (whether near 8-unit cells or bounded 16 × 16 far cells). Each group belongs to one leaf and one sub-cell inside a single root cell. Its member IDs and set of occupied slots are final. This determines coverage, open lanes and per-cell statistics before most units have individual positions.
2. Within each group, visit slots row by row from the upper left, reversing direction each row. Assign the greatest internal weighted degree first. For each later slot, choose the remaining member with the greatest sum of link weight divided by Manhattan distance to each already placed neighbor in the group. Lower rank wins ties, including the case with no edges. Because sub-cells are at most 8 × 8 units on a 2-unit slot pitch, every group has at most 16 unit objects and needs no positions from other groups.

For a progressive opening the group of the tallest visible shape runs early so that the overview can draw and pick the exact object. Tied heights favor the smaller string ID. The winner gets the same position it would get if its group ran last. A change of appearance can change which object appears in the overview without moving any objects.

The same ordered inputs and settings reproduce the geometry and physical IDs on the same platform. Changes to order, topology, dimensions or weights can move objects. An individual link has no guarantee of becoming shorter. See the [route comparison](opening-study.md#route-results) for costs on flat and nested trees.

`layoutGraph` throws synchronously on bad references, invalid geometry, non-finite weight sums, unsafe integer extents or an unrepresentable chunk count. Progressive opening reports graph data errors asynchronously through the engine's `failed` state or the `onError` callback on the [worker transport](worker.md#running-without-a-mounted-engine). Startup checks such as layout option validation run synchronously.

Layout measures subtrees iteratively and stores grid dimensions without allocating empty cells. Packing expands every primary into all intersecting chunks, including coincident wrappers. Budget memory for that separate step.
