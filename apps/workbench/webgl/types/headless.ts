import { createFrameLoop, createViewportCamera, type Bounds, type FrameClock } from 'strategl';

declare const clock: FrameClock;
const loop = createFrameLoop(() => {}, clock);
const camera = createViewportCamera({ now: () => clock.now(), invalidate: loop.invalidate });
declare const bounds: Bounds;
camera.fitBounds(bounds);
loop.dispose();
