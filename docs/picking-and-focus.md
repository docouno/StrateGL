# Picking and focus

For a local snapshot, build a spatial index once for each packed geometry revision. Use the same snapshot and camera view for rendering and hit testing.

```ts
import {
  compileWorldPack,
  createInteractionController,
  createViewportCamera,
  pick,
  Prisms,
  queryFrustumChunks,
} from 'strategl';
import { buildFlatScene, buildSpatialIndex, packScene } from 'strategl/layout';

const snapshot = packScene(buildFlatScene());
const index = buildSpatialIndex(snapshot);
const camera = createViewportCamera({ widthCss: 800, heightCss: 600 });
const world = compileWorldPack(Prisms);
const interaction = createInteractionController({ snapshot });
const visibleChunks = queryFrustumChunks(index, camera);

const hit = pick({ snapshot, index, camera, world, xCss: 400, yCss: 300 });
interaction.applyHoverHit(hit);
interaction.applyClickHit(hit, 'replace');
```

## Read a mounted frame

An ID can be resident while a summary or a nearer object covers its anchor. On a mounted map, query the exact presented frame before showing a connection, badge or box selection. The engine exposes the presented target geometry directly without requiring a separate host-side spatial index or `WorldPack` lookup.

```ts
import { createViewportCamera, type Engine } from 'strategl';

function visibleExactCenter(engine: Engine, id: string) {
  const view = engine.getPresentedCamera();
  if (!view) return null;
  const target = engine.getPresentedTarget(view.frameId, id);
  if (!target || target.kind === 'container' || target.representation !== 'exact') {
    return null;
  }
  const camera = createViewportCamera(view);
  const point = camera.project(target.anchor.u, target.anchor.v, target.anchor.z, { x: 0, y: 0 });
  const hit = engine.pickPresented(view.frameId, point.x, point.y);
  return hit?.kind === target.kind && hit.id === id ? point : null;
}
```

- **`engine.getPresentedTarget(frameId, id)`** returns a frozen `PresentedTarget` (`PresentedContainer | PresentedObject`) or `null` when the frame is stale, the view is unavailable, or `id` is not presented on the active detail view (including during a blend).
  - A `PresentedContainer` carries `kind: 'container'`, `id`, `parentId`, `state: 'summary' | 'open'`, ground-center `anchor` (`z = 0`), and `bounds`. An unloaded container whose children are not yet resident reports `state: 'summary'`.
  - A `PresentedObject` carries `kind: 'node' | 'landmark'`, `id`, `containerId`, `representation: 'exact' | 'peak'`, physical top-center `anchor` (matching the resolved silhouette roof in isometric view and `z = 0` in plan view), and `bounds`.
- **`engine.getPresentedContainers(frameId)`** returns a frozen `readonly PresentedContainer[]` for all primary containers visible on that frame (or `null` when unavailable), cached lazily per presented frame.
- **`engine.queryPresentedObjects(frameId, rectCss)`** returns a frozen `readonly PresentedObject[]` sorted by ascending `id` for visible objects whose projected anchor falls inside `rectCss` and is not covered by a committed `SpecimenPreview` window (an empty frozen array when the frame is valid and `rectCss` is zero-sized, outside the viewport or contains no matching anchors; `null` when the frame or view is unavailable).
- **`engine.pickPresented(frameId, xCss, yCss)`** returns a synchronous CPU `PickResult` on the same active detail view as pointer input, including during a blend.

