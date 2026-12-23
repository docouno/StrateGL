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
import type { RenderBackendState } from 'strategl';
import { Assets } from './Assets.js';
import { Controls } from './Controls.js';
import { errorMessage } from './error-message.js';
import { MapActions } from './MapActions.js';
import { useMapActions } from './use-map-actions.js';
import { PerfHud } from './PerfHud.js';
import { PerfMonitor } from './perf-monitor.js';
import { MapQuestion } from './question/MapQuestion.js';
import { questionStore } from './question/state.js';
import {
  openSession,
  type QuestionVisit,
  type SourceState,
  type WorkbenchSession,
} from './session.js';
import { FollowAddress } from './ReviewControls.js';
import { planStatus, type Plan } from './plan-view.js';
import { isPlan, parseSettings, serializeSettings, type Settings } from './settings.js';

// Leave room for both the 350 px drawer and the metrics table.
const sideBySideWidth = 600;

function visibleDrawer({ drawer }: Settings, failed: boolean) {
  return failed && drawer === 'assets' ? 'closed' : drawer;
}

function coversMapCenter(panel: HTMLElement | null, surface: HTMLElement) {
  if (!panel) {
    return false;
  }
  const rect = surface.getBoundingClientRect();
  const bounds = panel.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  return x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom;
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
  const [backend, setBackend] = useState<RenderBackendState>('pending');
  const failed = backend === 'failed' || backend === 'disposed';
  const [source, setSource] = useState<SourceState>(null);
  const graph = source?.kind === 'graph' ? source.state : null;
  const mapState = source?.kind === 'precomputed' ? source.state : null;
  const [settings, setSettings] = useState(() => parseSettings(location.search));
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

  const updateSettings = useCallback(
    (next: Settings, action: 'change' | 'navigate') => {
      const previous = latest.current;
      // A blur listener can navigate or change the incoming visit's theme.
      latest.current = next;
      if (action === 'change' || isPlan(next.scene)) {
        writeLocation(next);
      }
      if (next.drawer !== previous.drawer || next.scene !== previous.scene) {
        blurEditor(panel.current);
        if (latest.current !== next) {
          return;
        }
      }
      // Both the automatic fit and a step command can measure the drawer
      // synchronously while applying the incoming settings.
      if (next.drawer !== previous.drawer) {
        flushSync(() => setSettings(next));
      } else {
        setSettings(next);
      }
      if (latest.current === next && !measurement.current) {
        session?.apply(next, action);
      }
    },
    [session],
  );

  const change = useCallback(
    (patch: Partial<Settings>) => {
      if (measurement.current) {
        return;
      }
      const previous = latest.current;
      const next = { ...previous, ...patch };
      if (isPlan(next.scene)) {
        next.mode = 'plan';
      } else {
        if (isPlan(previous.scene) && !patch.mode) {
          next.mode = mapMode.current;
        }
        mapMode.current = next.mode;
      }
      updateSettings(next, 'change');
    },
    [updateSettings],
  );

  const returnFocus = useCallback(() => {
    const target = failed ? controlsButton.current : session?.surface;
    target?.focus({ preventScroll: true });
  }, [failed, session]);

  const revealMap = useCallback(() => {
    setMetricsOpen(false);
    if (
      latest.current.drawer !== 'closed' &&
      session &&
      coversMapCenter(panel.current, session.surface)
    ) {
      change({ drawer: 'closed' });
    }
  }, [change, session]);

  const revealPlan = useEffectEvent((rightEdge: number) => {
    setMetricsOpen(false);
    // Close only if the drawer would obscure the sheet or step.
    if (
      settings.drawer !== 'closed' &&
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
        owned = openSession(
          host.current,
          initial,
          hud,
          (state) => {
            if (state === 'failed' || state === 'disposed') {
              flushSync(() => setBackend(state));
            } else {
              setBackend(state);
            }
          },
          (next) => {
            // Remove the previous actions before the source can observe the
            // first root read, or an outgoing map can observe cancellation.
            if (!next || (next.kind === 'precomputed' && next.state === 'loading')) {
              flushSync(() => setSource(next));
            } else {
              setSource(next);
              // A blur handler can publish a different source synchronously.
              if (next.kind === 'unavailable') {
                blurEditor(panel.current);
              }
            }
          },
          (rightEdge) => revealPlan(rightEdge),
        );
        // The first root read can navigate before openSession returns.
        // Bind the history listener before applying that navigation, since
        // cancelling the old read can itself change the location.
        flushSync(() => setSession(owned));
        if (initial !== latest.current) {
          owned.apply(latest.current, 'navigate');
        }
      } catch (failure) {
        hud.state('failed');
        setBackend('failed');
        setError(errorMessage(failure));
      }
    });
    return () => {
      active = false;
      measurement.current?.abort();
      measurement.current = null;
      owned?.dispose();
    };
  }, [hud]);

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
      const next = parseSettings(location.search);
      if (!isPlan(next.scene)) {
        mapMode.current = next.mode;
      }
      updateSettings(next, 'navigate');
    }
    function shortcut(event: KeyboardEvent) {
      const field = event.target;
      if (
        event.defaultPrevented ||
        (event.key === 'Escape' && event.repeat) ||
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
      const drawer = visibleDrawer(latest.current, failed);
      if (event.key.toLowerCase() !== 'd' && !(event.key === 'Escape' && drawer !== 'closed')) {
        return;
      }
      event.preventDefault();
      change({ drawer: drawer === 'closed' ? (failed ? 'controls' : 'assets') : 'closed' });
      // A narrow drawer hides the overview shortcut. Keep keyboard focus on the surface.
      if (drawer !== 'closed' || (field instanceof Element && field.matches('.plan-overview'))) {
        returnFocus();
      }
    }
    // D can open the drawer while the graph keeps DOM focus. Give the
    // drawer first use of Escape before the surface clears graph focus.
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
  }, [change, failed, returnFocus, updateSettings]);

  function focusEntity(id: string) {
    if (!session?.focusSpecimen(id) || latest.current !== settings) {
      return;
    }
    if (coversMapCenter(panel.current, session.surface)) {
      change({ drawer: 'closed' });
      session.surface.focus({ preventScroll: true });
    }
  }

  // Only the active run needs the visit. Capturing the source in this
  // render would keep the map alive through the report URL cleanup.
  async function benchmark(visit: QuestionVisit | undefined) {
    if (!session || measurement.current || (visit && !visit.ownsScene())) {
      return;
    }
    const controller = new AbortController();
    const initial = latest.current;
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
      if (!module || controller.signal.aborted || (visit && !visit.ownsScene())) {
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
        const restore = started || initial.scene === 'routed-plan' || initial.scene === 'drakon';
        // Fit the restored sheet beside the real drawer. Its commands belong
        // to the new installation, so withdraw the old ones before it opens.
        flushSync(() => {
          if (restore) {
            // A terminal failure may already have published read-only recovery text.
            setSource((current) => (current?.kind === 'unavailable' ? current : null));
          }
          setRunning(false);
        });
        measurement.current = null;
        try {
          if (restore) {
            session.apply(latest.current, 'restore');
          } else if (latest.current !== initial) {
            session.apply(latest.current, 'navigate');
          }
        } catch (failure) {
          setError(errorMessage(failure));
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
  const available = isPlan(settings.scene)
    ? sourceKind === 'diagram'
    : settings.scene === 'precomputed'
      ? mapState === 'ready'
      : sourceKind === 'placed' || sourceKind === 'graph';
  const mapLoading =
    !failed && settings.scene === 'precomputed' && (mapState === null || mapState === 'loading');

  function specimenMessage() {
    if (isPlan(settings.scene)) {
      return available ? null : 'Diagram unavailable.';
    }
    if (settings.scene === 'precomputed') {
      if (available) {
        return null;
      }
      return mapLoading
        ? 'Specimens will appear when the precomputed overview is ready.'
        : 'Precomputed overview is unavailable.';
    }
    if (sourceKind === 'unavailable') {
      return 'Scene unavailable. Choose another preset in Controls.';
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
  const footer = flowchart && flowchartNotice(source, backend);
  const drawer = running ? 'closed' : visibleDrawer(settings, failed);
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
  const savedSource = flowchart && sourceKind === 'unavailable';
  const showRecovery = savedSource && failed && drawer !== 'controls';
  const message = error ?? (failed ? 'Rendering failed. Reload the page to try again.' : null);
  return (
    <main
      aria-label="StrateGL Workbench"
      onFocusCapture={session?.checkAfterFocus}
      onTouchStart={guardTouchTarget}
      className={flowchart ? 'flowchart' : undefined}
    >
      <div className="graph-host" ref={host} inert={running || failed} />
      {!running &&
        !failed &&
        settings.scene === 'shared-corridors' &&
        session &&
        source?.kind === 'placed' &&
        source.question && (
          <MapQuestion
            key={source.question.id}
            store={questions}
            session={session}
            visit={source.question}
            tools={questionTools}
            footer={questionFooter}
            revealMap={revealMap}
          />
        )}
      <header className="brand">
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
      {footer && (
        <span className="plan-notice" role={showRecovery ? 'alert' : 'status'}>
          {showRecovery ? 'Rendering failed. Open Controls to copy the source.' : footer}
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
          className={'panel ' + (drawer === 'closed' ? 'closed' : 'open')}
          ref={panel}
          aria-label="Workbench panel"
        >
          <nav aria-label="Workbench tools">
            {(['assets', 'controls'] as const).map((tab) => (
              <button
                key={tab}
                ref={tab === 'controls' ? controlsButton : undefined}
                disabled={failed && tab === 'assets'}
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
                      onReopen={() => session.apply(latest.current, 'reopen')}
                      onFocused={() => {
                        if (
                          panel.current &&
                          panel.current.getBoundingClientRect().left <= window.innerWidth / 2
                        ) {
                          change({ drawer: 'closed' });
                        }
                        returnFocus();
                      }}
                    />
                  )
                }
                source={source}
                onRevoke={() => session?.revoke()}
                onReopen={() => session?.apply(latest.current, 'reopen')}
                onChange={change}
                onRun={(visit) => {
                  benchmark(visit).catch((failure: unknown) => setError(errorMessage(failure)));
                }}
                status={report?.summary ?? null}
                download={report?.url ?? null}
              />
            </div>
          )}
          {drawer !== 'closed' && source?.kind === 'placed' && source.question && (
            <div ref={setQuestionFooter} />
          )}
        </aside>
      )}
      <PerfHud
        monitor={hud}
        graph={running ? null : graph}
        expanded={metricsOpen}
        onExpandedChange={(open) => {
          if (open && flowchart && drawer !== 'closed' && window.innerWidth < sideBySideWidth) {
            change({ drawer: 'closed' });
          }
          setMetricsOpen(open);
        }}
      />
      {message && !savedSource && (
        <div className="workbench-error" role="alert">
          <strong>Workbench unavailable</strong>
          <span>{message}</span>
        </div>
      )}
    </main>
  );
}
