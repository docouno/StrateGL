import {
  mount,
  type GraphInstallation,
  type GraphState,
  type GraphVersion,
  type PyramidState,
  type RenderBackendState,
  type SceneSnapshot,
} from 'strategl';
import { diagramReadingZoom } from 'strategl/layout';
import {
  fitPlan,
  readPlan,
  stepVisible,
  type Plan,
  type PlanState,
  type ForkView,
} from './plan-view.js';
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

export function errorMessage(reason: unknown) {
  try {
    return String(reason instanceof Error ? reason.message : reason) || 'Unknown error.';
  } catch {
    return 'Unknown error.';
  }
}

// A listener can throw after committing a change. Check the live result
// before deciding whether to continue a multi-step command.
function interactionError(change: () => void) {
  try {
    change();
    return null;
  } catch (reason) {
    return errorMessage(reason);
  }
}

function sameGraphVersion(a: GraphVersion, b: GraphVersion) {
  return (
    a.source === b.source &&
    a.view === b.view &&
    a.data === b.data &&
    a.access === b.access &&
    a.layout === b.layout
  );
}

function reducedMotion({ motion }: Settings) {
  return motion === 'system' ? 'system' : motion === 'reduce';
}

// Commands belong to the installed source. A prepared replacement may still
// be waiting for the old source's requests to be cancelled.
export type SourceState =
  | PlanState
  | { kind: 'unavailable'; error: string }
  | { kind: 'graph'; state: GraphState | null; error?: string }
  | { kind: 'precomputed'; state: PyramidState['state'] }
  | { kind: 'placed'; routes: SceneSnapshot['edges'] | null; error?: string }
  | null;

type Action = 'change' | 'navigate' | 'restore' | 'reopen';

