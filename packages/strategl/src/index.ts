import metadata from '../package.json' with { type: 'json' };

export const version: string = metadata.version;

export type * from './layout.js';
export type { ScreenPoint, WorldPoint, ViewMode } from './viewport/geometry.js';
export {
  createViewportCamera,
  type CameraPose,
  type FitOptions,
  type ViewportCamera,
  type ViewportCameraOptions,
} from './viewport/camera.js';
export { createFrameLoop, type FrameLoop, type FrameClock } from './viewport/frame-loop.js';
export { attachViewportNavigation } from './viewport/navigation.js';
