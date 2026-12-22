import {
  mount,
  type Engine,
  type EngineOptions,
  type GraphState,
  type PyramidState,
  type RenderBackendState,
  type SceneOptions,
  type SceneSnapshot,
} from 'strategl';
import { diagramReadingZoom } from 'strategl/layout';
import { installedRevision, readPlan, type PlanState } from './plan-view.js';
import { routedPlan, type RoutedPlan } from './routed-plan.js';
import { observeFrame, observePlan, observeScene } from './observations.js';
import { createPlacementDemo, type PlacementControls } from './placement.js';
import { fitScene, prepareSource, type preparePreset, type SpecimenSource } from './scenes.js';
import type { Settings } from './settings.js';
import type { PerfMonitor } from './perf-monitor.js';

function sceneOptions({ options, labels }: ReturnType<typeof preparePreset>, settings: Settings) {
  return labels ? { ...options, labels: labels[settings.names] } : options;
}

function reducedMotion({ motion }: Settings) {
  return motion === 'system' ? 'system' : motion === 'reduce';
}

// Commands belong to the installed source. A prepared replacement may still
// be waiting for the old source's requests to be cancelled.
export type SourceState =
  | PlanState
  | { kind: 'graph'; state: GraphState | null }
  | { kind: 'precomputed'; state: PyramidState['state'] }
  | { kind: 'placed'; routes: SceneSnapshot['edges'] | null; placement?: PlacementControls }
  | null;

type Action = 'change' | 'navigate' | 'restore' | 'reopen';

