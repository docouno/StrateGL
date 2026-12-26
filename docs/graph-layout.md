# Nested graph layout

Use `layoutGraph(graph, options?)` from `strategl/layout` to place a tree without a camera, theme or browser. It returns a `GraphLayout`. Read `leaves` for direct objects and `branches` for sibling contacts. Pass the whole layout to [packScene](spatial-snapshots.md) when you need chunks for indexing, transfer or display with on-demand routing.

```js
import { layoutGraph, packScene } from 'strategl/layout';

const graph = {
  containers: [
    { id: 'root', parentId: null },
    { id: 'child', parentId: 'root' },
  ],
  nodes: [{ id: 'direct', containerId: 'root' }],
  landmarks: [{ id: 'marker', kind: 'fixture', containerId: 'root', footprint: [3, 2] }],
  edges: [{ id: 'cross', source: { entityId: 'direct' }, target: { entityId: 'child' }, directed: true }],
};
const layout = layoutGraph(graph);
const snapshot = packScene(layout);
```

The [complete Node example](../packages/strategl/examples/nested-graph.mjs) adds a wrapper, a second group and an edge between named ports. Run it from the repository root after `make setup`.

```sh
make build package=strategl
make exec package=strategl command='node examples/nested-graph.mjs'
```

Open [Workbench](workbench.md) at `/?scene=nested-graph&mode=plan` to inspect the same input. The example runs all three placement modes and prints the original owner `root`, primary fragment `p:root`, physical block `b:root` and one free cell. The block is 5×6. Relative to its corner, the marker starts at (1, 1), the direct node at (1, 4) and the free cell at (3, 4).

The example also prints the route, total length and turns. With the default spacing the line leaves (3.5, 6), follows the free lane at u = 1.5 and reaches (3.5, 22) in 21 units and four turns. The touching modes move the target to (3.5, 14). The continuous route takes 11 units and the docked route takes 13, each with four turns.

## Placement modes

Choose how each parent places its immediate children. A mixed parent counts its block of direct objects as one more child. The default is `separated`. Change the placement by calling `layoutGraph` again with the same graph.

```js
const docked = layoutGraph(graph, { placementMode: () => 'docked' });
const mixed = layoutGraph(graph, {
  placementMode: (parent) => parent.id === 'root' ? 'docked' : 'continuous',
});
const next = packScene(mixed, { geometryRevision: 2 });
```

| `PlacementMode` | Siblings | Crossing between neighbors |
| --- | --- | --- |
| `separated` | Each rectangle keeps its outline and a gap | Follow the free lanes between shelves |
| `continuous` | Rectangles touch on a continuous field without internal outlines | Cross anywhere strictly inside a shared interval |
| `docked` | Each shared interval has one wall | Cross at the central portal |

`LocalLayoutOptions` extends `LayoutOptions` with `placementMode?: (parent: Container) => PlacementMode`. The synchronous selector receives a frozen `{ id, parentId }` once per parent with at least two physical children, in tree preorder. It skips leaves and unary wrappers. Each decision applies to one level. Returning an unsupported value, returning a promise or throwing aborts the layout. Packing and rendering use the recorded decisions.

