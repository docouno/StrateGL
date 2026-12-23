import {
  mount,
  type EngineInteraction,
  type GraphState,
  type PyramidState,
  type RenderBackendState,
  type SceneSnapshot,
  type SpecimenPreview,
} from 'strategl';
import { diagramReadingZoom } from 'strategl/layout';
import { errorMessage } from './error-message.js';
import { hasPlan, readPlan, type Plan, type PlanState } from './plan-view.js';
import { mermaidPlan } from './mermaid-plan.js';
import { routedPlan } from './routed-plan.js';
import {
  observe,
  observeFrame,
  observePlan,
  observePreviews,
  observeScene,
} from './observations.js';
import { fitScene, prepareSource, type preparePreset, type SpecimenSource } from './scenes.js';
import { isPlan, type Settings } from './settings.js';
import type { PerfMonitor } from './perf-monitor.js';

function sceneOptions({ options, labels }: ReturnType<typeof preparePreset>, settings: Settings) {
  return labels ? { ...options, labels: labels[settings.names] } : options;
}

function reducedMotion({ motion }: Settings) {
  return motion === 'system' ? 'system' : motion === 'reduce';
}

// A thrown notification does not say whether the command committed.
// Callers check the live document and interaction before continuing.
function runPlanCommand(command: () => void) {
  try {
    command();
    return null;
  } catch (reason) {
    return errorMessage(reason);
  }
}

// Commands belong to the installed source. A prepared replacement may still
// be waiting for the old source's requests to be cancelled.
export type SourceState =
  | PlanState
  | { kind: 'restore-failed'; saved: PlanState | null }
  | { kind: 'unavailable'; text: string }
  | { kind: 'graph'; state: GraphState | null }
  | { kind: 'precomputed'; state: PyramidState['state'] }
  | { kind: 'placed'; routes: SceneSnapshot['edges'] | null }
  | null;

export type SettingsAction = 'change' | 'navigate' | 'restore' | 'reopen';

function savedPlan(source: SourceState) {
  if (source?.kind === 'restore-failed') {
    return source.saved;
  }
  return source?.kind === 'diagram' ? source : null;
}

