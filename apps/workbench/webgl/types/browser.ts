import {
  attachAccessibility,
  attachViewportNavigation,
  createViewportCamera,
  createWebGL2Backend,
  mount,
  Prisms,
  type AccessibilityHandle,
  type InteractionController,
  type PyramidSceneOptions,
  type ViewportNavigationHandle,
} from 'strategl';
import type { PyramidRef, PyramidSource, SceneSnapshot, WorldPack } from 'strategl/layout';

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
  onFrame: (frame: number) => void frame,
});
engine.setScene(scene, { lod: { maxInstances: 64_000 } });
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
  readonly detail: 'empty' | 'summary' | 'coarse' | 'full' | 'mixed';
} = engine.getStats();
const transition = engine.getStats().detailTransition;
if (transition) {
  // @ts-expect-error The published blend is immutable.
  transition.active = 'b';
}
void diagnostics;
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

declare const root: PyramidRef;
const source: PyramidSource = {
  root,
  async loadPart(ref, signal) {
    const abort: AbortSignal = signal;
    const response = await fetch('/parts/' + ref.partId, { signal: abort });
    return response.arrayBuffer();
  },
};
const map = { source, limits: { maxBytes: 2_097_152, maxRecords: 32_768 } };
const lod = { maxInstances: 32_000 };
const layoutWorldPack: WorldPack = Prisms;
const pyramidOptions: PyramidSceneOptions = { lod, worldPack: layoutWorldPack };
const explorer = mount(document.createElement('div'), {
  scene: map,
  lod,
  onPyramidStateChange(status) {
    const state: 'loading' | 'ready' | 'error' = status.state;
    const error: Error | null = status.error;
    void [state, error];
  },
});
explorer.setScene(null);
explorer.setWorldPack(layoutWorldPack);
explorer.setScene(map, pyramidOptions);
// @ts-expect-error Replacing with a pyramid map requires an explicit lod budget.
explorer.setScene(map);
const target = explorer.interaction.getTarget('peak');
if (target?.storage === 'pyramid' && target.kind !== 'container') {
  const row: number = target.address.row;
  const addressSource: 'object' | 'peak' = target.address.source;
  void [row, addressSource, target.fragmentId, target.version.access];
  // @ts-expect-error A pyramid address does not borrow a chunk from a snapshot.
  void target.address.chunk;
  // @ts-expect-error A pyramid address uses source ('object' | 'peak'), not table kind.
  void target.address.kind;
}
// @ts-expect-error Opening a map requires an explicit budget.
mount(document.createElement('div'), { scene: map });
// @ts-expect-error An external accent map requires a full snapshot.
mount(document.createElement('div'), { scene: map, lod, containerAccents: new Map() });
// @ts-expect-error A source installation cannot supply external container colors.
explorer.setScene(map, { lod, containerAccents: new Map() });
explorer.dispose();
