import {
  mount,
  type Engine,
  type EngineOptions,
  type EngineInteraction,
  type FocusChangeEvent,
  type SpecimenPreview,
  type GraphInstallation,
  type GraphState,
  type GraphVersion,
  type PlacementOptions,
  type PyramidNavigation,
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
import {
  observe,
  observeFrame,
  observePlan,
  observePreviews,
  observeScene,
} from './observations.js';
import { createPlacementDemo, type PlacementControls } from './placement.js';
import {
  fitScene,
  prepareSource,
  preparePreset,
  type HarborUpdate,
  type SpecimenSource,
} from './scenes.js';
import { isPlan, isPrecomputed, type Settings } from './settings.js';
import type {
  OverlayAccess,
  OverlayCache,
  OverlayEdition,
  OverlayHostClient,
} from './overlay-regions/host.js';
import type { PerfMonitor } from './perf-monitor.js';
import type { QuestionStore } from './question/state.js';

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
  readonly hostEpoch: number;
  readonly navigation: PyramidNavigation;
  readonly hostClient: OverlayHostClient;
  readonly signal: AbortSignal;
  ownsScene(): boolean;
}

interface PresentationListener {
  frame(this: void): void;
  interaction(this: void): void;
  focusChanged(this: void, event: FocusChangeEvent): void;
}

