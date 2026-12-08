# Picking and focus

Build a spatial index once for each packed geometry revision. Use the same snapshot and camera view for rendering and hit testing.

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

## Coordinates and lifetime

`queryFrustumChunks(index, camera, { marginCss, out })` returns the sorted indices of the chunks intersecting the viewport. It includes chunks containing only ground or paths. Supply an optional mutable `out` array to reuse storage. `marginCss` expands the viewport on each edge. The camera, frustum margin and pointer coordinates all use CSS pixels. To convert a pointer event over an unscaled canvas, subtract the canvas's `getBoundingClientRect()` left and top from `clientX` and `clientY`.

An index holds one opaque, read-only `ArrayBuffer`. It stores world bounds in Float64 and entity bounds relative to their chunk in Float32. Use `getSpatialIndexTransferList(index)` with `postMessage()` or `structuredClone()`. Include `getTransferList(snapshot)` when transferring the snapshot too. Transferring detaches the sender's buffers. Rebuild the index for a structural edit, advance `geometryRevision` when packing the replacement, and call `interaction.setScene(replacement)`. Attribute patches preserve the index and affect the next pick immediately.

## Hit results

`pick()` runs synchronously on the CPU. Set `detail` to the assembly detail used for the scene, either `'full'` (the default) or `'coarse'`. In isometric view it picks the nearest visible assembly face, including elevated flat surfaces. In plan view it compares the inverse-projected point with the closed footprint at ground level. A camera projection round trip can shift a point on an exact edge by floating-point roundoff. A node or landmark hit includes its row address, world hit point and face. Otherwise, the deepest spatially nested container covering the ground point wins. A background hit carries the ground point.

Run a fresh `pick()` after replacing the scene. The controller rejects an original hit from a different snapshot, even if its ID and row address still match.

## Interaction state

Omit `selection` or `hover` to let the controller own that field. Use `defaultSelection` and `defaultHover` to supply initial values. Passing `selection`, `hover`, or both makes each supplied field independently controlled. A controlled interaction emits the proposed change. Apply an accepted change through `interaction.sync()`, which updates state without echoing the proposal callback. Selection is an ordered set of IDs and supports `replace`, `toggle`, `add` and `remove`. Programmatic selection, hover and focus use `select()`, `setHover()` and `setFocus()`. Pointer routing and distinguishing clicks from drags belong to the host.

Use `subscribe()` to observe committed state, including scene replacement. `getHighlights()` gives ordered, style-independent targets for selection, hover and focus, with row addresses or container fragment indices. `highlightRevision` advances when those descriptors change. Pass an `invalidate` callback to schedule rendering when that happens. Entity bounds describe the structural height envelope. A host drawing a silhouette-exact highlight can use the address to resolve the current assembly and detail.

## Keyboard and accessibility

In a browser, use both adapters on the same focusable wrapper around the canvas.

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

Use a wrapper such as a `<div>` in the document or inside the graph's shadow root. Safari with VoiceOver can ignore live updates inside the fallback content of a bare `<canvas>`. The adapter adds six elements regardless of graph size. It changes the active descendant as graph focus moves and announces selection changes in polite live regions. Use `describeTarget` and `formatAnnouncement` to supply domain labels or translated announcements.

| Keys | Action |
| --- | --- |
| Arrows, `+`, `=`, `-` | Pan or zoom with viewport navigation |
| Shift + Arrow | Move graph focus in that screen direction |
| `[`, `]` | Move to the previous or next item in tree order |
| Home, End | Focus the first or last item |
| Enter, Space | Select the focused item |
| Ctrl or Shift + Enter or Space | Toggle the focused item's selection |
| Escape | Clear graph focus, or clear selection when graph focus is empty |
| Tab, Shift + Tab | Move browser focus normally |

Tree navigation visits each container, its direct entities and then its child containers. Directional navigation uses the current camera projection and can descend from a container to its entities. The host can move the camera in response to a focus change.

`make test package=strategl` runs the deterministic pruning checks and warmed CPU benchmark on sparse and overlapping 10,000-node scenes. `make test-webgl` compares hits with Chromium's rendered pixels and checks the accessibility adapter with viewport navigation.
