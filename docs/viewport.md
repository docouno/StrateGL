# Viewport camera and frame loop

The root `strategl` export provides a camera, a demand-driven frame loop and an input adapter. The camera works in Node with ordinary binary64 numbers. Attach the adapter to an HTML element to receive browser input, physical border-box sizes in local CSS pixels, and the system reduced-motion preference.

## Mount a viewport

In a browser project that imports `strategl`, give the surface a layout size, keyboard focus and `touch-action: none`. This example displays the center coordinates as you move. The frame callback is also where a renderer can read the camera and draw a scene.

```html
<div id="viewport" tabindex="0" aria-label="Graph viewport"
     style="width: 100%; height: 24rem; touch-action: none"></div>
```

```js
import { attachViewportNavigation, createFrameLoop, createViewportCamera } from 'strategl';

const surface = document.querySelector('#viewport');
const loop = createFrameLoop((time) => {
  const moving = camera.advance(time);
  surface.textContent = `Center (${camera.centerU.toFixed(2)}, ${camera.centerV.toFixed(2)})`;
  if (moving) loop.invalidate();
});
const camera = createViewportCamera({ invalidate: loop.invalidate });
const navigation = attachViewportNavigation(surface, camera);
loop.invalidate();

function unmount() {
  navigation.dispose();
  loop.dispose();
}
window.addEventListener('pagehide', (event) => {
  if (!event.persisted) unmount();
});
```

A single contact starts panning after moving more than four local CSS pixels. The first pan applies the full displacement from the press. Wheel zoom keeps the ground point under the cursor. A two-contact pinch tracks the moving midpoint. With the surface focused, arrow keys move the view by 48 CSS pixels along screen axes, and `+`, `=` and `-` zoom about its center. The adapter measures the full border box, including fractional sizes. Place decorative framing outside the drawing area. Translation and positive axis-aligned CSS scaling are supported along the DOM parents and exposed slot assignments of the surface. In a component with a closed shadow root, mount navigation on a drawing surface inside the root so its layout ancestors are accessible. Each gesture uses the current visual rectangle.

The adapter observes border-box resizes. It checks for a switch of writing axes when the window resizes or attributes change along the observed ancestor chain. Call `navigation.refreshSize()` after a direct stylesheet edit that swaps the axes, or when Shadow DOM redistributes the surface to another slot. Calling `refreshSize()` before `fitBounds()` supplies a synchronous size estimate. When a fit depends on an exact fractional boundary, wait for the observed size or use `Engine.fitBounds()` on an engine-owned surface.

For custom controls, `panBy(dxCss, dyCss)` moves the content by that screen-space delta. To move the view 48 CSS pixels to the right, call `panBy(-48, 0)`. `zoomAt(xCss, yCss, factor)` scales about a point in the surface's local CSS pixels.

## Move or swap nodes on a mounted map

