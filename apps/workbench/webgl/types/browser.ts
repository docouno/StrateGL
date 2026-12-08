import {
  attachAccessibility,
  attachViewportNavigation,
  createViewportCamera,
  createWebGL2Backend,
  type AccessibilityHandle,
  type InteractionController,
  type ViewportNavigationHandle,
} from 'strategl';

const camera = createViewportCamera();
const nav: ViewportNavigationHandle = attachViewportNavigation(
  document.createElement('div'),
  camera,
);
nav.refreshSize();
nav.dispose();
// @ts-expect-error The input surface must be an HTML element.
attachViewportNavigation({}, camera);

declare const controller: InteractionController;
const a11y: AccessibilityHandle = attachAccessibility(document.createElement('div'), {
  camera,
  controller,
});
a11y.dispose();
// @ts-expect-error The input surface must be an HTML element.
attachAccessibility({}, { camera, controller });

const backend = createWebGL2Backend(document.createElement('canvas'));
backend.dispose();
// @ts-expect-error The render surface must be an HTML canvas.
createWebGL2Backend(document.createElement('div'));