export function openSession(
  host: HTMLElement,
  initial: Settings,
  hud: PerfMonitor,
  onState: (state: RenderBackendState) => void,
  onSource: (source: SourceState) => void,
) {
  let grant = 1;
  let editPhase: 'pending' | 'published' | null = null;
  let applied = initial;
  let sceneFrameId = 0;
  let backend: RenderBackendState = 'pending';
  let prepared: ReturnType<typeof prepareSource> | null = prepareSource(initial, grant, onMapAbort);
  let source: SourceState = null;
  let syncQueued = false;
  let cancellingSource = false;
  let planWatch: { owner: EngineInteraction; stop: () => void } | undefined;
  let diagramPreviewOwner: EngineInteraction | undefined;
  function publish(next: SourceState) {
    if (
      next?.kind === 'precomputed' &&
      source?.kind === 'precomputed' &&
      source.state === next.state
    ) {
      return;
    }
    if (next?.kind !== 'diagram') {
      planWatch?.stop();
      planWatch = undefined;
    }
    source = next;
    onSource(next);
  }
  function withdrawPlan(plan: Plan, draft: string | null) {
    prepared = null;
    publish(
      plan.preset === 'mermaid-flowchart'
        ? { kind: 'unavailable', text: draft ?? plan.text }
        : null,
    );
  }

  // A subscriber can revoke the sheet during a pointer or keyboard event.
  // Wait for the whole notification to drain, even if it cancels the next frame.
  function onPlanChange() {
    if (editPhase === 'pending' && source?.kind === 'diagram') {
      if (!hasPlan(engine, source.plan)) {
        editPhase = 'published';
      }
    } else if (!syncQueued && currentPlan()) {
      syncQueued = true;
      queueMicrotask(syncInteraction);
    }
  }

  function watchPlan() {
    const owner = engine.interaction;
    // Keep our place ahead of listeners that can revoke the controller
    // and discard later callbacks during the same notification.
    if (planWatch?.owner === owner) {
      return;
    }
    planWatch?.stop();
    planWatch = { owner, stop: owner.subscribe(onPlanChange) };
  }

  function syncInteraction() {
    syncQueued = false;
    const current = verifyPlan();
    // A listener can reinstall this same sheet, clearing its path. Repeating
    // an unchanged request leaves the engine idle.
    if (current && current.branch !== null) {
      engine.setDiagramHighlight(current.plan.paths[current.branch]);
    }
  }

  function verifyPlan(current = currentPlan()) {
    // Only an installation by this session can transfer commands to a new controller.
    if (current && (planWatch?.owner !== engine.interaction || !hasPlan(engine, current.plan))) {
      withdrawPlan(current.plan, current.draft);
      return null;
    }
    return current;
  }

  function publishInstalled(
    restored: PlanState | null = null,
    notificationError: string | null = null,
  ) {
    if (prepared?.kind === 'diagram') {
      const plan = prepared;
      watchPlan();
      sceneFrameId = engine.getStats().frameId;
      publish({
        kind: 'diagram',
        plan,
        shown: false,
        overview: false,
        branch: null,
        draft: restored?.draft ?? null,
        editError: restored?.editError ?? null,
        notificationError,
      });
      if (active && prepared === plan) {
        observePlan(plan);
      }
      if (active && prepared === plan && source?.kind === 'diagram') {
        verifyPlan(source);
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

  // A subscriber can open another source without changing the preset.
  // Its state can invalidate the drawing, but cannot take over the controls.
  function handleSourceUpdate(event: GraphState | PyramidState) {
    if (!active) {
      return false;
    }
    const graph = 'stage' in event;
    const kind = graph ? 'graph' : 'precomputed';
    if (prepared?.kind === kind || source?.kind === kind) {
      return true;
    }
    onPlanChange();
    // Opening a map or revoking a graph already cleared the previews.
    // The controller can survive a revocation with no scene to write to.
    if (diagramPreviewOwner && (!graph || event.stage === 'revoked')) {
      diagramPreviewOwner = undefined;
      observePreviews([]);
    }
    return false;
  }

  // The engine aborts pending reads before notifying us of terminal failure.
  // Ordinary cancellations on a live map must leave its controls alone.
  function onMapAbort() {
    if (active && prepared?.kind === 'precomputed' && !engine.pyramid) {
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
          // Plan commands report notification errors beside the installed
          // document. Map observers must not interrupt a scene change.
          if (source?.kind === 'diagram') {
            window.__observeWorkbench?.({ type: 'selection', event });
          } else {
            observe({ type: 'selection', event });
          }
        },
      },
    }),
    theme: initial.night ? 'dark' : 'light',
    monochrome: initial.mono,
    labelsVisible: initial.labels,
    reducedMotion: reducedMotion(initial),
    onFrame(frameId) {
      const submittedAt = performance.now();
      if (active) {
        const plan = currentPlan()?.plan;
        observeFrame(engine, submittedAt);
        if (!active) {
          return;
        }
        frameListener?.(submittedAt);
        // An observer can replace the sheet or navigate before we return.
        const current = plan && currentPlan();
        if (
          current &&
          current.plan === plan &&
          frameId > sceneFrameId &&
          ((current.shown && engine.interaction === planWatch?.owner) || verifyPlan(current))
        ) {
          const start = engine.project(0, 0, 0, ruler).x;
          const pitch = engine.project(1, 0, 0, ruler).x - start;
          // Subtracting two projected positions can lose a fraction of a CSS pixel on pan.
          const overview = pitch + 1e-9 < diagramReadingZoom;
          if (!current.shown || overview !== current.overview) {
            publish({ ...current, shown: true, overview });
          }
        }
        hud.frame(
          prepared?.kind === 'diagram' ? null : (prepared?.options.lod?.maxInstances ?? null),
        );
      }
    },
    onGraphState(state) {
      if (!handleSourceUpdate(state)) {
        return;
      }
      if (state.stage === 'loading' || state.stage === 'revoked') {
        hud.clearFrame();
      }
      if (state.stage !== 'revoked' || source?.kind === 'graph') {
        publish({ kind: 'graph', state });
      }
      observe({
        type: 'graph',
        stage: state.stage,
        execution: state.stage === 'revoked' ? null : state.execution,
      });
    },
    onPyramidStateChange(map) {
      // A cancellation can reopen the map. Stop it before its first read
      // can register yet another retry on abort.
      if (cancellingSource && map.state === 'loading') {
        engine.setScene(null);
        return;
      }
      if (handleSourceUpdate(map)) {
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
        backend = state;
        if (source?.kind === 'diagram' && state !== 'failed') {
          sceneFrameId = engine.getStats().frameId;
          if (source.shown) {
            publish({ ...source, shown: false });
          }
        }
        // Leaving the source can synchronously render its disabled controls.
        hud.state(
          state === 'ready' && !prepared && source?.kind === 'precomputed' ? 'unavailable' : state,
        );
        if (state === 'failed') {
          prepared = null;
          // A benchmark replaces the graph with an explicit scene. Only a
          // still mounted graph can report its own terminal failure.
          const sheet = savedPlan(source);
          if (sheet) {
            withdrawPlan(sheet.plan, sheet.draft);
          } else if (
            source?.kind === 'precomputed' ||
            (source?.kind === 'graph' && source.state?.stage !== 'failed')
          ) {
            publish(null);
          }
        }
        onState(state);
        observe({ type: 'state', state });
        stateListener?.(state);
        verifyPlan();
      }
    },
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

  if (prepared.kind === 'diagram') {
    watchPlan();
  }
  observe({ type: 'mount', engine });
  hud.attach(engine, host);
  backend = engine.getStats().state;
  onState(backend);
  if (
    prepared.kind === 'diagram' &&
    (planWatch?.owner !== engine.interaction || !hasPlan(engine, prepared))
  ) {
    withdrawPlan(prepared, null);
  } else {
    publishInstalled();
  }
  if (prepared?.kind === 'placed') {
    observeScene(initial, prepared);
  }
  resetView(initial);
  sceneFrameId = engine.getStats().frameId;

  function replaceOnController(install: () => void, selection: 'keep' | 'clear' | null) {
    // Snapshots and progressive graphs share a controller. It publishes
    // even identical targets before propagating a subscriber error.
    // Later selection and focus changes can notify separately.
    const { interaction } = engine;
    const edgeId = selection === 'keep' ? engine.highlightedEdgeId : null;
    let published = false;
    function change(command: () => void) {
      try {
        command();
      } catch (error) {
        if (!published || engine.interaction !== interaction) {
          throw error;
        }
        reportError(error);
      }
    }

    const stop = interaction.subscribe(() => {
      published = true;
    });
    try {
      change(install);
    } finally {
      stop();
    }
    if (!selection || !active || engine.getStats().state === 'failed') {
      return;
    }
    if (selection === 'clear') {
      change(() => interaction.clearSelection());
      change(() => interaction.setFocus(null));
    }
    change(() => interaction.setHover(null));
    if (edgeId !== null) {
      engine.setEdgeHighlight(edgeId);
    }
  }

  function installSource(settings: Settings, replace: boolean, restoring: boolean) {
    const next = replace ? prepareSource(settings, ++grant, onMapAbort) : prepared;
    if (!next) {
      return;
    }
    // A failed benchmark restore retains the prepared scene for a retry
    // but leaves the surface without a controller.
    const previous = source?.kind;
    const leavingMap = previous === 'precomputed';
    const localChange = replace && previous === 'placed' && next.kind === 'placed';
    const selection = localChange ? (applied.scene === settings.scene ? 'keep' : 'clear') : null;
    const restorePlan = replace ? null : savedPlan(source);
    // Keep the installed controls until a new placement is accepted or
    // the outgoing map withdraws them before its first cancellation.
    if (next.kind === 'precomputed') {
      publish({ kind: 'precomputed', state: 'loading' });
    } else if (selection !== 'keep' && !restorePlan && !leavingMap) {
      publish(null);
    }
    if (replace && (isPlan(applied.scene) || next.kind === 'diagram')) {
      if (engine.interaction.installation || engine.getStats().pyramid) {
        cancellingSource = true;
        try {
          engine.setScene(null);
        } finally {
          cancellingSource = false;
        }
        if (!active || backend === 'failed') {
          return;
        }
      }
      // Stop forwarding events for the old preset. Its abort handler may
      // have installed another controller with IDs used by the next one.
      prepared = null;
      engine.setScene(null);
    }
    if (next.kind === 'precomputed') {
      prepared = next;
      sceneFrameId = engine.getStats().frameId;
      engine.setScene(next.scene, next.options);
      return;
    }
    if (next.kind === 'diagram') {
      if (leavingMap) {
        hud.clearFrame();
      }
      prepared = next;
      installPlan(next, restorePlan, restoring);
      return;
    }
    // Keep an outgoing pyramid's abort callbacks active through the
    // handoff. A new graph starts asynchronously after setGraph.
    const install =
      next.kind === 'placed'
        ? () => engine.setScene(next.snapshot, sceneOptions(next, settings))
        : () => engine.setGraph(next.graph, next.options);
    if (previous === 'placed' || previous === 'graph') {
      replaceOnController(install, selection);
    } else {
      install();
    }
    if (!active || engine.getStats().state === 'failed') {
      return;
    }
    if (leavingMap && source?.kind === 'precomputed') {
      // A map without pending reads has no abort callback.
      publish(null);
    }
    if (leavingMap || next.kind === 'graph') {
      hud.clearFrame();
    }
    prepared = next;
    if (next.kind !== 'graph') {
      sceneFrameId = engine.getStats().frameId;
    }
    publishInstalled();
    if (next.kind === 'placed') {
      observeScene(settings, next);
    }
  }

  // The benchmark owns the scene between frame subscriptions too.
  // A lost context pauses drawing, but the live sheet can still
  // receive its selection, camera and path before the next frame.
  function currentPlan() {
    return source?.kind === 'diagram' &&
      source.plan === prepared &&
      applied.scene === source.plan.preset &&
      active &&
      !editPhase &&
      !frameListener &&
      !stateListener &&
      backend !== 'failed'
      ? source
      : null;
  }

  // A subscriber may navigate, revoke the sheet or throw after either change.
  function stepCommand(plan: Plan, id: string, command: 'replace' | 'add' | 'setFocus') {
    const { interaction } = engine;
    const error = runPlanCommand(() =>
      command === 'setFocus' ? interaction.setFocus(id) : interaction.select(id, command),
    );
    const current = verifyPlan();
    if (current?.plan !== plan) {
      return false;
    }
    if (error !== null) {
      publish({ ...current, notificationError: 'Notification failed. ' + error });
    }
    return command === 'setFocus'
      ? interaction.focusedId === id
      : interaction.selection.includes(id);
  }

  function tracePlan(branch: PlanState['branch']) {
    const current = verifyPlan();
    if (current) {
      engine.setDiagramHighlight(branch === null ? [] : current.plan.paths[branch]);
      publish({ ...current, branch });
    }
  }

  function resumeSheet(sheet: PlanState, selection: readonly string[], focus: string | null) {
    installPlan(sheet.plan, sheet);
    if (verifyPlan()?.plan !== sheet.plan) {
      return;
    }
    if (sheet.branch !== null) {
      tracePlan(sheet.branch);
    }
    for (const id of selection) {
      if (!stepCommand(sheet.plan, id, 'add')) {
        return;
      }
    }
    if (focus !== null && !stepCommand(sheet.plan, focus, 'setFocus')) {
      return;
    }
    readPlan(engine, host, sheet.plan);
  }

  function installPlan(next: Plan, previous: PlanState | null, restoring = false) {
    function rejected(message: string | null) {
      if (restoring) {
        // Let the session clear the benchmark and offer the same revision again.
        throw new Error(message ?? 'Could not restore the diagram.');
      }
      withdrawPlan(next, previous?.draft ?? null);
    }

    const expected = prepared;
    const edit = previous !== null && previous.plan !== next;
    const error = runPlanCommand(() => engine.setScene(next.diagram));
    if (!active || prepared !== expected) {
      return;
    }
    if (engine.getStats().state === 'failed') {
      withdrawPlan(next, previous?.draft ?? null);
      return;
    }
    const installed = hasPlan(engine, next);
    const retained =
      edit && source?.kind === 'diagram' && hasPlan(engine, previous.plan) ? source : null;
    // Exactly one of the two documents must match.
    if (installed === !!retained) {
      return rejected(error);
    }

    // A listener can replace our controller during an edit or restore.
    const replaced = planWatch !== undefined && planWatch.owner !== engine.interaction;
    if (replaced) {
      const confirmed = retained?.plan ?? next;
      const failure = runPlanCommand(() => {
        engine.setScene(null);
        if (active && prepared === expected) {
          engine.setScene(confirmed.diagram);
        }
      });
      if (!active || prepared !== expected) {
        return;
      }
      if (failure !== null || !hasPlan(engine, confirmed)) {
        return rejected(failure);
      }
      if (retained) {
        readPlan(engine, host, confirmed);
      }
    }

    if (retained) {
      const rejected = {
        ...retained,
        editError: 'Edit rejected. ' + (error ?? 'The previous revision is still active.'),
      };
      // A subscriber may have installed the old sheet again. Its path and
      // frame are then gone, unlike a rejection before publication.
      if (editPhase === 'published' || replaced) {
        publishInstalled(rejected);
      } else {
        publish(rejected);
      }
      return;
    }
    prepared = next;
    const width = edit ? readPlan(engine, host, next) : undefined;
    publishInstalled(
      edit ? null : previous,
      error === null ? null : 'Notification failed. ' + error,
    );
    return active && prepared === next ? width : undefined;
  }

  function editPlan() {
    const current = currentPlan();
    if (!current || backend !== 'ready') {
      return;
    }
    const { plan, draft } = current;
    editPhase = 'pending';
    try {
      let next: Plan;
      try {
        if (plan.preset === 'mermaid-flowchart') {
          if (draft === null) {
            return;
          }
          next = mermaidPlan(draft, ++grant);
        } else {
          next = routedPlan(plan.revision === 'A' ? 'B' : 'A', ++grant);
        }
      } catch (reason) {
        const message =
          reason instanceof SyntaxError
            ? reason.message
            : 'Could not build the diagram. ' + errorMessage(reason);
        publish({ ...current, editError: 'Edit rejected. ' + message });
        return;
      }
      if (verifyPlan(current)) {
        return installPlan(next, current);
      }
    } finally {
      editPhase = null;
    }
  }

  function apply(settings: Settings, action: SettingsAction = 'change') {
    if (!active) {
      return;
    }
    if (engine.getStats().state === 'failed') {
      // History can end the visit even when the renderer no longer accepts commands.
      if (source?.kind === 'unavailable' && settings.scene !== 'mermaid-flowchart') {
        publish(null);
      }
      return;
    }
    const restoreScene = action === 'restore' || source?.kind === 'restore-failed';
    // A retry after a benchmark must reinstall the saved revision. A
    // revoked graph has no saved source and needs an explicit fresh open.
    const restoreSource = restoreScene && prepared !== null;
    const changed = applied.scene !== settings.scene;
    const replace =
      changed ||
      (action === 'reopen' && !restoreSource) ||
      (settings.scene === 'placement-modes' && applied.placement !== settings.placement);
    const dictionary = prepared?.kind === 'placed' && prepared.labels;
    const renamed = dictionary && applied.names !== settings.names;
    const toggled = applied.labels !== settings.labels;
    if (replace || restoreSource) {
      const previous = source;
      const saved = prepared;
      // Leaving a sheet revokes its controller before a map can reuse
      // its IDs. Keep the reading position in case the map is rejected.
      const sheet =
        !restoreScene && previous?.kind === 'diagram'
          ? {
              state: previous,
              selection: engine.interaction.selection,
              focus: engine.interaction.focusedId,
            }
          : null;
      try {
        installSource(settings, replace, restoreScene);
      } catch (error) {
        if (!active || engine.getStats().state === 'failed') {
          return;
        }
        if (settings.scene !== 'precomputed') {
          prepared = saved;
          if (restoreScene) {
            // A rejected history change may be followed by another restore.
            // Keep the draft with its sheet, without exposing live commands.
            publish({ kind: 'restore-failed', saved: savedPlan(previous) });
            engine.setScene(null);
            hud.clearFrame();
          } else if (sheet && source !== previous) {
            resumeSheet(sheet.state, sheet.selection, sheet.focus);
          } else if (source !== previous) {
            publish(previous);
          }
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
    if (!active || backend === 'failed') {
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
    get sceneFrameId() {
      return sceneFrameId;
    },
    setPreviews(views: SpecimenPreview[]) {
      // Replacing a sheet retains its previews. Revoking the controller
      // removes them even before the drawer unmounts.
      const clearingOwner = views.length === 0 ? diagramPreviewOwner : undefined;
      if (!active || (!clearingOwner && !prepared)) {
        return;
      }
      if (
        !clearingOwner &&
        prepared?.kind === 'diagram' &&
        (source?.kind !== 'diagram' || !verifyPlan(source))
      ) {
        return;
      }
      // Map cancellation can unmount the drawer between revocation and
      // installation. Revocation has already removed these previews.
      if (
        (!clearingOwner || clearingOwner === engine.interaction) &&
        (prepared?.kind !== 'precomputed' || engine.pyramid)
      ) {
        const { state, pyramid } = engine.getStats();
        if (state === 'disposed' || state === 'failed' || (pyramid && pyramid.state !== 'ready')) {
          return;
        }
        engine.setPreviews(views);
      }
      diagramPreviewOwner =
        views.length > 0 && prepared?.kind === 'diagram' ? engine.interaction : undefined;
      observePreviews(views);
      verifyPlan();
    },
    editPlan,
    updateDraft(text: string) {
      if (
        active &&
        !editPhase &&
        source?.kind === 'diagram' &&
        source.plan.preset === 'mermaid-flowchart'
      ) {
        publish({
          ...source,
          draft: text === source.plan.text ? null : text,
          editError: null,
          notificationError: null,
        });
      }
    },
    tracePlan,
    readPlan(id?: string) {
      const current = verifyPlan();
      if (!current) {
        return;
      }
      const { plan } = current;
      if (id !== undefined) {
        if (!plan.diagram.steps.some((step) => step.id === id)) {
          return;
        }
        if (!stepCommand(plan, id, 'replace') || !stepCommand(plan, id, 'setFocus')) {
          return;
        }
      }
      return readPlan(engine, host, plan, id);
    },
    revoke() {
      if (prepared?.kind === 'graph') {
        prepared = null;
        engine.revokeGraph();
      }
    },
    apply,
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
      planWatch?.stop();
      frameListener = null;
      stateListener = null;
      hud.detach();
      engine.dispose();
    },
  };
}

export type WorkbenchSession = ReturnType<typeof openSession>;
