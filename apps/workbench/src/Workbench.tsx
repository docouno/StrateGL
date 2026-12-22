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
import { MapActions } from './MapActions.js';
import { useMapActions } from './use-map-actions.js';
import { PerfHud } from './PerfHud.js';
import { PerfMonitor } from './perf-monitor.js';
import { errorMessage, openSession, type SourceState, type WorkbenchSession } from './session.js';
import { FollowAddress } from './ReviewControls.js';
import { isPlan, parseSettings, serializeSettings, type Settings } from './settings.js';

function visibleDrawer({ drawer }: Settings, failed: boolean) {
  return failed && drawer === 'assets' ? 'closed' : drawer;
}

function writeLocation(settings: Settings) {
  history.replaceState(
    history.state,
    '',
    location.pathname + serializeSettings(settings) + location.hash,
  );
}

// A keyboard command can move or replace a sheet button under a finger.
// The original node receives touchend even after removal. Cancel there
// before the browser sends a mouse press and click to the new button.
function finishSheetTouch(event: TouchEvent) {
  const target = event.currentTarget;
  if (!(target instanceof HTMLElement) || target !== event.target) {
    return;
  }
  target.removeEventListener('touchend', finishSheetTouch);
  target.removeEventListener('touchcancel', finishSheetTouch);
  if (event.type === 'touchend' && event.cancelable) {
    const end = event.changedTouches[0]!;
    const hit = document.elementFromPoint(end.clientX, end.clientY);
    if (!target.isConnected || target.closest('button') !== hit?.closest('button')) {
      event.preventDefault();
    }
  }
}

