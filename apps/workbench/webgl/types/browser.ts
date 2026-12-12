import {
  attachAccessibility,
  attachViewportNavigation,
  createViewportCamera,
  createWebGL2Backend,
  mount,
  type AccessibilityHandle,
  type InteractionController,
  type ViewportNavigationHandle,
} from 'strategl';
import type { SceneSnapshot } from 'strategl/layout';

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

declare const scene: SceneSnapshot;
const engine = mount(document.createElement('div'), {
  scene,
  containerAccents: new Map([['root', '#123456']]),
  summaryRegions: ['root'] as const,
  onFrame: (frame: number) => void frame,
});
engine.setScene(scene, { summaryRegions: ['first', 'second'] });
// @ts-expect-error Summary regions use logical container IDs.
engine.setScene(scene, { summaryRegions: [0] });
engine.patchAttribute('node', 'lit', true);
engine.setReducedMotion('system');
engine.setPreviews([
  {
    key: 'preview',
    specimenId: engine.specimens[0]!.id,
    rectCss: { x: 2, y: 3, width: 40, height: 50 },
    mode: 'plan',
  },
]);
engine.dispose();
// @ts-expect-error The runtime mount target must be an HTML element.
mount({}, { scene });