export function openSession(
  host: HTMLElement,
  initial: Settings,
  hud: PerfMonitor,
  onState: (state: RenderBackendState) => void,
  onSource: (source: SourceState) => void,
) {
  let grant = 1;
  let prepared: ReturnType<typeof prepareSource> | null = prepareSource(initial, grant, onMapAbort);
  let demo = placementFor(initial);
  let source: SourceState = null;
  function placementFor(settings: Settings) {
    if (settings.scene !== 'placement') {
      return null;
    }
    const own = createPlacementDemo(
      settings.edit,
      () => engine.placement!,
      () => {
        if (active && demo === own) {
          publishInstalled();
        }
      },
    );
    return own;
  }
  function install<T>(open: (options: Pick<SceneOptions, 'placement'>) => T): T {
    return demo ? demo.install(open) : open({});
  }
  function publish(next: SourceState) {
    if (
      next?.kind === 'precomputed' &&
      source?.kind === 'precomputed' &&
      source.state === next.state
    ) {
      return;
    }
    source = next;
    onSource(next);
  }
  function publishInstalled(error: string | null = null) {
    if (prepared?.kind === 'diagram') {
      publish({ kind: 'diagram', plan: prepared, overview: false, branch: null, error });
      observePlan(prepared);
    } else if (prepared?.kind === 'placed') {
      publish({
        kind: 'placed',
        routes: prepared.options.routing ? prepared.snapshot.edges : null,
        ...(demo && { placement: demo.controls }),
      });
    } else if (prepared?.kind === 'graph') {
      publish({ kind: 'graph', state: null });
    }
  }
  let frameListener: ((time: number) => void) | null = null;
  let stateListener: ((state: RenderBackendState) => void) | null = null;
  let active = true;
  // The engine aborts pending reads before notifying us of terminal failure.
  // Ordinary cancellations on a live map must leave its controls alone.
  function onMapAbort() {
    if (active && !engine.pyramid) {
      publish(null);
    }
  }
  const ruler = { x: 0, y: 0 };
  const engineSettings = {
    ...(window.__observeWorkbench && {
      interaction: {
        onSelectionChange(event) {
          window.__observeWorkbench?.({ type: 'selection', event });
        },
      },
    }),
    theme: initial.night ? 'dark' : 'light',
    monochrome: initial.mono,
    labelsVisible: initial.labels,
    reducedMotion: reducedMotion(initial),
    onFrame() {
      const submittedAt = performance.now();
      if (active) {
        observeFrame(engine, submittedAt);
        frameListener?.(submittedAt);
        // During the benchmark the engine presents its own maps.
        if (source?.kind === 'diagram' && !frameListener) {
          const start = engine.project(0, 0, 0, ruler).x;
          const pitch = engine.project(1, 0, 0, ruler).x - start;
          // Subtracting two projected positions can lose a fraction of a CSS pixel on pan.
          const overview = pitch + 1e-9 < diagramReadingZoom;
          if (overview !== source.overview) {
            publish({ ...source, overview });
          }
        }
        hud.frame(
          prepared?.kind === 'diagram' ? null : (prepared?.options.lod?.maxInstances ?? null),
        );
      }
    },
    onGraphState(state) {
      if (!active) {
        return;
      }
      if (state.stage === 'loading' || state.stage === 'revoked') {
        hud.clearFrame();
      }
      if (state.stage !== 'revoked' || source?.kind === 'graph') {
        publish({ kind: 'graph', state });
      }
      window.__observeWorkbench?.({
        type: 'graph',
        stage: state.stage,
        execution: state.stage === 'revoked' ? null : state.execution,
      });
    },
    onPyramidStateChange(map) {
      if (active) {
        publish({ kind: 'precomputed', state: map.state });
        if (map.state === 'ready') {
          hud.refreshFrame();
        } else {
          hud.clearFrame();
        }
      }
    },
    onStateChange(state) {
      if (active) {
        // Leaving the source can synchronously render its disabled controls.
        hud.state(
          state === 'ready' && !prepared && source?.kind === 'precomputed' ? 'unavailable' : state,
        );
        if (state === 'failed') {
          prepared = null;
          // A benchmark replaces the graph with an explicit scene. Only a
          // still mounted graph can report its own terminal failure.
          if (
            source?.kind === 'diagram' ||
            source?.kind === 'precomputed' ||
            (source?.kind === 'graph' && source.state?.stage !== 'failed')
          ) {
            publish(null);
          }
        }
        onState(state);
        window.__observeWorkbench?.({ type: 'state', state });
        stateListener?.(state);
      }
    },
  } satisfies Omit<EngineOptions, 'scene' | 'graph'>;
  const engine: Engine = install((placement) => {
    const first = prepared!;
    if (first.kind === 'diagram') {
      return mount(host, { ...engineSettings, scene: first.diagram, viewMode: 'plan' });
    }
    return mount(host, {
      ...engineSettings,
      viewMode: initial.mode,
      ...(first.kind === 'graph'
        ? { graph: first.graph, ...first.options }
        : first.kind === 'precomputed'
          ? { scene: first.scene, ...first.options }
          : { scene: first.snapshot, ...sceneOptions(first, initial), ...placement }),
    });
  });
  const canvas = host.querySelector('canvas')!;
  const surface = canvas.parentElement!;

  function resetView({ mode, scene }: Settings) {
    if (prepared?.kind === 'diagram') {
      readPlan(engine, host, prepared);
      return;
    }
    // Live graphs and precomputed sources fit themselves after validation.
    if (prepared?.kind !== 'placed') {
      return;
    }
    if (scene === 'labels-sparse' || scene === 'labels-dense') {
      engine.flyTo({ centerU: 16, centerV: 8, zoom: mode === 'plan' ? 24 : 48 }, 0);
      return;
    }
    if (scene !== 'lod-regions' && scene !== 'labels-regions') {
      fitScene(engine, prepared.snapshot);
      return;
    }
    // Begin with two summaries, before either neighbor has earned priority.
    const { u, v, spanU, spanV } = prepared.snapshot.fragments[0]!;
    const zoom = mode === 'plan' ? 2 : 4 / Math.sqrt(1.25);
    engine.flyTo({ centerU: u + spanU / 2, centerV: v + spanV / 2, zoom }, 0);
  }

  window.__observeWorkbench?.({ type: 'mount', engine });
  hud.attach(engine, host);
  onState(engine.getStats().state);
  publishInstalled();
  if (prepared.kind === 'placed') {
    observeScene(initial, prepared);
  }
  resetView(initial);
  let applied = initial;
  let sceneFrameId = engine.getStats().frameId;
  let pending: { settings: Settings; action: Action } | null = null;

  function installSource(settings: Settings, replace: boolean) {
    const wasPrecomputed = prepared?.kind === 'precomputed';
    publish(settings.scene === 'precomputed' ? { kind: 'precomputed', state: 'loading' } : null);
    if (replace) {
      const next = prepareSource(settings, ++grant, onMapAbort);
      demo = placementFor(settings);
      // Local presets have independent IDs. Switching sources or graphs already clears interaction.
      if (
        (prepared?.kind === 'placed' || prepared?.kind === 'diagram') &&
        (next.kind === 'placed' || next.kind === 'diagram')
      ) {
        engine.interaction.clearSelection();
        engine.interaction.setFocus(null);
        engine.interaction.setHover(null);
      }
      prepared = next;
    }
    if (!prepared) {
      return;
    }
    if (prepared.kind === 'graph') {
      engine.setGraph(prepared.graph, prepared.options);
      if (active && engine.getStats().state !== 'failed') {
        hud.clearFrame();
        publishInstalled();
      }
    } else if (prepared.kind === 'precomputed') {
      sceneFrameId = engine.getStats().frameId;
      engine.setScene(prepared.scene, prepared.options);
    } else {
      if (prepared.kind === 'diagram') {
        engine.setScene(prepared.diagram);
      } else {
        const { snapshot } = prepared;
        const options = sceneOptions(prepared, settings);
        install((placement) => engine.setScene(snapshot, { ...options, ...placement }));
      }
      if (!prepared) {
        return;
      }
      if (wasPrecomputed) {
        hud.clearFrame();
      }
      sceneFrameId = engine.getStats().frameId;
      publishInstalled();
      if (prepared.kind === 'placed') {
        observeScene(settings, prepared);
      }
    }
  }

  let editing = false;
  function editPlan() {
    if (!active || editing || source?.kind !== 'diagram') {
      return;
    }
    const previous = source;
    let next: RoutedPlan | undefined;
    let error: string | null = null;
    editing = true;
    try {
      next = routedPlan(previous.plan.revision === 'A' ? 'B' : 'A', ++grant);
      engine.setScene(next.diagram);
    } catch (reason) {
      error = reason instanceof Error ? reason.message : String(reason);
    } finally {
      editing = false;
    }
    if (!active || prepared !== previous.plan || engine.getStats().state === 'failed') {
      return;
    }
    const installed = installedRevision(engine);
    if (installed === previous.plan.revision) {
      publish({
        ...previous,
        error: 'Edit rejected. ' + (error ?? 'The previous revision is still active.'),
      });
      return;
    }
    if (!next || installed !== next.revision) {
      prepared = null;
      publish(null);
      return;
    }
    prepared = next;
    sceneFrameId = engine.getStats().frameId;
    readPlan(engine, host, next);
    publishInstalled(error === null ? null : 'Notification failed. ' + error);
  }

  function applySettings(settings: Settings, action: Action) {
    // History and benchmark cleanup can bypass the disabled controls.
    if (!active || engine.getStats().state === 'failed') {
      return;
    }
    const restoreScene = action === 'restore';
    const changed =
      applied.scene !== settings.scene ||
      (settings.scene === 'placement' && settings.lod !== applied.lod);
    const replace = changed || action === 'reopen';
    const dictionary = prepared?.kind === 'placed' && prepared.labels;
    const renamed = dictionary && applied.names !== settings.names;
    const toggled = applied.labels !== settings.labels;
    if (replace || (restoreScene && prepared)) {
      try {
        installSource(settings, replace);
      } catch (error) {
        if (!active || engine.getStats().state === 'failed') {
          return;
        }
        if (settings.scene !== 'precomputed') {
          throw error;
        }
        // A bad descriptor or budget can fail before the engine withdraws
        // the previous scene. Leave only the option to reopen the map.
        prepared = null;
        engine.setScene(null);
        if (!active || engine.getStats().state === 'failed') {
          return;
        }
        hud.state('unavailable');
        publish({ kind: 'precomputed', state: 'error' });
      }
    } else if (renamed && prepared?.kind === 'placed') {
      engine.setLabels(dictionary[settings.names]);
      observeScene(settings, prepared);
    }
    if (settings.edit !== applied.edit) {
      demo?.setEditing(settings.edit);
    }
    if (toggled || restoreScene) {
      engine.setLabelsVisible(settings.labels);
    }
    if (applied.mode !== settings.mode || restoreScene) {
      engine.setViewMode(settings.mode);
    }
    if (applied.night !== settings.night || applied.mono !== settings.mono || restoreScene) {
      engine.setTheme(settings.night ? 'dark' : 'light', settings.mono);
    }
    if (applied.motion !== settings.motion || restoreScene) {
      engine.setReducedMotion(reducedMotion(settings));
    }
    if (
      action === 'navigate' &&
      !changed &&
      applied.mode !== settings.mode &&
      (prepared?.kind === 'graph' || prepared?.kind === 'precomputed')
    ) {
      // A pending first frame still owns its automatic fit. After that,
      // combine the ground footprint and peak envelope without reopening.
      const root = engine.interaction.getTarget(prepared.rootId);
      const peak = engine.interaction.getTarget(prepared.peakId);
      if (root && peak) {
        engine.fitBounds(
          { ...root.bounds, maxHeightZ: peak.bounds.maxHeightZ },
          { paddingCss: 8, durationMs: 0 },
        );
      }
    } else if (
      replace ||
      restoreScene ||
      (action === 'navigate' && (!(renamed || toggled) || applied.mode !== settings.mode))
    ) {
      resetView(settings);
    }
    applied = settings;
  }

  return {
    engine,
    canvas,
    surface,
    get specimenSource(): SpecimenSource | null {
      return prepared?.kind === 'diagram' ? null : (prepared?.specimenSource ?? null);
    },
    get sceneFrameId() {
      return sceneFrameId;
    },
    editPlan,
    tracePlan(branch: PlanState['branch']) {
      if (!active || editing || source?.kind !== 'diagram') {
        return;
      }
      engine.setDiagramHighlight(branch === null ? [] : source.plan.paths[branch]!);
      publish({ ...source, branch });
    },
    readPlan(id?: string) {
      if (!active || editing || source?.kind !== 'diagram') {
        return 0;
      }
      const { plan } = source;
      if (id !== undefined) {
        if (!plan.diagram.steps.some((step) => step.id === id)) {
          return 0;
        }
        engine.interaction.select(id);
        engine.interaction.setFocus(id);
      }
      return readPlan(engine, host, plan, id);
    },
    revoke() {
      if (prepared?.kind === 'graph') {
        prepared = null;
        engine.revokeGraph();
      }
    },
    apply(settings: Settings, action: Action = 'change') {
      // A root read or cancellation can synchronously navigate again.
      // Finish the installation before comparing the latest settings.
      const nested = pending !== null;
      pending = { settings, action };
      if (nested) {
        return;
      }
      try {
        let current;
        do {
          current = pending;
          applySettings(current.settings, current.action);
        } while (pending !== current);
      } finally {
        pending = null;
      }
    },
    subscribeFrame(listener: (time: number) => void) {
      frameListener = listener;
      return () => {
        frameListener = null;
      };
    },
    subscribeState(listener: (state: RenderBackendState) => void) {
      stateListener = listener;
      return () => {
        stateListener = null;
      };
    },
    dispose() {
      active = false;
      frameListener = null;
      stateListener = null;
      hud.detach();
      engine.dispose();
    },
  };
}

export type WorkbenchSession = ReturnType<typeof openSession>;
