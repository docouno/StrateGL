import {
  attachAccessibility,
  attachViewportNavigation,
  createViewportCamera,
  createWebGL2Backend,
  mount,
  type AccessibilityHandle,
  type EdgeHighlight,
  type FrameDetail,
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
  lod: { maxInstances: 48_000 },
  routing: true,
  onFrame: (frame: number) => void frame,
});
engine.setScene(scene, { lod: { maxInstances: 64_000 }, routing: true });
engine.setEdgeHighlight('edge');
engine.setEdgeHighlight(null);
const highlightedEdgeId: string | null = engine.highlightedEdgeId;
void highlightedEdgeId;
const diagnostics: {
  readonly submittedInstances: number;
  readonly detailTransition: {
    readonly weightB: number;
    readonly active: 'a' | 'b';
    readonly submittedA: number;
    readonly submittedB: number;
  } | null;
  readonly requiredInstances: number | null;
  readonly deferredExpansions: number;
  readonly detail: FrameDetail;
  readonly edgeHighlight: EdgeHighlight | null;
} = engine.getStats();
const transition = engine.getStats().detailTransition;
if (transition) {
  // @ts-expect-error The published blend is immutable.
  transition.active = 'b';
}
const edge = engine.getStats().edgeHighlight;
if (edge) {
  // @ts-expect-error The published edge highlight status is immutable.
  edge.status = 'hidden';
}
void diagnostics;
// @ts-expect-error Routing expects a boolean opt-in; topology is carried by SceneSnapshot.
engine.setScene(scene, { routing: {} });
// @ts-expect-error A scene budget requires an instance limit.
engine.setScene(scene, { lod: {} });
// @ts-expect-error Thresholds are internal.
engine.setScene(scene, { lod: { maxInstances: 10, threshold: 1 } });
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
