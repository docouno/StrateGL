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
import { observePointers } from './pointers.js';
import type { PerfMonitor } from './perf-monitor.js';
import type { Anchors } from './question/anchors.js';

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

export interface QuestionVisit {
  readonly id: number;
  readonly anchors: Anchors;
  ownsScene(): boolean;
}

// Commands belong to the installed source. A prepared replacement may still
// be waiting for the old source's requests to be cancelled.
export type SourceState =
  | PlanState
  | { kind: 'unavailable'; error: string }
  | { kind: 'unavailable'; text: string }
  | { kind: 'graph'; state: GraphState | null; error?: string }
  | { kind: 'precomputed'; state: PyramidState['state'] }
  | {
      kind: 'placed';
      routes: SceneSnapshot['edges'] | null;
      question?: QuestionVisit;
      error?: string;
    }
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
  let focusRevision = 0;
  let backend: RenderBackendState = 'pending';
  let active = true;
  // Display settings keep the sheet live. Editing replaces the sheet
  // but keeps its text field. Switching sources replaces both.
  let changing: 'source' | 'edit' | 'settings' | null = null;
  let cancellingSource = false;
  let frameListener: ((time: number) => void) | null = null;
  let stateListener: ((state: RenderBackendState) => void) | null = null;
  let presentationListener: (() => void) | null = null;
  let prepared: ReturnType<typeof prepareSource> | null = prepareSource(
    initial.scene,
    grant,
    onMapAbort,
  );
  let source: SourceState = null;
  let pending: { settings: Settings; action: Action; request: number } | null = null;
  let planWatch: { owner: EngineInteraction; stop: () => void } | undefined;
  let diagramPreviewOwner: EngineInteraction | undefined;
  let previewChangeFrame = 0;
  let shownEdge = Infinity;
  let requestedEdge = Infinity;
  let syncQueued = false;
  let replacedSheet = false;
  // Scheduling a frame can run another command on the same document.
  // Moving the camera and choosing a path are independent.
  let revealRequest = 0;
  let selecting: { plan: Plan; step: string | undefined; request: number } | undefined;
  let highlighting: PlanState | undefined;

  function publish(next: SourceState) {
    if (
      next?.kind === 'precomputed' &&
      source?.kind === 'precomputed' &&
      source.state === next.state
    ) {
      return;
    }
    if (next?.kind === 'diagram') {
      // The session owns the subscription. Read the address at publication,
      // after any callbacks that may have changed the selection.
      if ('trace' in next) {
        const { selection } = engine.interaction;
        const id = selection.length === 1 ? selection[0] : undefined;
        const address = id && next.plan.algorithm.targets.has(id) ? id : null;
        if (next.address !== address) {
          next = { ...next, address };
        }
      }
      if (next === source) {
        return;
      }
    } else {
      planWatch?.stop();
      planWatch = undefined;
    }
    source = next;
    onSource(next);
  }

  function editorState() {
    if (
      source?.kind === 'diagram' &&
      'draft' in source &&
      source.plan.preset === 'mermaid-flowchart'
    ) {
      return { text: source.draft ?? source.plan.text, view: source };
    }
    return null;
  }

  function withdrawPlan(plan: Plan) {
    if (plan.preset === 'mermaid-flowchart') {
      prepared = null;
      publish({ kind: 'unavailable', text: editorState()?.text ?? plan.text });
    } else {
      unavailable();
    }
  }

  function changingSheet() {
    return changing === 'source' || changing === 'edit';
  }

  // An edit can replace the old sheet and then restore it. A listener can
  // also reinstall the newly published sheet, clearing its path.
  function onPlanChange() {
    if (changingSheet() && source?.kind === 'diagram') {
      if (!hasPlan(engine, source.plan)) {
        replacedSheet = true;
        return;
      }
    } else if (!currentPlan()) {
      // A benchmark can release its listeners before a queued check runs.
      return;
    }
    if (!syncQueued) {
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
    if (!current) {
      return;
    }
    // Reinstalling the same document can clear its path. An unchanged
    // request leaves the engine idle.
    const traced = 'trace' in current ? current.trace : current.branch !== null;
    const checked = traced ? highlight(current) : current;
    if (checked) {
      publish(checked);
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

  function hasSnapshot(snapshot: SceneSnapshot) {
    const fragment = snapshot.fragments.at(-1)!;
    const { installation, getTarget } = engine.interaction;
    const target = getTarget(fragment.logicalContainerId);
    return (
      !installation && target?.kind === 'container' && target.fragmentIds[0] === fragment.fragmentId
    );
  }

  function publishInstalled(error: string | null = null) {
    if (prepared?.kind === 'diagram') {
      const plan = prepared;
      const view = { kind: 'diagram' as const, overview: false, shown: false, error };
      if (plan.preset === 'drakon') {
        publishPlan({ ...view, plan, trace: null, address: null });
      } else {
        // The user can keep typing while an edit is being installed.
        // Only consume the draft that matches the installed text.
        const editor = editorState();
        const draft =
          plan.preset === 'mermaid-flowchart' && editor?.text !== plan.text ? editor : null;
        publishPlan({
          ...view,
          plan,
          branch: null,
          draft: draft?.text ?? null,
          editError: draft?.view.editError ?? null,
        });
      }
    } else if (prepared?.kind === 'placed') {
      const owner = prepared;
      const { interaction } = engine;
      const { anchors } = owner;
      const question: QuestionVisit | undefined = anchors && {
        id: grant,
        anchors,
        ownsScene() {
          return (
            active &&
            prepared === owner &&
            source?.kind === 'placed' &&
            source.question === question &&
            engine.interaction === interaction &&
            hasSnapshot(owner.snapshot)
          );
        },
      };
      publish({
        kind: 'placed',
        ...(question && { question }),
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
        // Automatic focus restoration as detail returns is part of the jump.
        if (origin !== 'scene') {
          focusRevision++;
        }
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
          reveal(prepared, 'keyboard', next.id);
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
        presentationListener?.();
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
        presentationListener?.();
        if (source?.kind === 'diagram' && state !== 'failed') {
          sceneFrameId = engine.getStats().frameId;
          publish(source.shown ? { ...source, shown: false } : source);
        }
        // Leaving the source can synchronously render its disabled controls.
        hud.state(
          state === 'ready' && !prepared && source?.kind === 'precomputed' ? 'unavailable' : state,
        );
        if ((state === 'failed' || state === 'disposed') && source?.kind === 'placed') {
          // Keep the disabled route buttons, but release the visit and its snapshot.
          prepared = null;
          if (source.question) {
            publish({ kind: 'placed', routes: source.routes });
          }
        } else if (state === 'failed') {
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
        // Reinstalling the sheet while WebGL was unavailable can clear
        // its path without changing the controller. Reconcile on return.
        if (verifyPlan()) {
          onPlanChange();
        }
      }
    },
  });
  const canvas = host.querySelector('canvas')!;
  const surface = canvas.parentElement!;

  function resetView({ mode, scene }: Settings) {
    if (!active || (pending && pending.settings.scene !== scene)) {
      return;
    }
    if (prepared?.kind === 'diagram') {
      if (source?.kind !== 'diagram' || source.plan !== prepared || !verifyPlan(source)) {
        return;
      }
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
  function applyPending() {
    if (changing) {
      return;
    }
    try {
      while (pending && active) {
        const { settings, action, request } = pending;
        pending = null;
        applySettings(settings, action, request);
      }
    } finally {
      pending = null;
      changing = null;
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
      // Only mark the submitted text as invalid.
      const latest = editorState()?.view;
      const view =
        latest?.plan === previous.plan && latest.draft !== previous.draft
          ? { ...latest, error }
          : { ...previous, editError: error };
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
    const wasPrecomputed = prepared?.kind === 'precomputed';
    if (!replace && source?.kind === 'diagram') {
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
        publishInstalled(result.error ?? (notice && 'Notification failed. ' + notice));
      }
      return;
    }
    const previous = prepared;
    // A cancelled preflight can temporarily resize the host without
    // replacing the snapshot. Its original frame can become valid again.
    const retained = next === previous && next.kind === 'placed' && hasSnapshot(next.snapshot);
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
    const installed =
      next.kind === 'placed'
        ? hasSnapshot(next.snapshot)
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
    if (next.kind === 'placed' && !retained) {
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
      !changingSheet() &&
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

  function verifyVisit(visit: QuestionVisit) {
    if (visit.ownsScene()) {
      return true;
    }
    if (source?.kind === 'placed' && source.question === visit && live()) {
      unavailable('Choose another scene preset.');
    }
    return false;
  }

  // Keep the command and its visible path together, including after a
  // failure to accent a newly installed document.
  function highlight(view: PlanState): PlanState | null {
    if (!current(view.plan)) {
      return null;
    }
    const owner = engine.interaction;
    const before = source;
    const confirmed = () => highlighting === view && current(view.plan) && verifyPlan(view, owner);
    const ids =
      'trace' in view
        ? view.trace?.highlight
        : view.branch === null
          ? null
          : view.plan.paths[view.branch];
    // A nested edit needs the requested case, even before its path has
    // been published. A nested path command takes over this request.
    let reason: string | null;
    highlighting = view;
    try {
      reason = interactionError(() => engine.setDiagramHighlight(ids ?? []));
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
    } finally {
      highlighting = undefined;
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
        const choice = highlighting?.plan === plan ? highlighting : previous;
        if ('trace' in choice && choice.trace) {
          trace = traceCase(next, choice.trace.scenario);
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
        address: null,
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

  function finishReveal(plan: Plan, rightEdge: number) {
    // Returning DOM focus can synchronously revoke the displayed sheet.
    onPlanReveal(rightEdge);
    return canRead(plan);
  }

  function reveal(plan: Plan, action: 'fit' | 'read' | 'keyboard', id?: string) {
    if (!canRead(plan)) {
      return;
    }
    if (id !== undefined && action === 'read' && !plan.diagram.steps.some((s) => s.id === id)) {
      return;
    }
    // Read follows focus. A selection listener can ask for it before
    // the matching focus change, while the old step is still current.
    if (action === 'read' && id === undefined && selecting?.plan === plan) {
      selecting.step = undefined;
      selecting.request = ++revealRequest;
      return;
    }
    const command = { plan, step: id, request: ++revealRequest };
    const ownsCamera = () => command.request === revealRequest && canRead(plan);
    if (action === 'read' && id !== undefined) {
      const { interaction } = engine;
      const previousFocus = interaction.focusedId;
      const selected = () => interaction.selection.length === 1 && interaction.selection[0] === id;
      let notice;
      const outer = selecting;
      selecting = command;
      try {
        notice = interactionError(() => interaction.select(id));
        if (canRead(plan) && selected() && interaction.focusedId === previousFocus) {
          notice = interactionError(() => interaction.setFocus(id)) ?? notice;
        }
      } finally {
        selecting = outer;
      }
      if (!ownsCamera()) {
        return;
      }
      const focused = selected() && interaction.focusedId === id;
      if (notice && source?.kind === 'diagram') {
        publish({
          ...source,
          error: (focused ? 'Notification failed. ' : 'Could not focus the step. ') + notice,
        });
        if (!ownsCamera()) {
          return;
        }
      }
      if (!focused) {
        return;
      }
    }
    const edge =
      action === 'fit' ? fitPlan(engine, host, plan) : readPlan(engine, host, plan, command.step);
    if (ownsCamera()) {
      finishReveal(plan, edge);
    }
  }

  function applySettings(settings: Settings, action: Action, request: number) {
    if (!active) {
      return;
    }
    if (!live()) {
      // History can end the visit even when the renderer no longer accepts commands.
      if (source?.kind === 'unavailable' && settings.scene !== 'mermaid-flowchart') {
        publish(null);
      }
      return;
    }
    const restoreScene = action === 'restore';
    const changed = applied.scene !== settings.scene;
    const replace = changed || action === 'reopen';
    changing = replace || restoreScene ? 'source' : 'settings';
    // A native listener can run another command before the replacement
    // notification reaches us. A benchmark restores its own installation.
    if (!restoreScene && source?.kind === 'placed' && source.question) {
      verifyVisit(source.question);
    }
    const dictionary = prepared?.kind === 'placed' && prepared.labels;
    const renamed = dictionary && applied.names !== settings.names;
    const toggled = applied.labels !== settings.labels;
    const keepMapCamera =
      !isPlan(settings.scene) && applied.mode === settings.mode && (renamed || toggled);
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
    if (active && (applied.motion !== settings.motion || restoreScene)) {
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
      (action === 'navigate' && request === revealRequest && !keepMapCamera)
    ) {
      resetView(settings);
    }
    applied = settings;
    // Both a theme update and the final camera move can revoke the sheet.
    if (active && source?.kind === 'diagram' && source.plan === prepared) {
      verifyPlan(source);
    }
  }

  // The drawer can move or close before its subviews change on the canvas.
  // Several edits in one frame must all preserve the same displayed edge.
  function previewEdge(frameId: number) {
    return frameId > previewChangeFrame ? requestedEdge : shownEdge;
  }

  const pointers = observePointers();
  return {
    engine,
    host,
    canvas,
    surface,
    pointers,
    previewEdge,
    // A native focus listener can withdraw the sheet without another
    // controller event or frame. Focus alone never changes the path.
    checkAfterFocus(this: void) {
      if (!syncQueued && currentPlan()) {
        queueMicrotask(verifyPlan);
      }
    },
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
    get focusRevision() {
      return focusRevision;
    },
    highlightEdge(owner: Extract<SourceState, { kind: 'placed' }>, id: string | null) {
      if (source !== owner || !live() || (owner.question && !owner.question.ownsScene())) {
        return;
      }
      const error = interactionError(() => engine.setEdgeHighlight(id));
      if (error && source === owner && live()) {
        // A replacement can retain the fragment but omit its routing layout.
        if (engine.highlightedEdgeId !== id) {
          unavailable(error);
        } else {
          publish({ ...owner, error: 'Notification failed. ' + error });
        }
      }
    },
    setPreviews(views: SpecimenPreview[]) {
      // Replacing a sheet retains its previews. Revoking the controller
      // removes them even before the drawer unmounts.
      if (!active) {
        return;
      }
      const { state, pyramid, frameId } = engine.getStats();
      shownEdge = previewEdge(frameId);
      previewChangeFrame = frameId;
      requestedEdge = views.reduce(
        (left, view) => Math.min(left, (view.clipCss ?? view.rectCss).x),
        Infinity,
      );
      const clearingOwner = views.length === 0 ? diagramPreviewOwner : undefined;
      if (!clearingOwner && !prepared) {
        return;
      }
      if (source?.kind === 'placed' && source.question && !source.question.ownsScene()) {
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
      const request = revealRequest;
      const resume = changing;
      changing = 'edit';
      let result;
      try {
        result = editPlan(previous, revision, probe);
      } finally {
        changing = resume;
        applyPending();
      }
      // Navigation during publication may already have opened a different sheet.
      if (!result || !canRead(result.plan)) {
        return false;
      }
      // Only a committed edit has replaced the previous camera position.
      if (request === revealRequest) {
        ++revealRequest;
        if (result.rightEdge !== undefined) {
          return finishReveal(result.plan, result.rightEdge);
        }
      }
      return true;
    },
    // The text field stays mounted across revisions. It can still receive
    // input while React is committing the new sheet and returning focus.
    updateDraft(text: string) {
      if (
        active &&
        changing !== 'source' &&
        !frameListener &&
        !stateListener &&
        source?.kind === 'diagram' &&
        'branch' in source &&
        source.plan.preset === 'mermaid-flowchart'
      ) {
        publish({
          ...source,
          draft: text === source.plan.text ? null : text,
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
      reveal(plan, 'fit');
    },
    readPlan(plan: Plan, id?: string) {
      reveal(plan, 'read', id);
    },
    follow(plan: DrakonPlan, id: string) {
      if (!canRead(plan)) {
        return;
      }
      const { selection } = engine.interaction;
      const target = plan.algorithm.targets.get(id);
      if (target && selection.length === 1 && selection[0] === id) {
        reveal(plan, 'read', target.id);
      }
    },
    revoke() {
      if (prepared?.kind === 'graph') {
        prepared = null;
        engine.revokeGraph();
      }
    },
    apply(settings: Settings, action: Action = 'change') {
      // History and the drawer own the incoming view. Changing colors
      // keeps the camera command that selected the current step.
      if (
        action !== 'change' ||
        settings.scene !== applied.scene ||
        settings.drawer !== applied.drawer
      ) {
        ++revealRequest;
      }
      // An edit already positions the new sheet. Apply the incoming
      // settings without fitting that same sheet a second time.
      if (changing === 'edit' && action === 'navigate' && settings.scene === applied.scene) {
        action = 'change';
      }
      pending = { settings, action, request: revealRequest };
      applyPending();
    },
    watchPresentation(
      visit: QuestionVisit,
      events?: { frame(this: void): void; interaction(this: void): void },
    ) {
      presentationListener = events?.frame ?? null;
      // Replacement can reuse a controller without hiding the canvas.
      // Wait until its subscribers have finished before clearing the scene.
      const unsubscribe = verifyVisit(visit)
        ? engine.interaction.subscribe(() => {
            if (visit.ownsScene()) {
              events?.interaction();
            } else {
              queueMicrotask(() => verifyVisit(visit));
            }
          })
        : null;
      // Revocation drops the controller's subscribers and removes its
      // accessibility tree even if the canvas was already hidden.
      function visibilityChanged() {
        if (verifyVisit(visit) && canvas.style.visibility === 'hidden') {
          events?.frame();
        }
      }
      const visibility = new MutationObserver(visibilityChanged);
      visibility.observe(canvas, { attributeFilter: ['style'] });
      visibility.observe(surface, { childList: true });
      return () => {
        unsubscribe?.();
        visibility.disconnect();
        if (presentationListener === events?.frame) {
          presentationListener = null;
        }
      };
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
      pointers.dispose();
      planWatch?.stop();
      presentationListener = null;
      frameListener = null;
      stateListener = null;
      hud.detach();
      engine.dispose();
    },
  };
}

export type WorkbenchSession = ReturnType<typeof openSession>;
