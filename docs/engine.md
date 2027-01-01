# Engine runtime

Import `mount` from `strategl`. Supply an in-memory `graph`, a placed `SceneSnapshot`, a [routed `PlanDiagram`](plan-diagrams.md), or a [precomputed map](precomputed-maps.md) prepared with `strategl/layout`. The package entry points can be imported in Node. Call `mount` in a browser with WebGL 2 and a container that has a CSS width and height. Run the TypeScript examples with a bundler such as Vite.

## Load the engine on demand

For a screen that first needs a map when the user opens it, import `mountAsync` from `strategl/start`. This entry starts loading the engine and can prepare a private WebGL surface at the same time. Keep runtime imports from `strategl` out of the initial bundle if you want to defer that code. A type-only import is safe.

```ts
import { mountAsync } from 'strategl/start';
import type { EngineOptions } from 'strategl';

export function openMap(host: HTMLElement, options: EngineOptions) {
  const controller = new AbortController();
  const engine = mountAsync(host, options, controller.signal);
  return {
    engine,
    async close() {
      controller.abort();
      const mounted = await engine.catch(() => undefined);
      mounted?.dispose();
    },
  };
}
```

Await `openMap(host, options).engine` to get the engine handle. Use `onFrame` to observe a successful draw. The promise can resolve while scene data or shaders are still loading. A direct `await mountAsync(...)` receives the handle before the initial Worker factory, loading notifications and ready callback. The options and scene must stay valid during startup. The host is reserved until the promise settles. A second mount on the same host fails.

The optional third argument is an `AbortSignal`. Abort while the import is pending to release the private surface and reject startup. After a successful mount the engine owns its resources, so call `engine.dispose()` to close it. A failed import or setup leaves the host available for another mount. If the application has already loaded the engine and needs immediate access to the handle, use the synchronous `mount` entry.

## Opening an in-memory graph

Choose exactly one source per mount. Use `graph` for [a hierarchy with no positions](graph-layout.md). A graph requires a positive safe integer `lod.maxInstances`. The client supplies immutable records and five nonempty host keys. Each key identifies the state that authorized this particular input.

```ts
import { mount, type GraphVersion, type LayoutGraph } from 'strategl';

export function open(host: HTMLElement, input: LayoutGraph, version: GraphVersion) {
  const options = { lod: { maxInstances: 64_000 } };
  const engine = mount(host, {
    ...options,
    graph: { input, version },
    onGraphState(event) {
      if (event.stage === 'revoked') return;
      if (event.reason) console.warn(event.execution, event.reason);
      if (event.stage === 'overview' || event.stage === 'ready') {
        console.info(event.stage, engine.getStats().frameId);
      }
    },
  });
  return {
    replace(input: LayoutGraph, version: GraphVersion) {
      engine.setGraph({ input, version }, options);
    },
    revoke() { engine.revokeGraph(); },
    dispose() { engine.dispose(); },
  };
}
```

| Key | Change it when |
| --- | --- |
| `source` | Switching to another origin of graph records |
| `view` | Changing the logical query or filter |
| `data` | Changing any row, attribute, edge or table order |
| `access` | Changing permissions or the authorized audience |
| `layout` | Changing the layout algorithm, options or height mapping |

