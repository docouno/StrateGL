import {
  attachAccessibility,
  attachViewportNavigation,
  createViewportCamera,
  createWebGL2Backend,
  mount,
  type AccessibilityHandle,
  type GraphInstallation,
  type GraphOptions,
  type GraphSnapshot,
  type GraphSource,
  type GraphState,
  type InteractionController,
  type ViewportNavigationHandle,
} from 'strategl';
import type { LayoutGraph, SceneSnapshot } from 'strategl/layout';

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

declare const input: LayoutGraph;
declare const initialSnapshot: GraphSnapshot;
// @ts-expect-error GraphSnapshot payload is opaque to callers.
void initialSnapshot.result;
const workerFactory = () => new Worker('./layout.js', { type: 'module' });
const graph: GraphSource = {
  input,
  version: initialSnapshot.version,
  initialSnapshot,
  signal: new AbortController().signal,
  workerFactory,
};
const host = document.createElement('div');
const options: GraphOptions = { lod: { maxInstances: 48_000 } };
const live = mount(host, {
  graph,
  ...options,
  workerFactory,
  interaction: { selection: [] },
  onGraphState(state: GraphState) {
    const installation: GraphInstallation = state.installation;
    if (state.stage === 'revoked') {
      // @ts-expect-error A revocation does not disclose the previous graph.
      void state.version;
    } else if (state.stage === 'ready') {
      live.interaction.sync({ installation, selection: [] });
    }
  },
});
const nextToken: GraphInstallation = live.setGraph(graph, options);
void nextToken;
live.revokeGraph();
// @ts-expect-error A numeric attempt cannot identify a mounted installation.
live.interaction.sync({ installation: 1, selection: [] });
// @ts-expect-error A graph always needs an instance budget.
live.setGraph(graph);
// @ts-expect-error A graph always needs an instance budget, including at mount.
mount(host, { graph });
// @ts-expect-error Mount accepts exactly one source.
mount(host, { scene, graph, ...options });
// @ts-expect-error An empty source cannot produce a frame.
mount(host, {});
