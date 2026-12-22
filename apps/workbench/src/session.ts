import {
  mount,
  type GraphState,
  type PyramidState,
  type RenderBackendState,
  type SceneSnapshot,
} from 'strategl';
import { diagramReadingZoom } from 'strategl/layout';
import { fitPlan, readPlan, type Plan, type PlanState, type ForkView } from './plan-view.js';
import { routedPlan } from './routed-plan.js';
import {
  drakonPlan,
  traceCase,
  type DrakonPlan,
  type Edition,
  type Probe,
  type Scenario,
  type Trace,
} from './drakon/review.js';
import { observeFrame, observePlan, observeScene } from './observations.js';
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
  | { kind: 'placed'; routes: SceneSnapshot['edges'] | null }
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
  let prepared: ReturnType<typeof prepareSource> | null = prepareSource(
    initial.scene,
    grant,
    onMapAbort,
  );
  let source: SourceState = null;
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
      const plan = prepared;
      if (plan.preset === 'drakon') {
        publish({ kind: 'diagram', plan, overview: false, trace: null, error });
      } else {
        publish({ kind: 'diagram', plan, overview: false, branch: null, error });
      }
      if (active && prepared === plan) {
        observePlan(plan);
      }
    } else if (prepared?.kind === 'placed') {
      publish({
        kind: 'placed',
        routes: prepared.options.routing ? prepared.snapshot.edges : null,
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
  const initialSource =
    prepared.kind === 'diagram'
      ? { scene: prepared.diagram, viewMode: 'plan' as const }
      : {
          viewMode: initial.mode,
          ...(prepared.kind === 'graph'
            ? { graph: prepared.graph, ...prepared.options }
            : prepared.kind === 'precomputed'
              ? { scene: prepared.scene, ...prepared.options }
              : { scene: prepared.snapshot, ...sceneOptions(prepared, initial) }),
        };
  const engine = mount(host, {
    ...initialSource,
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
  });
  const canvas = host.querySelector('canvas')!;
  const surface = canvas.parentElement!;

  function resetView({ mode, scene }: Settings) {
    if (prepared?.kind === 'diagram') {
      if (prepared.preset === 'drakon') {
        fitPlan(engine, host, prepared);
      } else {
        readPlan(engine, host, prepared);
      }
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
    if (replace || prepared?.kind === 'diagram') {
      const next =
        !replace && prepared?.kind === 'diagram'
          ? prepared.preset === 'drakon'
            ? drakonPlan(prepared.revision, ++grant)
            : routedPlan(prepared.revision, ++grant)
          : prepareSource(settings.scene, ++grant, onMapAbort);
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
        engine.setScene(prepared.snapshot, sceneOptions(prepared, settings));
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
  function current(plan: Plan) {
    return active && prepared === plan && engine.getStats().state !== 'failed';
  }

  function canRead(plan: Plan) {
    return (
      !editing &&
      !frameListener &&
      current(plan) &&
      source?.kind === 'diagram' &&
      source.plan === plan &&
      !!engine.interaction.getTarget(plan.diagram.containerId)
    );
  }

  function unavailable() {
    prepared = null;
    publish(null);
  }

  // A highlight can fail after installation. Report only a path that we
  // actually requested on this document, or a confirmed empty selection.
  function showTrace(
    plan: DrakonPlan,
    trace: Trace | null,
    error: string | null,
    overview: boolean,
  ) {
    try {
      engine.setDiagramHighlight(trace?.highlight ?? []);
    } catch (reason) {
      if (!current(plan)) {
        return;
      }
      try {
        engine.setDiagramHighlight([]);
      } catch {
        if (current(plan)) {
          unavailable();
        }
        return;
      }
      trace = null;
      error = (error ? error + ' ' : '') + 'Highlight failed. ' + message(reason);
    }
    if (current(plan)) {
      publish({ kind: 'diagram', plan, overview, error, trace });
    }
  }

  function message(reason: unknown) {
    return reason instanceof Error ? reason.message : String(reason);
  }

  function editPlan(plan: Plan, revision?: Edition, probe?: Probe) {
    if (!canRead(plan) || source?.kind !== 'diagram') {
      return;
    }
    const previous = source;
    const before = engine.interaction.focusedId ?? engine.interaction.selection[0];
    editing = true;
    try {
      let next: Plan;
      let trace: Trace | null = null;
      try {
        next =
          plan.preset === 'routed-plan'
            ? routedPlan(plan.revision === 'A' ? 'B' : 'A', ++grant)
            : drakonPlan(revision ?? plan.revision, ++grant, probe);
        if (next.preset === 'drakon' && 'trace' in previous && previous.trace) {
          trace = traceCase(next, previous.trace.scenario);
        }
      } catch (reason) {
        publish({
          ...previous,
          error: 'Edit rejected. ' + message(reason) + ' Still showing ' + plan.revision + '.',
        });
        return;
      }

      let error: string | null = null;
      try {
        engine.setScene(next.diagram);
      } catch (reason) {
        error = message(reason);
      }
      // A listener can navigate, dispose or throw after the engine commits.
      if (!current(plan)) {
        return;
      }
      const oldTarget = engine.interaction.getTarget(plan.diagram.containerId);
      const newTarget = engine.interaction.getTarget(next.diagram.containerId);
      if (!!oldTarget === !!newTarget) {
        unavailable();
        return;
      }
      if (oldTarget) {
        publish({
          ...previous,
          error: 'Edit rejected. ' + (error ?? '') + ' Still showing ' + plan.revision + '.',
        });
        return;
      }
      prepared = next;
      sceneFrameId = engine.getStats().frameId;
      if (error !== null) {
        error = 'Notification failed. ' + error;
      }
      if (next.preset === 'drakon') {
        const first = next.algorithm.branches[0]!.id;
        if (previous.overview || !before) {
          fitPlan(engine, host, next, previous.overview ? undefined : first);
        } else {
          const anchor = next.diagram.steps.some((s) => s.id === before) ? before : first;
          readPlan(engine, host, next, anchor);
        }
        if (current(next)) {
          showTrace(next, trace, error, previous.overview);
          if (current(next)) {
            observePlan(next);
          }
        }
      } else {
        readPlan(engine, host, next);
        if (current(next)) {
          publishInstalled(error);
        }
      }
    } finally {
      editing = false;
    }
  }

  function read(plan: Plan, id?: string) {
    if (!canRead(plan)) {
      return 0;
    }
    if (id !== undefined) {
      if (!plan.diagram.steps.some((step) => step.id === id)) {
        return 0;
      }
      engine.interaction.select(id);
      if (!canRead(plan)) {
        return 0;
      }
      engine.interaction.setFocus(id);
    }
    return canRead(plan) ? readPlan(engine, host, plan, id) : 0;
  }

  function applySettings(settings: Settings, action: Action) {
    // History and benchmark cleanup can bypass the disabled controls.
    if (!active || engine.getStats().state === 'failed') {
      return;
    }
    const restoreScene = action === 'restore';
    const changed = applied.scene !== settings.scene;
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
    tracePlan(plan: ForkView['plan'], branch: ForkView['branch']) {
      if (!canRead(plan) || source?.kind !== 'diagram' || !('branch' in source)) {
        return;
      }
      engine.setDiagramHighlight(branch === null ? [] : plan.paths[branch]!);
      if (current(plan)) {
        publish({ ...source, branch });
      }
    },
    review(plan: DrakonPlan, scenario: Scenario | null) {
      if (canRead(plan) && source?.kind === 'diagram') {
        showTrace(plan, scenario && traceCase(plan, scenario), null, source.overview);
      }
    },
    fitPlan(plan: Plan) {
      return canRead(plan) ? fitPlan(engine, host, plan) : 0;
    },
    readPlan: read,
    follow(plan: DrakonPlan, id: string) {
      if (!canRead(plan)) {
        return 0;
      }
      const { selection } = engine.interaction;
      const target = plan.algorithm.targets.get(id);
      return target && selection.length === 1 && selection[0] === id ? read(plan, target.id) : 0;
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