The [engine](engine.md#move-swap-and-restore-nodes) owns input on its surface. Enable `placement` on a resident grid snapshot to let a primary mouse press on an authorized 1×1 node start a move. With adaptive detail, zoom in until the participants appear in Coarse or Full detail. A peak in a summary cannot take part in an exchange.

- **Drag** the node without modifiers. Up to and including four local CSS pixels of travel still count as a click if the pointer stays on the same target. Crossing that threshold claims the entire drag, even if the pointer returns to the start. The gesture preserves selection. Dragging background, a locked object or a read-only map still pans.
- **Point** without dragging. Call `engine.placement.begin(nodeId)` from a button for a visible, permitted node. A successful call returns `{ ok: true }`, focuses the map and leaves selection unchanged. Point at the destination, then click with the primary mouse button. Changing targets during the press, exceeding the tap threshold or touching the surface with a finger or pen cancels the attempt.

Aim at a unit slot in the same container. A dashed outline marks the original footprint during a free move. A solid outline marks the destination and a cross marks a blocked slot. An exchange shows two solid outlines with an arrowhead at each destination.

- **Free slot.** The pointer projects onto the ground at `z = 0` in both views. The lane between slots does not snap to either neighbor. A visible object, including the moving node's own roof, blocks the ground beneath it. Releasing early can wait for a frame showing that exact free slot. The engine checks it again before accepting.
- **Another node.** Aim at its visible shape, including the roof or side in isometric view. Both nodes must be movable and `canSwap` must allow the pair. **Wait for the two direction marks before releasing.** The outlines and two-tone arrowheads use 16 line segments together. The frame must fit them all. Each arrow stroke needs at least one CSS pixel and one drawing-buffer pixel. After CSS scaling it must still span a CSS pixel and a device pixel along both axes. If the arrows are too small, zoom in or reduce the amount of CSS downscaling. Releasing before the pair has appeared or switching targets on release cancels the attempt. Leaving the pair and returning, even in a batch of pointer samples, requires a fresh frame. The engine checks the target and permissions again at acceptance.

Keep the participants and their marks clear of DOM controls, preview windows and closed regions. Let opaque panels receive pointer events so the browser can detect them during capture. Visibility checks sample the clipped shapes and target edges at pixel centers in the drawing buffer. In isometric view, one box must cover a small area around a center without a nearer object crossing it. Edge rounding can hide a sliver of a node or close a narrow gap between windows. For a free move, a visible roof or side can suffice even with the source footprint offscreen. A swap also needs visible direction marks on both footprints. If necessary, move a panel, pan, zoom out or switch to plan view and start again.

Use `onPreview` to show the proposed slot and any reason for refusal. An allowed exchange supplies the two ordered steps in `swap`. While waiting for the first destination, `begin` reports `target: null` and `reason: 'outside'` if the origin outline fits. Use `onHoverChange` to follow the object under the pointer. Only `onChange` reports a committed operation.

Press Escape or call `engine.placement.cancel()` to stop a gesture, including a free release waiting for a frame. Clicking a specimen window, losing focus or pointer capture, a second contact, a camera or surface size change, and context loss also cancel the gesture. Cancellation leaves placement and selection intact. Repeated samples in the same slot and a stationary preview need no animation loop.

## Project, query and fit

The center `(centerU, centerV)` lies on the ground at the middle of the viewport. For offsets `a = u - centerU`, `b = v - centerV`, add the following offsets to that middle. Screen Y increases downward.

| Mode | Zoom in CSS pixels | Screen X offset | Screen Y offset | Area of a unit ground cell |
| --- | --- | --- | --- | --- |
| `isometric` | Full tile width `I` | `I (a - b) / 2` | `I ((a + b) / 4 - sqrt(3/8) z)` | `I² / 4` |
| `plan` | Cell side `P` | `P a` | `P b` | `P²` |

`setViewMode('plan')` preserves the center and sets `P = I / 2`. The equivalent plan scale is clamped to [1/256, 4096]. Defaults are isometric, center (0, 0), tile width 64, and an empty viewport until `resize(widthCss, heightCss)` or attachment.

`project(u, v, z, out)` writes into a reusable `{ x, y }` object. Supply a known world height to `unproject(x, y, z, out)` with a reusable `{ u, v, z }`. In plan view the output lies on the ground. Distances and heights use isotropic world units. Coordinates near ±1,000,000 are covered by round-trip tests. Custom coordinates and bounds must keep differences from the camera and intermediate projection terms finite. `cellPitchCss(extent = 1)` gives the projected length of an axial ground step, `extent × I × sqrt(5)/4` or `extent × P`. All screen quantities use logical CSS pixels at every device pixel ratio.

For a layer over a mounted map, create the camera from [the last presented view](engine.md#camera-and-interaction). A queued input can already have changed the live camera. The [Workbench example](workbench.md#how-the-links-follow-the-map) uses the displayed projection for both rectangle selection and links.

Pass a physical `chunk.bounds` or `fragment.bounds` directly to `intersectsBounds(bounds, marginCss = 0)`. It intersects the closed projected solid, from `minZ` to the absolute top `maxHeightZ`, with the viewport expanded by the CSS margin. A touching edge is visible. The visibility test conservatively retains contacts within floating-point roundoff. A zero-width or zero-height viewport is empty.

`fitBounds(bounds, { paddingCss, durationMs })` centers the projected box and uses the largest allowed scale that fits the available axes, subject to the zoom limits. A point keeps the current zoom. A collapsed available area leaves the camera in place. `flyTo({ centerU, centerV, zoom }, durationMs = 240)` takes zoom in the current mode. Both transitions use smoothstep time and logarithmic zoom. Duration zero or reduced motion presents the destination on the next draw. A replacement flight samples the previous flight at command time. Drag, zoom and a view change take over from the last displayed pose.

## Frame ownership

A new loop is idle. Camera changes call `invalidate()`. Multiple requests before delivery share one RAF. Inside that callback, `advance(time)` updates the pose for this draw and returns whether another sample is needed. It leaves scheduling to the caller. A static view holds zero RAFs and executes zero draw callbacks.

Use `loop.setWakeAt(absoluteMs)` for a future change. The owner chooses the nearest deadline across its sources. A new call replaces the previous deadline, and `null` clears it. An unrelated redraw keeps a future wake. On a static plateau the loop holds one timer until the deadline, then requests one frame. A delayed delivery samples the current time once. Browser time is in the monotonic `performance.now()` domain. For a custom host pass a `FrameClock` to `createFrameLoop` and give the camera a `now` function reading the same clock.

The adapter borrows the camera. Its `dispose()` detaches input, observers, reduced-motion notifications and pointer capture. The owner disposes the loop to cancel pending work. Both disposals are repeatable.