function guardSheetTouch({ target }: ReactTouchEvent) {
  if (target instanceof HTMLElement) {
    target.addEventListener('touchend', finishSheetTouch);
    target.addEventListener('touchcancel', finishSheetTouch);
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
  const failed = backend === 'failed';
  const [source, setSource] = useState<SourceState>(null);
  const graph = source?.kind === 'graph' ? source.state : null;
  const mapState = source?.kind === 'precomputed' ? source.state : null;
  const [settings, setSettings] = useState(() => parseSettings(location.search));
  const latest = useRef(settings);
  const mapMode = useRef(settings.mode);
  const [session, setSession] = useState<WorkbenchSession | null>(null);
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

  const notice = source && 'error' in source ? source.error : null;
  useLayoutEffect(() => {
    // A longer alert shrinks the scroll area after the command already took focus.
    if (notice) {
      panel.current?.querySelector('.controls-scroll :focus')?.scrollIntoView({ block: 'nearest' });
    }
  }, [notice]);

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
      latest.current = next;
      setSettings(next);
      writeLocation(next);
      session?.apply(next);
    },
    [session],
  );

  const returnFocus = useCallback(() => {
    const target = failed ? controlsButton.current : session?.surface;
    target?.focus({ preventScroll: true });
  }, [failed, session]);

  const revealPlan = useEffectEvent((widthCss: number) => {
    setMetricsOpen(false);
    // Close only if the drawer would obscure the centered sheet or step.
    if (
      settings.drawer !== 'closed' &&
      panel.current &&
      panel.current.getBoundingClientRect().left <= (window.innerWidth + widthCss) / 2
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
            if (state === 'failed') {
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
            }
          },
          (width) => revealPlan(width),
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
      if (isPlan(next.scene)) {
        writeLocation(next);
      } else {
        mapMode.current = next.mode;
      }
      latest.current = next;
      setSettings(next);
      if (!measurement.current) {
        session?.apply(next, 'navigate');
      }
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
  }, [change, failed, returnFocus, session]);

  function focusEntity(id: string) {
    if (!session?.focusSpecimen(id) || latest.current !== settings) {
      return;
    }
    const rect = session.surface.getBoundingClientRect();
    const cardPanel = panel.current?.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    if (
      cardPanel &&
      x >= cardPanel.left &&
      x < cardPanel.right &&
      y >= cardPanel.top &&
      y < cardPanel.bottom
    ) {
      change({ drawer: 'closed' });
      session.surface.focus({ preventScroll: true });
    }
  }

  async function benchmark() {
    if (!session || measurement.current) {
      return;
    }
    const controller = new AbortController();
    const initial = latest.current;
    let started = false;
    let nextReport: typeof report = null;
    measurement.current = controller;
    flushSync(() => {
      setRunning(true);
      setReport(null);
    });
    cancel.current?.focus({ preventScroll: true });
    try {
      const module = await waitForBenchmark(loadBenchmark, controller.signal);
      if (!module || controller.signal.aborted) {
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
        const restore = started || isPlan(initial.scene);
        // Fit the restored sheet beside the real drawer. Its commands belong
        // to the new installation, so withdraw the old ones before it opens.
        flushSync(() => {
          if (restore) {
            setSource(null);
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
  const available = isPlan(settings.scene)
    ? source?.kind === 'diagram'
    : settings.scene === 'precomputed'
      ? mapState === 'ready'
      : source?.kind === 'placed' || source?.kind === 'graph';
  const mapLoading =
    !failed && settings.scene === 'precomputed' && (mapState === null || mapState === 'loading');
  const drawer = running ? 'closed' : visibleDrawer(settings, failed);
  const message = error ?? (failed ? 'Rendering failed. Reload the page to try again.' : null);
  return (
    <main
      aria-label="StrateGL Workbench"
      onTouchStart={isPlan(settings.scene) ? guardSheetTouch : undefined}
    >
      <div className="graph-host" ref={host} inert={running || failed} />
      <header className="brand">
        <h1>
          <span className="brand-symbol" aria-hidden="true">
            ◇
          </span>
          StrateGL<span className="brand-product">Workbench</span>
        </h1>
        {!running && !failed && session && source?.kind === 'diagram' && 'trace' in source && (
          <FollowAddress
            key={source.plan.diagram.geometryRevision}
            session={session}
            plan={source.plan}
          />
        )}
      </header>
      {!running && !failed && source?.kind === 'diagram' && source.overview && (
        <button
          key={source.plan.diagram.containerId}
          className="plan-overview"
          onClick={() => session?.readPlan(source.plan)}
        >
          Overview · Zoom in to read
        </button>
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
            (settings.scene === 'precomputed' || isPlan(settings.scene) ? (
              available ? (
                <Assets
                  engine={session.engine}
                  scene={null}
                  surface={session.surface}
                  settings={settings}
                  onChange={change}
                  onFocusEntity={focusEntity}
                />
              ) : (
                <div className="controls-scroll">
                  <p className="assets-wait">
                    {isPlan(settings.scene)
                      ? 'Diagram unavailable.'
                      : mapLoading
                        ? 'Specimens will appear when the precomputed overview is ready.'
                        : 'Precomputed overview is unavailable.'}
                  </p>
                </div>
              )
            ) : session.specimenSource &&
              (source?.kind === 'placed' || graph?.stage === 'ready') ? (
              <Assets
                engine={session.engine}
                scene={session.specimenSource}
                surface={session.surface}
                settings={settings}
                onChange={change}
                onFocusEntity={focusEntity}
              />
            ) : (
              <div className="controls-scroll">
                <p className="assets-wait">
                  {source?.kind === 'unavailable'
                    ? 'Scene unavailable. Choose another preset in Controls.'
                    : (source?.kind === 'graph' && !graph) ||
                        graph?.stage === 'overview' ||
                        graph?.stage === 'loading'
                      ? 'Specimens will appear when the graph is ready.'
                      : 'Reopen the graph in Controls to inspect specimens.'}
                </p>
              </div>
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
                onRun={() => {
                  benchmark().catch((failure: unknown) => setError(errorMessage(failure)));
                }}
                status={report?.summary ?? null}
                download={report?.url ?? null}
              />
            </div>
          )}
        </aside>
      )}
      <PerfHud
        monitor={hud}
        graph={running ? null : graph}
        expanded={metricsOpen}
        onExpandedChange={setMetricsOpen}
      />
      {message && (
        <div className="workbench-error" role="alert">
          <strong>Workbench unavailable</strong>
          <span>{message}</span>
        </div>
      )}
    </main>
  );
}
