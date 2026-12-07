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
export type * from './render/backend.js';
export {
  createWebGL2Backend,
  type WebGL2Backend,
  type WebGL2BackendOptions,
} from './render/webgl2.js';
export { WebGL2Error, type WebGL2DiagnosticCode } from './render/webgl-resources.js';
export type * from './world/types.js';
export { createMaterialAtlas } from './world/atlas.js';
export { compileWorldPack } from './world/compile.js';
export { Prisms } from './world/prisms.js';
