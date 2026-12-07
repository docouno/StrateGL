import {
  createFrameLoop,
  createViewportCamera,
  type Bounds,
  type FrameClock,
  type RenderBackend,
  type RenderFrame,
} from 'strategl';

declare const clock: FrameClock;
const loop = createFrameLoop(() => {}, clock);
const camera = createViewportCamera({ now: () => clock.now(), invalidate: loop.invalidate });
declare const bounds: Bounds;
camera.fitBounds(bounds);
loop.dispose();

declare const backend: RenderBackend;
declare const frame: RenderFrame;
backend.draw(frame);
