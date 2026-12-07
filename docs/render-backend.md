# Render backend

The `strategl` entry point exports the domain-level `RenderBackend` contract and the browser factory `createWebGL2Backend(canvas, options)`. The host supplies prepared render data and orders the active chunk IDs. The backend runs ground and decals, depth-tested volumes, and overlays in that order. The library entry points can be imported in Node.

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
  attributeRevision: 0,
  ground: [{
    rectangles: new Float32Array([-3, -3, 6, 6]),
    color: [0.15, 0.2, 0.26, 1],
  }],
  volumes: [{
    template: 'wedge',
    material: 'paint',
    geometry: new Float32Array([-1, -1, 0, 2, 2, 1.5]),
    attributes: new Float32Array([0.3, 0.76, 0.95, 0]),
  }],
  polylines: [{
    segments: new Float32Array([-2.5, 1.5, 0, 2.5, 1.5, 0, 0, 0, 0, 0, 0, 0, 0]),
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

## Retained data

- Chunk origins are world-space JavaScript numbers. The backend subtracts the camera focus before converting the difference to GPU precision. Positions in chunks are local `Float32` values. Endpoints, dimensions, and heights use world units.
- A volume row contains a local anchor and three positive scale factors. The matching attribute row contains sRGB tint and a nonnegative linear emissive strength. A batch uses one template and one atlas region. The producer selects templates for the view and supplies complete footprints even when they extend into another chunk.
- Keep submitted descriptors and typed arrays readable and immutable while registered. Register shared resources before their chunks. Replacement of a template or material atlas takes effect for all dependent registrations, including hidden ones. Remove dependent chunks before removing a referenced template or material.
- Change `geometryRevision` to replace a chunk's geometry and attributes. An attribute-only change uses the same geometry revision and the same volume batch and row order. Only `attributeRevision` and the attribute arrays are read from that update. Revisions identify versions within one registration. Omit a chunk ID from the frame to hide it temporarily, or call `setChunk(id, null)` to release it and its overlay. A subsequent registration can reuse the ID and revisions.
- Use `setOverlay(id, { revision, polylines })` for chunk-local outlines and highlighted routes. It updates a separate GPU stream. Remove it with `setOverlay(id, null)`. Invalidate the host's frame loop after scene edits.

## Lines and material pixels

A line row consists of start XYZ, end XYZ, incoming direction XYZ, outgoing direction XYZ, and accumulated path length at the start. Use zero directions at true ends. At a join, supply the preceding and following segment directions even across a chunk boundary. Directions point along traversal. A closed outline supplies neighbors at its closing join. Exactly reversing or vanishing projected neighbors produce butt ends. Self-crossings composite in submission order.

When a chunk boundary cuts a straight span, supply optional `sectionDistances` with two nonnegative world distances per row: the omitted length before and after the section. Keep the row's endpoints in chunk-local coordinates and its prefix equal to the total path length up to the section start. Use the incoming and outgoing directions at the ends of the **original span** on every piece. For a three-unit span cut after 2.875 units, the first piece uses `[0, 0.125]` and the second uses `[2.875, 0]`. Both retain the original turn even when the stroke is wider than the last piece. Complete spans in the same batch use `[0, 0]`. Omitting the stream keeps the original 52-byte rows; supplying section distances alone adds eight GPU bytes per row.

For oblique joins and cuts across chunk origins, supply `spanEndpoints`, a `Float64Array` with six world coordinates per row: the original start and end `(u, v, z)` in traversal order. Copy the pair from the path before clipping and rounding. Reuse it for each piece of the same straight span. For the incoming and outgoing directions on neighboring spans, subtract the same original start from its end before conversion to Float32. Use `sectionDistances` for clipped sections as above. At each cut, round the shorter of the two distances to Float32 first. Subtract that stored value from the length of the original Float64 span to obtain the longer distance. Use this pair on opposite sides of the cut. The backend reconstructs the shared point before projecting it. If the stored longer distance rounds to the full span length, the chunk-local endpoint supplies the missing position. At that limit the cut inherits the precision of the submitted local coordinates. With only `segments`, the backend derives the slope and positions from the local endpoints.

The endpoint array costs 48 input bytes per row in batches that supply it. At registration the backend packs the direction and original endpoints into a chunk-local GPU stream. Clipped batches that supply both streams also retain the low parts of the local cut coordinates, adding 16 GPU bytes per row. In a retained overlay these coordinates are relative to the owner's origin at the time of registration. Moving that owner translates the overlay with it, including after context restoration.

Positive line widths clamp to at least one CSS pixel. World widths use the camera's cell pitch. Dash lengths are CSS pixels. For a dashed path made of axis-aligned ground segments, use distance in world steps along the entire path as the accumulated length, including earlier chunks. Both dash lengths must be positive. Line antialiasing uses the actual backing-pixels-per-CSS-pixel ratios.

The shared atlas contains tightly packed RGBA8 sRGB albedo and RG8 linear tint and emissive masks at the same dimensions. Row zero corresponds to texture coordinate `t=0`. Template UVs are normalized within their material rectangle and sampled between texel centers. Mask R interpolates between base and base × tint in linear RGB. Mask G scales emissive strength. Isometric faces receive fixed Lambert lighting, and plan uses the unlit tint and emissive result. Volumes are opaque. Ground and lines blend with premultiplied linear alpha. The default canvas receives premultiplied sRGB. For a canvas initialized before the factory call, the resolve respects its existing alpha mode. Initialization changes an explicitly configured sRGB drawing buffer to RGBA8 so the resolve encodes the output once. A straight-alpha canvas receives straight sRGB, and an opaque canvas composites against black in linear space before encoding to sRGB.

## Readiness and recovery

Give the backend exclusive use of the canvas's WebGL 2 drawing state. Before handing over an existing context, finish any active queries or transform feedback. Initialization consumes pending WebGL errors so subsequent diagnostics describe the backend's own operations. The factory returns in `pending` or `lost` if the canvas already has a lost context. It throws a `WebGL2Error` with code `WEBGL2_UNAVAILABLE` when it cannot acquire a context. The first transition to `ready` calls the host's `invalidate` callback. The backend uses the browser's nonblocking program-completion query when available. [KHR_parallel_shader_compile](https://registry.khronos.org/webgl/extensions/KHR_parallel_shader_compile/)

During `lost` and restoration `pending`, the backend accepts descriptor updates. `draw` returns false until the current generation is ready. Observe `state` or `onStateChange` for progress and read `error` after a transition to `failed`. Program link failures report `PROGRAM_LINK_FAILED` and the program name. Allocation and framebuffer failures report `GPU_RESOURCE_FAILED`. Call `dispose()` to release resources, including while initialization or restoration is pending.
