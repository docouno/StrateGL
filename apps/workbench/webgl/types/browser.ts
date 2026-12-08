import {
  attachAccessibility,
  attachViewportNavigation,
  createViewportCamera,
  createWebGL2Backend,
  type InteractionController,
} from 'strategl';

const camera = createViewportCamera();
attachViewportNavigation(document.createElement('div'), camera).dispose();
// @ts-expect-error The input surface must be an HTML element.
attachViewportNavigation({}, camera);

declare const controller: InteractionController;
attachAccessibility(document.createElement('div'), { camera, controller }).dispose();
// @ts-expect-error The input surface must be an HTML element.
attachAccessibility({}, { camera, controller });

const backend = createWebGL2Backend(document.createElement('canvas'));
backend.dispose();
// @ts-expect-error The render surface must be an HTML canvas.
createWebGL2Backend(document.createElement('div'));
