# Engine runtime

Import `mount` from `strategl` and prepare a `SceneSnapshot` with `strategl/layout`. The package entry points can be imported in Node. Call `mount` in a browser with WebGL 2 and a container that has a CSS width and height. Run this TypeScript example with a bundler such as Vite.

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

The mount creates one focusable surface, a canvas and a virtual ARIA tree. It renders Prisms by default and fits a nonempty scene when its surface has room. Call `setScene(next)` to install a snapshot at the current camera pose. Before the initial fit runs, it follows the latest scene and waits while the scene is empty. Each `setScene(next, options)` call supplies the complete scene options. Omitted options return to defaults. Include the detail limit when changing only the current snapshot’s accents to preserve adaptive rendering. Each mount borrows its snapshot exclusively until replacement or disposal. Prepare independent buffers and metadata for each mount. Keep the mounted snapshot attached and use `patchAttribute` as its sole writer. Mounting the same container or snapshot twice throws. After disposal, the container and snapshot can be used again.

`setWorldPack` installs a declarative [WorldPack](world-packs.md) and updates the specimen catalog. `setTheme('light')` switches from the default dark theme. Pass `true` as the second argument for monochrome. `containerAccents` on mount or `setScene` copies a map of direct container IDs to colors. A valid mapped entity color takes precedence, followed by a valid container color and the theme accent. Lit is independent of the theme.