All four methods require a positive safe integer `frameId` and finite numeric parameters (`getPresentedTarget` also requires a nonempty string `id`; `queryPresentedObjects` requires a `CssRect` with finite `x`, `y`, finite non-negative `width`, `height`, and finite `x + width`, `y + height`); invalid arguments throw `RangeError`. A stale or future frame, [unavailable view](engine.md#camera-and-interaction), or for `pickPresented` a point outside `[0, widthCss) × [0, heightCss)` or under a committed preview clip returns `null`. Exposed background returns `kind: 'background'` from `pickPresented`. The engine ignores application DOM controls. For an axis-aligned scaled surface, subtract its visual rectangle origin from client coordinates, then multiply by the ratio of presented CSS size to visual size on each axis. Omit device pixel ratio.

These queries leave interaction and detail priorities alone and request no map data, GPU readback or redraw. They check surface size and context availability. The first adaptive hit can build shared overview ranges, just as a pointer hit can. A later hit on the same installed view reuses them.

## Coordinates and lifetime

`queryFrustumChunks(index, camera, { marginCss, out })` returns the sorted indices of the chunks intersecting the viewport. It includes chunks containing only ground or paths. Supply an optional mutable `out` array to reuse storage. `marginCss` expands the viewport on each edge. The camera, frustum margin and pointer coordinates all use CSS pixels. To convert a pointer event over an unscaled canvas, subtract the canvas's `getBoundingClientRect()` left and top from `clientX` and `clientY`.

An index holds one opaque, read-only `ArrayBuffer`. It stores world bounds in Float64 and entity bounds relative to their chunk in Float32. Import `getTransferList` from `strategl/layout` and pass `getTransferList(index)` (along with `getTransferList(snapshot)` when transferring the snapshot too) to `postMessage()` or `structuredClone()`. Transferring detaches the sender's buffers. After transfer, the index validates its header and chunk offsets immediately and validates tree sections lazily before their first read. Rebuild the index for a structural edit, advance `geometryRevision` when packing the replacement, and call `interaction.setScene(replacement)`. Attribute patches preserve the index and affect the next pick immediately.

[Map labels](engine.md#map-labels) are transparent to picking and do not supply accessible names. A mounted specimen window intercepts graph pointer input over its clipped CSS rectangle. The left and top edges belong to the window, the right and bottom edges to its surroundings. This includes fractional coverage that can disappear when the renderer rounds its scissor to device pixels.

## Hit results

`pick()` runs synchronously on the CPU. Set `detail` to the assembly detail used for the scene, either `'full'` (the default) or `'coarse'`. In isometric view it picks the nearest visible assembly face, including elevated flat surfaces. In plan view it compares the inverse-projected point with the closed footprint at ground level. Plan ties use source order across all chunks, with nodes before landmarks. In isometric view equal depths follow submission order. A camera projection round trip can shift a point on an exact edge by floating-point roundoff. Snapshot hits have `storage: 'snapshot'`, a `geometryRevision` and a frozen `worldPoint`. A node or landmark hit includes its row address and, for 3D box hits in isometric mode, the hit `face` (`'top'`, `'uMax'` or `'vMax'`; omitted in plan mode and for flat shapes). A background hit carries the ground point.

When no shape covers the point, snapshot ground uses closed rectangles. The deepest available primary wins. At equal depth the **larger fragment index in the snapshot** wins, even if the summary tree visits siblings in another order. This applies to shared sides, corners and T junctions in both views. The test uses world coordinates without a pixel tolerance.

On a [nested layout](graph-layout.md#placement-modes) a gap or pocket belongs to its parent. A direct object and the free ground in its block keep the owner's primary. On the exact edge between that block and a child, the deeper child wins. Walls, openings and route highlights have no pick targets. Neighboring primaries on a continuous field remain independently selectable.

Run a fresh `pick()` after replacing the scene with a new `geometryRevision`. The controller rejects any hit whose `geometryRevision` or structural identity does not match the active snapshot.

### Editable snapshots

When a mounted [engine](engine.md) accepts a move, swap or undo, `engine.interaction.getTarget(id)` immediately reports the updated bounds for every participant. The four presented-frame queries return `null` for the previous frame. Pointer hits resume once the engine presents the new geometry. A stationary pointer can enter the exchanged neighbor or the newly exposed container. Selection, focus and [target highlights](engine.md#highlight-target-sets) follow IDs, including when a neighboring row changes position in a chunk's object table. A placement change alone never proposes a new selection.

The `address` on an interaction target, event hit or `engine.pickPresented` result still identifies the row in the snapshot supplied by the host. Read the current bounds from the target and the current slot and pin from `engine.placement.get(id)`. A standalone spatial index and `pick()` built on the supplied snapshot continue to describe the base arrangement. Keep its buffers attached for the lifetime of the installation.

## Diagram steps

A mounted [plan diagram](plan-diagrams.md) exposes its steps and container through `engine.interaction`. A rectangle includes its boundary. A diamond with center `(cu, cv)` and size `[w, h]` includes points satisfying `abs(2 * (u - cu) / w) + abs(2 * (v - cv) / h) <= 1`. For every [step shape](plan-diagrams.md#step-shapes), the closed polygon includes its edges and vertices. A capsule uses the same chords for drawing and picking. The two pentagon orientations have different empty corners. A crossbar has no effect on picking. Empty corners fall through to the underlying field. A label, stroke or arrow adds no hit target. The same geometry drives the visible outline and the dashed focus contour. Standalone `pick()` takes an ordinary snapshot.

Use `interaction.select(id)` and `interaction.setFocus(id)` to follow an application-defined order. Each step uses its installed text as its accessible name. For pentagons this includes the pointing direction and any crossbar, so two opposite shapes with the same caption sound different. To override this name, supply `accessibility.describeTarget` and resolve names against the installed revision during scene replacement. The built-in spatial traversal has no knowledge of the application's paths.

On a successful replacement, losing a step clears its engine-owned selection, hover and focus. A press spanning two installations cannot activate a new step. With [controlled interaction](#interaction-state), reconcile each host-owned field yourself. Keep surviving IDs and call `sync` to remove missing ones. Replacing the document emits no selection or hover proposal. For a late reply, compare the host's captured installation object with its current object before calling `sync`. Create a fresh object on every successful installation, even when returning to the same IDs and revision. Keep the existing object on validation failure. When a subscriber throws, check [which sheet is installed](plan-diagrams.md#replace-a-sheet) before deciding which object to use.

## Open parts

Call `pick({ part, camera, world, xCss, yCss })` with an [opened part](precomputed-maps.md#reading-one-part). It tests the immediate summaries of a composite or the Coarse objects of a terminal. The part supplies its own index. The deepest presented primary wins on the ground. A technical group's bounds limit the query without creating a selectable rectangle.

Narrow hits, targets and highlights by `storage`. Snapshot targets from `getTarget()` and interaction events carry the snapshot's `geometryRevision`, including for containers and promoted objects. Assign distinct revisions when you need to distinguish snapshots that reuse IDs. A revision belongs to the geometry and can repeat across installations. Use the installation token for graph commands. A pyramid result has `storage: 'pyramid'`, `version` and `partId`. For a node or landmark, `address` holds the same identity plus `source` (`'object' | 'peak'`) and a local `row`. Read `part.objects[row]` when `source` is `'object'` on a terminal or `part.children[row].summary.peak` when `source` is `'peak'` on a composite. Check the version and part before dereferencing. A peak retains its original `containerId` and `fragmentId`. Only snapshot addresses use chunks and only snapshot hits can have `fragmentIndex`.

For a mounted map, the active view's pick identifies the part carrying the row. A root peak points to the matching child peak or to the exact row of a terminal root. A block or ground hit identifies the nearest presented primary and the part carrying that primary. Background belongs to the root. The same object can move from a peak to an exact row without changing its ID. Recheck `getTarget(id)` before using its address.

| Operation | Available targets on a ready map |
| --- | --- |
| `engine.interaction.getTarget(id)` | Resident IDs. Returns the active representation first, otherwise the exact row or the peak nearest the root. Returns `null` after the last representation is evicted. |
| `select(id)`, `engine.flyToEntity(id)` | Resident IDs. Selection rejects an unknown ID. The camera call returns `false`. |
| `setFocus(id)`, `setHover(id)`, keyboard traversal | Targets presented in the active frame. Reaching the end of the visible set stops traversal. |
| [`engine.pyramid.reveal(target)`](precomputed-maps.md#return-to-an-id) | An authorized ID, a location or an original end of a returned edge. The engine can fetch missing parts before moving the camera and focus. |

A [highlighted edge](precomputed-maps.md#trace-one-edge) adds no pick or keyboard targets. Its temporary entrance cannot receive focus. Following either real endpoint preserves selection.

An accepted selection protects its known path, including the terminal once available. Selecting a primary leaves its descendants eligible for eviction. A hidden focus can return after eviction because the engine remembers the ID and its ancestor chain. Automatic recovery follows the nearest presented ancestor and restores the target when it reappears. It never requests data or moves the camera. Starting a new `reveal` cancels this recovery.

### Controlled map interaction

Initialize selection and hover empty. During loading, `engine.interaction.subscribe(listener)` queues the listener until the first successful frame. Failure or revocation drops these listeners. For a ready map, `engine.interaction.installation === engine.pyramid`. Capture the `installation` token with each controlled selection or hover proposal, as in the [graph example](#controlled-graph-interaction). Pass that exact token to `sync({ installation, selection })` or `sync({ installation, hover })`. Confirm only IDs still available for the requested operation. A pending proposal grants no protection against eviction.

A missing or stale token fails even when the new map contains identical IDs. Clear host-owned values before switching publications. A stale interaction handle rejects writes and subscriptions. Obtain the current handle and subscribe again after replacement.

## Mounted summaries

For local scenes, standalone `pick()` and `createInteractionController()` operate on the full supplied snapshot. With [adaptive detail](spatial-summaries.md), the mounted engine uses the last successful frame for pointer hits and keyboard navigation. A block hits its region's primary, including on an elevated side. An exact object wins a tie with a block. Empty space hits the deepest accessible ground or background. The promoted object's hit, `getTarget()` and interaction events retain its original owner. ARIA and formatter arguments describe the accessible tree. Each peak appears under its nearest presented primary, alongside the other visible objects of that owner. The traversal visits a container, then direct objects and peaks, then child containers recursively. Each group uses vertical position, horizontal position and ID in that order. Technical groups have no address. A page can include rows outside the CSS frustum. Those rows are unavailable to picking and navigation. For overlapping object boundaries the analytical plan test includes both shapes and applies source order. Rasterized pixels follow the triangle coverage rule.

The engine's [edge highlight](engine.md#highlight-one-edge) is visual only. A pointer over a route hits the underlying scene. Routes add no focus targets, selection entries or ARIA items.

During a [detail transition](spatial-summaries.md#interrupting-a-transition), one displayed view owns pointer hits, hover, highlights, keyboard commands and ARIA. The heavier side takes control only after a successful frame. At 50% the current side keeps control in either direction. A stationary pointer is checked again when the view changes. Holding the pointer across a change of target cancels the tap permanently, even if the original object returns before release. A continuously reachable peak can still be clicked when neighboring detail changes.

A hidden selection stays selected without an overlay. `select()`, `getTarget()` and `flyToEntity()` still address resident IDs. `setFocus()` and `setHover()` reject hidden targets. When focus becomes hidden it moves to the nearest accessible ancestor with source `'scene'`. The engine restores the original ID once it becomes accessible again. Moving or explicitly clearing focus, activating another target, clearing on background, replacing the snapshot or disabling adaptive detail cancels restoration. Explicitly confirming the fallback container also cancels the pending return. When no ancestor remains available, focus becomes empty. Escape or `setFocus(null)` cancels a pending return even then, without clearing the selection. Activation counts even if the controlled host declines the proposal or the item is already selected. Blur alone preserves the pending return.

## Opening an in-memory graph

Before the first successful frame, there is no target, background click or active descendant. The first overview exposes only the root primary and, when the graph has nodes or landmarks, its promoted node or landmark. For other IDs, `interaction.getTarget(id)` returns `null`, `engine.flyToEntity(id)` returns `false`, and `select`, `setFocus` and `setHover` reject the request. You can pick the root and peak (if present), use Home and End, select with Enter and change the camera while placement continues.

An object's `address` in `PickResult`, `InteractionTarget` and `HighlightTarget` is `RowAddress | null`. A promoted object in the initial overview has no detail row yet. Its ID, real owner, primary fragment index and bounds are already final. Picking follows the displayed level of detail. Keyboard navigation and ARIA place it under the visible root. On a successful detail frame, the row becomes available without a second selection event. Read the current address with `getTarget(id)`. Store IDs within the current installation when you need stable references.

### Controlled graph interaction

`HoverChangeEvent` and `SelectionChangeEvent` include the active `installation` token directly while a progressive graph is active (and `engine.setGraph` returns the new token synchronously). Capture `installation` from the proposal callback and pass it to `sync` only if `engine.interaction.installation` still matches when confirmation arrives.

```ts
import { mount, type GraphSource } from 'strategl';

const lod = { maxInstances: 100_000 };
const engine = mount(container, {
  graph,
  lod,
  interaction: {
    selection: [],
    onSelectionChange({ installation, next }) {
      if (!installation) return;
      void confirmSelection(next).then((accepted) => {
        if (accepted && engine.interaction.installation === installation) {
          engine.interaction.sync({ installation, selection: next });
        }
      });
    },
  },
});

export function replaceGraph(next: GraphSource) {
  return engine.setGraph(next, { lod });
}
```

The backend's `failed` and `disposed` states end interaction. A `failed` or `cancelled` event from `onGraphState` can leave an authorized overview interactive, so keep its token.

The same rule applies to `sync({ installation, hover })`. Each `setGraph` starts a new installation, even with identical IDs and versions. Missing or stale tokens and IDs absent from the current catalog are rejected. Only the first installation uses the mount's initial values, limited to IDs present on its first delivery. Explicit snapshots reject installation tokens. Clear the host's pending confirmations, selection, names and saved snapshots whenever access is revoked.

`revokeGraph()` synchronously clears the engine's graph, highlights, held and pending gestures, hover, selection, focus and pending focus return. Both live regions and hidden tree entries lose their labels even when the surface lacks DOM focus. Cancelling unfinished work can preserve a previously displayed authorized overview.

## Interaction state

Omit `selection` or `hover` to let the controller own that field. Use `defaultSelection` and `defaultHover` to supply initial values. Passing `selection`, `hover` (including `hover: null`), or both makes each supplied field independently controlled. A controlled interaction emits proposed changes through `onSelectionChange` (`event.next` is `readonly string[]`, alongside `previous`, `target`, `hit`, `mode`, `source` and optional `installation`) or `onHoverChange` (`event.next` is `InteractionTarget | null`, alongside `previousId`, `previous`, `hit`, `source` and optional `installation`). For standalone controllers and explicit scenes, apply accepted changes through `interaction.sync({ selection: event.next })` or `interaction.sync({ hover: event.next?.id ?? null })`, which updates state without echoing the proposal callback. Background clicks emit `onBackgroundClick` with `worldPoint`, `previousSelection`, `clearRequested` and `source`. Selection is an ordered set of IDs and supports `replace`, `toggle`, `add` and `remove`. Programmatic selection, hover and focus use `select()`, `clearSelection()`, `setHover()` (for example `setHover(null, 'pointer')` on `pointerleave`) and `setFocus()`. Pointer routing and distinguishing clicks from drags belong to the host.

When a mounted engine owns selection or hover, a subscriber can change the displayed shape after the engine commits a change and before the application receives its event. If the change is still current in the same scene, the callback receives the committed state with `hit: null` and `source: 'scene'`. If the placement editor is replaced or closed before the pointer callback runs, the engine drops that callback even when the new scene reuses the same ID.

Use `subscribe()` to observe committed state, including scene replacement. Synchronous lookups and the placement editor switch to the new coordinates together. If a command changes focus or selection while the renderer uploads a replacement scene, the active ARIA item updates immediately with its built-in name. The renderer releases its WebGL bindings and completes its checks before the engine calls `describeTarget` for the final name. If a formatter is already running on that controller, the call waits until it returns.

If `describeTarget` throws while `setScene` is reopening a cleared surface or leaving a pyramid, the call propagates the error and removes the failed installation. A newer scene opened by the formatter stays active, even if it uses the same snapshot. Once the scene reaches subscribers, a subscriber error leaves it installed.

Subscribers and live announcements wait for the renderer to accept the replacement, including its highlights. During WebGL startup or recovery, this can take until the backend reaches `ready`. A later `setScene` supersedes the pending installation even when it reuses the same snapshot. Changing labels or the WorldPack preserves that installation. A terminal upload failure clears the targets without announcing an intermediate scene.

If a later scene retains selection changes made during a pending replacement, the engine reports the net change with `source: 'scene'`. The mode is `remove` when only IDs disappear and `replace` when IDs are added or reordered. Returning to the original ordered selection produces no change event.

`getHighlights()` gives ordered, style-independent targets for selection, hover and focus, with row addresses or container fragment indices. `highlightRevision` advances only when those descriptors change within the controller. Pass an `invalidate` callback to schedule rendering when that happens. Entity bounds on `InteractionTarget` and `HighlightTarget` describe the structural height envelope. A host drawing a silhouette-exact Pass 3 highlight can use the address to resolve the current assembly and detail, and should maintain its own `RenderOverlay.revision` that also accounts for `chunk.attributeRevision`, `ViewMode`, `detail` and theme changes instead of passing `highlightRevision` directly.

## Keyboard and accessibility

When composing a browser surface directly, use both adapters on the same focusable wrapper around the canvas. The engine's `mount` handles this wiring for you. [Engine runtime](engine.md)

```ts
import { attachAccessibility, attachViewportNavigation } from 'strategl';

const surface = document.querySelector<HTMLElement>('#graph')!;
const navigation = attachViewportNavigation(surface, camera);
const accessibility = attachAccessibility(surface, {
  controller: interaction,
  camera,
  label: 'Graph',
});

// When unmounting
accessibility.dispose();
navigation.dispose();
```

Pass the controller directly or delegate its `getTarget` method by reference to share the installed traversal order. A custom controller that supplies its own lookup must expose a stable `snapshot` whose IDs, coordinates and row assignments agree with that lookup. The accessibility adapter builds its traversal from that snapshot. Replace the snapshot and notify subscribers when the geometry changes.

Use a wrapper such as a `<div>` in the document or inside the graph's shadow root. Safari with VoiceOver can ignore live updates inside the fallback content of a bare `<canvas>`. The adapter sets `role="application"` on `surface` (and supplies `tabindex="0"`, `aria-roledescription="spatial graph"`, and `aria-label` when absent), restores the original attributes on `dispose()`, and throws `RangeError` if attached twice to the same surface before disposal. It adds six elements regardless of graph size, changes the active descendant as graph focus moves, and announces selection changes in polite live regions. Use `describeTarget` and `formatAnnouncement` to supply domain labels or translated announcements.

| Keys | Action |
| --- | --- |
| Arrows, `+`, `=`, `-` | Pan or zoom with viewport navigation |
| Shift + Arrow | Move graph focus in that screen direction |
| `[`, `]` | Move to the previous or next item in tree order |
| Home, End | Focus the first or last item |
| Enter, Space | Select the focused item |
| Ctrl or Shift + Enter or Space | Toggle the focused item's selection |
| Escape | Cancel an active placement gesture, then clear focus or its pending return on the next press. With neither active, clear selection |
| Tab, Shift + Tab | Move browser focus normally |

Moving or exchanging nodes and undoing the operation keep focus and selection on their IDs. Keyboard focus and selection commands pause until the first frame showing the accepted placement. That frame updates the active item's position, its accessible description and keyboard neighbors, including when a different node passes the focused item in the traversal. Direct scenes build their editable traversal index on installation and update affected sibling order and spatial search branches locally, so sibling order updates stay logarithmic and the first keyboard input after an edit avoids a full rebuild. Directional spatial search cost still depends on scene geometry. Enable adaptive `lod` for very large editable maps. Adaptive scenes use the targets in the displayed frame, with the usual focus fallback when the item becomes hidden.

Tree navigation visits each container, its direct entities and then its child containers. Directional navigation uses the current camera projection and can descend from a container to its entities. The host receives `previous`, `next` and `source` in `onFocusChange`. Clearing focus sets `next` to `null`.

A subscriber can move focus again or replace a sheet before the callback runs. To frame a step with `engine.fitBounds(next.bounds)`, first check that `next` exists, the same sheet is still active and `engine.interaction.focusedId === next.id`.

For deferred commands, capture `engine.interaction` and its read-only `focusRevision` when the user acts. Check that the handle, scene and revision are still current before moving focus. The counter starts at zero and advances once per committed `focusedId` change, before subscribers and focus callbacks run. A move away and back advances it twice. Hover, selection and setting the same ID leave it unchanged. A detached handle reads zero.

`make test package=strategl` runs the deterministic pruning checks and warmed CPU benchmark on sparse and overlapping 10,000-node scenes. `make test-webgl` compares hits with Chromium's rendered pixels and checks the accessibility adapter with viewport navigation.
