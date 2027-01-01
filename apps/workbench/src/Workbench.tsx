import {
  type TouchEvent as ReactTouchEvent,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { flushSync } from 'react-dom';
import type { RenderBackendState, ScreenPoint } from 'strategl';
import { Assets } from './Assets.js';
import { Controls } from './Controls.js';
import { errorMessage } from './error-message.js';
import { MapActions } from './MapActions.js';
import { PlacementActions, PlacementFeedback } from './PlacementActions.js';
import { useMapActions } from './use-map-actions.js';
import { PerfHud } from './PerfHud.js';
import { PerfMonitor } from './perf-monitor.js';
import { MapQuestion } from './question/MapQuestion.js';
import { questionStore } from './question/state.js';
import {
  openSession,
  type SettingsAction,
  type SourceState,
  type WorkbenchSession,
} from './session.js';
import type { HarborUpdate } from './scenes.js';
import { FollowAddress } from './ReviewControls.js';
import { planStatus, type Plan } from './plan-view.js';
import {
  defaultSettings,
  isPlan,
  isPrecomputed,
  parseSettings,
  serializeSettings,
  type Settings,
} from './settings.js';

// Leave room for both the 350 px drawer and the metrics table.
const sideBySideWidth = 600;

function visibleDrawer({ drawer }: Settings, controlsOnly: boolean) {
  return controlsOnly && drawer === 'assets' ? 'closed' : drawer;
}

function coversPoint(panel: HTMLElement | null, point: ScreenPoint) {
  if (!panel) {
    return false;
  }
  const bounds = panel.getBoundingClientRect();
  return (
    point.x >= bounds.left &&
    point.x < bounds.right &&
    point.y >= bounds.top &&
    point.y < bounds.bottom
  );
}

function coversMapCenter(panel: HTMLElement | null, surface: HTMLElement) {
  if (!panel) {
    return false;
  }
  const rect = surface.getBoundingClientRect();
  return coversPoint(panel, { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
}

// Keep the sheet in the button's own closure. A benchmark report can
// retain callbacks from a Workbench render long after this visit ends.
function PlanOverview({ session, plan }: { session: WorkbenchSession; plan: Plan }) {
  return (
    <button className="plan-overview" onClick={() => session.readPlan(plan)}>
      Overview · Zoom in to read
    </button>
  );
}

function flowchartNotice(source: SourceState, backend: RenderBackendState) {
  if (source?.kind === 'unavailable') {
    return 'Diagram unavailable.';
  }
  if (source?.kind !== 'diagram' || !('branch' in source)) {
    return null;
  }
  if (source.error) {
    return 'Notification failed. ' + planStatus(source, backend);
  }
  return source.draft !== null || !source.shown || backend !== 'ready'
    ? planStatus(source, backend)
    : null;
}

// Let React finish tracking the selection before a focused editor is removed.
// A detached textarea can otherwise keep its entire draft alive.
function blurEditor(panel: HTMLElement | null) {
  const field = document.activeElement;
  if (field instanceof HTMLTextAreaElement && panel?.contains(field)) {
    field.blur();
  }
}

function writeLocation(settings: Settings) {
  history.replaceState(
    history.state,
    '',
    location.pathname + serializeSettings(settings) + location.hash,
  );
}

function updateSettings(previous: Settings, patch: Partial<Settings>, mapMode: Settings['mode']) {
  const next = { ...previous, ...patch };
  if (isPlan(next.scene)) {
    next.mode = 'plan';
  } else if (isPlan(previous.scene) && !patch.mode) {
    next.mode = mapMode;
  }
  if (next.scene !== 'placement-modes') {
    next.placement = defaultSettings.placement;
  }
  if (next.scene !== 'overlay-regions') {
    next.edition = defaultSettings.edition;
    next.access = defaultSettings.access;
    next.cache = defaultSettings.cache;
  }
  if (next.scene !== 'placement') {
    next.edit = defaultSettings.edit;
    next.lod = defaultSettings.lod;
  }
  return next;
}

// Changing presets can put a new control under a finger, even when
// the touch started on the map or on a different kind of control.
// The original node receives touchend even after removal. Cancel there
// before the browser sends a mouse press and click to the new target.
function finishTouch(event: TouchEvent) {
  const target = event.currentTarget;
  if (!(target instanceof HTMLElement) || target !== event.target) {
    return;
  }
  target.removeEventListener('touchend', finishTouch);
  target.removeEventListener('touchcancel', finishTouch);
  if (event.type === 'touchend' && event.cancelable) {
    const end = event.changedTouches[0]!;
    const hit = document.elementFromPoint(end.clientX, end.clientY);
    if (hit !== target && !target.closest('button, label, a')?.contains(hit)) {
      event.preventDefault();
    }
  }
}

function guardTouchTarget({ target }: ReactTouchEvent) {
  if (target instanceof HTMLElement) {
    target.addEventListener('touchend', finishTouch);
    target.addEventListener('touchcancel', finishTouch);
  }
}

const importBenchmark = () => import('./benchmark.js');

async function waitForBenchmark(load: typeof importBenchmark, signal: AbortSignal) {
  signal.throwIfAborted();
  const cancelled = new Promise<null>((resolve) => {
    signal.onabort = () => resolve(null);
  });
  try {
    return await Promise.race([load(), cancelled]);
  } finally {
    signal.onabort = null;
  }
}

const SOURCE_CONTROLS = '.placement-actions, .placement-feedback, .specimens, .edge-actions';

function focusLost(): boolean {
  const active = document.activeElement;
  return !active || active === document.body || active.matches(':disabled');
}

function hasSourceFocus(): boolean {
  return (
    document.activeElement instanceof Element && !!document.activeElement.closest(SOURCE_CONTROLS)
  );
}

export function Workbench({
  loadBenchmark = importBenchmark,
}: {
  loadBenchmark?: typeof importBenchmark;
}) {
  const host = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const runButton = useRef<HTMLButtonElement>(null);
  const controlsButton = useRef<HTMLButtonElement>(null);
  const [backendEntry, setBackendEntry] = useState<{
    value: RenderBackendState;
    version: number;
  }>({ value: 'pending', version: 0 });
  const backend = backendEntry.value;
  const backendVersion = backendEntry.version;
  const latestBackend = useRef<RenderBackendState>('pending');
  const latestBackendVersion = useRef(0);
  const failed = backend === 'failed' || backend === 'disposed';
  const [sourceEntry, setSourceEntry] = useState<{ value: SourceState; version: number }>({
    value: null,
    version: 0,
  });
  const source = sourceEntry.value;
  const sourceVersion = sourceEntry.version;
  const latestSource = useRef<SourceState>(null);
  const latestSourceVersion = useRef(0);
  const restoreFailed = source?.kind === 'restore-failed';
  const controlsOnly = failed || restoreFailed;
  const graph = source?.kind === 'graph' ? source.state : null;
  const mapState = source?.kind === 'precomputed' ? source.state : null;
  const [settings, setSettings] = useState(() => parseSettings(location.search));
  const [harborUpdate, setHarborUpdate] = useState<HarborUpdate>('harbor-free');
  const [fitDrawer, setFitDrawer] = useState<Settings['drawer'] | null>(null);
  const latest = useRef(settings);
  const mapMode = useRef(settings.mode);
  const [session, setSession] = useState<WorkbenchSession | null>(null);
  const [questions] = useState(questionStore);
  const [questionTools, setQuestionTools] = useState<HTMLDivElement | null>(null);
  const [questionFooter, setQuestionFooter] = useState<HTMLDivElement | null>(null);
  const mapActions = useMapActions(
    settings.scene === 'precomputed' && mapState === 'ready'
      ? (session?.engine.pyramid ?? null)
      : null,
  );
  const [hud] = useState(() => new PerfMonitor());
  const [metricsOpen, setMetricsOpen] = useState(false);
  const partial = useSyncExternalStore(hud.subscribe, hud.needsMapRetry);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<{ url?: string; summary: string } | null>(null);
  const measurement = useRef<AbortController | null>(null);
  const pending = useRef<{ patch: Partial<Settings>; action: SettingsAction }[]>([]);
  const applying = useRef(false);
  const restorePlacementFocus = useRef(false);
  const layoutEffectDepth = useRef(0);
  const runInLayout = useCallback((run: () => void) => {
    layoutEffectDepth.current++;
    try {
      run();
    } finally {
      layoutEffectDepth.current--;
    }
  }, []);

  // Root reads and cancellations can synchronously navigate again. Compare
  // each request against the last installed scene, including on failure.
  const applyPending = useCallback((target: WorkbenchSession) => {
    // Keep ownership here until the sheet edit finishes. A queued
    // navigation can still fail when the engine installs the map.
    const queue = pending.current;
    if (applying.current || !queue.length || target.editing) {
      return;
    }
    applying.current = true;
    setError(null);
    try {
      while (queue.length) {
        // A rejected navigation must neither discard a separate control
        // nor be retried by it. Resolve each command against its predecessor.
        const { patch, action } = queue.shift()!;
        const next = updateSettings(latest.current, patch, mapMode.current);
        const hadPlacementFocus = action !== 'reopen' && hasSourceFocus();
        try {
          // Only the overview measures the incoming panel. Keep its contents
          // and the live map's commands mounted until installation succeeds.
          if (
            layoutEffectDepth.current === 0 &&
            next.scene === 'drakon' &&
            (action !== 'change' || latest.current.scene !== 'drakon')
          ) {
            flushSync(() => setFitDrawer(next.drawer));
          }
          target.apply(next, action);
          latest.current = next;
          if (!isPlan(next.scene)) {
            mapMode.current = next.mode;
          }
          if (!queue.length && (action === 'change' || isPlan(next.scene))) {
            writeLocation(next);
          }
          if (hadPlacementFocus) {
            if (focusLost()) {
              controlsButton.current?.focus({ preventScroll: true });
            } else {
              restorePlacementFocus.current = true;
            }
          }
        } catch (failure) {
          let message = errorMessage(failure);
          if (action === 'restore' && patch !== latest.current) {
            // The benchmark replaced the live scene. Try the accepted
            // settings if the deferred navigation was rejected.
            try {
              target.apply(latest.current, 'restore');
            } catch (restoreFailure) {
              message = errorMessage(restoreFailure);
            }
          }
          // A nested control can defer the previous write. Preserve an
          // already matching URL verbatim.
          if (
            !queue.length &&
            serializeSettings(parseSettings(location.search)) !== serializeSettings(latest.current)
          ) {
            writeLocation(latest.current);
          }
          if (hadPlacementFocus && focusLost()) {
            controlsButton.current?.focus({ preventScroll: true });
          }
          setError(message);
        }
      }
    } finally {
      applying.current = false;
      setFitDrawer(null);
      setSettings(latest.current);
    }
  }, []);

  const notice =
    source && 'error' in source && (source.kind !== 'diagram' || 'trace' in source)
      ? source.error
      : null;
  useLayoutEffect(() => {
    // A longer alert shrinks the scroll area after the command already took focus.
    if (notice) {
      panel.current?.querySelector('.controls-scroll :focus')?.scrollIntoView({ block: 'nearest' });
    }
  }, [notice]);

  useLayoutEffect(() => {
    if (
      !restorePlacementFocus.current ||
      backendVersion !== latestBackendVersion.current ||
      sourceVersion !== latestSourceVersion.current ||
      settings !== latest.current
    ) {
      return;
    }
    restorePlacementFocus.current = false;
    if (focusLost()) {
      controlsButton.current?.focus({ preventScroll: true });
    }
  }, [backendVersion, settings, sourceVersion]);

  const change = useCallback(
    (patch: Partial<Settings>, action: SettingsAction = 'change') => {
      if (measurement.current && action !== 'navigate') {
        return;
      }
      // Keep the panel usable while a failed restore is awaiting a retry.
      if (failed || (restoreFailed && action === 'change' && patch.drawer !== undefined)) {
        const next = updateSettings(latest.current, patch, mapMode.current);
        if (failed && action === 'navigate') {
          session?.apply(next, action);
        }
        latest.current = next;
        setSettings(next);
        if (action === 'change' || isPlan(next.scene)) {
          writeLocation(next);
        }
        return;
      }
      if (measurement.current) {
        // Only the final history location survives a cancelled benchmark.
        pending.current.length = 0;
      }
      pending.current.push({ patch, action });
      if (
        (patch.drawer !== undefined && patch.drawer !== latest.current.drawer) ||
        (patch.scene !== undefined && patch.scene !== latest.current.scene)
      ) {
        blurEditor(panel.current);
      }
      if (session && !measurement.current) {
        applyPending(session);
      }
    },
    [applyPending, failed, restoreFailed, session],
  );

  const returnFocus = useCallback(() => {
    const current = latestSource.current;
    const unavailableSurface =
      controlsOnly ||
      !!host.current?.inert ||
      !current ||
      current.kind === 'unavailable' ||
      current.kind === 'restore-failed' ||
      (current.kind === 'placed' && !!current.placement && !session?.hasPlacement) ||
      (current.kind === 'graph' &&
        (!current.state ||
          (current.state.stage !== 'ready' && current.state.stage !== 'overview'))) ||
      (current.kind === 'precomputed' && current.state !== 'ready') ||
      session?.engine.getStats().state === 'failed' ||
      session?.engine.getStats().state === 'disposed';
    const target = unavailableSurface ? controlsButton.current : session?.surface;
    target?.focus({ preventScroll: true });
  }, [controlsOnly, session]);

  const revealMap = useCallback(
    (point?: ScreenPoint) => {
      // The question checks the actual hit area and focus after this handoff.
      // Commit the drawer and HUD together before returning to that check.
      flushSync(() => {
        setMetricsOpen(false);
        if (
          latest.current.drawer !== 'closed' &&
          session &&
          (point
            ? coversPoint(panel.current, point)
            : coversMapCenter(panel.current, session.surface))
        ) {
          change({ drawer: 'closed' });
        }
      });
    },
    [change, session],
  );

  const revealPlan = useEffectEvent((rightEdge: number) => {
    setMetricsOpen(false);
    // Close only if the drawer would obscure the sheet or step.
    if (
      latest.current.drawer !== 'closed' &&
      panel.current &&
      panel.current.getBoundingClientRect().left <= rightEdge
    ) {
      change({ drawer: 'closed' });
    }
    returnFocus();
  });
  useEffect(() => {
    let owned: WorkbenchSession | null = null;
    let active = true;
    // A discarded StrictMode mount should never allocate a second 10k scene or GPU context.
    queueMicrotask(() => {
      if (!active || !host.current) {
        return;
      }
      try {
        const initial = latest.current;
        if (isPlan(initial.scene)) {
          writeLocation(initial);
        }
        function focusControlsIfSourceLost(
          update: () => void,
          changed: boolean,
          recoverNow = true,
        ) {
          if (!changed) {
            return;
          }
          const hadSourceFocus = hasSourceFocus();
          if (layoutEffectDepth.current > 0) {
            if (hadSourceFocus) {
              restorePlacementFocus.current = true;
            }
            update();
            return;
          }
          flushSync(update);
          if (recoverNow && hadSourceFocus && focusLost()) {
            controlsButton.current?.focus({ preventScroll: true });
          }
        }
        owned = openSession(
          host.current,
          initial,
          hud,
          (state) => {
            const changed = latestBackend.current !== state;
            const version = changed ? ++latestBackendVersion.current : latestBackendVersion.current;
            latestBackend.current = state;
            const commit = () => {
              if (changed) {
                setBackendEntry({ value: state, version });
              }
            };
            if (state === 'failed' || state === 'disposed' || state === 'lost') {
              focusControlsIfSourceLost(commit, changed);
            } else {
              commit();
            }
          },
          (next) => {
            const changed = latestSource.current !== next;
            const version = changed ? ++latestSourceVersion.current : latestSourceVersion.current;
            latestSource.current = next;
            const commit = () => {
              if (changed) {
                setSourceEntry({ value: next, version });
              }
            };
            // Remove the previous actions before the source can observe the
            // first root read, or an outgoing map can observe cancellation.
            if (
              next?.kind === 'restore-failed' ||
              !next ||
              (next.kind === 'precomputed' &&
                (next.state === 'loading' || next.state === 'revoked' || next.state === 'error'))
            ) {
              focusControlsIfSourceLost(
                commit,
                changed,
                next?.kind === 'restore-failed' || !applying.current,
              );
            } else {
              if (
                changed &&
                next.kind !== 'placed' &&
                next.kind !== 'diagram' &&
                hasSourceFocus()
              ) {
                restorePlacementFocus.current = true;
              }
              commit();
              // A blur handler can publish a different source synchronously.
              if (next.kind === 'unavailable') {
                blurEditor(panel.current);
              }
            }
          },
          (rightEdge) => revealPlan(rightEdge),
          {
            incomingScene: (current) =>
              pending.current.length
                ? (pending.current.find(({ patch }) => patch.scene)?.patch.scene ?? current)
                : undefined,
            flush() {
              if (!owned || measurement.current) {
                return;
              }
              // The edit has already positioned this revision.
              const request = pending.current.find(({ patch }) => patch.scene);
              if (
                request?.action === 'navigate' &&
                isPlan(latest.current.scene) &&
                request.patch.scene === latest.current.scene
              ) {
                request.action = 'change';
              }
              applyPending(owned);
            },
          },
          questions,
        );
        // The first root read can navigate before openSession returns.
        // Bind the history listener before applying that navigation, since
        // cancelling the old read can itself change the location.
        flushSync(() => setSession(owned));
        applyPending(owned);
      } catch (failure) {
        hud.state('failed');
        if (latestBackend.current !== 'failed') {
          latestBackend.current = 'failed';
          setBackendEntry({ value: 'failed', version: ++latestBackendVersion.current });
        }
        setError(errorMessage(failure));
      }
    });
    return () => {
      active = false;
      measurement.current?.abort();
      measurement.current = null;
      latestSource.current = null;
      owned?.dispose();
    };
  }, [applyPending, hud, questions]);

  useEffect(
    () => () => {
      if (report?.url) {
        URL.revokeObjectURL(report.url);
      }
    },
    [report],
  );

  useEffect(() => {
    function restoreLocation() {
      measurement.current?.abort();
      change(parseSettings(location.search), 'navigate');
    }
    function shortcut(event: KeyboardEvent) {
      const field = event.target;
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        measurement.current ||
        (field instanceof HTMLElement &&
          (field.isContentEditable || field.matches('input, select, textarea')))
      ) {
        return;
      }
      if (event.key === 'Escape' && event.repeat) {
        if (session?.hasPlacement) {
          event.preventDefault();
        }
        return;
      }
      if (event.key === 'Escape' && session?.hasPlacement) {
        try {
          if (session.cancelPlacement()) {
            event.preventDefault();
            return;
          }
        } catch (error) {
          event.preventDefault();
          throw error;
        }
      }
      const drawer = visibleDrawer(latest.current, controlsOnly);
      if (event.key.toLowerCase() !== 'd' && !(event.key === 'Escape' && drawer !== 'closed')) {
        return;
      }
      event.preventDefault();
      change({ drawer: drawer === 'closed' ? (controlsOnly ? 'controls' : 'assets') : 'closed' });
      // Narrow layouts hide these actions when the drawer opens.
      if (
        drawer !== 'closed' ||
        (field instanceof Element && field.closest('.plan-overview, .placement-panel'))
      ) {
        returnFocus();
      }
    }
    // D can open the drawer while the graph keeps DOM focus. Escape ends
    // a move first, then closes the drawer before clearing graph focus.
    function graphEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        shortcut(event);
      }
    }
    const graph = host.current;
    graph?.addEventListener('keydown', graphEscape, true);
    window.addEventListener('popstate', restoreLocation);
    window.addEventListener('keydown', shortcut);
    return () => {
      graph?.removeEventListener('keydown', graphEscape, true);
      window.removeEventListener('popstate', restoreLocation);
      window.removeEventListener('keydown', shortcut);
    };
  }, [change, controlsOnly, returnFocus, session]);

  function closeNarrowPanel(sync = false) {
    if (
      latest.current.drawer !== 'closed' &&
      panel.current &&
      panel.current.getBoundingClientRect().left <= window.innerWidth / 2
    ) {
      if (sync) {
        flushSync(() => change({ drawer: 'closed' }));
      } else {
        change({ drawer: 'closed' });
      }
    }
  }

  function focusEntity(id: string) {
    if (!session?.focusSpecimen(id) || latest.current !== settings) {
      return;
    }
    if (coversMapCenter(panel.current, session.surface)) {
      change({ drawer: 'closed' });
      session.surface.focus({ preventScroll: true });
    }
  }

  async function benchmark() {
    if (!session || measurement.current || !session.ownsActiveScene()) {
      return;
    }
    const initial = latest.current;
    const controller = new AbortController();
    let started = false;
    let nextReport: typeof report = null;
    measurement.current = controller;
    blurEditor(panel.current);
    flushSync(() => {
      setRunning(true);
      setReport(null);
    });
    cancel.current?.focus({ preventScroll: true });
    try {
      const module = await waitForBenchmark(loadBenchmark, controller.signal);
      // Resolving the fragment can also cancel the run. Only a run that
      // actually started may restore this map.
      if (!module || !session.ownsActiveScene() || controller.signal.aborted) {
        return;
      }
      started = true;
      hud.setQuiet(true);
      const result = await module.runBenchmark({ ...session, signal: controller.signal });
      if (measurement.current !== controller) {
        return;
      }
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(result, null, 2) + '\n'], { type: 'application/json' }),
      );
      nextReport = {
        url,
        summary:
          result.status === 'invalid'
            ? 'Invalid run · ' + result.reasons.join(', ')
            : 'Diagnostic run complete',
      };
    } catch (failure) {
      if (measurement.current === controller && !controller.signal.aborted) {
        const message = started ? 'Benchmark failed' : 'Could not load benchmark';
        nextReport = { summary: message + ' · ' + errorMessage(failure) };
      }
    } finally {
      if (measurement.current === controller) {
        const owned = started || session.ownsActiveScene();
        const restore =
          started || (owned && (initial.scene === 'routed-plan' || initial.scene === 'drakon'));
        measurement.current = null;
        if (restore) {
          // Fit the restored sheet beside the real drawer. Its commands belong
          // to the new installation, so withdraw the old ones before it opens.
          flushSync(() => {
            // A terminal failure may already have published read-only recovery text.
            const keep =
              latestSource.current?.kind === 'unavailable' && 'text' in latestSource.current;
            if (!keep && latestSource.current !== null) {
              latestSource.current = null;
              const version = ++latestSourceVersion.current;
              setSourceEntry({ value: null, version });
            }
            setRunning(false);
          });
          const visit = pending.current[0];
          if (visit) {
            visit.action = 'restore';
          } else {
            pending.current.push({ patch: latest.current, action: 'restore' });
          }
          applyPending(session);
        } else {
          // Apply any queued navigation before remounting the question layer,
          // avoiding flushSync inside layout effects.
          applyPending(session);
          flushSync(() => setRunning(false));
        }
        if (started) {
          hud.setQuiet(false);
        }
        flushSync(() => setReport(nextReport));
        const run =
          session.engine.getStats().state === 'ready' && !runButton.current?.disabled
            ? runButton.current
            : null;
        // The restored drawer starts at the top. Let focus reveal the button.
        (run ?? controlsButton.current)?.focus();
      }
    }
  }
  // Drawer callbacks can share a closure with the cleanup for a longer-lived report.
  // Capture the source kind without retaining the document and its draft.
  const sourceKind = source?.kind;
  const hasSavedText = source?.kind === 'unavailable' && 'text' in source;
  const available = isPlan(settings.scene)
    ? sourceKind === 'diagram'
    : isPrecomputed(settings.scene)
      ? mapState === 'ready'
      : sourceKind === 'placed' || sourceKind === 'graph';
  const mapLoading =
    !failed && isPrecomputed(settings.scene) && (source === null || mapState === 'loading');

  function specimenMessage() {
    if (isPlan(settings.scene)) {
      return available ? null : 'Diagram unavailable.';
    }
    if (sourceKind === 'unavailable') {
      return 'Scene unavailable. Choose another preset in Controls.';
    }
    if (isPrecomputed(settings.scene)) {
      if (available) {
        return null;
      }
      if (mapState === 'revoked') {
        return 'Access revoked. Restore access in Controls to inspect specimens.';
      }
      return mapLoading
        ? 'Specimens will appear when the precomputed overview is ready.'
        : 'Precomputed overview is unavailable.';
    }
    if (session?.specimenSource && (sourceKind === 'placed' || graph?.stage === 'ready')) {
      return null;
    }
    return (sourceKind === 'graph' && !graph) ||
      graph?.stage === 'overview' ||
      graph?.stage === 'loading'
      ? 'Specimens will appear when the graph is ready.'
      : 'Reopen the graph in Controls to inspect specimens.';
  }

  const flowchart = !running && settings.scene === 'mermaid-flowchart';
  const planNotice = flowchart && flowchartNotice(source, backend);
  const drawer = running ? 'closed' : visibleDrawer(settings, controlsOnly);
  const waiting = drawer === 'assets' && specimenMessage();

  // Opening the drawer or resizing can displace an already open metrics table.
  useLayoutEffect(() => {
    if (!flowchart || drawer === 'closed' || !metricsOpen) {
      return;
    }
    function fitTools() {
      if (window.innerWidth < sideBySideWidth) {
        setMetricsOpen(false);
      }
    }
    fitTools();
    window.addEventListener('resize', fitTools);
    return () => window.removeEventListener('resize', fitTools);
  }, [drawer, flowchart, metricsOpen]);

  // Keep the failure beside the saved text or in the footer, clear of the metrics.
  const savedSource = flowchart && hasSavedText;
  const showRecovery = savedSource && failed && drawer !== 'controls';
  const message = error ?? (failed ? 'Rendering failed. Reload the page to try again.' : null);
  const placement = source?.kind === 'placed' ? source.placement : null;
  const placementActions = !running && !controlsOnly && session && placement && (
    <PlacementActions
      actions={placement}
      editing={settings.edit}
      disabled={backend !== 'ready'}
      onEdit={(edit) => change({ edit })}
      update={harborUpdate}
      onSelectUpdate={setHarborUpdate}
      onUpdate={
        drawer === 'controls' ? (version) => session.updatePlacement(placement, version) : undefined
      }
      onBegin={() => {
        if (session.hasPlacement) {
          closeNarrowPanel(true);
        }
      }}
      onReset={() => change({}, 'reopen')}
      onFinish={returnFocus}
    />
  );
  const inPanel = drawer === 'controls' && !failed;
  const failureNotice = message && !(savedSource && failed) && (
    <div className="workbench-error" role="alert">
      <strong>{failed ? 'Workbench unavailable' : 'Could not apply settings'}</strong>
      <span>{message}</span>
      {restoreFailed && !failed && (
        <button type="button" className="primary" onClick={() => change({}, 'reopen')}>
          Restore scene
        </button>
      )}
    </div>
  );
  return (
    <main
      aria-label="StrateGL Workbench"
      onFocusCapture={session?.checkAfterFocus}
      onTouchStart={guardTouchTarget}
      className={flowchart ? 'flowchart' : undefined}
    >
      <div className="graph-host" ref={host} inert={running || controlsOnly} />
      {!running && !controlsOnly && settings.scene === 'overlay-regions' && session && (
        <MapQuestion
          store={questions}
          session={session}
          visit={source?.kind === 'precomputed' ? source.question : undefined}
          tools={questionTools}
          footer={questionFooter}
          drawer={drawer}
          metricsOpen={metricsOpen}
          mapError={Boolean(!inPanel && failureNotice)}
          revealMap={revealMap}
          onLayout={runInLayout}
        />
      )}
      <header className={placementActions && settings.edit ? 'brand editing' : 'brand'}>
        <h1>
          <span className="brand-symbol" aria-hidden="true">
            ◇
          </span>
          StrateGL<span className="brand-product">Workbench</span>
        </h1>
        {!running &&
          backend === 'ready' &&
          session &&
          source?.kind === 'diagram' &&
          'trace' in source && (
            <FollowAddress
              key={source.plan.diagram.geometryRevision}
              session={session}
              source={source}
            />
          )}
      </header>
      {drawer !== 'controls' && placementActions && (
        <div className="placement-panel">{placementActions}</div>
      )}
      {(showRecovery || planNotice) && (
        <span className="plan-notice" role={showRecovery ? 'alert' : 'status'}>
          {showRecovery ? 'Rendering failed. Open Controls to copy the source.' : planNotice}
        </span>
      )}
      {!running &&
        backend === 'ready' &&
        session &&
        source?.kind === 'diagram' &&
        source.overview && (
          <PlanOverview
            key={source.plan.diagram.containerId}
            session={session}
            plan={source.plan}
          />
        )}
      {running ? (
        <div className="run-state">
          <span role="status">Benchmark running</span>
          <button ref={cancel} onClick={() => measurement.current?.abort()}>
            Cancel benchmark
          </button>
        </div>
      ) : (
        <aside
          className={'panel ' + ((fitDrawer ?? drawer) === 'closed' ? 'closed' : 'open')}
          ref={panel}
          aria-label="Workbench panel"
        >
          <nav aria-label="Workbench tools">
            {(['assets', 'controls'] as const).map((tab) => (
              <button
                key={tab}
                ref={tab === 'controls' ? controlsButton : undefined}
                disabled={controlsOnly && tab === 'assets'}
                aria-expanded={drawer === tab}
                onClick={() => change({ drawer: drawer === tab ? 'closed' : tab })}
              >
                {tab === 'assets' ? 'Assets' : 'Controls'}
              </button>
            ))}
            {drawer !== 'closed' && (
              <button
                className="close"
                aria-label="Close panel"
                onClick={() => {
                  change({ drawer: 'closed' });
                  returnFocus();
                }}
              >
                ×
              </button>
            )}
          </nav>
          {inPanel && failureNotice}
          {drawer === 'assets' && placement && (
            <PlacementFeedback
              actions={placement}
              editing={settings.edit}
              onFinish={backend === 'ready' ? returnFocus : undefined}
            />
          )}
          {drawer === 'assets' &&
            session &&
            (waiting ? (
              <div className="controls-scroll">
                <p className="assets-wait">{waiting}</p>
              </div>
            ) : (
              <Assets
                session={session}
                settings={settings}
                onChange={change}
                onFocusEntity={focusEntity}
                onLayout={runInLayout}
              />
            ))}
          {drawer === 'controls' && notice && (
            <p key={notice} className="source-error" role="alert">
              {notice}
            </p>
          )}
          {drawer === 'controls' && (
            <div className="controls-scroll">
              <Controls
                settings={settings}
                session={session}
                monitor={hud}
                runButton={runButton}
                backend={backend}
                available={available}
                mapLoading={mapLoading}
                placementActions={placementActions}
                questionTools={setQuestionTools}
                mapActions={
                  settings.scene === 'precomputed' &&
                  session &&
                  mapState !== null &&
                  mapState !== 'loading' && (
                    <MapActions
                      key={session.sceneFrameId}
                      actions={mapActions}
                      monitor={hud}
                      sceneFrameId={session.sceneFrameId}
                      disabled={backend === 'failed' || backend === 'disposed'}
                      partial={partial}
                      onReopen={() => change({}, 'reopen')}
                      onFocused={() => {
                        closeNarrowPanel();
                        returnFocus();
                      }}
                    />
                  )
                }
                source={source}
                onRevoke={() =>
                  settings.scene === 'overlay-regions'
                    ? session?.revokeOverlayAccess()
                    : session?.revoke()
                }
                onReopen={() => change({}, 'reopen')}
                onChange={change}
                onRun={() => {
                  benchmark().catch((failure: unknown) => setError(errorMessage(failure)));
                }}
                status={report?.summary ?? null}
                download={report?.url ?? null}
              />
            </div>
          )}
          {drawer !== 'closed' && source?.kind === 'precomputed' && source.question && (
            <div ref={setQuestionFooter} />
          )}
        </aside>
      )}
      <PerfHud
        monitor={hud}
        source={running ? null : source}
        expanded={metricsOpen}
        onExpandedChange={(open) => {
          if (open && flowchart && drawer !== 'closed' && window.innerWidth < sideBySideWidth) {
            change({ drawer: 'closed' });
          }
          setMetricsOpen(open);
        }}
      />
      {!inPanel && failureNotice}
    </main>
  );
}