Progressive graphs use separated placement. Omit `placementMode` from `GraphSource.layout`. The engine rejects a defined selector before cache lookup or worker startup. To use adjoining regions, [mount a local snapshot](#local-snapshots).

The [layout worker](worker.md) starts after mount returns. You can already set the camera, theme or projection. These changes keep the same keys. The initial fit uses the first complete root bounds once the surface has room. Explicit motion cancels the fit. Until the first successful frame, there are no pick targets or background taps.

Installing, replacing or revoking a graph cancels active camera flights.

`setGraph(source, options)` returns the new `GraphInstallation` token directly. While a progressive graph is active, `engine.interaction.installation` exposes that token and `onGraphState`, `onSelectionChange` and `onHoverChange` include it. A ready precomputed map uses its own `PyramidNavigation` handle as the token. Explicit snapshots use `null`. Pass `workerFactory` on `mount` to share a custom worker factory across graphs, or per-source on `GraphSource.workerFactory`. Keep the token with [controlled interaction proposals](picking-and-focus.md). A new installation always gets a fresh token, including retries with identical keys.

- `loading` also reports a change of execution path. A rejected cache or unavailable worker supplies a diagnostic in `reason`.
- `overview` publishes the root, its covered cells, promoted object (when the graph has nodes or landmarks) and matching CPU index. Pan and zoom continue to use that level while more positions are being assigned. An object without a resident detail row has `address: null`.
- `ready` publishes the complete hierarchy with local detail available. It can replace the overview before the first frame. If background saving for `onSnapshot` fails (for example, when Web Crypto is unavailable), `onGraphState` emits another event with `stage: 'ready'` and a diagnostic `reason`. For one-time setup, handle only the first `ready` per installation or check `!event.reason`.
- `cancelled` follows a work signal abort before completion. `failed` reports an error. An already published, authorized overview can remain usable. A worker lost after transfer needs new authorized input through `setGraph`. A terminal WebGL failure clears the view and requires a new mount.
- `revokeGraph()` hides the canvas and clears both pending and displayed graph state synchronously. It keeps `engine.interaction` and its subscriptions alive for the next `setGraph`. The `revoked` event contains just the stage and installation token. Discard any host-side cached data, selection, names and pending work at the same time.
- `setScene(null)` also clears the graph and detaches `engine.interaction`. After installing a new source, read the new interaction handle and subscribe again.

The installed model determines readiness. Check `getStats().detail` and `requiredInstances` for actual coverage at the chosen pose and budget. Frame callbacks mark successful submission. Use the [opening benchmark](opening-benchmark.md) for time to display.

Supply plain data records. Keep the entire input, including nested `attributes`, `ports` and `edges`, immutable until you replace the graph with `setGraph` or `setScene`, call `revokeGraph()` or call `dispose()`. Lazy detail pages and picking still read borrowed records after `ready`, after `onSnapshot` returns and after a restore from `initialSnapshot`. Do not invoke engine methods from property getters.

Each `setGraph` supplies the whole source and options, including optional `containerAccents`. Use a fresh installation for changed data. Active graph installations reject `patchAttribute` and `setWorldPack`. To switch the graph's pack, call `revokeGraph()` followed by `setWorldPack(pack)` (or dispose and mount again) with the new declaration and layout key. Call `setScene` to replace the graph with a placed snapshot, a precomputed map, or `null` on the same surface. Context restoration and stale replies cannot reinstall a revoked graph.

See [graph snapshots](spatial-snapshots.md#caching-a-completed-graph) for opt-in caching, [worker configuration](worker.md) for custom factories and [the functional matrix](opening-matrix.md) for the placement barrier.

## Mounting a placed scene

```html
<div id="graph" style="width: 100%; height: 480px"></div>
<script type="module" src="./graph.ts"></script>
```

```ts
import { mount } from 'strategl';
import { buildFlatScene, packScene } from 'strategl/layout';

const scene = packScene(buildFlatScene({ nodeCount: 100 }));
const engine = mount(document.querySelector<HTMLElement>('#graph')!, { scene });
const id = scene.nodes[0]!.id;

engine.patchAttribute(id, 'lit', true);
engine.flyToEntity(id, { paddingCss: 20, durationMs: 0 });
engine.setViewMode('plan');

// Call during the host's unmount.
export function dispose() {
  engine.dispose();
}
```

## Mounting a routed plan

Use `mount(host, { scene: diagram })` or `mountAsync` with a [checked sheet](plan-diagrams.md). The default projection for this input is `plan`. `engine.setScene(diagram)` enters plan as part of installation. Returning to a map keeps plan until you change it. While a diagram is active, requesting isometric view throws.

Pass a diagram directly without a second argument to `setScene`. Diagram inputs reject map options `placement`, `routing`, `lod`, `containerAccents` and `labels`. The commands `patchAttribute`, `setLabels`, `setEdgeHighlight` and `setTargetHighlights` are unavailable on a sheet. The engine remembers map label visibility and debug preferences across scene changes. Diagram text follows its own [reading scale](plan-diagrams.md#reserve-space-for-reading). Debug overlays apply to specimen previews and stay off the sheet.

Use `engine.setDiagramHighlight(connectionIds)` to [trace supplied connections](plan-diagrams.md#trace-a-path). Theme, monochrome, world pack and camera changes preserve the request. Context restoration uses the latest valid request. A new scene clears it. For edits, build a new diagram and [replace the sheet](plan-diagrams.md#replace-a-sheet). The installed data is a private copy.

## Opening and revoking a map

Pass `scene: { source, limits, cache }` with a positive `lod.maxInstances`. The [map guide](precomputed-maps.md) covers the host's `loadPart`, `locate` and `loadEntityEdges` methods and the separate limits for a single packet, the cache and each rendered view. Read `engine.getStats().pyramid` for current state. `onPyramidStateChange` reports state and error changes, so a ready map can emit more than one `ready` notification.

| State | Behavior |
| --- | --- |
| `loading` | The engine requests the root and waits for a successful frame. Subscriptions on the current interaction handle attach when this frame commits. |
| `ready` | A complete frame with working input and the latest label visibility has been submitted. `engine.pyramid` now exposes [`reveal`](precomputed-maps.md#return-to-an-id), `retry` and [edge lookup and highlighting](precomputed-maps.md#trace-one-edge). A detail failure keeps the map ready, with `error: null` and diagnostic information in `detail`. |
| `error` | Opening failed. The view is empty. Inspect `pyramid.error` and, for an instance limit failure, `requiredInstances`. Retry by installing the scene again. |

On a ready map, inspect `engine.getStats().pyramid.detail` to decide what to do next.

- `pending` counts active part reads. `residentBytes` plus `reservedBytes` stays within `cache.maxBytes`. The corresponding record counters are `residentRecords` and `reservedRecords`.
- `evictions` counts parts removed in this installation. `budgetBlocked` counts regions where a packet limit or the current cache budget prevents further loading. Resuming an evicted path includes the cost of reaching the next untested part. Waiting for a free request slot alone does not count. The [rendering diagnostics](#retained-data-and-diagnostics) separately describe the instance budget.
- `failed` counts failed visible reads. `lastError` is either `null` or `{ operation, partId, error }`, with operation `'locate'` or `'part'` and a nullable part ID. Call `engine.pyramid.retry()` to repeat failed reads still needed by the current view. Leaving a region and returning also allows a fresh attempt. To retry a failed ID lookup, issue a new `reveal` command.

Use `engine.setScene({ source, limits, cache }, { lod: { maxInstances: 32_000 } })` for each replacement. Every installation starts with a fresh request and new handles, even if the source and IDs match. It discards the previous map’s names and keeps the engine’s visibility setting. Read `engine.interaction` again and resubscribe. `engine.pyramid` is `null` outside a ready map. The old navigation handle cancels `reveal` and `loadEntityEdges` and ignores `retry` and `setEdgeHighlight`. An edge read reports its own outcome, independently of `pyramid.detail`. To retry it, repeat the edge command.

The signal passed to `source.loadPart` for the root stays active after the read completes. The engine aborts it when the installation ends, even on an idle map. Child reads and lookups can be cancelled independently while the map stays open.

To revoke access, stop serving the old publication, drop host-owned values and pending confirmations, then call `engine.setScene(null)`. This synchronously hides the canvas, releases cached data and removes input, selections, pending work and accessibility labels, even without browser focus. Revocation also detaches subscriptions queued during loading. Late responses and WebGL context restoration cannot bring back the withdrawn map.

A new source or logical view starts fitted to the ground and visible heights at the first confirmed surface size. Other replacements keep the camera when the ground, the root summary or an eligible expansion stays in view. A visible overview block stays on screen if expansion would hide every surface. If only the expansion is visible and exceeds the budget, the engine reports the limit needed to retry at that pose. When no eligible surface is visible, the engine fits the map before submitting its first frame. A failed opening discards its automatic fit. An invisible port cannot push the ground off screen.

Changing the theme or projection keeps the installation. A projection change can bring new regions into view and trigger detail reads. To switch to a different WorldPack, pass `worldPack` in `setScene(pyramid, { lod, worldPack })` or call `setScene(null)` followed by `setWorldPack(pack)` before loading a matching map. For an attribute change, rebuild the publication with a new `data` key and install it, even when geometry stays fixed. `patchAttribute` requires a snapshot, `containerAccents` requires a snapshot or progressive graph, and `setWorldPack` works on snapshots, plan diagrams and a cleared idle engine.

## Local snapshots

Choose [placement](graph-layout.md#placement-modes) when building the layout. To change it on the same graph, pack an independent snapshot with a new geometry revision. The following update keeps the requested edge by ID and fits the new bounds.

```js
const edgeId = engine.highlightedEdgeId;
const layout = layoutGraph(graph, { placementMode: () => 'docked' });
const snapshot = packScene(layout, { geometryRevision: nextRevision });
engine.setScene(snapshot, { routing: true, lod: { maxInstances: 32_000 } });
if (edgeId !== null) {
  engine.setEdgeHighlight(edgeId);
}
engine.fitBounds(snapshot.fragments[0].bounds, { paddingCss: 24, durationMs: 0 });
```

An explicit scene replacement keeps selections by ID and accessible focus. It cancels the current press and pending focus restoration. [Adaptive detail](spatial-summaries.md#shared-edges-in-local-scenes) may show an ancestor in place of a hidden target. Switching projection or theme on the installed scene uses the same geometry.

The mount creates one focusable surface, a canvas and a virtual ARIA tree. It renders Prisms by default and fits a nonempty scene when its surface has room. Call `setScene(next)` to install a snapshot at the current camera pose. Before the initial fit runs, it follows the latest scene and waits while the scene is empty. Each `setScene(next, options)` call supplies the complete scene options. Omitted options return to defaults. Include the detail limit when changing only the current snapshot’s accents to preserve adaptive rendering. The engine borrows a snapshot exclusively from the start of `mount` or `setScene` until rejection, replacement or disposal. Supply stable data records. Reading a field or its descriptor must have no side effects. Prepare independent buffers and metadata for each mount. Keep the mounted snapshot attached. Use `engine.patchAttribute` for attribute changes and the [placement editor](#move-swap-and-restore-nodes) for positions. Mounting the same container or snapshot twice throws. After disposal, the container and snapshot can be used again.

`setWorldPack` installs a declarative [WorldPack](world-packs.md) and updates the specimen catalog. `setTheme('light')` switches from the default dark theme. Pass `true` as the second argument for monochrome. `containerAccents` on mount or `setScene` copies a map of direct container IDs to colors. A valid mapped entity color takes precedence, followed by a valid container color and the theme accent. Lit is independent of the theme.

Pass `lod: { maxInstances: 32_000 }` on mount or in the second argument to `setScene` to enable [adaptive detail](spatial-summaries.md) for a grid layout. Theme, projection and pack changes keep the limit. The limit covers each complete main view across all passes. An [interrupted transition](spatial-summaries.md#interrupting-a-transition) can submit two such views in a frame. Invalid limits and unsupported layouts throw before replacing the displayed scene.

## Move, swap and restore nodes

For an editable map, pack a complete [grid layout](graph-layout.md) and pass `placement` on `mount` or `setScene`. A 1×1 node can move to a free slot or exchange positions with another 1×1 node in the same container. The initiating node becomes pinned. A neighbor that moves as part of the exchange keeps its own pin status. Every other node stays in place. The same commands work in plan and isometric views, with or without adaptive detail. Plan diagrams, progressive graphs, precomputed maps and scenes with authored paths do not accept this option.

```ts
import { mount } from 'strategl';
import { layoutGraph, packScene, type LayoutTransaction, type PlacementState } from 'strategl/layout';

type Saved = { state: PlacementState; transaction: LayoutTransaction | null };

export function openGrid(host: HTMLElement, write: (data: Saved) => void, saved?: Saved) {
  const layout = layoutGraph({
    containers: [{ id: 'root', parentId: null }],
    nodes: ['a', 'b', 'c', 'd'].map(id => ({ id, containerId: 'root' })),
    landmarks: [],
    edges: [],
  });
  let last = saved?.transaction ?? null;
  const engine = mount(host, {
    scene: packScene(layout),
    placement: {
      baseKey: 'four-nodes',
      ...(saved && { initial: saved.state }),
      canMove: id => id !== 'd',
      canSwap: ([first, second]) => first.nodeId !== 'c' && second.nodeId !== 'c',
      onPreview(preview) {
        if (preview?.swap) {
          for (const { nodeId, to } of preview.swap) console.info(nodeId, to.slot, to.pinned);
        } else if (preview) {
          console.info(preview.nodeId, preview.target, preview.reason);
        }
      },
      onChange({ kind, transaction }, editor) {
        last = kind === 'undo' ? null : transaction;
        write({ state: editor.save(), transaction: last });
      },
    },
  });
  const editor = engine.placement!;
  return {
    engine,
    choose: () => editor.begin('a'),
    cancel: () => editor.cancel(),
    move: () => editor.move('a', { explicitContainerId: 'root', localU: 1, localV: 3 }),
    swap: (revision: number) => editor.swap('a', 'b', revision),
    undo: () => last && editor.undo(last),
  };
}
```

Wait for the first successful frame. Drag a permitted node, or call `begin(id)` for a visible node and click a destination. A successful `begin` returns `{ ok: true }`. For an exchange, **wait for both arrows before releasing**. The [pointer guide](viewport.md#move-or-swap-nodes-on-a-mounted-map) covers visibility, timing and cancellation. `cancel()` returns whether it stopped an attempt.

Use direct commands when the application knows the intended change. They also work with offscreen nodes.

- `get(id)` returns the current `{ slot, pinned }` even for a locked node. It returns `null` for an unknown or unsupported ID.
- `move(id, slot)` requires an empty destination. An occupied slot returns `occupied` even if the host permits swaps.
- `swap(id, otherId, expectedRevision)` exchanges two named participants. Capture `editor.revision` when the user chooses the pair. Pass that same nonnegative safe integer when confirming. Any intervening edit makes the command stale.
- `undo(transaction)` restores every prior slot and pin status in the last move or swap. An undo advances the revision and clears the undo opportunity.

`canMove(id)` is required. An exchange also needs explicit `canSwap(steps, action)` permission. The engine asks `canMove` for the initiator and then the neighbor, followed by `canSwap` for the ordered pair. It stops at the first refusal. The frozen steps describe the proposed direction, including the restored modes for `action === 'undo'`. Normal exchanges use `'swap'`. Both policies are synchronous. Each must return exactly `true`. An exception denies permission. Keep the policies consistent and free of side effects. The engine checks new pair proposals and repeats authorization before committing, including on undo. In this example C can move alone and D stays fixed.

`onPreview` reports the source, target when known, reason and `swap`. An allowed exchange supplies both steps in `swap`. All other previews use `swap: null`. The callback receives `null` on cleanup. The first preview can arrive inside `begin`. Repeated proposals can share one notification. A newer preview supersedes pending cancellation or cleanup. Only `onChange` reports an accepted change.

A successful `move`, `swap` or `undo` returns `{ ok: true, kind, transaction }`. Each accepted command or gesture calls `onChange(change, editor)` once, before the final `onPreview(null)` and before the GPU upload. Save the state in this callback. The new revision, positions and target bounds are available together. Picking resumes on the next successful draw. Wait for `onFrame` before issuing another command so keyboard navigation and the accessible tree reflect that draw. The camera, selection and requested edge ID stay in place. The active route follows both endpoints.

Omit `placement` to view the base with `engine.placement === null`. To show a saved arrangement with dragging disabled, pass its state and return `false` from `canMove`. Passing `placement` to `engine.setScene` returns the new `PlacementEditor` handle for that installation, or `null` if superseded or interrupted before installation. Use `onInstall(editor)` to bind that handle synchronously before interaction subscribers run, including during `mount` or when a subscriber throws.

A refused `begin`, `move`, `swap` or `undo` returns `{ ok: false, reason }`. A refusal leaves the arrangement and last undo opportunity intact.

| Reason | Meaning |
| --- | --- |
| `unknown`, `unsupported` | Missing ID or an object other than a unit node |
| `denied` | Host permission failed |
| `outside`, `occupied`, `same` | Outside the owner's grid slots, blocked by another object, or already there |
| `stale`, `invalid` | Replaced editor, stale revision or outdated transaction, malformed data or exhausted revision range |
| `unavailable` | Another action is pending, the view is unavailable or the gesture cannot show both the source and a valid target |
| `cancelled` | The gesture ended without a change |

See [saving an arrangement](spatial-snapshots.md#save-an-arrangement) for base identity and validation. If a write fails, keep the accepted pair for retry and show an unsaved state. Exceptions from notifications cannot reverse a committed change. The host owns storage and the last transaction. The engine keeps no history stack.

Changing the view, theme, WorldPack, labels, label visibility, scalar attributes or highlighted edge and restoring a WebGL context retain the accepted arrangement and active editor handle. Each successful scene replacement retires the editor, even for the same snapshot. Pass `initial` again to keep a saved arrangement. Clearing the scene and disposing the engine also retire the handle. On a retired handle commands return `{ ok: false, reason: 'stale' }`, `get` returns `null`, `cancel` returns `false`, `revision` returns the handle's last accepted revision, and `save` throws a `RangeError`. If validation rejects the proposed scene or saved state (throwing `PlacementError` for an invalid `initial`), the current editor stays usable. A terminal backend failure retires it.

When `setGraph` cancels a placement gesture, the new graph owns the interaction token before the outgoing `onPreview` runs. If that observer throws, the exception propagates and the graph can still load. Check `engine.interaction.installation` for the current token. Call `revokeGraph()` to withdraw the graph.

When switching to a precomputed map, the engine starts the root request before notifying the outgoing gesture. A throwing preview observer cannot prevent that read. Calling `setScene(null)` from the observer revokes the incoming map.

### Replace the data under an arrangement

A plain `mount` or `setScene` checks `initial` against its exact base. For a graph update, first [reconcile the current record](spatial-snapshots.md#reconcile-saved-positions). This example accepts the proposal even when a pin or an undo is lost. It treats D as a fixed reference in every version and checks the installed editor before saving.

```ts
import type { Engine, PlacementEditor } from 'strategl';
import {
  reconcilePlacement, type LayoutTransaction, type PlacementState, type SceneSnapshot,
} from 'strategl/layout';

type RecordPair = { state: PlacementState; transaction: LayoutTransaction | null };

export function replaceGrid(
  engine: Engine, snapshot: SceneSnapshot, baseKey: string,
  saved: RecordPair, write: (pair: RecordPair) => void,
) {
  const proposal = reconcilePlacement(snapshot, {
    baseKey, state: saved.state, transaction: saved.transaction, fixedNodeIds: ['d'],
  });
  const binding: { editor: PlacementEditor | null } = { editor: null };
  let installing = true;
  let last = proposal.transaction;
  try {
    engine.setScene(snapshot, {
      routing: true,
      placement: {
        baseKey,
        initial: proposal.state,
        canMove: id => id !== 'd',
        canSwap: steps => steps.every(step => step.nodeId !== 'c'),
        onInstall(editor) { binding.editor = editor; },
        onChange({ kind, transaction }, editor) {
          last = kind === 'undo' ? null : transaction;
          if (!installing && engine.placement === editor) {
            write({ state: editor.save(), transaction: last });
          }
        },
      },
    });
  } finally {
    // A listener can throw after installation or replace the scene again.
    installing = false;
    const current = engine.placement;
    if (current && current === binding.editor) {
      write({ state: current.save(), transaction: last });
    }
  }
  return proposal;
}
```

Use the editor's latest `save()` and the matching move or swap, including unsaved edits. Persist only the accepted state and transaction together. The replacement itself emits no `onChange`. Reissue any still applicable edge or target highlights on the new scene.

A surviving operation retains its revision. After a successful frame call `engine.placement!.undo(transaction)` with the **new** transaction. The old one is stale. The editor checks current permissions again. A temporary refusal leaves the pair available for retry. A successful undo updates only the participants' slots and pin states, advances the revision once and consumes the operation. Current attributes, ports, edges and other positions stay intact.

When `undoFailure` is present, the proposal clears both `state.undoOf` and `transaction`. A later update cannot revive the lost operation. Report the cause immediately.

- `missing-transaction`, `invalid` or `stale` describe a missing, malformed or mismatched operation.
- `missing`, `unsupported`, `reparented` or `fixed` identify an ineligible participant by `nodeId`. A changed destination or pin mode gives `changed` with `nodeId`.
- `outside` identifies a lost return slot by `nodeId`. For `occupied`, the report includes `nodeId`, `slot` and `occupantId`. Neither participant in a swap blocks the other. The engine never moves a third object to make an undo possible.

## Map labels

Set `labelsVisible` when calling `mount` (default `true`). Call `engine.setLabelsVisible(false)` to hide map names or `engine.setLabelsVisible(true)` to show eligible names. Both inputs take a boolean. The preference belongs to the engine and survives scene changes, revocation and context restoration. You can set it before a map becomes ready, while the scene is empty or while displaying a progressive graph or diagram. The next map frame uses the latest setting.

Hiding labels leaves their data in place. It keeps the camera, gesture, selection, focus, detail transition and requested route. It does not trigger a packet read or change the price of geometry. A committed hidden frame clears the previous label positions. Showing labels again recomputes placement using current fonts. To withdraw access to a map, [revoke the scene](#opening-and-revoking-a-map).

| Source | Supply names |
| --- | --- |
| [Precomputed map](precomputed-maps.md#publish-names) | Use `labelFor` at build time. The engine reads titles and exact names with their packets. Publish a new version to change them. |
| Placed `SceneSnapshot` | Use `labels` on installation or `engine.setLabels` to replace the entire set in place. |
| Progressive graph | No map labels. The engine keeps your visibility preference for the next scene. |

Only placed snapshots accept the `labels` option or `setLabels`. Neither the navigation handle nor individual scene options carry a visibility setting.

### Supply snapshot labels

Options and label fields may use getters. For a manually constructed snapshot, follow the [data property rules for IDs and revisions](spatial-snapshots.md#reading-the-snapshot).

Pass a complete `labels` array to `mount` or `setScene`. Omitting it clears the names, even on the same snapshot. Use `setLabels` to replace just the names, keeping the camera, any gesture in progress and the current detail transition.

```ts
import type { MapLabel } from 'strategl';

const names: MapLabel[] = [
  { kind: 'node', id: scene.nodes[0]!.id, text: 'محطة A 12', priority: 2 },
  { kind: 'container', id: scene.containers[0]!.id, text: '東京駅', priority: 1 },
];
engine.setLabels(names);
engine.setLabelsVisible(false);
engine.setLabelsVisible(true);
```

An empty array removes the names. Updating names while hidden replaces the data without waking an idle view.

The host supplies the exact text and a finite numeric priority. Each pair of `kind` and `id` must identify a single existing `container`, `corridor`, `landmark` or `node`. Different owners can share text. A corridor can share its ID with a node. The engine copies the input and rejects a sparse list, duplicate owner, invalid reference or malformed entry synchronously, leaving the current set in place. Empty and whitespace-only strings are invalid. Keep leading, internal and trailing spaces where needed. Supply a single line in logical reading order. Control characters, line separators and unpaired surrogates suppress the whole visual name.

### Placement and font coverage

Printable ASCII and basic Cyrillic use an embedded font. For other scripts, set the container’s CSS `font-family` before mounting and provide suitable fonts, including a color emoji font where needed. The engine measures the complete line, including joins, combining marks and mixed text directions. When a matching face finishes loading, the next frame rechecks the affected names and their neighbors. A wider name may displace a lower priority one. A name that cannot be rasterized or reserved in full stays hidden. See [font coverage and limits](map-font.md).

The `corridor` kind addresses an authored path in `snapshot.corridorIds`. A [highlighted edge](#highlight-one-edge) creates temporary overlay sections and has no corridor label ID. With routing enabled, you can label nodes, landmarks and containers. Calling `setLabels` keeps the edge request. In adaptive scenes the active view reserves the route before admitting labels.

A corridor uses the midpoint of its longest straight run. Consecutive segments in the same direction count as one, including across the closing point of a loop. Equal lengths use the lexicographically first ordered pair of world endpoints. Text follows the ground plane if the entire word fits and stays clear of volumes and overlaid strokes. Otherwise a plaque points to the same midpoint. A container points to the center of its primary rectangle and an object to the center of its footprint at the current top height. Plan ignores height. The engine tries a plaque above or below the anchor and hides the entire label when neither fits.

Higher priorities go first. Ties use container, corridor, landmark, node order, then ascending ID in JavaScript code unit order. Titles use 18 CSS px and names use 16. The protected bounds include glyph overhang, spaces, the plaque and the whole pointer. The engine leaves 2 CSS px of clearance and requires 2 more for a new position. It remembers the previous side after a successful frame. Map labels stay outside preview windows and leave room for the source and destination markers during a move. Zoom and motion can change placement. Changing DPR alone keeps the same CSS decisions.

To keep the underlying map recognizable even without collisions, placement stops when the next eligible label would take the combined padded rectangles above 6% of the viewport. A newly appearing label needs 2% headroom within that allowance. If a retained position exceeds the allowance, the engine checks the same name once with the entry thresholds before deciding where to stop. This keeps the result stable on redraw. The first fitting label can exceed the area allowance. The [adaptive instance limit](spatial-summaries.md#budget-and-recovery) always applies.

Map labels have no interaction targets. Picking through a plaque, changing names or clearing them preserves the geometry and keyboard order. Provide full accessible names independently through `accessibility.describeTarget`. On a snapshot, pack changes and attribute patches retain names and update their placement against the new geometry.

## Highlight one edge

On a [precomputed map](precomputed-maps.md#trace-one-edge), use `map.loadEntityEdges` and pass the returned row to `map.setEdgeHighlight(edge)`. Clear it with `map.setEdgeHighlight(null)`. The map resolves the route from the current view. It requests no extra parts for the trace. Use `map.reveal(edge.target)` to move to the real destination. Calling `engine.setEdgeHighlight` on a loading or ready map throws.

For a **local snapshot**, pack a [grid layout](graph-layout.md#route-one-edge) directly with `packScene(layout)` so the snapshot carries its physical leaves and contacts, and pass `routing: true` on `mount` or `setScene`. For non-editable installations, the engine builds the routing index the first time you enable routing for that snapshot, and keeps it available for reuse across routing toggles until you replace the snapshot or dispose of the engine; turning routing off clears the request and disables edge highlighting. Editable installations with `placement` revalidate the routed layout on each installation, with `routing: true` enabling edge highlighting. The same API works with direct rendering and adaptive detail. Progressive graphs and precomputed maps do not expose the complete routing layout. Their installation options reject `routing`, and switching to either source clears the active request.

```js
import { mount } from 'strategl';
import { layoutGraph, packScene } from 'strategl/layout';

const layout = layoutGraph(graph);
const engine = mount(host, {
  scene: packScene(layout),
  routing: true,
  lod: { maxInstances: 32_000 },
});
engine.setEdgeHighlight('cross');
```

Use a known edge ID from the installed snapshot. Requesting the same ID again does nothing. Pass `null` to clear the request. Setting an unknown ID or requesting an edge without routing throws synchronously and preserves any previous request. Read `engine.highlightedEdgeId` for the active request (`string | null`) synchronously. It updates immediately on `setEdgeHighlight`, clears on scene replacement and `dispose`, and survives context loss. Route lookup is synchronous. The next drawable frame uploads only the last request, so intermediate selections allocate no GPU buffers. A successful `setScene` clears the request even for the same snapshot. Supply `routing: true` again for the new installation. Enabling `routing: true` on a snapshot without physical leaves or with static corridors or routes throws before replacement. Scalar attribute edits, camera changes, themes and `setWorldPack` preserve the request.

Read `engine.getStats().edgeHighlight` after a successful frame. It is `null` before the first frame and for a frame with no request. Otherwise it reports `{ edgeId, status }` for that frame.

| Status | Meaning |
| --- | --- |
| `blocked` | No valid route. Any previous line has been removed. |
| `hidden` | A snapshot endpoint is unavailable in this view. On a map, an end has no eligible entrance or both ends share one temporary entrance. |
| `portal` | At least one end uses a temporary physical entrance on a precomputed map. The whole current path is admitted. |
| `budget` | Mandatory content leaves too little room for the line or a required opening. |
| `shown` | Both ends are exact and the active view admits every section. Normal viewport clipping still applies. |

On a local map, the request retains every docked contact crossed by the final line, including an endpoint at a portal. A shown line opens those visible walls even when a neighboring region has no displayed primary. The engine [prices the replacements](spatial-summaries.md) on both sides of a detail transition before admitting the line. It keeps the ordinary walls for a blocked, hidden, over-budget or cleared request. Panning reuses the same path and crossing records. A replacement snapshot gets its own records, even with identical endpoint coordinates.

Container endpoints use their flat ground bounds (`z = 0`) for visibility checks in both projections, and empty leaf containers are revealed once their parent opens. A hidden or over-budget path reappears automatically once eligible. The line uses the palette accent at 3 CSS pixels and overlays occluding volumes. It leaves camera, focus, selection and picking unchanged. The engine retains only the current route's pages and reuses them on camera movement. Changing the ID may upload those pages. It leaves scene geometry and attributes intact. Context loss keeps the last successful statistics until the next successful draw. Check `state` before interpreting them.

## Highlight target sets

Use `engine.setTargetHighlights(ids)` to mark a host-owned set of target IDs in Pass 3 without changing `engine.interaction.selection`, triggering data requests, or pinning cache entries.

```ts
engine.setTargetHighlights(['requests', 'returns', 'bay-01']);
console.log(engine.highlightedTargetIds); // ['requests', 'returns', 'bay-01']
engine.setTargetHighlights([]);
```

`setTargetHighlights(ids)` accepts a dense array (`readonly string[]`) of nonempty strings, including IDs that are not currently resident or loaded. It copies, validates and deduplicates the IDs in input order, exposes the result as a frozen `readonly string[]` on `engine.highlightedTargetIds`, and throws `RangeError` on invalid input while leaving the previous set intact. Calling `setTargetHighlights` on a `PlanDiagram` throws `RangeError`; calling it with a nonempty array when no map scene, progressive graph or loading precomputed map is installed also throws `RangeError` (passing `[]` is allowed on a cleared engine).

- **Exact objects and containers only:** target highlights draw Pass-3 contours for visible exact objects (`COARSE` or `FULL` detail) and visible primary containers. Promoted peaks inside `SUMMARY` regions are never highlighted so an unexpanded region does not misrepresent a whole target set as a single peak.
- **Pass-3 order** runs from target highlights through diagnostic marks, hover, selection or focus contours, the highlighted edge and placement markers. In adaptive scenes the [instance budget](spatial-summaries.md#budget-and-recovery) admits whole targets individually after hover. On editable grids the contours follow [moves, swaps and undo](picking-and-focus.md#editable-snapshots) by ID.
- **Lifecycle:** the target set survives camera motion, projection changes, themes, `setWorldPack`, `patchAttribute`, updating options or labels on the same `SceneSnapshot` via `setScene`, and WebGL context loss/restoration. Replacing or removing the scene (`setScene` with a different snapshot/pyramid/diagram or `null`, `setGraph`), `revokeGraph()` and `dispose()` clear it synchronously.

## Camera and interaction

`engine.project(u, v, z, out)` uses the camera as commanded. A pan, projection change or an earlier listener can move it ahead of the displayed view, even inside `onFrame`. For an application layer tied to the image, read `engine.getPresentedCamera()` on each submission and when the layer changes. It returns a frozen `PresentedCamera` (`CameraView` with a read-only `frameId` for this engine), created lazily and reused for repeated reads of the same frame. Pass it to `createViewportCamera` to project world anchors or unproject a CSS point onto a chosen plane. Keep the engine and installation with any pending action. Frame numbers alone can repeat across mounts.

The view is `null` before the first reliable frame, after scene replacement or removal, during a size mismatch, at zero size, with unsupported coverage or invalidated hit geometry, and after context loss, failure or disposal. After context restoration, wait for a successful submission. Pending camera and theme commands preserve the last reliable view. Use [`pickPresented`, `getPresentedTarget`, `getPresentedContainers` and `queryPresentedObjects`](picking-and-focus.md#read-a-mounted-frame) to inspect the targets shown on that exact frame.

After a temporary resize, the original frame can become valid again without an `onFrame` event. If the view becomes unavailable, hide the layer and recheck after the engine confirms the surface size. The [Workbench example](../apps/workbench/src/question/interaction.ts) requests a fresh resize observation and checks once more in a task after observer delivery.

`panBy` and `zoomAt` use local CSS pixels, as does `project`. `flyTo` takes a world center and a zoom. `fitBounds` frames world bounds and `flyToEntity` frames a resident ID. Both camera fit methods wait for a confirmed CSS border box with enough room. If the surface size is changing, the next confirmed size determines the fit. The runtime measures the resolved layout size before visual transforms. Place decorative borders and padding on the host.

`flyToEntity` returns `false` if the ID is missing or a scene change interrupts a target lookup. If reading the fit options replaces the snapshot but keeps the same interaction controller, the engine looks up the ID on the new snapshot. A `true` result means the camera accepted the request. Check the presented frame before moving focus. On a precomputed map use `engine.pyramid.reveal(id)` to request an address and move keyboard focus.

The reduced-motion preference follows the window by default. Use `setReducedMotion(true)`, `false`, or `'system'` to choose another policy. The preference applies to camera flights and adaptive detail. With motion enabled, even a zero-duration camera move can start a detail transition. Enabling reduced motion during a transition presents the current destination on the next frame. Re-enabling motion affects future changes.

Tap to select and Shift+tap to toggle. In viewing mode drag to pan and pinch or scroll to zoom. Arrow keys pan, and `+` and `-` zoom. Shift+arrows, brackets, Home and End move the graph focus. Enter or Space selects the focused item, with Ctrl or Shift to toggle. Escape cancels an active move, then on separate presses clears focus and selection. Hosts can supply controlled selection and hover independently and accept proposals with `engine.interaction.sync`. The [picking and focus guide](picking-and-focus.md) describes the event payloads and selection modes.

When a requested frame is waiting for a resize measurement, the engine completes it after the browser finishes delivering the new border box. Picking follows the last successfully presented camera and detail. Ordinary taps can wait while a shape, size or pack update leaves hit geometry unavailable. Placement exchanges require a confirmed preview at release. During a press, movement follows the camera and geometry on screen even if a pending edit has changed the next frame. The press, movements within tap tolerance, intervening presented frames and release must all agree on the same target kind and ID or on background. A target change cancels the gesture permanently, even if the original object reappears. A press without a reliable displayed target cannot start a tap. After a snapshot replacement, zero-sized surface or context loss, a new tap can begin once the current scene has been presented. At a covered pixel center with distinct rendered depths, picking resolves the visible silhouette. Coplanar Assembly faces use the same depth at the pixel center and keep their stable submission order. WebGL quantizes depth to 24 bits. If two distinct physical depths quantize to the same value, the renderer keeps the first submitted fragment and CPU picking resolves the physically nearest surface. The CPU includes geometric boundaries, while rasterized coverage depends on the pixel center.

## Retained data and diagnostics

The same snapshot drives both projections. Full and Coarse geometry stay resident. In direct mode the renderer enters Coarse above 2,500 visible nodes and landmarks or below an 8 CSS px cell pitch. It returns to Full at 2,000 or fewer visible objects and a pitch of at least 10 CSS px. Coarse uses a box shell of at most 12 triangles in isometric view. Plan uses a footprint quad throughout. Full-detail footprint and port strokes are culled in retained pages with room for their visible stroke, including at the viewport edge.

Finish edits before installing a placed scene. If a synchronous callback edits the snapshot while stopping the previous graph's worker, the outer `setScene` throws a `RangeError`, the edit remains in the snapshot, and the previous graph has already been withdrawn. Retry `setScene` with the updated snapshot.

In a local snapshot a scalar update looks up one source row and patches its retained instance ranges, including any affected highlight. A height change updates the affected cells, totals and promoted objects along the path from the terminal part to the root. A changed scalar with no visual mapping updates only the snapshot. Theme changes apply per-view colors on draw. Replacing the scene or the pack prepares resources for the whole scene. The next frame after any visual change still performs its usual culling and draw. Context restoration uploads the current atlas and retained resources and resumes rendering.

`getStats()` reads the last successful composite frame and the current backend state. A terminal backend failure clears `edgeHighlight` and the interaction targets immediately. The other statistics from that frame remain available for diagnosis. Replacing or revoking a graph clears its detail and instance counts immediately. Polling does not start the render loop.

- `frameId` advances once per successful frame. `frameAtMs` is its start time on the window's monotonic clock. `frameTimeMs` is the interval between consecutive frames in an active series and is `null` on the first frame or when rendering resumes from idle.
- `cpuFramePrepMs` covers the successful frame's viewport check, camera updates, and submission preparation. It excludes GPU submission, earlier resize attempts and observer delivery, work done by setters outside the frame, and asynchronous context restore.
- `chunkUploads` and `previewChunkUploads` count complete geometry registrations uploaded since the previous successful frame. `attributeUploadBytes` counts actual attribute range writes in the same interval. Initial upload and restore count toward the first successful frame of their context generation.
- `visibleInstances` counts exact node and landmark envelopes in the main CSS frustum, including one per visible promoted object. Blocks and hidden objects contribute zero. `detail` is `summary`, `coarse`, `full`, `mixed` or `empty` for adaptive scenes. Direct snapshots report the ordinary assembly level. Plan diagrams report `full` and count each step whose bounding box intersects the viewport, regardless of its outline. `viewMode` gives the projection of the last successful frame.
- `detailTransition` is `null` for a single view, including the first and last frames of a transition. During a blend it is a frozen snapshot of `{ weightB, active, submittedA, submittedB }`. The weight of view B is strictly between 0 and 1. `active` is `'a'` or `'b'` and identifies the view described by `detail` and `visibleInstances`.
- `submittedInstances` counts all main-view instanced rows. During a blend it equals `submittedA + submittedB`. Each side stays within `lod.maxInstances`. The active side pays for interactive lines and complete labels, including names from precomputed parts. Each visible base glyph or cached CJK character costs one row. A browser-shaped line costs one row in total. Each screen label on a map adds two rows for its plaque and pointer. Diagram titles and exits use glyph rows alone. Preview windows are separate.
- Budget diagnostics follow the latest detail decision even while another view is active. `deferredExpansions` counts remaining eligible steps blocked by the budget or its reserve. An expansion that would hide every surface is ineligible. When coverage fails, the main view clears and both submitted and visible instance counts fall to zero. A numeric `requiredInstances` gives the minimum budget for a fresh attempt at this pose, including the [expansion reserve](spatial-summaries.md#choosing-detail). The value is `null` on success, offscreen or when a fresh attempt cannot open the only visible roof. In that last case, [zoom in to the 6 CSS px entry threshold](spatial-summaries.md#budget-and-recovery).
- `dpr` reports the window's device pixel ratio at that frame. GPU size limits can reduce the backing buffer scale on either axis while the camera and input retain the CSS viewport. `gpuRenderer` is available when the browser exposes renderer information.
- `idle` means the ready engine has no pending or in-progress frame. During `onFrame(frameId)` the successful frame is available, and the engine is still processing that frame. Use `onStateChange(state)` to observe backend transitions, including a failure before the first frame.

## Specimen previews

Use `engine.specimens` to look up IDs for `setPreviews`. A single call can show the same specimen in both modes.

```ts
const specimen = engine.specimens[0];
if (specimen) {
  engine.setPreviews([
    {
      key: 'isometric',
      specimenId: specimen.id,
      mode: 'isometric',
      rectCss: { x: 16, y: 16, width: 120, height: 100 },
      lit: true,
    },
    {
      key: 'plan',
      specimenId: specimen.id,
      mode: 'plan',
      rectCss: { x: 16, y: 124, width: 120, height: 100 },
    },
  ]);
}
```

Each window may specify a clip rectangle, theme, monochrome flag, lit state and debug flags. Windows render in array order with the last on top. Clipping preserves the original framing. The intersection of the window, clip and viewport intercepts input in local CSS pixels, including the left and top edges and excluding the right and bottom. Even a positive sliver that rounds to zero backing pixels blocks input and map label placement. An empty intersection blocks neither. Diagram text stays in place. A preview can cover part of it wherever the window draws pixels. Windows share the canvas, WebGL context, atlas and scheduler. Call `setPreviews([])` to close them. Switching the pack clears previews and makes the new catalog available immediately.

Use `setDebug({ footprint: true, ports: true, origin: true })` for diagnostic marks on highlighted targets and previews. Each preview can override inherited flags. Ordinary Full footprint and port strokes remain available independently of diagnostic marks.