export function openSession(
  host: HTMLElement,
  initial: Settings,
  hud: PerfMonitor,
  onState: (state: RenderBackendState) => void,
  onSource: (source: SourceState) => void,
  onPlanReveal: (rightEdge: number) => void,
) {
  let grant = 1;
  let prepared: ReturnType<typeof prepareSource> | null = prepareSource(
    initial.scene,
    grant,
    onMapAbort,
  );
  let source: SourceState = null;
  let pending: { settings: Settings; action: Action } | null = null;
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
        ...(error && { error }),
      });
    } else if (prepared?.kind === 'graph') {
      publish({ kind: 'graph', state: null, ...(error && { error }) });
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
  function live() {
    if (!active) {
      return false;
    }
    const { state } = engine.getStats();
    return state !== 'failed' && state !== 'disposed';
  }
  const ruler = { x: 0, y: 0 };
  function inOverview() {
    const start = engine.project(0, 0, 0, ruler).x;
    const pitch = engine.project(1, 0, 0, ruler).x - start;
    // Subtracting projected positions can lose a fraction of a CSS pixel on pan.
    return pitch + 1e-9 < diagramReadingZoom;
  }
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
    interaction: {
      ...(window.__observeWorkbench && {
        onSelectionChange(event) {
          window.__observeWorkbench?.({ type: 'selection', event });
        },
      }),
      onFocusChange({ source: origin, next }) {
        if (
          origin === 'keyboard' &&
          next?.kind === 'node' &&
          prepared?.kind === 'diagram' &&
          prepared.preset === 'drakon' &&
          canRead(prepared) &&
          next.containerId === prepared.diagram.containerId &&
          // A subscriber can replace focus before this event reaches us.
          engine.interaction.focusedId === next.id &&
          !stepVisible(engine, host, prepared, next)
        ) {
          onPlanReveal(readPlan(engine, host, prepared, next.id));
        }
      },
    },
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
          const overview = inOverview();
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
      // A notification can interrupt setGraph after commit, before it
      // returns a token. The first progress event also identifies the input.
      if (
        state.stage !== 'revoked' &&
        live() &&
        (prepared?.kind !== 'graph' ||
          state.installation !== engine.interaction.installation ||
          !sameGraphVersion(state.version, prepared.graph.version))
      ) {
        unavailable('The graph changed during installation.');
        return;
      }
      if (state.stage === 'loading' || state.stage === 'revoked') {
        hud.clearFrame();
      }
      if (state.stage !== 'revoked' || source?.kind === 'graph') {
        publish(source?.kind === 'graph' ? { ...source, state } : { kind: 'graph', state });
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
    if (pending && pending.settings.scene !== scene) {
      return;
    }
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
  let changing = false;
  // A notification or a root read can synchronously navigate. Finish the
  // current change before comparing settings or resetting the new camera.
  function update(edit?: () => void) {
    if (changing) {
      return;
    }
    changing = true;
    try {
      edit?.();
      while (pending && live()) {
        const { settings, action } = pending;
        pending = null;
        applySettings(settings, action);
      }
    } finally {
      pending = null;
      changing = false;
    }
  }

  // setScene can throw both before and after the engine commits. Identify
  // the live installation for edits, preset switches and benchmark returns.
  function installPlan(next: Plan, notice: string | null = null) {
    const previous = prepared;
    try {
      engine.setScene(next.diagram);
    } catch (reason) {
      notice = errorMessage(reason);
    }
    if (!live() || prepared !== previous) {
      return;
    }
    const kept =
      previous?.kind === 'diagram' && !!engine.interaction.getTarget(previous.diagram.containerId);
    const installed = !!engine.interaction.getTarget(next.diagram.containerId);
    if (kept === installed) {
      unavailable();
      return;
    }
    if (kept) {
      return { installed: false, error: notice };
    }
    prepared = next;
    sceneFrameId = engine.getStats().frameId;
    return { installed: true, error: notice && 'Notification failed. ' + notice };
  }

  function installSource(settings: Settings, replace: boolean) {
    const wasPrecomputed = prepared?.kind === 'precomputed';
    publish(settings.scene === 'precomputed' ? { kind: 'precomputed', state: 'loading' } : null);
    if (!live()) {
      return;
    }
    const next = replace
      ? prepareSource(settings.scene, ++grant, onMapAbort)
      : prepared?.kind === 'diagram'
        ? prepared.preset === 'drakon'
          ? drakonPlan(prepared.revision, ++grant)
          : routedPlan(prepared.revision, ++grant)
        : prepared;
    if (!next) {
      return;
    }
    let notice: string | null = null;
    // Local presets have independent IDs. Switching graphs or remote
    // sources already clears interaction. A listener can throw on a clear.
    if (
      next !== prepared &&
      (prepared?.kind === 'placed' || prepared?.kind === 'diagram') &&
      (next.kind === 'placed' || next.kind === 'diagram')
    ) {
      for (const clear of [
        () => engine.interaction.clearSelection(),
        () => engine.interaction.setFocus(null),
        () => engine.interaction.setHover(null),
      ]) {
        notice = interactionError(clear) ?? notice;
        if (!live()) {
          return;
        }
      }
      // A listener can restore an old ID while clearing. Detach that
      // controller before a different document can reuse the same ID.
      const { selection, focusedId, hoveredId } = engine.interaction;
      if (selection.length || focusedId !== null || hoveredId !== null) {
        engine.setScene(null);
        if (!live()) {
          return;
        }
      }
    }
    if (next.kind === 'diagram') {
      const result = installPlan(next, notice);
      if (result?.installed) {
        if (!current(next)) {
          return;
        }
        if (wasPrecomputed) {
          hud.clearFrame();
        }
        publishInstalled(result.error);
      } else if (result) {
        // A different preset cannot offer controls for the previous one.
        unavailable();
      }
      return;
    }
    const previous = prepared;
    prepared = next;
    if (next.kind === 'precomputed') {
      sceneFrameId = engine.getStats().frameId;
      engine.setScene(next.scene, next.options);
      return;
    }
    const token = engine.interaction.installation;
    let graph: GraphInstallation | undefined;
    try {
      if (next.kind === 'graph') {
        graph = engine.setGraph(next.graph, next.options);
      } else {
        engine.setScene(next.snapshot, sceneOptions(next, settings));
      }
    } catch (reason) {
      notice = errorMessage(reason);
    }
    if (!live() || prepared !== next) {
      return;
    }
    // Use the live fragment even on a normal return. A listener can replace
    // the map, notifications can be deferred and a restore can be a no-op.
    // A graph has its token before the first targets arrive.
    const { installation, getTarget } = engine.interaction;
    const fragment = next.kind === 'placed' ? next.snapshot.fragments.at(-1)! : null;
    const target = fragment && getTarget(fragment.logicalContainerId);
    const installed = fragment
      ? !installation &&
        target?.kind === 'container' &&
        target.fragmentIds[0] === fragment.fragmentId
      : installation && installation !== token && (!graph || graph === installation);
    const superseded = pending && pending.settings.scene !== settings.scene;
    if (!installed || (previous?.kind === 'diagram' && getTarget(previous.diagram.containerId))) {
      unavailable(superseded ? undefined : (notice ?? 'The scene changed during installation.'));
      return;
    }
    if (superseded) {
      return;
    }
    if (next.kind === 'graph' || wasPrecomputed) {
      hud.clearFrame();
    }
    if (next.kind === 'placed') {
      sceneFrameId = engine.getStats().frameId;
    }
    publishInstalled(notice && 'Notification failed. ' + notice);
    if (next.kind === 'placed') {
      observeScene(settings, next);
    }
  }

  function current(plan: Plan) {
    return live() && prepared === plan && (!pending || pending.settings.scene === plan.preset);
  }

  function canRead(plan: Plan) {
    return (
      !changing &&
      !frameListener &&
      current(plan) &&
      source?.kind === 'diagram' &&
      source.plan === plan &&
      !!engine.interaction.getTarget(plan.diagram.containerId)
    );
  }

  function unavailable(reason?: string) {
    prepared = null;
    publish(null);
    if (!live()) {
      return;
    }
    // An unrecognized installation must not retain a selectable canvas or
    // carry matching IDs into the next preset. Revocation can notify again.
    try {
      engine.setScene(null);
    } catch (error) {
      reason ??= errorMessage(error);
    }
    if (live() && !prepared) {
      hud.state('unavailable');
      if (reason) {
        publish({ kind: 'unavailable', error: 'Scene unavailable. ' + reason });
      }
    }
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
      error = (error ? error + ' ' : '') + 'Highlight failed. ' + errorMessage(reason);
    }
    if (current(plan)) {
      publish({ kind: 'diagram', plan, overview, error, trace });
    }
  }

  function editPlan(previous: PlanState, revision?: Edition, probe?: Probe) {
    const { plan } = previous;
    const before = engine.interaction.focusedId ?? engine.interaction.selection[0];
    const overview = plan.preset === 'drakon' && inOverview();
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
      if (current(plan)) {
        publish({
          ...previous,
          error: 'Edit rejected. ' + errorMessage(reason) + ' Still showing ' + plan.revision + '.',
        });
      }
      return;
    }

    const result = installPlan(next);
    if (!result) {
      return;
    }
    const { error } = result;
    if (!result.installed) {
      if (current(plan)) {
        publish({
          ...previous,
          error: 'Edit rejected. ' + (error ?? '') + ' Still showing ' + plan.revision + '.',
        });
      }
      return;
    }
    if (!current(next)) {
      return;
    }
    if (next.preset === 'drakon') {
      const first = next.algorithm.branches[0]!.id;
      if (overview || !before) {
        fitPlan(engine, host, next, overview ? undefined : first);
      } else {
        const anchor = next.diagram.steps.some((s) => s.id === before) ? before : first;
        readPlan(engine, host, next, anchor);
      }
      if (current(next)) {
        showTrace(next, trace, error, inOverview());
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
  }

  function read(plan: Plan, id?: string) {
    if (!canRead(plan)) {
      return;
    }
    if (id !== undefined) {
      if (!plan.diagram.steps.some((step) => step.id === id)) {
        return;
      }
      const { interaction } = engine;
      const selected = () => interaction.selection.length === 1 && interaction.selection[0] === id;
      let notice = interactionError(() => interaction.select(id));
      if (canRead(plan) && selected()) {
        notice = interactionError(() => interaction.setFocus(id)) ?? notice;
      }
      if (!canRead(plan)) {
        return;
      }
      const focused = selected() && interaction.focusedId === id;
      if (notice && source?.kind === 'diagram') {
        publish({
          ...source,
          error: (focused ? 'Notification failed. ' : 'Could not focus the step. ') + notice,
        });
      }
      if (!focused) {
        return;
      }
    }
    if (canRead(plan)) {
      onPlanReveal(readPlan(engine, host, plan, id));
    }
  }

  function applySettings(settings: Settings, action: Action) {
    // History and benchmark cleanup can bypass the disabled controls.
    if (!live()) {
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
        if (!live()) {
          return;
        }
        if (settings.scene !== 'precomputed') {
          throw error;
        }
        // A bad descriptor or budget can fail before the engine withdraws
        // the previous scene. Leave only the option to reopen the map.
        prepared = null;
        engine.setScene(null);
        if (!live()) {
          return;
        }
        hud.state('unavailable');
        publish({ kind: 'precomputed', state: 'error' });
      }
    } else if (renamed && prepared?.kind === 'placed') {
      engine.setLabels(dictionary[settings.names]);
      observeScene(settings, prepared);
    }
    if (!live()) {
      return;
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
    focusSpecimen(id: string) {
      const owner = prepared;
      if (
        (source?.kind !== 'placed' && source?.kind !== 'graph') ||
        !live() ||
        !engine.flyToEntity(id, { paddingCss: 32, durationMs: 240 })
      ) {
        return false;
      }
      // Cancel any pending return to a hidden graph target. A focus
      // subscriber may navigate while the card is still handling the click.
      const { interaction } = engine;
      if (interaction.focusedId !== id) {
        const notice = interactionError(() => interaction.setFocus(null));
        if (!live() || prepared !== owner) {
          return false;
        }
        if (notice) {
          publish({ ...source, error: 'Notification failed. ' + notice });
        }
      }
      return interaction.focusedId === null || interaction.focusedId === id;
    },
    get sceneFrameId() {
      return sceneFrameId;
    },
    editPlan(plan: Plan, revision?: Edition, probe?: Probe) {
      const previous = source;
      if (previous?.kind === 'diagram' && canRead(plan)) {
        update(() => editPlan(previous, revision, probe));
      }
    },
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
      if (canRead(plan)) {
        onPlanReveal(fitPlan(engine, host, plan));
      }
    },
    readPlan: read,
    follow(plan: DrakonPlan, id: string) {
      if (!canRead(plan)) {
        return;
      }
      const { selection } = engine.interaction;
      const target = plan.algorithm.targets.get(id);
      if (target && selection.length === 1 && selection[0] === id) {
        read(plan, target.id);
      }
    },
    revoke() {
      if (prepared?.kind === 'graph') {
        prepared = null;
        engine.revokeGraph();
      }
    },
    apply(settings: Settings, action: Action = 'change') {
      pending = { settings, action };
      update();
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
