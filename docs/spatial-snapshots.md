# Spatial snapshots

A headless producer can pack an explicitly placed graph, send its geometry to another thread, and update a single attribute at the receiver. The example builds 10,000 nodes near (1,000,000, −1,000,000), transfers their snapshot, then changes one node’s state by ID. Run it from the repository root after `make setup`.

```sh
make build package=strategl
make exec package=strategl command='node examples/transfer.mjs'
```

See the [runnable example](../packages/strategl/examples/transfer.mjs). Import operations from `strategl/layout`. Both `strategl/layout` and `strategl` export the TypeScript contracts.

## Placed input

For a tree without positions, pass the full result of [nested graph layout](graph-layout.md) to `packScene`. Choose the input according to which data the receiver needs.

| Input | Snapshot | Behavior |
| --- | --- | --- |
| `packScene(layout)` | Physical `leaves` and `branches` | Applies [placement rules](graph-layout.md#placement-modes) to shared edges and supports on-demand routing |
| `packScene(layout.scene)` or another `PlacedScene` | Both arrays empty | Uses the supplied rectangles and any explicit paths. Touching rectangles alone imply no contacts. |

The mounted [local detail pyramid](spatial-summaries.md) uses the packed fragment indices and original row addresses. Its technical groups, resident pages and camera history live outside the snapshot.

`packScene(scene)` accepts ordered tables of containers, nodes, landmarks and edges, plus their explicitly supplied geometry. A container names its parent, with `null` at a root. Container, node and landmark IDs share one namespace. Edge, fragment and corridor IDs each have their own namespace. A node or landmark belongs to a container and has one placement in its primary fragment. Give each node and landmark its own record. Multiple records can share a `footprint` pair. Each primary names its logical container and its spatial host (the parent, or itself at a root). Input can contain any finite nesting depth and direct leaves alongside child containers.

World coordinates use binary64 numbers. The global plan axes `u` and `v` have equal scale. Object placement specifies the lower corner and a nonnegative `baseZ`. The two footprint spans default to `[1, 1]`. Explicit placements accept positive, finite world spans up to 4,294,967,295, including fractional sizes such as `[1.5, 0.75]`. Both ends must remain distinguishable in world coordinates and after chunk-local Float32 rounding. The [grid strategy](graph-layout.md) requires integer slot counts. A fixed, nonnegative `heightEnvelope` covers the object's visual states. A port has an owner-local ID, local `(u, v, z)` and one named side. Far faces and corners are inclusive. At a corner the side selects the exit direction. An edge records its ordered ends, optional owner-local port IDs, direction, weight and an optional metadata record with scalar values. A container end addresses its primary fragment's port. Optional edge routes and corridors supply separate nonzero orthogonal polylines at ground level. For each end with a named port, the first point (source) or last point (target) of an explicit route must equal the port's world plan coordinates. Compute these in binary64 by adding the local port offsets to the owner's lower corner. This also applies to raised ports and undirected edges. Moving an owner or a port requires updating that end of its route before packing. Ends without a port ID can use any point on the plan.

`buildFlatScene({ nodeCount, seed, origin })` supplies a reproducible flat fixture with row corridors, short routed edges, 1×1 and 3×1 nodes and a separate 3×2 landmark. Defaults are 100 nodes, seed 0 and origin (0, 0). The fixture supports 100 through 10,000 nodes and a Uint32 seed. The builder rejects origins at which the entry port loses its half-slot offset at local Float32 precision. Custom producers can pass their own ordered inputs to `packScene`.

## Save an arrangement

For [editable grid scenes](engine.md#move-swap-and-restore-nodes), keep the complete input snapshot as the base. Assign a nonempty `baseKey` to that exact layout, including ordering, geometry and layout settings. Reuse that key when reopening the same base. When the input changes, assign a fresh key and [reconcile saved positions](#reconcile-saved-positions) before installation.

Import `NodeSlot`, `NodePlace`, `NodePosition`, `LayoutPatch`, `PlacementState`, `PriorPlace`, `PlacementStep`, `PlacementSteps`, `LayoutTransaction`, `ReconcilePlacementOptions`, `PlacementClaim`, `PlacementPruned`, `PlacementConflict`, `PlacementUndoFailure`, `PlacementReconciliation`, `PlacementErrorCode` and `PlacementError` from `strategl/layout` or directly alongside `PlacementEditor` from `strategl`. A slot records the lower corner in integer world units relative to the primary fragment of `explicitContainerId`. For an owner with child containers this offset includes the position of its direct field. Projection, screen size, chunk addresses and row order play no part in the slot.

Save the state from `engine.placement.save()` and the last accepted move or swap transaction together in one JSON record. Store `null` in place of the transaction after undo.

| State field | Meaning |
| --- | --- |
| `baseKey` | Host identity of the input layout |
| `revision` | Safe integer starting at zero, increasing once per move, swap or undo |
| `patch.nodePins` | One `NodePosition` per pinned node, including pins at the original slot |
| `automaticSlots` | One `NodePosition` per unpinned node away from its original slot |
| `undoOf` | One or two prior places in participant order, or `null` when there is no undo |

Both position arrays are required, even when empty. Each row adds `nodeId` to a slot. The editor sorts each array by ID in code unit order. Saving costs O(k log k) for k stored positions. An automatic node drops out of `automaticSlots` when it returns home. Moving it by hand pins it, even at its original position.

A transaction records the `baseKey` and resulting `revision`. Its `forward` and `inverse` arrays each hold one step for a move or two for a swap, with the initiator first in both directions. Each step contains `nodeId`, `from` and `to`. Each place includes a `slot` and an independent `pinned` flag. The inverse exchanges `from` and `to` for each participant. Each `undoOf` row retains the ID and `from` of the corresponding forward step. When storing edits incrementally, apply all steps together and update the revision and undo binding in the same write.

To reopen, pass the saved state as `placement.initial`. Installation vacates the original slots for the union of both arrays before checking their destinations together. A key mismatch, duplicate, conflict, invalid record or inconsistent undo binding throws a `PlacementError` (`code: 'invalid-initial'`, subclass of `RangeError`) before the new installation takes effect. The host owns the authenticity of the record. The editor verifies the separate transaction when you call `undo`. It reserves one safe revision for undo before accepting a new move or swap.

The mounted editor owns its working positions. Base geometry, its revision, and separate spatial and routing indices built from that snapshot keep describing the input. Public snapshot addresses in interaction events, `getTarget`, `pickPresented` and `AttributePatch` identify the original record and chunk, even when a node crosses a chunk boundary. Read current positions from the editor and current world bounds from `getTarget`. Patches still advance the original chunk's attribute revision. Undo changes only placement and preserves later attribute edits.

A move updates the working bounds of the source and destination chunks. Each row stores a Float32 height. If a taller object determined the original chunk maximum, the exact height of a shorter row may be unknown. The editor allows up to half a Float32 step above that row's stored height for culling. When the original members return, the editor reuses the original bounds.

## Reconcile saved positions

Use `reconcilePlacement(snapshot, options)` from `strategl/layout` when the application replaces a complete grid. Supply a new `packScene(layoutGraph(graph))` snapshot, its `baseKey`, the previous `state` and the previous `transaction` or `null`. The call is synchronous and works in Node without an editor or the old snapshot. It returns an immutable, JSON-serializable proposal. [Install the accepted pair](engine.md#replace-the-data-under-an-arrangement) on that same snapshot. To decline, simply keep the current scene and record.

Use records from the same document. The application must verify their origin, keep IDs stable and never recycle an ID for a different object. Assign a fresh key to each update, even when returning to an earlier dataset. A key alone cannot establish authenticity. Pass `fixedNodeIds` to protect specific nodes at their new base positions. This optional array must contain unique node IDs from the new snapshot. Command permissions such as `canMove` are independent.

Each saved position requests one slot relative to its explicit owner. Manual pins take priority. If several pins compete for one eligible slot, all lose and leave that slot open to automatic requests. Automatic requests may form cycles or chains ending in a vacancy. A stationary occupant blocks an automatic request and any dependent chain. Only a pin can displace an otherwise stationary node. Within each owner, displaced nodes in ID order take vacated base slots in [grid order](graph-layout.md#spacing-and-free-cells), skipping any slots claimed by other nodes. Landmarks, larger objects and protected nodes stay at their new base positions. Unrecorded automatic positions come from the new layout.

The result is a `PlacementReconciliation`. Each request appears once in the first three lists below as a `PlacementClaim` (`{ nodeId, place }`) with a reason when rejected (`PlacementPruned` or `PlacementConflict`). The last swap can also imply one automatic request. If the partner returned to its original base and has no saved row, its destination is the initiator's prior slot.

| Field | Meaning |
| --- | --- |
| `applied` | Retained `PlacementClaim` entries, including automatic ones that now match the base |
| `pruned` | `PlacementPruned`: no such ID (`missing`), different kind or size (`unsupported`), changed container (`reparented`) or lost slot (`outside`) |
| `conflicts` | `PlacementConflict`: protected participant or fixed/unit-landmark target (`fixed`, with `occupantId: null` when `nodeId` itself is protected or the blocking ID otherwise), equal claims (`contested`) or blocked automatic request (`occupied`, with the blocking `occupantId`) |
| `displaced` | All final automatic differences from the new base, as steps from base to result. These include applied automatic requests away from base. |
| `state` | Strictly reopenable state with the new key and unchanged revision. The cleaned pins are in `state.patch.nodePins`. |
| `transaction` | The single operation rebound to the new key, or `null` |
| `undoFailure` | `PlacementUndoFailure` explaining why undo could not carry over, or `null` for success or no history |

Report lists and position arrays use ID order by JavaScript string comparison. Transaction steps keep participant order. Identical inputs produce the same result regardless of the order of the saved rows. Reordering the graph itself can change its base layout.

Invalid arguments or an unsuitable snapshot throw `RangeError`. The function rejects `baseKey === state.baseKey`. The application ensures uniqueness across earlier updates. The `transaction` field is required even when there is no operation; omitting it or passing `undefined` throws `RangeError`, so pass `null` when there is no undo. A malformed state, duplicate node ID across either section or inconsistent undo binding throws `PlacementError` with code `invalid-initial`. A `null` or mismatched transaction affects only undo.

The snapshot and input record stay unchanged. Allow for a complete snapshot validation on each update and O(n + k log k) placement work for n objects and k requests. For large inputs, plan this work outside the frame loop.

## Chunk ownership and precision

The grid has a side of 16 world units. On either axis the boundary at index `i` is `scene.origin[axis] + i * 16`. A point on a boundary belongs to the cell on its positive side. Each node or landmark lives entirely in the chunk containing its lower corner. Its footprint and ports can extend beyond that cell. Ground rectangles and path spans split at interior grid boundaries. A piece belongs to the cell containing its lower endpoint on each varying axis. The source span index and increasing subinterval preserve traversal order even for a span that runs toward lower world coordinates.

Packing materializes the entire input's geometry in memory. A ground rectangle produces one row per covered grid cell, and every path segment produces one row per cell it crosses. Overlapping inputs contribute separate rows even when they share a chunk. Custom producers accepting external data should bound this expansion before packing. The format's integer limits check representability, while available memory depends on the host.

Use the **physical bounds** of each chunk for spatial queries. These closed world-space bounds include complete objects, ports, ground and line endpoints, including conservative extrema after local rounding. A horizontal or vertical line may have equal bounds on one axis. A fragment's bounds include its ground, direct objects and spatially hosted child fragments. `bounds.maxHeightZ` includes the full vertical envelope.

A chunk stores a `Float64Array` origin in `[u, v, z]` order, with z origin 0. Its local coordinate columns store `Math.fround(world - chunkOrigin)`. Subtracting before narrowing preserves small local details such as 1/64 at ±1,000,000. Arbitrary decimal offsets can still round in binary32. Keep the CPU input for full-precision edits. Packing rejects non-finite coordinates, unsafe cell indices and geometry whose positive extents collapse in the chosen representation.

## Reading the snapshot

`SceneSnapshot` uses schema version 5 for structured cloning within one package version. Readers reject other versions and require both `leaves` and `branches` arrays. Chunks are sorted by numeric `(cellU, cellV)`. Rows within a table follow input order. For identical ordered inputs, metadata and column bytes are deterministic on the same platform. A layout with a single leaf or only unary wrappers has no branch records. The columnar progressive producer leaves both arrays empty.

The records are plain cloneable data and add no transferable buffers. Packing checks the supplied parent links and the complete ordered set of contacts against the physical rectangles. The snapshot keeps the contacts and can reconstruct the parent links. Opening, indexing or installing a snapshot validates the topology even when routing is disabled, since the renderer uses the same contacts. Use `openSnapshot` or `buildSpatialIndex` to validate a received snapshot. Picking with an existing index and collecting a transfer list check only the data they need.

| Chunk table | One row represents | Columns |
| --- | --- | --- |
| `nodes`, `landmarks` | A whole object | `entityIndex` into the corresponding metadata table, `fragmentIndex`, local `u, v, baseZ, heightEnvelope`, physical `spanU, spanV` |
| `ground` | A clipped ground rectangle | `fragmentIndex`, local `minU, minV, maxU, maxV` |
| `corridors`, `edges` | A clipped line section | `pathIndex` into `corridorIds` or `edges`, `spanIndex` into `corridorSpans` or `edgeSpans`, binary64 interval `t0, t1` |

[On-demand routing](graph-layout.md#route-one-edge) keeps the base snapshot free of static paths while retaining physical leaves and contacts. Passing `routing: true` on `mount` or `setScene` builds the route index directly from that validated snapshot without keeping a separate `GraphLayout`. A routable grid has one chunk per cell covered by the root, ordered by `cellU` then `cellV`. Each chunk contains ground and owns exactly the objects whose lower corners lie in its half-open cell. A highlighted edge has its own temporary overlay sections and leaves all packed columns unchanged. Authored routes and corridors in a direct scene remain ground geometry.

The source span tables store world-space `startU, startV, endU, endV` and the accumulated world distance at each span's start in Float64. Absolute route points have the precision of world-space Float64 coordinates. At `2^52`, adding a port offset of `0.25` to a world coordinate rounds away the offset, while the port drawn in chunk-local coordinates retains it. The half-open range for each path is `[offsets[pathIndex], offsets[pathIndex + 1])`. An unrouted edge has an empty range. A complete span uses `[0, 1]` and sections meeting at a chunk boundary share the same parameter there. Adjacent spans within the path provide the directions at joins. For a closed path, the first and last spans meet at the repeated endpoint. Index construction checks that ground rectangles and path sections match their owning cells and cover their source geometry without omissions or duplicate sections.

Indices and path offsets use Uint32. Footprint spans use Float64. Object positions, height envelopes and local ground geometry use Float32. Chunk origins and table columns share snapshot-wide pooled backing buffers per table kind across chunks so large snapshots transfer a small fixed number of `ArrayBuffer`s. Source span columns share a buffer separate from their path offsets. Empty chunk tables with the same columns can share views within one snapshot. Separate packs own separate buffers. Metadata retains logical IDs, parent and fragment assignments, landmark kinds, raw attributes, port definitions and edge semantics. The arrays and bounds belong to the snapshot. Treat them as read-only and use the owner handle for mutations.

`packScene` and structured cloning produce ordinary data fields. When constructing a `SceneSnapshot` by hand, use own data properties for container, node and landmark IDs, corridor ID entries, fragment IDs and their logical container IDs, and all geometry and attribute revisions. Validation rejects getters on these fields without invoking them. Keep table references stable throughout installation and use. Store the rows of these tables, including the chunk list, in ordinary array slots so the engine can recheck them without calling host code. This lets the engine check the identity and revision of a prepared scene immediately before installation.

For parallel edges, look up each edge ID in the metadata table. Use its own offset range and order sections by `spanIndex` and `t0` within that range. Identify an endpoint by edge ID and end (source or target), even when several edges share an object or port. A crossing does not create an edge.

## Transfer and updates

Pass the snapshot and `getTransferList(snapshot)` to `structuredClone` or a worker's `postMessage`. The same `getTransferList()` helper also accepts a `SpatialIndex`. The list includes each owned backing buffer once. Transfer detaches the sender's buffers. The canonical input remains usable for a new pack.

At the receiver, `openSnapshot(snapshot)` builds a local ID-to-row index once. Keep the original chunks and entity records attached and use the handle for edits. An edit replaces the entity’s `attributes` field with an own data property on the first write. Each chunk must store `attributeRevision` as its own numeric data property. Keep both fields writable for edits. `patchAttribute(id, key, value)` updates one raw string, finite number or boolean on a node or landmark. It uses copy-on-write, so the first change copies the entity's attributes and subsequent updates to fixed-size keys take constant time on average. Re-read `entity.attributes` after patching. A change returns `{ chunk, kind, row, key, geometryRevision, attributeRevision }`. Only the owning chunk's attribute revision advances. An equal value returns `null`; invalid targets, reserved structural keys and invalid values throw before mutation. The geometry buffers and bounds keep their identities. `ChannelMapping` declares how a visual pack may interpret an attribute as height, stage, color or indicator.

Use `readAttribute(entity.attributes, mapping.attribute)` to read user-defined keys. It reads only own enumerable properties and returns `undefined` for an absent field. The same operation accepts optional edge metadata. For example, an absent `constructor` returns `undefined`, and an explicitly supplied `constructor: false` returns `false`.

A structural edit to the base, including a change to the envelope, requires packing the edited input with `packScene(scene, { geometryRevision: previous.geometryRevision + 1 })`. Each new snapshot starts its chunk attribute revisions at zero. Row addresses apply only to the snapshot that produced them.

Use [the spatial index](picking-and-focus.md) to query visible chunks and pick scene entities. It transfers separately and can be reused across attribute patches.

## Caching a completed graph

A [progressive graph installation](engine.md#opening-an-in-memory-graph) can reuse its complete geometry, summary tree and matching indices. Supply `onSnapshot(snapshot)` on the graph source to receive an opaque, structured-cloneable `GraphSnapshot` (`format: 'strategl.graph.2'`, `version`) after a successful `ready` frame. The engine builds independent wire buffers in scheduled slices and stops on replacement, revocation or disposal. Keep that copy under the same authorization as the input. If background saving fails, `onGraphState` emits another event with `stage: 'ready'` and a diagnostic `reason`. The graph remains usable.

To reuse the snapshot, supply it as `initialSnapshot` along with the entire current input and version. Synchronously inside `mount` or `setGraph`, the engine checks the format (`strategl.graph.2`) and all five version fields and clones only the fixed set of pooled backing `ArrayBuffer`s and view descriptors (O(1) object work, so the host may immediately transfer or discard its own snapshot buffers). Metadata cloning, SHA-256 verification, and structural/index validation run asynchronously without blocking the caller.

A restored graph still borrows nested `attributes`, `ports` and `edges` from the `input` supplied to `mount` or `setGraph`. Keep that input immutable for the entire installation, including after `ready` and `onSnapshot`, until replacement, revocation or disposal.

A fingerprint covers the complete ordered input, normalized layout options and declared `WorldPack` fields captured at compile time (extra host methods are ignored and post-mount mutations to raw pack objects do not drift). Sharing an input record or array has the same effect as supplying separate copies with equal values. A checksum binds the fingerprint and version to the compact columnar wire payload, including index metadata, view tags, and typed bytes. It hashes each typed view and backing buffer consistently, preserving shared references through `structuredClone`.

The browser computes SHA-256 over fixed-capacity pages of typed, length-delimited values, then hashes the ordered page digests. Object keys are sorted, strings retain their UTF-16 code units and numbers retain binary64 precision. After checksum verification, the engine decodes the columnar wire payload and validates snapshot structure, attached buffers, spatial and overview indices, region hierarchy partitioning, peak addresses, and cell run bounds. Only the detail index carries `chunkCount`; an overview index with that field is invalid. Skipping `initialSnapshot` and `onSnapshot` avoids all caching work.

On a mismatch, a detached buffer or unavailable Web Crypto, the engine discards the cached result and reports a reason while computing from the authorized input. Successful reuse reports `execution: 'snapshot'` and starts no worker. The checksum detects accidental substitution or damage in a trusted cache. The host authorizes the input, changes the keys and deletes stale copies on revocation. Never relabel an old result with new permissions.