Pass `lod: { maxInstances: 32_000 }` on mount or in the second argument to `setScene` to enable [adaptive detail](spatial-summaries.md) for a grid layout. Theme, projection and pack changes keep the limit. The limit covers each complete main view across all passes. An [interrupted transition](spatial-summaries.md#interrupting-a-transition) can submit two such views in a frame. Invalid limits and unsupported layouts throw before replacing the displayed scene.

## Map labels

Pass a complete `labels` array to `mount` or `setScene`. Omitting it clears the names, even on the same snapshot. Use `setLabels` to replace just the names, keeping the camera, any gesture in progress and the current detail transition.

```ts
import type { MapLabel } from 'strategl';

const names: MapLabel[] = [
  { kind: 'node', id: scene.nodes[0]!.id, text: 'Gate A', priority: 2 },
  { kind: 'container', id: scene.containers[0]!.id, text: 'Harbor', priority: 1 },
];
engine.setLabels(names);
engine.setLabels([]); // Hide all text.
```

The host supplies the exact text and a finite numeric priority. Each pair of `kind` and `id` must identify a single existing `container`, `corridor`, `landmark` or `node`. Different owners can share text. A corridor can share its ID with a node. The engine copies the input and rejects a sparse list, duplicate owner, invalid reference or malformed entry synchronously, leaving the current set in place. Empty and whitespace-only strings are invalid. Keep leading, internal and trailing spaces where needed. A string containing anything outside printable ASCII (U+0020 through U+007E) is skipped in full. See the [font coverage and cost](map-font.md).

A corridor uses the midpoint of its longest straight run. Consecutive segments in the same direction count as one, including across the closing point of a loop. Equal lengths use the lexicographically first ordered pair of world endpoints. Text follows the ground plane if the entire word fits and stays clear of volumes and overlaid strokes. Otherwise a plaque points to the same midpoint. A container points to the center of its primary rectangle and an object to the center of its footprint at the current top height. Plan ignores height. The engine tries a plaque above or below the anchor and hides the entire label when neither fits.

Higher priorities go first. Ties use container, corridor, landmark, node order, then ascending ID in JavaScript code unit order. Titles use 18 CSS px and names use 16. The protected bounds include glyph overhang, spaces, the plaque and the whole pointer. The engine leaves 2 CSS px of clearance and requires 2 more for a new position. It remembers the previous side after a successful frame. Labels stay outside preview windows. Zoom and motion can change placement. Changing DPR alone keeps the same CSS decisions.

To keep the underlying map recognizable even without collisions, placement stops when the next eligible label would take the combined padded rectangles above 6% of the viewport. A newly appearing label needs 2% headroom within that allowance. If a retained position exceeds the allowance, the engine checks the same name once with the entry thresholds before deciding where to stop. This keeps the result stable on redraw. The first fitting label can exceed the area allowance. The [adaptive instance limit](spatial-summaries.md#budget-and-recovery) always applies.

Map labels have no interaction targets. Picking through a plaque, changing names or clearing them preserves the geometry and keyboard order. Provide full accessible names independently through `accessibility.describeTarget`. Pack changes and attribute patches retain names and update their placement against the new geometry.

## Camera and interaction

`panBy` and `zoomAt` use local CSS pixels, as does `project`. `flyTo` takes a world center and a zoom. `fitBounds` frames world bounds and `flyToEntity` frames an ID from the current scene. Both wait for a confirmed CSS border box with enough room. If the surface size is changing, the next confirmed size determines the fit. The runtime measures the resolved layout size before visual transforms. Place decorative borders and padding on the host. The reduced-motion preference follows the window by default. Use `setReducedMotion(true)`, `false`, or `'system'` to choose another policy. The preference applies to camera flights and adaptive detail. With motion enabled, even a zero-duration camera move can start a detail transition. Enabling reduced motion during a transition presents the current destination on the next frame. Re-enabling motion affects future changes.

Tap to select and Shift+tap to toggle. Drag to pan and pinch or scroll to zoom. Arrow keys pan, and `+` and `-` zoom. Shift+arrows, brackets, Home and End move the graph focus. Enter or Space selects the focused item, with Ctrl or Shift to toggle. Escape clears focus first and then selection. Hosts can supply controlled selection and hover independently and accept proposals with `engine.interaction.sync`. The [picking and focus guide](picking-and-focus.md) describes the event payloads and selection modes.

When a requested frame is waiting for a resize measurement, the engine completes it after the browser finishes delivering the new border box. Picking follows the last successfully presented camera and detail. Eligible releases wait while a shape, size or pack update leaves hit geometry unavailable. During a press, movement follows the camera and geometry on screen even if a pending edit has changed the next frame. The press, movements within tap tolerance, intervening presented frames and release must all agree on the same target kind and ID or on background. A target change cancels the gesture permanently, even if the original object reappears. A press without a reliable displayed target cannot start a tap. After a snapshot replacement, zero-sized surface or context loss, a new tap can begin once the current scene has been presented. At a covered pixel center with distinct rendered depths, picking resolves the visible silhouette. Coplanar Assembly faces use the same depth at the pixel center and keep their stable submission order. WebGL quantizes depth to 24 bits. If two distinct physical depths quantize to the same value, the renderer keeps the first submitted fragment and CPU picking resolves the physically nearest surface. The CPU includes geometric boundaries, while rasterized coverage depends on the pixel center.

## Retained data and diagnostics

The same snapshot drives both projections. Full and Coarse geometry stay resident. In direct mode the renderer enters Coarse above 2,500 visible nodes and landmarks or below an 8 CSS px cell pitch. It returns to Full at 2,000 or fewer visible objects and a pitch of at least 10 CSS px. Coarse uses a box shell of at most 12 triangles in isometric view. Plan uses a footprint quad throughout. Full-detail footprint and port strokes are culled in retained pages with room for their visible stroke, including at the viewport edge.

A scalar update looks up one source row and patches its retained instance ranges, including any affected highlight. A height change updates the affected cells, totals and promoted objects along the path from the terminal part to the root. A changed scalar with no visual mapping updates only the snapshot. Theme changes apply per-view colors on draw. Replacing the scene or the pack prepares resources for the whole scene. The next frame after any visual change still performs its usual culling and draw. Context restoration uploads the current atlas and retained resources and resumes rendering.

`getStats()` reads the last successful composite frame and the current backend state. It is safe to poll without starting the render loop.

- `frameId` advances once per successful frame. `frameAtMs` is its start time on the window's monotonic clock. `frameTimeMs` is the interval between consecutive frames in an active series and is `null` on the first frame or when rendering resumes from idle.
- `cpuFramePrepMs` covers the successful frame's viewport check, camera updates, and submission preparation. It excludes GPU submission, earlier resize attempts and observer delivery, work done by setters outside the frame, and asynchronous context restore.
- `chunkUploads` and `previewChunkUploads` count complete geometry registrations uploaded since the previous successful frame. `attributeUploadBytes` counts actual attribute range writes in the same interval. Initial upload and restore count toward the first successful frame of their context generation.
- `visibleInstances` counts exact node and landmark envelopes in the main CSS frustum, including one per visible promoted object. Blocks and hidden objects contribute zero. `detail` is `summary`, `coarse`, `full`, `mixed` or `empty` for adaptive scenes. In direct mode it is the ordinary assembly level. `viewMode` gives the projection of the last successful frame.
- `detailTransition` is `null` for a single view, including the first and last frames of a transition. During a blend it is a frozen snapshot of `{ weightB, active, submittedA, submittedB }`. The weight of view B is strictly between 0 and 1. `active` is `'a'` or `'b'` and identifies the view described by `detail` and `visibleInstances`.
- `submittedInstances` counts all main-view instanced rows. During a blend it equals `submittedA + submittedB`. Each side stays within `lod.maxInstances`. The active side pays for interactive lines and complete labels. Each non-space glyph costs one row. Each screen label adds two rows for its plaque and pointer. Preview windows are separate.
- Budget diagnostics follow the latest detail decision even while another view is active. `deferredExpansions` counts remaining eligible steps blocked by the budget or its reserve. `requiredInstances` is the minimum root cost when coverage fails, otherwise `null`. The failed coverage frame clears the main view and reports zero submitted and visible instances. An offscreen root gives an empty frame with `requiredInstances: null`.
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

Each window may specify a clip rectangle, theme, monochrome flag, lit state and debug flags. Windows render in array order with the last on top. Clipping preserves the original framing. The intersection of the window, clip and viewport intercepts input in local CSS pixels, including the left and top edges and excluding the right and bottom. Even a positive sliver that rounds to zero backing pixels blocks input and labels. An empty intersection blocks neither. Windows share the canvas, WebGL context, atlas and scheduler. Call `setPreviews([])` to close them. Switching the pack clears previews and makes the new catalog available immediately.

Use `setDebug({ footprint: true, ports: true, origin: true })` for diagnostic marks on highlighted targets and previews. Each preview can override inherited flags. Ordinary Full footprint and port strokes remain available independently of diagnostic marks.