// Commands belong to the installed source. A prepared replacement may still
// be waiting for the old source's requests to be cancelled.
export type SourceState =
  | PlanState
  | { kind: 'restore-failed'; saved: PlanState | null }
  | { kind: 'unavailable'; error: string }
  | { kind: 'unavailable'; text: string }
  | { kind: 'graph'; state: GraphState | null; error?: string }
  | {
      kind: 'precomputed';
      state: PyramidState['state'] | 'revoked';
      question?: QuestionVisit;
      edition?: OverlayEdition;
      access?: OverlayAccess;
      cache?: OverlayCache;
    }
  | {
      kind: 'placed';
      routes: SceneSnapshot['edges'] | null;
      placement?: PlacementControls;
      error?: string;
    }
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
  onPlanReveal: (rightEdge: number) => void,
  editQueue?: {
    incomingScene: (current: Settings['scene']) => Settings['scene'] | undefined;
    flush: () => void;
  },
  questions?: QuestionStore,
) {
  if (initial.scene === 'overlay-regions' && initial.access === 'restricted') {
    questions?.restrictFixedTargets('partial');
  }
  let grant = 1;
  let hostEpoch = 1;
  let applied = initial;
  let sceneFrameId = 0;
  let backend: RenderBackendState = 'pending';
  let active = true;
  // Display settings keep the sheet live. Editing replaces the sheet
  // but keeps its text field. Switching sources replaces both.
  let changing: 'source' | 'edit' | 'settings' | null = null;
  let cancellingSource = false;
  let frameListener: ((time: number) => void) | null = null;
  let stateListener: ((state: RenderBackendState) => void) | null = null;
  let presentation: { visit: QuestionVisit; events: PresentationListener | undefined } | null =
    null;
  type RawSource = ReturnType<typeof prepareSource>;
  type PlacedSource = Extract<RawSource, { kind: 'placed' }> & {
    readonly demo: ReturnType<typeof createPlacementDemo> | null;
  };
  type PreparedSource = PlacedSource | Exclude<RawSource, { kind: 'placed' }>;

  let mountedEngine: Engine | undefined;

  function currentDemo() {
    return prepared?.kind === 'placed' ? prepared.demo : null;
  }

  function placementFor(settings: Settings) {
    if (settings.scene !== 'placement') {
      return null;
    }
    const own = createPlacementDemo(
      settings.edit,
      () => mountedEngine,
      () => {
        if (active && currentDemo() === own && source?.kind === 'placed') {
          if (own.installed) {
            publishInstalled(source.error ?? null);
          } else {
            onInteractionChange();
          }
        }
      },
    );
    return own;
  }

  function prepare(settings: Settings, revision: number): PreparedSource {
    const demo = placementFor(settings);
    const next = prepareSource(settings, revision, onMapAbort, demo?.version);
    return next.kind === 'placed' ? { ...next, demo } : next;
  }

  function install<T>(open: (placement?: PlacementOptions) => T): T {
    const map = prepared;
    if (map?.kind !== 'placed' || !map.demo) {
      return open();
    }
    // A known key selects the snapshot before strict restore. On corrupt
    // storage retry the original fixture, including its labels and routes.
    return map.demo.install(open, () => {
      Object.assign(
        map,
        preparePreset('placement', {
          lod: !!map.options.lod,
          geometryRevision: ++grant,
        }),
      );
    });
  }

  let prepared: PreparedSource | null = prepare(initial, grant);
  let hostAbort: AbortController | undefined =
    prepared.kind === 'precomputed' && 'hostClient' in prepared ? new AbortController() : undefined;
  let currentVisit: QuestionVisit | undefined;
  let source: SourceState = null;
  let pending: { settings: Settings; action: SettingsAction; request: number } | null = null;
  let interactionWatch: { owner: EngineInteraction; stop: () => void } | undefined;
  let previewBatch: { owner: EngineInteraction | PyramidNavigation; edge: number } | undefined;
  let previewChangeFrame = 0;
  let shownEdge = Infinity;
  let syncQueued = false;
  let replacedSheet = false;
  let replacingPlaced: PlacedSource | null = null;
  let replacedPlaced = false;
  // Scheduling a frame can run another command on the same document.
  // Moving the camera and choosing a path are independent.
  let revealRequest = 0;
  let selecting: { plan: Plan; step: string | undefined; request: number } | undefined;
  let highlighting: PlanState | undefined;

  function publish(next: SourceState) {
    if (
      next?.kind === 'precomputed' &&
      source?.kind === 'precomputed' &&
      source.state === next.state &&
      source.question?.id === next.question?.id &&
      source.edition === next.edition &&
      source.access === next.access &&
      source.cache === next.cache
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
    }
    source = next;
    onSource(next);
  }

  function editorState() {
    const sheet = savedPlan(source);
    if (sheet && 'draft' in sheet && sheet.plan.preset === 'mermaid-flowchart') {
      return { text: sheet.draft ?? sheet.plan.text, view: sheet };
    }
    return null;
  }

  function planText(view?: PlanState | null) {
    return view && 'draft' in view && view.plan.preset === 'mermaid-flowchart'
      ? (view.draft ?? view.plan.text)
      : undefined;
  }

  function withdrawPlan(plan: Plan, fallbackText?: string) {
    if (plan.preset === 'mermaid-flowchart') {
      prepared = null;
      publish({ kind: 'unavailable', text: editorState()?.text ?? fallbackText ?? plan.text });
    } else {
      unavailable();
    }
  }

  function changingSheet() {
    return changing === 'source' || changing === 'edit';
  }

  // An edit can replace the old sheet and then restore it. A listener can
  // also reinstall the newly published sheet, clearing its path.
  function onInteractionChange() {
    if (changingSheet() && source?.kind === 'diagram') {
      if (!hasPlan(engine, source.plan)) {
        replacedSheet = true;
        return;
      }
    } else if (changing === 'source' && replacingPlaced) {
      if (!ownsPlacedSource(replacingPlaced)) {
        replacedPlaced = true;
      }
      return;
    } else if (
      !currentPlan() &&
      !(prepared?.kind === 'placed' && source?.kind === 'placed' && canSync())
    ) {
      // A benchmark can release its listeners before a queued check runs.
      return;
    }
    if (!syncQueued) {
      syncQueued = true;
      queueMicrotask(syncInteraction);
    }
  }

  function notifyPresentationFrame() {
    if (!presentation) {
      return;
    }
    const { visit, events } = presentation;
    if (events) {
      events.frame();
    } else if (!visit.ownsScene()) {
      queueMicrotask(() => verifyVisit(visit));
    }
  }

  // The benchmark owns the scene between frame subscriptions too.
  function canSync() {
    return active && !changingSheet() && !frameListener && !stateListener && backend === 'ready';
  }

  function placedReplacedMessage(map = prepared) {
    return map?.kind === 'placed' && map.demo
      ? 'The grid was replaced.'
      : 'Choose another scene preset.';
  }

  function ownsPlacedSource(map: PlacedSource) {
    return installedSnapshot(map.snapshot) && (map.demo ? map.demo.installed : !engine.placement);
  }

  function ownsPlaced() {
    return (
      active &&
      prepared?.kind === 'placed' &&
      source?.kind === 'placed' &&
      interactionWatch?.owner === engine.interaction &&
      ownsPlacedSource(prepared)
    );
  }

  function verifyPlaced() {
    if (prepared?.kind === 'placed' && source?.kind === 'placed' && canSync()) {
      if (!ownsPlaced()) {
        unavailable(placedReplacedMessage());
      } else if (prepared.demo && source.placement?.id !== prepared.demo.selected()) {
        publishInstalled(source.error ?? null);
      }
    }
  }

  function interactionChanged() {
    if (
      source?.kind === 'diagram' ||
      (changing === 'source' && replacingPlaced) ||
      (prepared?.kind === 'placed' && source?.kind === 'placed' && canSync())
    ) {
      onInteractionChange();
    }
    if (presentation) {
      const { visit, events } = presentation;
      if (visit.ownsScene()) {
        events?.interaction();
      } else {
        // A replacement can reuse the controller. Let its subscribers
        // finish before clearing a scene that lost its owner.
        queueMicrotask(() => verifyVisit(visit));
      }
    }
  }

  function watchInteraction() {
    const owner = engine.interaction;
    // Keep our place for the lifetime of the controller. A subscriber
    // can reset focus or revoke a sheet before later callbacks run.
    if (interactionWatch?.owner !== owner) {
      interactionWatch?.stop();
      interactionWatch = {
        owner,
        stop: owner.subscribe(interactionChanged),
      };
    }
    return interactionWatch;
  }

  function syncInteraction() {
    syncQueued = false;
    if (prepared?.kind === 'placed') {
      verifyPlaced();
      return;
    }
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

  function verifyPlan(current = currentPlan(), owner = interactionWatch?.owner) {
    // Only an installation by this session can transfer commands to a new controller.
    if (current && (owner !== engine.interaction || !hasPlan(engine, current.plan))) {
      withdrawPlan(current.plan, planText(current));
      return null;
    }
    return current;
  }

  function publishPlan(view: PlanState) {
    const { plan } = view;
    watchInteraction();
    sceneFrameId = engine.getStats().frameId;
    publish(view);
    // A listener can navigate during installation. Keep the accepted
    // revision for rollback without announcing an outgoing sheet.
    const incoming = editQueue?.incomingScene(plan.preset);
    if (current(plan) && (!incoming || incoming === plan.preset)) {
      observePlan(plan);
    }
    if (current(plan) && source?.kind === 'diagram') {
      verifyPlan(source);
    }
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
      watchInteraction();
      publish({
        kind: 'placed',
        routes: prepared.options.routing ? prepared.snapshot.edges : null,
        ...(prepared.demo && { placement: prepared.demo.controls }),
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
    // Revocation drops the previews but can leave the controller in place.
    // Retire the batch before notifying anyone who could unmount Assets.
    if (graph && event.stage === 'revoked' && previewBatch) {
      forgetPreviews();
    }
    if (graph ? prepared?.kind === kind || source?.kind === kind : prepared?.kind === kind) {
      return true;
    }
    onInteractionChange();
    notifyPresentationFrame();
    if (!graph && previewBatch) {
      forgetPreviews();
    }
    return false;
  }

  function detachOverlayHost(forceEpoch = false) {
    if (forceEpoch || hostAbort || currentVisit) {
      hostEpoch++;
      currentVisit = undefined;
    }
    const abort = hostAbort;
    const watch = interactionWatch;
    hostAbort = undefined;
    interactionWatch = undefined;
    return { abort, watch };
  }

  function cleanupOverlayHost(forceEpoch = false) {
    const { abort, watch } = detachOverlayHost(forceEpoch);
    abort?.abort();
    watch?.stop();
  }

  function overlayRevoked() {
    return source?.kind === 'precomputed' && source.state === 'revoked';
  }

  // Failure, external replacement and access revocation all release the
  // same installation. A nested revocation owns the final state, even
  // when both paths have already dropped their prepared source.
  function releaseSource(outcome: 'revoked' | 'error' | 'unavailable', reason?: string) {
    if (overlayRevoked()) {
      return;
    }
    const revoking = outcome === 'revoked';
    if (revoking && live() && engine.highlightedTargetIds.length) {
      engine.setTargetHighlights([]);
    }
    const { abort, watch } = detachOverlayHost(!!prepared && 'hostClient' in prepared);
    prepared = null;
    const pendingState = revoking ? ({ kind: 'precomputed', state: 'revoked' } as const) : null;
    const current = () => live() && !prepared && source === pendingState;
    publish(pendingState);
    abort?.abort();
    watch?.stop();
    if (!current()) {
      return;
    }
    const previous = cancellingSource;
    cancellingSource ||= revoking;
    try {
      engine.setScene(null);
    } catch (error) {
      reason ??= errorMessage(error);
    } finally {
      cancellingSource = previous;
    }
    if (!current()) {
      return;
    }
    hud.state('unavailable');
    if (outcome === 'error') {
      publish({ kind: 'precomputed', state: 'error' });
    } else if (outcome === 'unavailable' && reason) {
      publish({ kind: 'unavailable', error: 'Scene unavailable. ' + reason });
    }
  }

  // The engine aborts pending reads before notifying us of terminal failure.
  // Ordinary cancellations on a live map must leave its controls alone.
  function onMapAbort() {
    if (
      !active ||
      source?.kind !== 'precomputed' ||
      source.state === 'revoked' ||
      // Aborting a child lookup can synchronously open the next root before
      // the old root aborts. Navigation stays null until that root is ready.
      (source.state === 'loading' &&
        (changing === 'source' || engine.getStats().pyramid?.state === 'loading'))
    ) {
      return;
    }
    if (!engine.pyramid) {
      const hadOverlay =
        !!source.question || (prepared?.kind === 'precomputed' && 'hostClient' in prepared);
      const wasLoading = source.state === 'loading';
      const inSessionChange = changing === 'source';
      const detached = hadOverlay ? detachOverlayHost(true) : undefined;
      publish(null);
      detached?.abort?.abort();
      detached?.watch?.stop();
      if ((hadOverlay || wasLoading) && !inSessionChange && !frameListener && !stateListener) {
        queueMicrotask(() => {
          if (
            active &&
            !frameListener &&
            !stateListener &&
            !source &&
            prepared?.kind === 'precomputed' &&
            !engine.pyramid &&
            live()
          ) {
            unavailable('Choose another scene preset.');
          }
        });
      }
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
  let openingPyramid = prepared.kind === 'precomputed';
  const engineSettings = {
    interaction: {
      ...(window.__observeWorkbench && {
        onSelectionChange(event) {
          observe({ type: 'selection', event });
        },
      }),
      onFocusChange(event) {
        if (presentation) {
          const { visit, events } = presentation;
          if (visit.ownsScene()) {
            events?.focusChanged(event);
          } else {
            queueMicrotask(() => verifyVisit(visit));
          }
        }
        const { source: origin, next } = event;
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
        notifyPresentationFrame();
        // An observer can replace the sheet or navigate before we return.
        const current = plan && currentPlan();
        if (
          current &&
          current.plan === plan &&
          frameId > sceneFrameId &&
          ((current.shown && engine.interaction === interactionWatch?.owner) || verifyPlan(current))
        ) {
          const overview = inOverview();
          if (!current.shown || overview !== current.overview) {
            publish({ ...current, shown: true, overview });
          }
        } else if (prepared?.kind === 'placed' && canSync() && !ownsPlaced()) {
          verifyPlaced();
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
        if (map.state === 'loading') {
          if (!openingPyramid) {
            unavailable('The map changed during installation.');
            return;
          }
          openingPyramid = false;
        }
        if (prepared?.kind === 'precomputed' && 'hostClient' in prepared) {
          const owner = prepared;
          let question: QuestionVisit | undefined;
          if (map.state === 'ready' && engine.pyramid) {
            const navigation = engine.pyramid;
            watchInteraction();
            if (
              currentVisit &&
              currentVisit.navigation === navigation &&
              currentVisit.hostEpoch === hostEpoch
            ) {
              question = currentVisit;
            } else {
              const visitEpoch = hostEpoch;
              const signal = (hostAbort ??= new AbortController()).signal;
              const visit: QuestionVisit = {
                id: ++grant,
                hostEpoch: visitEpoch,
                navigation,
                hostClient: owner.hostClient,
                signal,
                ownsScene() {
                  return (
                    active &&
                    live() &&
                    prepared === owner &&
                    hostEpoch === visitEpoch &&
                    !signal.aborted &&
                    engine.pyramid === navigation &&
                    engine.interaction.installation === navigation &&
                    source?.kind === 'precomputed' &&
                    source.question === visit
                  );
                },
              };
              currentVisit = visit;
              question = visit;
            }
          } else {
            currentVisit = undefined;
          }
          const detached = map.state === 'error' ? detachOverlayHost(true) : undefined;
          publish({
            kind: 'precomputed',
            state: map.state,
            edition: owner.edition,
            access: owner.access,
            cache: owner.cache,
            ...(question && { question }),
          });
          detached?.abort?.abort();
          detached?.watch?.stop();
        } else {
          publish({ kind: 'precomputed', state: map.state });
        }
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
        // A subscriber can dispose the engine between setScene and publication.
        const terminal = state === 'failed' || state === 'disposed';
        notifyPresentationFrame();
        if (source?.kind === 'diagram' && !terminal) {
          sceneFrameId = engine.getStats().frameId;
          publish(source.shown ? { ...source, shown: false } : source);
        }
        // Leaving the source can synchronously render its disabled controls.
        hud.state(
          state === 'ready' &&
            !prepared &&
            (source?.kind === 'precomputed' || source?.kind === 'unavailable')
            ? 'unavailable'
            : state,
        );
        if (terminal) {
          hostEpoch++;
          currentVisit = undefined;
          prepared = null;
        }
        if (terminal && source?.kind === 'placed' && source.placement) {
          // Keep the disabled route buttons, but release the placement and its snapshot.
          publish({ kind: 'placed', routes: source.routes });
        } else if (terminal) {
          // A benchmark replaces the graph with an explicit scene. Only a
          // still mounted graph can report its own terminal failure.
          const sheet = savedPlan(source);
          if (sheet) {
            withdrawPlan(sheet.plan, planText(sheet));
          } else if (
            source?.kind === 'restore-failed' ||
            source?.kind === 'precomputed' ||
            (source?.kind === 'graph' && source.state?.stage !== 'failed')
          ) {
            publish(null);
          }
          hostAbort?.abort();
          hostAbort = undefined;
          interactionWatch?.stop();
          interactionWatch = undefined;
        }
        onState(state);
        observe({ type: 'state', state });
        stateListener?.(state);
        // The selection or path may have changed while WebGL was unavailable.
        if (verifyPlan() || (prepared?.kind === 'placed' && state === 'ready')) {
          onInteractionChange();
        }
      }
    },
  } satisfies Omit<EngineOptions, 'scene' | 'graph'>;
  const engine: Engine = (mountedEngine = install((placement) => {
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
          : {
              scene: first.snapshot,
              ...sceneOptions(first, initial),
              ...(placement && { placement }),
            }),
    });
  }));
  openingPyramid = false;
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
    if (!ownsPlaced()) {
      unavailable(placedReplacedMessage());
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

  if (prepared.kind !== 'precomputed') {
    watchInteraction();
  }
  observe({ type: 'mount', engine });
  hud.attach(engine, host);
  backend = engine.getStats().state;
  onState(backend);
  if (
    prepared?.kind === 'diagram' &&
    (interactionWatch?.owner !== engine.interaction || !hasPlan(engine, prepared))
  ) {
    withdrawPlan(prepared);
  } else if (
    prepared?.kind === 'placed' &&
    (interactionWatch?.owner !== engine.interaction || !ownsPlacedSource(prepared))
  ) {
    unavailable('The scene changed during installation.');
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
  function installPlan(next: Plan, previous?: PlanState, restoring = false, fallbackText?: string) {
    const expected = prepared;
    const recoveryText = fallbackText ?? planText(previous);
    replacedSheet = false;
    const notice = interactionError(() => engine.setScene(next.diagram));
    if (!active || prepared !== expected) {
      return;
    }
    if (!live()) {
      withdrawPlan(next, recoveryText);
      return;
    }
    const installed = hasPlan(engine, next);
    const retained = previous && hasPlan(engine, previous.plan) ? previous : null;
    if (installed === !!retained) {
      if (restoring) {
        throw new Error(notice ?? 'Could not restore the diagram.');
      }
      withdrawPlan(next, recoveryText);
      return;
    }

    // Only the session can grant a new controller access to a document.
    // Reinstall on a clean controller before subscribing to further changes.
    const replaced = source?.kind === 'diagram' && interactionWatch?.owner !== engine.interaction;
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
        if (restoring && live()) {
          throw new Error(failure ?? 'Could not restore the diagram.');
        }
        withdrawPlan(next, recoveryText);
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

  // The same IDs can occur in two placements and in different presets.
  // Each prepared snapshot has its own revision, including after a retry.
  function installedSnapshot(snapshot: SceneSnapshot, resolve = engine.interaction.getTarget) {
    const fragment = snapshot.fragments.at(-1)!;
    const target = resolve(fragment.logicalContainerId);
    return (
      !engine.interaction.installation &&
      target?.kind === 'container' &&
      target.storage === 'snapshot' &&
      target.geometryRevision === snapshot.geometryRevision &&
      target.fragmentIds[0] === fragment.fragmentId
    );
  }

  // A listener can install another scene or put a cleared ID back.
  // In the latter case retire its controller. Only a map has already
  // been installed, so reuse that snapshot without repeating layout.
  function clearInteraction(settings: Settings, map?: PlacedSource) {
    const { interaction } = engine;
    const current = () =>
      live() &&
      engine.interaction === interaction &&
      (!map || (prepared === map && ownsPlacedSource(map)));
    let notice: string | null = null;
    for (const clear of [
      () => interaction.selection.length && interaction.clearSelection(),
      () => interaction.focusedId !== null && interaction.setFocus(null),
      () => interaction.hoveredId !== null && interaction.setHover(null),
    ]) {
      if (!current()) {
        return notice;
      }
      notice = interactionError(clear) ?? notice;
    }
    const { selection, focusedId, hoveredId } = interaction;
    if ((selection.length || focusedId !== null || hoveredId !== null) && current()) {
      notice =
        interactionError(() => {
          engine.setScene(null);
          if (map && live() && prepared === map) {
            openPlaced(map, settings);
          }
        }) ?? notice;
    }
    return notice;
  }

  function openPlaced(map: PlacedSource, settings: Settings) {
    install((placement) => {
      const options = sceneOptions(map, settings);
      engine.setScene(map.snapshot, placement ? { ...options, placement } : options);
    });
  }

  function updatePlacement(owner: PlacementControls, harbor: HarborUpdate) {
    if (
      changing ||
      !canSync() ||
      source?.kind !== 'placed' ||
      source.placement !== owner ||
      prepared?.kind !== 'placed' ||
      !prepared.demo
    ) {
      return false;
    }
    if (!ownsPlaced()) {
      unavailable(placedReplacedMessage());
      return false;
    }
    const previous = prepared;
    const demo = prepared.demo;
    const edge = engine.highlightedEdgeId;
    const targets = engine.highlightedTargetIds;
    changing = 'edit';
    let next: PlacedSource | undefined;
    try {
      let update: ReturnType<typeof demo.prepareUpdate> = null;
      let frameId = 0;
      let notice: string | null = null;
      let failure: string | null = null;
      try {
        next = {
          kind: 'placed' as const,
          ...preparePreset('placement', { lod: applied.lod, geometryRevision: ++grant, harbor }),
          demo,
        };
        update = demo.prepareUpdate(next.snapshot, harbor);
        if (!update) {
          return false;
        }
        frameId = engine.getStats().frameId;
        notice = interactionError(() =>
          engine.setScene(next!.snapshot, {
            ...sceneOptions(next!, applied),
            placement: update!.placement,
          }),
        );
        // A listener can throw after binding, install a different map or issue
        // another command. Verify ownership again after restoring each highlight.
        const installed = () =>
          live() && prepared === previous && update!.installed && installedSnapshot(next!.snapshot);
        if (installed() && targets.length && !engine.highlightedTargetIds.length) {
          const kept = targets.filter((id) => engine.interaction.getTarget(id));
          if (kept.length) {
            notice = interactionError(() => engine.setTargetHighlights(kept)) ?? notice;
          }
        }
        if (
          installed() &&
          edge !== null &&
          engine.highlightedEdgeId === null &&
          next.snapshot.edges.some(({ id }) => id === edge)
        ) {
          notice = interactionError(() => engine.setEdgeHighlight(edge)) ?? notice;
        }
        if (!installed()) {
          failure = notice ?? 'The original grid is still active.';
        }
      } catch (reason) {
        if (live() && prepared === previous && ownsPlaced()) {
          failure = errorMessage(reason);
        } else {
          throw reason;
        }
      }
      if (failure !== null) {
        if (live() && prepared === previous) {
          if (ownsPlaced()) {
            publishInstalled('Update failed. ' + failure);
          } else {
            unavailable(placedReplacedMessage());
          }
        }
        return false;
      }
      prepared = next!;
      sceneFrameId = frameId;
      update!.accept();
      publishInstalled(notice && 'Notification failed. ' + notice);
      if (ownsPlaced() && prepared === next) {
        observeScene(applied, next);
      }
    } finally {
      changing = null;
      applyPending();
      if (active && editQueue?.incomingScene('placement')) {
        editQueue.flush();
      }
      if (prepared === previous || prepared === next) {
        verifyPlaced();
      }
    }
    return ownsPlaced() && prepared === next;
  }

  function installSource(
    settings: Settings,
    replace: boolean,
    restoring: boolean,
    startEpoch: number,
  ) {
    const wasPrecomputed = prepared?.kind === 'precomputed';
    const wasOverlay = prepared?.kind === 'precomputed' && 'hostClient' in prepared;
    let next = prepared;
    if (replace) {
      next = prepare(settings, ++grant);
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
    const isOverlay = next.kind === 'precomputed' && 'hostClient' in next;
    // Checking a stale visit or preparing its replacement can synchronously
    // revoke access before this installation claims its own epoch.
    if (isOverlay && hostEpoch !== startEpoch && overlayRevoked()) {
      return;
    }
    const deferPrecomputedTeardown =
      wasPrecomputed && (next.kind === 'placed' || next.kind === 'graph');
    const keep =
      replace &&
      !restoring &&
      settings.scene === 'placement-modes' &&
      applied.scene === settings.scene &&
      ownsPlaced();
    const edge = keep ? engine.highlightedEdgeId : null;
    const previousAbort = hostAbort;
    const previousVisit = currentVisit;
    const changeHost = (wasOverlay && !deferPrecomputedTeardown) || isOverlay;
    const epoch = changeHost ? ++hostEpoch : hostEpoch;
    // Publishing the loading state and aborting the outgoing request can
    // both invoke a listener that revokes the incoming map.
    const ownsInstallation = () => live() && (!isOverlay || epoch === hostEpoch);
    if (changeHost) {
      if (wasOverlay && !deferPrecomputedTeardown && live() && engine.highlightedTargetIds.length) {
        engine.setTargetHighlights([]);
        if (!ownsInstallation()) {
          return;
        }
      }
      currentVisit = undefined;
    }
    if (!replace && savedPlan(source)) {
      // Hide commands while keeping the document and its unpublished draft.
      onSource(null);
    } else if (!keep && !deferPrecomputedTeardown) {
      publish(
        isPrecomputed(settings.scene)
          ? {
              kind: 'precomputed',
              state: 'loading',
              ...(next.kind === 'precomputed' &&
                'hostClient' in next && {
                  edition: next.edition,
                  access: next.access,
                  cache: next.cache,
                }),
            }
          : null,
      );
    }
    if (!ownsInstallation()) {
      return;
    }
    if (changeHost) {
      hostAbort?.abort();
      interactionWatch?.stop();
      if (!ownsInstallation()) {
        return;
      }
      hostAbort = isOverlay ? new AbortController() : undefined;
      interactionWatch = undefined;
    }
    // The grid needs stable container and fragment IDs for pins and routing.
    // Retire the old map first so a rejected reopen cannot confirm it by ID.
    const reopenGrid = applied.scene === 'placement' && settings.scene === 'placement';
    if (replace && (isPlan(applied.scene) || next.kind === 'diagram' || reopenGrid)) {
      // An abort listener can reopen a map or install a sheet. Cancel
      // active reads first, then detach any controller the listener left.
      if (engine.interaction.installation || engine.getStats().pyramid) {
        cancellingSource = true;
        try {
          engine.setScene(null);
        } finally {
          cancellingSource = false;
        }
        if (!ownsInstallation()) {
          return;
        }
      }
      prepared = null;
      engine.setScene(null);
      if (!ownsInstallation()) {
        return;
      }
    }
    if (next.kind === 'diagram') {
      // A benchmark ends the old reading session even when returning
      // to the same edition. A different sheet was detached above.
      const notice = replace ? null : clearInteraction(settings);
      if (!live()) {
        return;
      }
      const result = installPlan(next, undefined, restoring);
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
    const retained =
      next === previous && next.kind === 'placed' && installedSnapshot(next.snapshot);
    prepared = next;
    if (next.kind === 'precomputed') {
      sceneFrameId = engine.getStats().frameId;
      const beforeLoads = next.loadRequests();
      openingPyramid = true;
      try {
        engine.setScene(next.scene, next.options);
      } finally {
        openingPyramid = false;
      }
      const pyramid = engine.getStats().pyramid;
      if (
        live() &&
        prepared === next &&
        (pyramid === null ||
          (pyramid !== undefined &&
            next.loadRequests() === beforeLoads &&
            pyramid.state !== 'error'))
      ) {
        unavailable('The map changed during installation.');
      }
      return;
    }
    const owner = engine.interaction;
    const token = owner.installation;
    let graph: GraphInstallation | undefined;
    let notice: string | null = null;
    replacingPlaced = previous?.kind === 'placed' ? previous : null;
    replacedPlaced = false;
    try {
      if (next.kind === 'graph') {
        graph = engine.setGraph(next.graph, next.options);
      } else {
        openPlaced(next, settings);
      }
    } catch (reason) {
      notice = errorMessage(reason);
    } finally {
      replacingPlaced = null;
    }
    if (!live() || prepared !== next) {
      return;
    }
    // A listener can install another scene even if the request returned
    // normally. Verify the map before and after restoring interaction.
    const installed = () => {
      if (next.kind === 'placed') {
        return ownsPlacedSource(next);
      }
      const { installation } = engine.interaction;
      return installation && installation !== token && (!graph || graph === installation);
    };
    if (keep && installed()) {
      notice = interactionError(() => engine.interaction.setHover(null)) ?? notice;
      if (edge !== null && live() && installed()) {
        notice = interactionError(() => engine.setEdgeHighlight(edge)) ?? notice;
      }
    } else if (
      !keep &&
      previous?.kind === 'placed' &&
      next.kind === 'placed' &&
      previous !== next &&
      installed()
    ) {
      // Preserve the old controller's focus return until the new map
      // is accepted. Clear shared IDs before publishing this preset.
      notice = clearInteraction(settings, next) ?? notice;
    }
    if (!live() || prepared !== next) {
      return;
    }
    const superseded = pending && pending.settings.scene !== settings.scene;
    if (
      !installed() ||
      (previous?.kind === 'diagram' && engine.interaction.getTarget(previous.diagram.containerId))
    ) {
      // Only give commands back to an identifiable source. A departing
      // sheet was detached before installation and can be reopened.
      if (
        notice &&
        !superseded &&
        (restoring ||
          (isPlan(applied.scene) &&
            engine.interaction === owner &&
            !engine.placement &&
            !engine.interaction.installation) ||
          (previous?.kind === 'placed' &&
            !replacedPlaced &&
            engine.interaction === owner &&
            ownsPlacedSource(previous)) ||
          ((previous?.kind === 'graph' || wasPrecomputed) &&
            token &&
            engine.interaction.installation === token) ||
          // A pending root has no installation token yet. Revoking the
          // request replaces its controller even if another root starts.
          (wasPrecomputed &&
            engine.interaction === owner &&
            engine.getStats().pyramid?.state === 'loading'))
      ) {
        throw new Error(notice);
      }
      unavailable(superseded ? undefined : (notice ?? 'The scene changed during installation.'));
      return;
    }
    if (
      wasOverlay &&
      deferPrecomputedTeardown &&
      (hostAbort === previousAbort || currentVisit === previousVisit)
    ) {
      if (superseded && source?.kind === 'precomputed') {
        const { abort, watch } = detachOverlayHost(true);
        publish(null);
        abort?.abort();
        watch?.stop();
      } else {
        cleanupOverlayHost(true);
      }
    } else if (
      superseded &&
      wasPrecomputed &&
      deferPrecomputedTeardown &&
      source?.kind === 'precomputed'
    ) {
      publish(null);
    }
    if (superseded) {
      return;
    }
    if (next.kind === 'graph' || wasPrecomputed) {
      hud.clearFrame();
    }
    watchInteraction();
    if (superseded) {
      return;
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

  function currentPlan() {
    return source?.kind === 'diagram' &&
      source.plan === prepared &&
      applied.scene === source.plan.preset &&
      canSync()
      ? source
      : null;
  }

  function canRead(plan: Plan) {
    const current = currentPlan();
    return current?.plan === plan && !!verifyPlan(current);
  }

  function unavailable(reason?: string) {
    releaseSource('unavailable', reason);
  }

  function verifyVisit(visit: QuestionVisit) {
    if (visit.ownsScene()) {
      return true;
    }
    if (
      !frameListener &&
      !stateListener &&
      source?.kind === 'precomputed' &&
      source.question === visit &&
      live()
    ) {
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
          withdrawPlan(view.plan, planText(view));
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

  // A map can fail after detaching a sheet. Restore the reading state
  // even if drawing is suspended until the WebGL context returns.
  function resumeSheet(sheet: PlanState, selection: readonly string[], focus: string | null) {
    try {
      const result = installPlan(sheet.plan, undefined, false, planText(sheet));
      if (!result) {
        return;
      }
      const view = highlight({ ...sheet, shown: false, error: result.error ?? sheet.error });
      if (!view) {
        return;
      }
      const owner = engine.interaction;
      const valid = () => current(sheet.plan) && verifyPlan(view, owner) !== null;
      let notice: string | null = null;
      for (const id of selection) {
        if (!valid()) {
          return;
        }
        notice = interactionError(() => engine.interaction.select(id, 'add')) ?? notice;
      }
      if (focus !== null && valid()) {
        notice = interactionError(() => engine.interaction.setFocus(focus)) ?? notice;
      }
      if (valid()) {
        readPlan(engine, host, sheet.plan);
      }
      if (valid()) {
        publishPlan(notice ? { ...view, error: 'Notification failed. ' + notice } : view);
      }
    } finally {
      if (active && !live() && !source) {
        withdrawPlan(sheet.plan, planText(sheet));
      }
    }
  }

  function applySettings(settings: Settings, action: SettingsAction, request: number) {
    if (!active) {
      return;
    }
    if (!live()) {
      // History can end the visit even when the renderer no longer accepts commands.
      const keepSavedText =
        source?.kind === 'unavailable' &&
        'text' in source &&
        settings.scene === 'mermaid-flowchart';
      if (
        source &&
        !keepSavedText &&
        (settings.scene !== applied.scene || source.kind === 'unavailable')
      ) {
        publish(null);
      }
      applied = settings;
      return;
    }
    const restoreScene = action === 'restore' || source?.kind === 'restore-failed';
    // A retry after a benchmark must reinstall the saved revision. A
    // revoked graph has no saved source and needs an explicit fresh open.
    const restoreSource = restoreScene && prepared !== null;
    const changed =
      applied.scene !== settings.scene ||
      (settings.scene === 'placement' && settings.lod !== applied.lod);
    const overlay = settings.scene === 'overlay-regions';
    // Changing the presentation or navigating history cannot grant access.
    // Only an explicit access choice or reopening the example can do that.
    const accessChoice = action === 'change' && applied.access !== settings.access;
    const replace =
      changed ||
      (action === 'reopen' && !restoreSource) ||
      (settings.scene === 'placement-modes' && applied.placement !== settings.placement) ||
      (overlay &&
        (!overlayRevoked() || accessChoice) &&
        (applied.edition !== settings.edition ||
          applied.access !== settings.access ||
          applied.cache !== settings.cache));
    changing = replace || restoreScene ? 'source' : 'settings';
    const startEpoch = hostEpoch;
    // A native listener can run another command before the replacement
    // notification reaches us. A benchmark restores its own installation.
    if (!restoreScene && source?.kind === 'precomputed' && source.question) {
      verifyVisit(source.question);
    }
    const dictionary = prepared?.kind === 'placed' && prepared.labels;
    const renamed = dictionary && applied.names !== settings.names;
    const toggled = applied.labels !== settings.labels;
    const keepMapCamera =
      !isPlan(settings.scene) && applied.mode === settings.mode && (renamed || toggled);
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
        if (
          overlay &&
          settings.access === 'restricted' &&
          (changed || applied.access !== settings.access || applied.edition !== settings.edition)
        ) {
          questions?.restrictFixedTargets('partial');
        }
        installSource(settings, replace, restoreScene, startEpoch);
      } catch (error) {
        if (!live()) {
          return;
        }
        if (!isPrecomputed(settings.scene)) {
          // A rejected handoff can leave the outgoing map mounted. Never
          // restore a visit retired by an intervening access decision.
          if (saved && 'hostClient' in saved && startEpoch !== hostEpoch) {
            releaseSource('revoked');
            throw error;
          }
          prepared = saved;
          if (restoreScene) {
            // A rejected history change may be followed by another restore.
            // Keep the draft with its sheet, without exposing live commands.
            publish({ kind: 'restore-failed', saved: savedPlan(previous) });
            engine.setScene(null);
            hud.clearFrame();
          } else if (sheet && source !== previous) {
            resumeSheet(sheet.state, sheet.selection, sheet.focus);
          } else if (
            saved?.kind === 'placed' &&
            (previous?.kind === 'placed' || previous === null)
          ) {
            if (interactionWatch?.owner !== engine.interaction || !ownsPlacedSource(saved)) {
              unavailable(errorMessage(error));
            } else if (previous === null) {
              sceneFrameId = engine.getStats().frameId;
              publishInstalled();
              observeScene(applied, saved);
              resetView(applied);
            } else if (saved.demo) {
              publishInstalled(previous.error ?? null);
            } else if (source !== previous) {
              publish(previous);
            }
          } else if (source !== previous) {
            publish(previous);
          }
          throw error;
        }
        releaseSource('error');
      }
    } else if (prepared?.kind === 'placed' && !ownsPlaced()) {
      unavailable(placedReplacedMessage());
    } else if (renamed && prepared?.kind === 'placed') {
      engine.setLabels(dictionary[settings.names]);
      observeScene(settings, prepared);
    }
    if (!live()) {
      return;
    }
    if (settings.edit !== applied.edit) {
      currentDemo()?.setEditing(settings.edit);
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
      if ('rootId' in prepared && prepared.rootId && prepared.peakId) {
        const root = engine.interaction.getTarget(prepared.rootId);
        const peak = engine.interaction.getTarget(prepared.peakId);
        if (root && peak) {
          engine.fitBounds(
            { ...root.bounds, maxHeightZ: peak.bounds.maxHeightZ },
            { paddingCss: 8, durationMs: 0 },
          );
        }
      } else if ('bounds' in prepared && currentVisit?.ownsScene()) {
        engine.fitBounds(prepared.bounds, { paddingCss: 8, durationMs: 0 });
      }
    } else if (
      replace ||
      restoreScene ||
      (action === 'navigate' && request === revealRequest && !keepMapCamera)
    ) {
      resetView(settings);
    }
    applied = settings;
    // Both a theme update and the final camera move can revoke the sheet or map.
    if (active && source?.kind === 'diagram' && source.plan === prepared) {
      verifyPlan(source);
    } else if (
      active &&
      source?.kind === 'placed' &&
      prepared?.kind === 'placed' &&
      !ownsPlaced()
    ) {
      unavailable(placedReplacedMessage());
    }
  }

  // The drawer can move or close before its subviews change on the canvas.
  // Several edits in one frame must all preserve the same displayed edge.
  function previewEdge(frameId: number) {
    return frameId > previewChangeFrame ? (previewBatch?.edge ?? Infinity) : shownEdge;
  }

  function previewOwner() {
    return engine.pyramid ?? engine.interaction;
  }

  // Revocation hides the old canvas immediately. No future submission
  // will clear its previews on behalf of the next scene.
  function forgetPreviews() {
    previewBatch = undefined;
    shownEdge = Infinity;
    observePreviews([]);
  }

  function applyPreviews(views: SpecimenPreview[]) {
    const { state, pyramid, frameId } = engine.getStats();
    if (state === 'disposed' || state === 'failed' || (pyramid && pyramid.state !== 'ready')) {
      return;
    }
    // Uploading or scheduling a preview can revoke its scene or start
    // another batch before the command returns.
    const owner = previewOwner();
    const batch = {
      owner,
      edge: views.reduce(
        (left, view) => Math.min(left, (view.clipCss ?? view.rectCss).x),
        Infinity,
      ),
    };
    shownEdge = previewEdge(frameId);
    previewChangeFrame = frameId;
    previewBatch = batch;
    engine.setPreviews(views);
    if (previewBatch !== batch) {
      return;
    }
    if (!live() || previewOwner() !== owner) {
      forgetPreviews();
    } else {
      if (!views.length) {
        previewBatch = undefined;
      }
      observePreviews(views);
    }
    verifyPlan();
    if (source?.kind === 'precomputed' && source.question) {
      const visit = source.question;
      queueMicrotask(() => verifyVisit(visit));
    } else if (source?.kind === 'placed') {
      queueMicrotask(verifyPlaced);
    }
  }

  return {
    engine,
    host,
    canvas,
    surface,
    previewEdge,
    get hostEpoch() {
      return hostEpoch;
    },
    ownsActiveScene() {
      if (
        !live() ||
        frameListener ||
        stateListener ||
        !prepared ||
        !source ||
        source.kind === 'unavailable' ||
        source.kind === 'restore-failed'
      ) {
        return false;
      }
      if (source.kind === 'placed') {
        if (ownsPlaced()) {
          return true;
        }
        unavailable(placedReplacedMessage());
        return false;
      }
      if (source.kind === 'diagram') {
        return !!verifyPlan(source);
      }
      if (source.kind === 'graph') {
        if (
          prepared.kind === 'graph' &&
          source.state?.stage === 'ready' &&
          engine.interaction.installation === source.state.installation
        ) {
          return true;
        }
        if (source.state?.stage === 'ready') {
          unavailable('Choose another scene preset.');
        }
        return false;
      }
      if (source.question) {
        return verifyVisit(source.question);
      }
      if (prepared.kind === 'precomputed' && source.state === 'ready' && !!engine.pyramid) {
        return true;
      }
      if (source.state === 'ready') {
        releaseSource('error');
      }
      return false;
    },
    verifyVisit,
    get editing() {
      return changing === 'edit';
    },
    get hasPlacement() {
      return ownsPlaced() && prepared?.kind === 'placed' && !!prepared.demo;
    },
    updatePlacement,
    cancelPlacement() {
      return (
        ownsPlaced() && prepared?.kind === 'placed' && !!prepared.demo && prepared.demo.cancel()
      );
    },
    // A native focus listener can withdraw a sheet or map without another
    // controller event or frame. Focus alone never changes the path.
    checkAfterFocus(this: void) {
      if (!syncQueued && prepared?.kind === 'placed' && source?.kind === 'placed' && canSync()) {
        syncQueued = true;
        queueMicrotask(syncInteraction);
      } else if (!syncQueued && currentPlan()) {
        queueMicrotask(verifyPlan);
      } else if (
        !frameListener &&
        !stateListener &&
        source?.kind === 'precomputed' &&
        source.question
      ) {
        const visit = source.question;
        queueMicrotask(() => verifyVisit(visit));
      }
    },
    get specimenSource(): SpecimenSource | null {
      return prepared?.kind === 'diagram' ? null : (prepared?.specimenSource ?? null);
    },
    focusSpecimen(id: string) {
      const owner = prepared;
      if (source?.kind === 'placed' && !ownsPlaced()) {
        unavailable(placedReplacedMessage());
        return false;
      }
      if (
        (source?.kind !== 'placed' && source?.kind !== 'graph') ||
        !live() ||
        !engine.flyToEntity(id, { paddingCss: 32, durationMs: 240 })
      ) {
        return false;
      }
      if (!live() || prepared !== owner) {
        return false;
      }
      if (source?.kind === 'placed' && !ownsPlaced()) {
        unavailable(placedReplacedMessage());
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
        if (source?.kind === 'placed' && !ownsPlaced()) {
          unavailable(placedReplacedMessage());
          return false;
        }
        if (notice && source) {
          publish({ ...source, error: 'Notification failed. ' + notice });
        }
      }
      return interaction.focusedId === null || interaction.focusedId === id;
    },
    get sceneFrameId() {
      return sceneFrameId;
    },
    highlightEdge(owner: Extract<SourceState, { kind: 'placed' }>, id: string | null) {
      if (source !== owner || !live()) {
        return;
      }
      if (!ownsPlaced()) {
        unavailable(placedReplacedMessage());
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
      if (!active) {
        return;
      }
      const batch = previewBatch;
      if (!views.length && batch) {
        // Assets can unmount while a scene is being released. A replacement
        // on the same controller can retain these previews. Wait for the
        // handoff to finish and leave any newer batch alone.
        queueMicrotask(() => {
          if (!active || previewBatch !== batch) {
            return;
          }
          if (
            previewOwner() === batch.owner &&
            !(prepared?.kind === 'placed' && !ownsPlacedSource(prepared))
          ) {
            applyPreviews([]);
          } else {
            forgetPreviews();
          }
        });
        return;
      }
      if (!prepared || (prepared.kind === 'graph' && !engine.interaction.installation)) {
        return;
      }
      if (source?.kind === 'precomputed' && source.question && !source.question.ownsScene()) {
        const visit = source.question;
        queueMicrotask(() => verifyVisit(visit));
        return;
      }
      if (prepared.kind === 'placed' && !ownsPlaced()) {
        if (source?.kind === 'placed') {
          queueMicrotask(verifyPlaced);
        }
        return;
      }
      if (prepared.kind === 'diagram' && (source?.kind !== 'diagram' || !verifyPlan(source))) {
        return;
      }
      applyPreviews(views);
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
        if (active && editQueue?.incomingScene(plan.preset)) {
          // A queued visit owns the drawer, including on the same sheet.
          ++revealRequest;
          editQueue.flush();
        }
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
    revokeOverlayAccess() {
      if (!active || applied.scene !== 'overlay-regions') {
        return;
      }
      hostEpoch++;
      questions?.restrictFixedTargets('full');
      // The outgoing group's abort can run after a local map or graph took
      // over the engine, while its predecessor still owns the drawer.
      if (prepared && !('hostClient' in prepared)) {
        return;
      }
      releaseSource('revoked');
    },
    apply(settings: Settings, action: SettingsAction = 'change') {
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
      if (
        changing === 'edit' &&
        action === 'navigate' &&
        isPlan(applied.scene) &&
        settings.scene === applied.scene
      ) {
        action = 'change';
      }
      pending = { settings, action, request: revealRequest };
      applyPending();
    },
    watchPresentation(visit: QuestionVisit, events?: PresentationListener) {
      if (!visit.ownsScene()) {
        // Never synchronously call flushSync inside React's layout commit.
        queueMicrotask(() => verifyVisit(visit));
        return () => {};
      }
      const binding = { visit, events };
      presentation = binding;
      return () => {
        if (presentation === binding) {
          presentation = null;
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
      hostEpoch++;
      currentVisit = undefined;
      hostAbort?.abort();
      hostAbort = undefined;
      interactionWatch?.stop();
      interactionWatch = undefined;
      presentation = null;
      prepared = null;
      source = null;
      pending = null;
      previewBatch = undefined;
      frameListener = null;
      stateListener = null;
      hud.detach();
      engine.dispose();
    },
  };
}

export type WorkbenchSession = ReturnType<typeof openSession>;