Changing only the placement can translate or resize groups. Objects keep their owners, local ports, orientation and positions relative to their **physical leaf**, including a direct block. A container port must still lie on its declared face after resizing. Switching between `plan` and `isometric` uses the same snapshot. Try [Placement modes in Workbench](workbench.md#placement-modes) to follow a named edge through both changes.

The selector is local to `layoutGraph`. Progressive graphs, [Worker runs](worker.md) and [precomputed builds](precomputed-maps.md) use `separated` and reject a defined `placementMode`, even a selector that always returns `'separated'`. Omit the option for these inputs.

## Physical connections

`GraphLayout.branches` holds one `LayoutBranch` per branching parent in preorder. Each has a physical `parentId`, its `mode` and a sorted `contacts` array, empty for `separated`. A shared edge of positive length between physical siblings gives one `LayoutContact`. Corners alone and coincident wrappers give none. A T junction splits the edge into separate contacts. Open pockets between shelves belong to the parent.

Contact coordinates are relative to the parent. For `axis: 'u'` the maximum-u face of `beforeId` meets the minimum-u face of `afterId` at `u = at` along `start ≤ v ≤ end`. For `axis: 'v'` exchange u and v. Contacts sort by `axis`, `at`, `start` and `end`. A docked contact stores one shared `portal` at the midpoint. A continuous contact stores `portal: null`. For example, two siblings meeting at `u = 7` from `v = 2` to `5` share the docked portal `{ u: 7, v: 3.5 }`.

`GraphLayout.portalLinks` describes a reference connection from each physical child to its parent. The router checks these records and chooses its own crossing points for the requested endpoints. The root has no outgoing link. `childId` and `parentId` identify physical rectangles, using the primary's `fragmentId` or a direct block's `id`. Each link stores Float64 offsets from the parent's top left and ends at `(0.5, 0)`. Coincident rectangles share that single point.

- For separated shelves the link from a child at `(x, y)` starts at `(x + 0.5, y)` and runs along the free lane at `y - 0.5` to the left inset at `u = 0.5`.
- For touching shelves the link follows the row edge at `y` to the same inset. If a contact covers the nominal exit from above, the link starts at that contact's midpoint.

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

Pass the complete result of `layoutGraph`, including `leaves`, `branches` and `portalLinks`, to `createEdgeRouter`. Keep that layout and its borrowed records immutable. The [Node example](../packages/strategl/examples/nested-graph.mjs) routes the edge from the direct block to its sibling.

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

Both results borrow the original layout edge, including its direction, named ports, weight and metadata. The factory captures validated endpoints once during preparation so later `route()` calls never re-read external getters. The points are absolute ground coordinates in source-to-target order, even for an undirected edge. Each call produces an independent answer. An unknown ID throws. The factory checks physical ownership, addresses, integer footprints, spacing and occupied slots. Both `createEdgeRouter(layout)` and `packScene(layout)` check every branch, contact and portal link against the physical rectangles. The snapshot keeps enough geometry to derive these links again, so it needs no separate point arrays for them. The router rejects layouts with supplied paths. Use [explicit scene paths](spatial-snapshots.md#placed-input) for custom geometry. Both `strategl/layout` and `strategl` export the `EdgeRouter` and `EdgeRouteResult` types.

The first step leaves the source along its port's outward normal. The last step approaches the target from outside. A corner uses its named side. A raised port uses its plan position. An unnamed end uses the midpoint of the minimum-v side. The route stays inside the lowest common physical ancestor of the two ends. An addressed container must leave by its port, crossing any coincident wrappers together. A direct block counts as a physical region.

Each parent sets the crossing rule at its own level, including inside any region visited in transit.

- `separated` uses known free lanes in the leaves and between siblings. The path avoids unrelated child rectangles. For an ungrouped parent, both branches can use the bounds of all its children, including a separate block of direct objects. With grouped children the router uses the outer shelf bounds and the two physical paths. Space that could hold an unknown sibling stays closed. Loading unrelated parts of a precomputed map cannot change the path.
- `continuous` admits a perpendicular crossing anywhere strictly inside a contact.
- `docked` admits a perpendicular crossing only at the contact's portal. The visible gap marks that one point. A port must align with the door in owner coordinates to reach it without a turn. Rounding the world position onto the door axis gives no permission to cross. Following a wall, slipping through a corner or using the end of an interval at a T junction would violate the crossing rule.

In either touching mode, a path may visit a third sibling, enter a free pocket or cross an unshared edge into the parent's open space. These rules also apply to a container port that starts or finishes a path on a contact. An exposed corner can point out between two empty areas. The normal cannot run along a neighboring room or touch the other addressed container at its starting point.

[Prisms](spatial-summaries.md#shared-edges-in-local-scenes) marks an exposed edge with a thin outline. Grid guides run underneath walls even across chunk boundaries.

For example, a single horizontal segment can cross two aligned doors if there is a clear lane between them. Occupied footprints and reserved slots both obstruct a route. Filling that lane can move the route outside the row even when both endpoints stay fixed.

The router checks a direct path first. On a map with contacts, it also tests where perpendicular port normals meet or where two half-unit approaches reach the same lane. For longer paths it builds local lanes along a connected sequence of regions and gaps. Parallel approaches can reach a common lane at different distances from the ports, including between rows of large footprints.

To reach a free margin or an interior gap, the router can also turn on one or both port normals before entering that lane. This can shorten a detour between perpendicular ports or recover a path when a half-unit inset loses precision. The router checks each segment against just the shelves it crosses. If the first lane is blocked, the router checks how far each normal can reach and projects obstacles and closed walls onto the remaining interval. It finds the nearest clear lane by sweeping those intervals in order. A grid contributes its bounds and slot pitch, regardless of the number of reserved slots. The router compares complete paths by Manhattan length plus the number of turns. It favors fewer turns at equal cost. The search covers a bounded selection of alternatives and offers no global shortest-path guarantee. Reversing the endpoints reverses the points. Different edges may overlap or cross.

Collinear runs fold into one segment, including runs through several portals. A path between different objects has no loops or self-contacts. Distinct entrances on one object can support a loop, including two normals at the same corner. The router returns `blocked` without points for an unusable entrance, an enclosing container connected to its descendant, a loop using the same entrance twice or a route that loses a required offset or nonzero chunk section to rounding.

At large origins a fractional offset can round to a different position even inside the same face. A fractional exit must stay fractional after adding the world origin of the object and after encoding its chunk-local position as two Float32 words. Its recovered offset may differ by at most 2⁻²⁴ world units, allowing for decimal rounding. Near the binary64 limit the router computes insets in local coordinates. Only the actual turns of a folded run need to survive conversion to world coordinates. When a half-unit inset disappears, approaches can extend across a proven free strip to reach a representable turn. Such strips include parent margins, clear space beyond the grid and gaps where no additional sibling fits. At chunk cuts the router checks both directions using the same interpolation and high and low Float32 words as the renderer.

Preparation takes linear space and at most O(N log N) time for the input records, including ports and edges. A request looks up one edge and two owners. With separated branches throughout, expected query time and temporary space are O(1 + h + s) for h links up to the common ancestor and s returned segments. The headless check uses only the extreme cells of each segment.

Contact maps add work for the actual region, contact and obstacle records examined, including rejected crossings. A ray can cross 127 shared edges in one segment. The index locates contacts along a side by binary search. The router checks access to the outer lane before walking a row. At each blocked approach, the walks turn toward the destination if it lies beyond the side. If it projects onto the side, they try opposite ends of the obstruction. Empty tiles share crossing points at open subdivisions. An interior pocket still needs a way out.

Walks favor opposite axis orders, advancing one transition attempt each. When an addressed room or an unusable contact blocks a crossing, the router tries both orders from each end. A room and its coincident wrappers count as one obstacle, whichever wrapper owns the port. If all the router needs is a way to the outside, it also tries each straight exit. This keeps a short approach from waiting for a long detour in the other direction.

A common free side already connects the ends. With a blocked crossing, access to different free sides also gives a way around the obstruction. In either case each walk gets up to 16 attempts for an interior shortcut, matching the two extreme intervals checked on each of four sides in both regions. Otherwise the walks continue until one connects the regions or exhausts the reachable area. After a connection around a blocked crossing, the other walks can take one more step within the budget. This lets a short path around the opposite corner compete with a detour around a large room. When a walk reaches the outside, the router compares the exposed sides of the last region. If an entrance already opens onto that margin and an obstacle blocks the approach, the router can also try an inward shortcut from the entrance. The same 16-attempt budget applies, and the shortcut stops if it returns to the margin. The length of a connection between interior regions bounds further probes toward other exits.

When a half step disappears at a large origin and local lanes fail, the router searches the representable free intervals from both ends. The searches alternate one interval at a time, including blocked crossings. This lets one end connect while the other is still checking a subdivided side. Both searches start between the two approaches and widen as needed. On each axis the first expansion considers the nearest interior exit of the two known free regions. Where half steps disappear, it starts with one unit. A narrow crossing can carry a straight segment even when it offers no place to turn. A port projection anywhere strictly between two slots stays on its exact line. The router uses the grid pitch to skip whole runs of slots. It can visit the whole reachable area before reporting a blocked route.

The number of regions and free areas explored bounds the search for a cheaper common lane. When there is no existing path, the sweep can examine every record intersecting the two approaches and the strip between them. Sorting K exclusion intervals costs O(K log K) time and O(K) temporary space.

[Rendering](engine.md#highlight-one-edge) splits the final path into chunk sections and accounts for visible wall openings. See [measurements and ADR 03 controls](edge-routing-measurements.md).

[Precomputed maps](precomputed-maps.md#trace-one-edge) use separated shelves and their physical links. The two terminal addresses select the relevant branches. A grouping step can partition a leaf or group siblings without adding a physical portal. A temporary entrance on an enclosing region is approached from inside, so the trace stays within the common ancestor. When the destination opens, the router recomputes the path to its real port. This does not turn an edge addressed to an enclosing container into a valid exact route.

## Spacing and free cells

All corners and spans use absolute world units with equal scale on both axes. Coordinates identify lower corners. The grid uses integer units. Use [explicit placements](spatial-snapshots.md#placed-input) for fractional object sizes. A unit footprint occupies one world unit and adjacent slot origins are two units apart. Pass `lod: { maxInstances: 32_000 }` when mounting the packed scene for [adaptive detail](spatial-summaries.md). The engine groups packed rows by their primary and spatial position. A direct block and child containers can expand independently.

| LayoutOptions field | Default | Meaning |
| --- | --- | --- |
| `origin` | `{ u: 0, v: 0 }` | Root corner and chunk grid origin, both coordinates safe integers |
| `gap` | 4 at the first branch, then 2 | Positive integer between separated siblings |
| `padding` | 2 at the first branch, then 1 | Positive integer around the group of siblings |
| `reserveRatio` | 0.1 | Finite nonnegative fraction of the number of unit objects in each leaf |
| `minFreeSlots` | 1 | Nonnegative integer minimum reserve per leaf |

Explicit padding applies at every branch. A positive `gap` applies only at separated branches. The other modes use zero internal spacing automatically and still reject `gap: 0`. Wrappers add no spacing and consume no branching level. At each branch the layout sorts rectangles by descending height then width, retaining input order for ties with the direct block last among equals. It tries five [shelf widths](adr/003-recursive-packing.md) and scores actual area with a penalty for a long side.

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

1. Begin each leaf at its lowest unused rank. Follow the strongest total link to another unused object, breaking ties by lower rank. Restart at the lowest unused rank when no such link remains. Use this walk to place multi-cell objects and divide unit objects into groups. Group occupied slots by their lower corners in 8 × 8 cells starting at the physical leaf's corner. Visit the cells in order of first appearance when scanning slots by increasing v, then u. Give each cell the next consecutive ranks from the walk, one per occupied slot.
2. Within each group, visit slots row by row from the upper left, reversing direction each row. Assign the greatest internal weighted degree first. For each later slot, choose the remaining member with the greatest sum of link weight divided by Manhattan distance to each already placed neighbor in the group. Lower rank wins ties, including the case with no edges. The two-unit pitch limits a group to 16 objects.

The [root summary grid](spatial-summaries.md) is independent of these local cells. A progressive opening assigns the group containing the tallest visible shape early, along with every group whose slots span multiple root cells. This gives the overview exact per-cell totals and a pickable peak while other placements can wait. Tied heights favor the smaller string ID. The winner gets the same position it would get if its group ran last. A change of appearance can change which object appears in the overview without moving any objects.

The same ordered inputs and settings reproduce the geometry and physical IDs on the same platform. Changes to order, topology, dimensions or weights can move objects. An individual link has no guarantee of becoming shorter. See the [route comparison](opening-study.md#route-results) for costs on flat and nested trees.

`layoutGraph` throws synchronously on bad references, invalid geometry, non-finite weight sums, unsafe integer extents or an unrepresentable chunk count. Progressive opening reports graph data errors asynchronously through the engine's `failed` state or the `onError` callback on the [worker transport](worker.md#running-without-a-mounted-engine). Startup checks such as layout option validation run synchronously.

Layout measures subtrees iteratively and stores grid dimensions without allocating empty cells. Packing expands every primary into all intersecting chunks, including coincident wrappers. Budget memory for that separate step.
