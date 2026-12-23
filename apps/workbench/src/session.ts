import {
  mount,
  type EngineInteraction,
  type SpecimenPreview,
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
  hasPlan,
  readPlan,
  stepVisible,
  type Plan,
  type PlanState,
  type ForkView,
} from './plan-view.js';
import { errorMessage } from './error-message.js';
import { mermaidPlan } from './mermaid-plan.js';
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
import { observeFrame, observePlan, observePreviews, observeScene } from './observations.js';
import { fitScene, prepareSource, type preparePreset, type SpecimenSource } from './scenes.js';
import { isPlan, type Settings } from './settings.js';
import type { PerfMonitor } from './perf-monitor.js';

function sceneOptions({ options, labels }: ReturnType<typeof preparePreset>, settings: Settings) {
  return labels ? { ...options, labels: labels[settings.names] } : options;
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
  | { kind: 'unavailable'; text: string }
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
  let applied = initial;
  let sceneFrameId = 0;
  let backend: RenderBackendState = 'pending';
  let active = true;
  let changing = false;
  let cancellingSource = false;
  let frameListener: ((time: number) => void) | null = null;
  let stateListener: ((state: RenderBackendState) => void) | null = null;
  let prepared: ReturnType<typeof prepareSource> | null = prepareSource(
    initial.scene,
    grant,
    onMapAbort,
  );
  let source: SourceState = null;
  let pending: { settings: Settings; action: Action } | null = null;
  let planWatch: { owner: EngineInteraction; stop: () => void } | undefined;
  let diagramPreviewOwner: EngineInteraction | undefined;
  let syncQueued = false;
  let replacedSheet = false;
  // Scheduling a frame can run another command on the same document.
  // Moving the camera and choosing a path are independent.
  let revealRequest = 0;
  let highlightRequest = 0;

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

  function withdrawPlan(plan: Plan) {
    if (plan.preset === 'mermaid-flowchart') {
      const draft = source?.kind === 'diagram' && 'draft' in source ? source.draft : null;
      prepared = null;
      publish({ kind: 'unavailable', text: draft ?? plan.text });
    } else {
      unavailable();
    }
  }

  // A subscriber can revoke the sheet during a pointer or keyboard event.
  // Wait for the whole notification to drain, even if it cancels the next frame.
  function onPlanChange() {
    if (changing && source?.kind === 'diagram') {
      if (!hasPlan(engine, source.plan)) {
        replacedSheet = true;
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
    // Reinstalling the same document can clear its path. An unchanged
    // request leaves the engine idle.
    if (current && ('trace' in current ? current.trace : current.branch !== null)) {
      const checked = highlight(current);
      if (checked && checked !== current) {
        publish(checked);
      }
    }
  }

  function verifyPlan(current = currentPlan(), owner = planWatch?.owner) {
    // Only an installation by this session can transfer commands to a new controller.
    if (current && (owner !== engine.interaction || !hasPlan(engine, current.plan))) {
      withdrawPlan(current.plan);
      return null;
    }
    return current;
  }

  function publishPlan(view: PlanState) {
    const { plan } = view;
    watchPlan();
    sceneFrameId = engine.getStats().frameId;
    publish(view);
    if (current(plan)) {
      observePlan(plan);
    }
    if (current(plan) && source?.kind === 'diagram') {
      verifyPlan(source);
    }
  }

  function publishInstalled(error: string | null = null, restored?: PlanState) {
    if (prepared?.kind === 'diagram') {
      const plan = prepared;
      const view = { kind: 'diagram' as const, overview: false, shown: false, error };
      if (plan.preset === 'drakon') {
        publishPlan({ ...view, plan, trace: null });
      } else {
        const editor =
          plan.preset === 'mermaid-flowchart' && restored && 'draft' in restored ? restored : null;
        publishPlan({
          ...view,
          plan,
          branch: null,
          draft: editor?.draft ?? null,
          editError: editor?.editError ?? null,
        });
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
          reveal(prepared, readPlan, next.id);
        }
      },
    },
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
          const overview = inOverview();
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
      // A notification can interrupt setGraph after commit, before it
      // returns a token. The first progress event also identifies the input.
      if (
        state.stage !== 'revoked' &&
        !cancellingSource &&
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
          if (source?.kind === 'diagram') {
            withdrawPlan(source.plan);
          } else if (
            source?.kind === 'precomputed' ||
            (source?.kind === 'graph' && source.state?.stage !== 'failed')
          ) {
            publish(null);
          }
        }
        onState(state);
        window.__observeWorkbench?.({ type: 'state', state });
        stateListener?.(state);
        verifyPlan();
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

  if (prepared.kind === 'diagram') {
    watchPlan();
  }
  window.__observeWorkbench?.({ type: 'mount', engine });
  hud.attach(engine, host);
  backend = engine.getStats().state;
  onState(backend);
  if (
    prepared.kind === 'diagram' &&
    (planWatch?.owner !== engine.interaction || !hasPlan(engine, prepared))
  ) {
    withdrawPlan(prepared);
  } else {
    publishInstalled();
  }
  if (prepared?.kind === 'placed') {
    observeScene(initial, prepared);
  }
  resetView(initial);
  sceneFrameId = engine.getStats().frameId;
  // A notification or a root read can synchronously navigate. Finish the
  // current change before comparing settings or resetting the new camera.
  function update<T>(edit?: () => T) {
    if (changing) {
      return;
    }
    changing = true;
    try {
      const result = edit?.();
      while (pending && active) {
        const { settings, action } = pending;
        pending = null;
        // The edit already positioned the live sheet. A nested change to
        // its theme or drawer must not fit it a second time.
        applySettings(
          settings,
          edit && action === 'navigate' && settings.scene === applied.scene ? 'change' : action,
        );
      }
      return result;
    } finally {
      pending = null;
      changing = false;
    }
  }

  function rejected(previous: PlanState, message: string, reset = false) {
    if (!current(previous.plan)) {
      return;
    }
    const error = 'Edit rejected. ' + message;
    if ('trace' in previous) {
      const view = { ...previous, error: error + ' Still showing ' + previous.plan.revision + '.' };
      if (reset) {
        publishPlan({ ...view, shown: false, trace: null });
      } else {
        publish(view);
      }
    } else {
      const view = { ...previous, editError: error };
      if (reset) {
        publishPlan({ ...view, shown: false, branch: null });
      } else {
        publish(view);
      }
    }
  }

  // A subscriber may throw before or after publication, or put the
  // previous sheet back. Identify both sides by their container IDs.
  function installPlan(next: Plan, previous?: PlanState) {
    const expected = prepared;
    replacedSheet = false;
    const notice = interactionError(() => engine.setScene(next.diagram));
    if (!active || prepared !== expected) {
      return;
    }
    if (!live()) {
      withdrawPlan(next);
      return;
    }
    const installed = hasPlan(engine, next);
    const retained = previous && hasPlan(engine, previous.plan) ? previous : null;
    if (installed === !!retained) {
      withdrawPlan(next);
      return;
    }

    // Only the session can grant a new controller access to a document.
    // Reinstall on a clean controller before subscribing to further changes.
    const replaced = planWatch !== undefined && planWatch.owner !== engine.interaction;
    if (replaced) {
      const confirmed = retained?.plan ?? next;
      const failure = interactionError(() => {
        engine.setScene(null);
        if (live() && prepared === expected) {
          engine.setScene(confirmed.diagram);
        }
      });
      if (!active || prepared !== expected) {
        return;
      }
      if (failure !== null || !live() || !hasPlan(engine, confirmed)) {
        withdrawPlan(next);
        return;
      }
      if (retained) {
        readPlan(engine, host, confirmed);
      }
    }
    if (retained) {
      rejected(
        retained,
        notice ?? 'The previous revision is still active.',
        replacedSheet || replaced,
      );
      return;
    }
    prepared = next;
    if (current(next)) {
      return { error: notice && 'Notification failed. ' + notice };
    }
  }

  function installSource(settings: Settings, replace: boolean) {
    const restored = !replace && source?.kind === 'diagram' ? source : undefined;
    const wasPrecomputed = prepared?.kind === 'precomputed';
    if (restored) {
      // Hide commands while keeping the document and our position ahead of
      // any listeners that could revoke its controller before we hear them.
      onSource(null);
    } else {
      publish(settings.scene === 'precomputed' ? { kind: 'precomputed', state: 'loading' } : null);
    }
    if (!live()) {
      return;
    }
    let next = prepared;
    if (replace) {
      next = prepareSource(settings.scene, ++grant, onMapAbort);
    } else if (next?.kind === 'diagram') {
      // A benchmark ends the old commands. Text edits keep their applied
      // revision and unpublished draft, even if the restoration fails.
      next =
        next.preset === 'drakon'
          ? drakonPlan(next.revision, ++grant)
          : next.preset === 'routed-plan'
            ? routedPlan(next.revision, ++grant)
            : { ...next };
    }
    if (!next) {
      return;
    }
    let notice: string | null = null;
    if (replace && (isPlan(applied.scene) || next.kind === 'diagram')) {
      // An abort listener can reopen a map or install a sheet. Cancel
      // active reads first, then detach any controller the listener left.
      if (engine.interaction.installation || engine.getStats().pyramid) {
        cancellingSource = true;
        try {
          engine.setScene(null);
        } finally {
          cancellingSource = false;
        }
        if (!live()) {
          return;
        }
      }
      prepared = null;
      engine.setScene(null);
      if (!live()) {
        return;
      }
    } else if (
      next !== prepared &&
      (prepared?.kind === 'placed' || prepared?.kind === 'diagram') &&
      (next.kind === 'placed' || next.kind === 'diagram')
    ) {
      // A benchmark or a selection listener can leave the controller
      // revoked. Its state is empty and no longer accepts commands.
      const { interaction } = engine;
      for (const clear of [
        () => interaction.selection.length && interaction.clearSelection(),
        () => interaction.focusedId !== null && interaction.setFocus(null),
        () => interaction.hoveredId !== null && interaction.setHover(null),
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
      const result = installPlan(next);
      if (result) {
        if (wasPrecomputed) {
          hud.clearFrame();
        }
        publishInstalled(result.error ?? (notice && 'Notification failed. ' + notice), restored);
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

  // The benchmark owns the scene between frame subscriptions too.
  function currentPlan() {
    return source?.kind === 'diagram' &&
      source.plan === prepared &&
      applied.scene === source.plan.preset &&
      active &&
      !changing &&
      !frameListener &&
      !stateListener &&
      backend === 'ready'
      ? source
      : null;
  }

  function canRead(plan: Plan) {
    const current = currentPlan();
    return current?.plan === plan && !!verifyPlan(current);
  }

  function reveal(plan: Plan, move: typeof readPlan, id?: string) {
    const request = ++revealRequest;
    const settings = applied;
    const rightEdge = move(engine, host, plan, id);
    if (request === revealRequest && settings === applied && canRead(plan)) {
      onPlanReveal(rightEdge);
    }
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

  // Keep the command and its visible path together, including after a
  // failure to accent a newly installed document.
  function highlight(view: PlanState): PlanState | null {
    if (!current(view.plan)) {
      return null;
    }
    const request = ++highlightRequest;
    const owner = engine.interaction;
    const before = source;
    const confirmed = () =>
      request === highlightRequest && current(view.plan) && verifyPlan(view, owner);
    const ids =
      'trace' in view
        ? view.trace?.highlight
        : view.branch === null
          ? null
          : view.plan.paths[view.branch];
    const reason = interactionError(() => engine.setDiagramHighlight(ids ?? []));
    if (!confirmed()) {
      return null;
    }
    if (reason) {
      const failed = interactionError(() => engine.setDiagramHighlight([]));
      if (!confirmed()) {
        return null;
      }
      if (failed) {
        withdrawPlan(view.plan);
        return null;
      }
    }
    // A draft or edit diagnostic may have changed while the engine was
    // accepting the path. Only the path belongs to this command.
    let latest = view;
    if (source !== before && source?.kind === 'diagram' && source.plan === view.plan) {
      if ('trace' in source && 'trace' in view) {
        latest = { ...source, trace: view.trace };
      } else if ('branch' in source && 'branch' in view) {
        latest = { ...source, branch: view.branch };
      }
    }
    if (!reason) {
      return latest;
    }
    const error = (latest.error ? latest.error + ' ' : '') + 'Highlight failed. ' + reason;
    return 'trace' in latest
      ? { ...latest, trace: null, error }
      : { ...latest, branch: null, error };
  }

  function editPlan(previous: PlanState, revision?: Edition, probe?: Probe) {
    const { plan } = previous;
    const before = engine.interaction.focusedId ?? engine.interaction.selection[0];
    const overview = plan.preset === 'drakon' && inOverview();
    let next: Plan;
    let trace: Trace | null = null;
    try {
      if (plan.preset === 'mermaid-flowchart') {
        if (!('draft' in previous) || previous.draft === null) {
          return;
        }
        next = mermaidPlan(previous.draft, ++grant);
      } else if (plan.preset === 'routed-plan') {
        next = routedPlan(plan.revision === 'A' ? 'B' : 'A', ++grant);
      } else {
        next = drakonPlan(revision ?? plan.revision, ++grant, probe);
        if ('trace' in previous && previous.trace) {
          trace = traceCase(next, previous.trace.scenario);
        }
      }
    } catch (reason) {
      const prefix =
        plan.preset === 'mermaid-flowchart' && !(reason instanceof SyntaxError)
          ? 'Could not build the diagram. '
          : '';
      rejected(previous, prefix + errorMessage(reason));
      return;
    }
    if (!verifyPlan(previous)) {
      return;
    }
    const result = installPlan(next, previous);
    if (!result) {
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
      const view = highlight({
        kind: 'diagram',
        plan: next,
        overview: inOverview(),
        shown: false,
        trace,
        error: result.error,
      });
      if (view) {
        publishPlan(view);
        return { plan: next };
      }
      return;
    }
    const rightEdge = readPlan(engine, host, next);
    if (current(next)) {
      publishInstalled(result.error);
      return { plan: next, rightEdge: next.preset === 'mermaid-flowchart' ? rightEdge : undefined };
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
      reveal(plan, readPlan, id);
    }
  }

  function applySettings(settings: Settings, action: Action) {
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
      if (!clearingOwner || clearingOwner === engine.interaction) {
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
    editPlan(plan: Plan, revision?: Edition, probe?: Probe) {
      const previous = currentPlan();
      if (previous?.plan !== plan) {
        return false;
      }
      const result = update(() => editPlan(previous, revision, probe));
      // Navigation during publication may already have opened a different sheet.
      if (!result || !canRead(result.plan)) {
        return false;
      }
      if (result.rightEdge !== undefined) {
        onPlanReveal(result.rightEdge);
      }
      return true;
    },
    updateDraft(plan: ForkView['plan'], text: string) {
      if (
        active &&
        !changing &&
        !frameListener &&
        !stateListener &&
        source?.kind === 'diagram' &&
        'branch' in source &&
        source.plan === plan &&
        plan.preset === 'mermaid-flowchart'
      ) {
        publish({
          ...source,
          draft: text === plan.text ? null : text,
          editError: null,
          error: null,
        });
      }
    },
    tracePlan(plan: ForkView['plan'], branch: ForkView['branch']) {
      if (canRead(plan) && source?.kind === 'diagram' && 'branch' in source) {
        const next = highlight({ ...source, branch });
        if (next) {
          publish(next);
        }
      }
    },
    review(plan: DrakonPlan, scenario: Scenario | null) {
      if (canRead(plan) && source?.kind === 'diagram' && 'trace' in source) {
        const next = highlight({
          ...source,
          trace: scenario && traceCase(plan, scenario),
          error: null,
        });
        if (next) {
          publish(next);
        }
      }
    },
    fitPlan(plan: Plan) {
      if (canRead(plan)) {
        reveal(plan, fitPlan);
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
      planWatch?.stop();
      frameListener = null;
      stateListener = null;
      hud.detach();
      engine.dispose();
    },
  };
}

export type WorkbenchSession = ReturnType<typeof openSession>;
