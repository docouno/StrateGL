import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import type { RenderBackendState } from 'strategl';
import { Assets } from './Assets.js';
import { Controls } from './Controls.js';
import { MapActions } from './MapActions.js';
import { useMapActions } from './use-map-actions.js';
import { PerfHud } from './PerfHud.js';
import { PerfMonitor } from './perf-monitor.js';
import {
  openSession,
  type SettingsAction,
  type SourceState,
  type WorkbenchSession,
} from './session.js';
import { defaultSettings, parseSettings, serializeSettings, type Settings } from './settings.js';

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function visibleDrawer({ drawer }: Settings, controlsOnly: boolean) {
  return controlsOnly && drawer === 'assets' ? 'closed' : drawer;
}

function writeLocation(settings: Settings) {
  history.replaceState(
    history.state,
    '',
    location.pathname + serializeSettings(settings) + location.hash,
  );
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
  const unavailable = source?.kind === 'unavailable';
  const controlsOnly = failed || unavailable;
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
  const pending = useRef<{ settings: Settings; action: SettingsAction } | null>(null);
  const applying = useRef(false);

  // Root reads and cancellations can synchronously navigate again. Compare
  // each request against the last installed scene, including on failure.
  const applyPending = useCallback((target: WorkbenchSession) => {
    if (applying.current || !pending.current) {
      return;
    }
    applying.current = true;
    try {
      while (pending.current) {
        const { settings: next, action } = pending.current;
        pending.current = null;
        try {
          target.apply(next, action);
          latest.current = next;
          if (next.scene !== 'routed-plan') {
            mapMode.current = next.mode;
          }
          if (!pending.current && (action === 'change' || next.scene === 'routed-plan')) {
            writeLocation(next);
          }
          setError(null);
        } catch (failure) {
          let message = errorMessage(failure);
          if (action === 'restore' && next !== latest.current) {
            // The benchmark replaced the live scene. Try the accepted
            // settings if the deferred navigation was rejected.
            try {
              target.apply(latest.current, 'restore');
            } catch (restoreFailure) {
              message = errorMessage(restoreFailure);
            }
          }
          if (!pending.current && (action === 'navigate' || action === 'restore')) {
            writeLocation(latest.current);
          }
          setError(message);
        }
      }
    } finally {
      applying.current = false;
      setSettings(latest.current);
    }
  }, []);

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
        if (initial.scene === 'routed-plan') {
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
        );
        // The first root read can navigate before openSession returns.
        // Bind the history listener before applying that navigation, since
        // cancelling the old read can itself change the location.
        flushSync(() => setSession(owned));
        applyPending(owned);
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
  }, [applyPending, hud]);

  useEffect(
    () => () => {
      if (report?.url) {
        URL.revokeObjectURL(report.url);
      }
    },
    [report],
  );

  const change = useCallback(
    (patch: Partial<Settings>, action: SettingsAction = 'change') => {
      if (measurement.current && action !== 'navigate') {
        return;
      }
      const previous = latest.current;
      const next = { ...previous, ...patch };
      if (next.scene === 'routed-plan') {
        next.mode = 'plan';
      } else if (previous.scene === 'routed-plan' && !patch.mode) {
        next.mode = mapMode.current;
      }
      if (next.scene !== 'placement-modes') {
        next.placement = defaultSettings.placement;
      }
      // Keep the panel usable while a failed restore is awaiting a retry.
      if (failed || (unavailable && action === 'change' && patch.drawer !== undefined)) {
        latest.current = next;
        setSettings(next);
        if (action === 'change' || next.scene === 'routed-plan') {
          writeLocation(next);
        }
        return;
      }
      pending.current = { settings: next, action };
      if (session && !measurement.current) {
        applyPending(session);
      }
    },
    [applyPending, failed, session, unavailable],
  );

  const returnFocus = useCallback(() => {
    const target = controlsOnly ? controlsButton.current : session?.surface;
    target?.focus({ preventScroll: true });
  }, [controlsOnly, session]);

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
      const drawer = visibleDrawer(latest.current, controlsOnly);
      if (event.key.toLowerCase() !== 'd' && !(event.key === 'Escape' && drawer !== 'closed')) {
        return;
      }
      event.preventDefault();
      change({ drawer: drawer === 'closed' ? (controlsOnly ? 'controls' : 'assets') : 'closed' });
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
  }, [change, controlsOnly, returnFocus]);

  function focusEntity(id: string) {
    if (!session?.engine.flyToEntity(id, { paddingCss: 32, durationMs: 240 })) {
      return;
    }
    // Choosing another specimen cancels any pending return to a hidden graph target.
    if (session.engine.interaction.focusedId !== id) {
      session.engine.interaction.setFocus(null);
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

  function focusPlan(widthCss: number) {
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
  }

  async function benchmark() {
    if (!session || measurement.current) {
      return;
    }
    const controller = new AbortController();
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
        measurement.current = null;
        if (started) {
          pending.current = {
            settings: pending.current?.settings ?? latest.current,
            action: 'restore',
          };
        }
        applyPending(session);
        if (started) {
          hud.setQuiet(false);
        }
        flushSync(() => {
          setReport(nextReport);
          setRunning(false);
        });
        const run =
          session.engine.getStats().state === 'ready' && !runButton.current?.disabled
            ? runButton.current
            : null;
        (run ?? controlsButton.current)?.focus({ preventScroll: true });
      }
    }
  }
  const available =
    !unavailable &&
    (settings.scene === 'routed-plan'
      ? source?.kind === 'diagram'
      : settings.scene !== 'precomputed' || mapState === 'ready');
  const mapLoading =
    !failed && settings.scene === 'precomputed' && (mapState === null || mapState === 'loading');
  const drawer = running ? 'closed' : visibleDrawer(settings, controlsOnly);
  const message = error ?? (failed ? 'Rendering failed. Reload the page to try again.' : null);
  const inPanel = drawer === 'controls' && !failed;
  const notice = message && (
    <div className="workbench-error" role="alert">
      <strong>{failed ? 'Workbench unavailable' : 'Could not apply settings'}</strong>
      <span>{message}</span>
      {unavailable && !failed && (
        <button type="button" className="primary" onClick={() => change({}, 'reopen')}>
          Restore scene
        </button>
      )}
    </div>
  );
  return (
    <main aria-label="StrateGL Workbench">
      <div className="graph-host" ref={host} inert={running || controlsOnly} />
      <h1 className="brand">
        <span className="brand-symbol" aria-hidden="true">
          ◇
        </span>
        StrateGL<span className="brand-product">Workbench</span>
      </h1>
      {!running && !failed && source?.kind === 'diagram' && source.overview && (
        <button
          className="plan-overview"
          onClick={() => {
            if (session) {
              focusPlan(session.readPlan());
            }
          }}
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
          {inPanel && notice}
          {drawer === 'assets' &&
            session &&
            (settings.scene === 'precomputed' || settings.scene === 'routed-plan' ? (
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
                    {settings.scene === 'routed-plan'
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
                  {(source?.kind === 'graph' && !graph) ||
                  graph?.stage === 'overview' ||
                  graph?.stage === 'loading'
                    ? 'Specimens will appear when the graph is ready.'
                    : 'Reopen the graph in Controls to inspect specimens.'}
                </p>
              </div>
            ))}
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
                      onReopen={() => change({}, 'reopen')}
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
                onPlanFocused={focusPlan}
                onRevoke={() => session?.revoke()}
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
        </aside>
      )}
      <PerfHud
        monitor={hud}
        source={running ? null : source}
        expanded={metricsOpen}
        onExpandedChange={setMetricsOpen}
      />
      {!inPanel && notice}
    </main>
  );
}
