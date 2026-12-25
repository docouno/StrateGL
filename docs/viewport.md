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
