# Render backend

The `strategl` entry point exports the domain-level `RenderBackend` contract and the browser factory `createWebGL2Backend(canvas, options)`. The host supplies prepared render data and orders the active chunk IDs. The backend runs ground and decals, depth-tested volumes, and overlays in that order. The library entry points can be imported in Node.

## Main-view instance accounting

The [mounted engine](spatial-summaries.md) prices each retained page using its active mesh counts and current palette. The submitted total sums the instance argument of every instanced draw across all three passes of the main view. Empty volume slots with zero width and fully transparent lines cost zero. A flat instance with positive width counts. Fullscreen resolves and preview windows are separate. A page crossing the viewport boundary costs all its submitted rows. A single row can reference a mesh with several disconnected supports, so triangles, draw calls, exact visible objects and submitted rows measure different work.

## Mounted text passes

The mounted engine prepares [map labels](engine.md#map-labels) internally. It subtracts the camera in double precision before writing CSS quad origins, two edge vectors, UV bounds and a kind to the instance buffer. Direct scenes draw ground names after all ground lines and before depth-tested volumes. The engine tests the full projected band against the submitted pages, including port rings, highlights and diagnostic strokes. Page envelopes narrow the search. Projected boxes and stroke segments determine contact.

Screen names draw after highlights, before specimen windows and the single color resolve. During a blend the engine draws one set at full opacity over the composite and charges it to the active view. Text disables depth testing and writes no depth. A glyph or a complete shaped run costs one instance. A screen label also costs one instance each for its plaque and pointer.

Both passes share the [map font](map-font.md) textures. They use bilinear filtering without mipmaps and preserve label order in one instanced draw per pass.

| Texture | GPU storage | Coverage and color |
| --- | --- | --- |
| Base glyphs | Linear RGBA8, up to 1 MiB | Median RGB distance and its screen gradient |
| Simple CJK glyphs | 1024 × 1024 R8, 1 MiB | Signed distance and its screen gradient |
| Shaped runs | 1024 × 1024 RGBA8, 4 MiB | Premultiplied linear color, including color emoji |

Ground labels have a contrasting halo. The shader expands distance coverage for glyphs and samples nearby alpha behind shaped runs. Filtering stays within each dynamic quad so a neighboring slot cannot tint its edge.

The renderer creates each texture on first use in a context generation. Both passes reuse the base atlas after its first successful upload. If an interruption prevents the renderer from confirming that upload, it discards the texture and retries the next time a label needs the atlas.

Dynamic pages transfer changed regions directly from their CPU mirrors in rows of 64 × 64 cells. A slot can acquire different pixels at unchanged UVs. Both passes share the uploaded cell versions. The two instance buffers track changes independently and transfer only changed rows. After an interruption, the renderer can resend cells or rows whose transfer it could not confirm.

Clearing labels sets the active count to zero. Textures can stay allocated until disposal or context loss. After recovery the renderer uploads the base atlas only if needed and restores only the dynamic regions required by the current names. Geometry upload counters exclude these transfers. Use the [instrumented replay](label-benchmark.md) for actual byte counts.

## First frame

This browser module assumes a `<canvas>` and a bundler or import map that resolves `strategl`. It submits an indexed wedge, a ground rectangle, and a dashed route. The camera and backend share one demand-driven frame loop.

```js
import { createFrameLoop, createViewportCamera, createWebGL2Backend } from 'strategl';

const canvas = document.querySelector('canvas');
const widthCss = 480;
const heightCss = 270;
canvas.style.width = `${widthCss}px`;
canvas.style.height = `${heightCss}px`;
canvas.width = Math.round(widthCss * devicePixelRatio);
canvas.height = Math.round(heightCss * devicePixelRatio);

const origin = 1_000_000;
const camera = createViewportCamera({
  widthCss, heightCss, centerU: origin, centerV: origin, zoom: 70,
  invalidate: () => loop.invalidate(),
});
const frame = {
  camera,
  widthPx: canvas.width,
  heightPx: canvas.height,
  background: [0.07, 0.09, 0.12, 1],
  chunks: ['specimen'],
};
const loop = createFrameLoop((now) => {
  if (camera.advance(now)) loop.invalidate();
  backend.draw(frame);
});
const backend = createWebGL2Backend(canvas, {
  invalidate: loop.invalidate,
  onStateChange(state) {
    if (state === 'failed') console.error(backend.error);
  },
});

// u, v, z, normal U/V/Z, s, t. Duplicate vertices where face normals differ.
backend.setTemplate('wedge', {
  vertices: new Float32Array([
    0, 0, 0, -1, 0, 1, 0, 0,
    1, 0, 1, -1, 0, 1, 1, 0,
    0, 1, 0, -1, 0, 1, 0, 1,
    1, 1, 1, -1, 0, 1, 1, 1,

    0, 1, 0, 0, 1, 0, 0, 0,
    1, 1, 0, 0, 1, 0, 1, 0,
    1, 1, 1, 0, 1, 0, 1, 1,

    1, 0, 0, 1, 0, 0, 0, 0,
    1, 1, 0, 1, 0, 0, 1, 0,
    1, 0, 1, 1, 0, 0, 0, 1,
    1, 1, 1, 1, 0, 0, 1, 1,
  ]),
  indices: new Uint16Array([0, 1, 2, 1, 3, 2, 4, 5, 6, 7, 8, 9, 8, 10, 9]),
});
backend.setMaterialAtlas({
  width: 1,
  height: 1,
  albedo: new Uint8Array([240, 240, 240, 255]),
  masks: new Uint8Array([255, 0]),
  materials: [{ id: 'paint', x: 0, y: 0, width: 1, height: 1 }],
});
backend.setChunk('specimen', {
  originU: origin,
  originV: origin,
  geometryRevision: 0,
  ground: [{
    rectangles: new Float32Array([-3, -3, 6, 6]),
    color: [0.15, 0.2, 0.26, 1],
  }],
  volumes: [{
    template: 'wedge',
    material: 'paint',
    geometry: new Float64Array([-1, -1, 0, 2, 2, 1.5]),
    attributes: new Float32Array([0.3, 0.76, 0.95, 0]),
  }],
  polylines: [{
    segments: new Float64Array([
      -2.5, 1.5, 0, 2.5, 1.5, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 1,
    ]),
    width: 4,
    widthUnit: 'css',
    color: [1, 0.72, 0.25, 1],
    dash: { onCss: 9, offCss: 5 },
  }],
});

// The initial ready transition and every successful restoration invalidate once.
// Call this cleanup when unmounting the canvas.
function dispose() {
  loop.dispose();
  backend.dispose();
}
```

The example shows the faces visible from the fixed dimetric view. Supply the complete mesh if it will be used in other views. To resize a live surface, update the canvas backing dimensions, the camera's physical CSS dimensions, and the frame's pixel dimensions together, then invalidate. The frame dimensions must match the WebGL drawing buffer. A zero-sized viewport skips drawing.

`RenderFrame.views` can display additional windows on the same canvas. Each window supplies a camera, background, chunk list and `rectCss` measured in surface-local CSS pixels from the top left. The camera fits the full rectangle. An optional `clipCss` crops the window in those same coordinates. The standalone backend reads the frame description before checking resource IDs or issuing WebGL commands. Each window clears color and depth inside its visible area before submitting its passes. Windows later in the list cover earlier ones. The renderer resolves the shared linear framebuffer to the canvas once.

The [mounted engine](engine.md) composites adaptive detail inside its own backend. It renders two complete views at the same camera and backing size, including unchanged neighbors. Both use a common depth range for volumes, with independent clears of the shared depth buffer. Physical height envelopes cover future stages and possible promoted objects. Tall ports still affect culling without consuming volume depth precision.

The first blend allocates one spare framebuffer and color texture. Both colors use RGBA16F when available and SRGB8_ALPHA8 otherwise. The renderer samples B into A with a constant blend weight on all four premultiplied linear channels. It then draws the active highlights at full strength, renders each preview once and resolves to the canvas once. Stable geometry stays resident across reversals. The spare color can be reused until disposal or context loss. At 2560 × 1440 it costs 28.125 MiB in RGBA16F or 14.0625 MiB in SRGB8_ALPHA8.

## Retained data

- Chunk origins are world-space JavaScript numbers within `[-2^53 + 1, 2^53 - 1]`. Ground rectangles use chunk-local `Float32` positions. Volume instances use chunk-local `Float64` geometry rows with local anchors and positive scales up to `2^32` (and scaled local coordinates within `[-2^33, 2^33]`). WebGL packs compact double-single `Float32` words during chunk upload and projects them relative to the chunk origin without retaining a duplicate packed buffer on the CPU. The volume depth interval comes from the submitted bounds and is independent of camera translation. Polyline endpoints use `Float64` positions relative to the chunk origin in U and V. Dimensions and heights use world units.
- A volume row contains six `Float64` values in order `(u, v, baseZ, scaleU, scaleV, scaleZ)`. Scale factors are positive (`Math.fround(scale) > 0`) and within the supported local range. The matching `Float32Array` attribute row contains sRGB tint and a finite nonnegative linear emissive strength. Use `(-1, 0, 0)` for the view palette's accent and `(-2, 0, 0)` for its outline. Each batch uses a single template and either one atlas material or one material per row. The latter preserves row order across material changes, including at a depth tie.
- Use `patchInstances(id, updates)` to write ranges in a registered volume batch. Each entry supplies a `batch` index, a starting row `offset`, and one or more of `attributes`, `geometry` and `materials` with the same nonempty row range. Attributes can change in any batch. Geometry changes require a fixed `VolumeBatch.bounds` envelope, and material changes require that same envelope and per-row materials.
- In an envelope, U/V coordinates are relative to the chunk origin and Z coordinates are in world space. Page anchors can include an authored part's physical offset and share the `[-2^33, 2^33]` scaled coordinate range. Scales stay within `2^32`. A page allows zero Z scale for flat geometry. Rows with all three scales zero reserve addresses without drawing. Adding or removing active rows can repack that page's GPU streams in the original row order. A patch retains the buffer objects and updates the restore source.
- Registration reads descriptor fields and copies instance attributes, per-row material IDs and enveloped instance geometry. Keep borrowed template, atlas, ground, line and unenveloped instance geometry arrays attached and immutable until release. Register shared resources before their chunks. Replacement of a template or material atlas takes effect for all dependent registrations, including hidden ones. Remove dependent chunks before removing a referenced template or material.
- Change `geometryRevision` to replace a chunk registration. Omit a chunk ID from the frame to hide it temporarily, or call `setChunk(id, null)` to release it and its overlay. A subsequent registration can reuse the ID and revision.
- The mounted engine uses dedicated overlay pages for [requested edge routes](engine.md#highlight-one-edge). Each page uses its cell origin and can exist independently of visible ground. During a transition these overlays draw once after composition.
- Use `setOverlay(id, { revision, polylines })` for chunk-local outlines and highlighted routes. It updates a separate GPU stream. With `dynamic: true`, the renderer retains buffers by batch index and updates the changed range when the existing capacity can hold it. Each revision's segment count determines how much it draws. Remove the overlay with `setOverlay(id, null)`. Invalidate the host's frame loop after scene edits.

## Lines and material pixels

Each `PolylineBatch.segments` row is 15 `Float64` values in traversal order:

| Offset | Values |
| --- | --- |
| 0–5 | Original straight span's start and end `(u, v, z)` in the owning chunk's coordinates |
| 6–11 | Incoming direction at the start and outgoing direction at the end, three world components each |
| 12 | Cumulative projected path length at the original start, measured in projected ground-axis steps |
| 13–14 | Visible interval `[t0, t1]` along the original span, with `0 <= t0 < t1 <= 1` |

Use `[0, 1]` for a complete span. When a chunk boundary cuts it at `t = 0.75`, express the original endpoints relative to each chunk's origin and keep the neighbor directions and prefix the same. The first chunk uses `[0, 0.75]` and the second uses `[0.75, 1]`. Compute the split parameter once so either chunk can draw its part independently. Build generated detail such as port rings directly in chunk-local coordinates to preserve fractional offsets. The backend computes the cut positions during registration. An overlay moves with its owner, including after context restoration.

At each turn, get the incoming and outgoing directions from the adjoining original spans. Use zero directions at true path ends and fill in both neighbors at the closing join of an outline. Exactly reversing or vanishing projected neighbors produce butt ends. Self-crossings composite in submission order.

Positive line widths clamp to at least one CSS pixel. World widths use the camera's cell pitch. Dash lengths are CSS pixels. For a dashed path, sum the lengths of its projected spans before the current span and divide by the projected length of one ground-axis step. A path made of axis-aligned ground segments can count world steps directly, including earlier chunks, in either projection. Other paths need a prefix for the projection they use. Both dash lengths must be positive. Line antialiasing uses the actual backing-pixels-per-CSS-pixel ratios.

The shared atlas contains tightly packed RGBA8 sRGB albedo and RG8 linear tint and emissive masks at the same dimensions. Row zero corresponds to texture coordinate `t=0`. Template UVs are normalized within their material rectangle and sampled between texel centers. Mask R interpolates between base and base × tint in linear RGB. Mask G scales emissive strength. Isometric faces receive fixed Lambert lighting, and plan uses the unlit tint and emissive result. Volumes are opaque. Ground and lines blend with premultiplied linear alpha. The default canvas receives premultiplied sRGB. For a canvas initialized before the factory call, the resolve respects its existing alpha mode. Initialization changes an explicitly configured sRGB drawing buffer to RGBA8 so the resolve encodes the output once. A straight-alpha canvas receives straight sRGB, and an opaque canvas composites against black in linear space before encoding to sRGB.

Each view can supply a palette. Ground and line colors accept explicit sRGB tuples or palette roles. A null hairline color hides hairline batches. Volume tint triplets `(-1, 0, 0)` and `(-2, 0, 0)` select the view's accent and outline colors. Enabling monochrome converts instance tints to linear luminance. Palette roles default to white in a view without a palette. Changing a view palette changes the uniforms used for drawing and keeps the existing instance buffers.

## Readiness and recovery

Give the backend exclusive use of the canvas's WebGL 2 drawing state. Before handing over an existing context, finish any active queries or transform feedback. Initialization consumes pending WebGL errors so subsequent diagnostics describe the backend's own operations. The factory returns in `pending` or `lost` if the canvas already has a lost context. It throws a `WebGL2Error` with code `WEBGL2_UNAVAILABLE` when it cannot acquire a context. The first transition to `ready` calls the host's `invalidate` callback. The backend uses the browser's nonblocking program-completion query when available. [KHR_parallel_shader_compile](https://registry.khronos.org/webgl/extensions/KHR_parallel_shader_compile/)

During `lost` and restoration `pending`, the backend accepts descriptor updates. `draw` returns false until the current generation is ready. Observe `state` or `onStateChange` for progress and read `error` after a transition to `failed`. Program link failures report `PROGRAM_LINK_FAILED` and the program name. Allocation and framebuffer failures report `GPU_RESOURCE_FAILED`. Call `dispose()` to release resources, including while initialization or restoration is pending.

The WebGL backend exposes `chunkUploads`, `previewChunkUploads` and `attributeUploadBytes` from the last successful draw interval. Counts include transfers made before submission, such as context recovery. A registration passed to `setChunk` with `{ preview: true }` counts towards preview uploads. `gpuRenderer` is read once per ready context generation and is null when the browser withholds the device name.
