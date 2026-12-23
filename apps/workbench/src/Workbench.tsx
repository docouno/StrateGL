import {
  useCallback,
  useEffect,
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
import { PlacementActions, PlacementFeedback } from './PlacementActions.js';
import { useMapActions } from './use-map-actions.js';
import { PerfHud } from './PerfHud.js';
import { PerfMonitor } from './perf-monitor.js';
import { openSession, type SourceState, type WorkbenchSession } from './session.js';
import { planStatus } from './plan-view.js';
import {
  defaultSettings,
  isPlan,
  parseSettings,
  serializeSettings,
  type Settings,
} from './settings.js';

// Leave room for both the 350 px drawer and the metrics table.
const sideBySideWidth = 600;

function visibleDrawer({ drawer }: Settings, failed: boolean) {
  return failed && drawer === 'assets' ? 'closed' : drawer;
}

function flowchartNotice(source: SourceState, backend: RenderBackendState) {
  if (source?.kind === 'unavailable') {
    return 'Diagram unavailable.';
  }
  if (source?.kind !== 'diagram') {
    return null;
  }
  if (source.notificationError) {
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
            if (next?.kind === 'unavailable') {
              blurEditor(panel.current);
            }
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

  const updateSettings = useCallback((next: Settings) => {
    if (next.drawer !== latest.current.drawer || next.scene !== latest.current.scene) {
      blurEditor(panel.current);
    }
    latest.current = next;
    setSettings(next);
  }, []);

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
      if (patch.scene && patch.scene !== 'placement') {
        next.edit = defaultSettings.edit;
        next.lod = defaultSettings.lod;
      }
      updateSettings(next);
      writeLocation(next);
      session?.apply(next);
    },
    [session, updateSettings],
  );

  const returnFocus = useCallback(() => {
    const target = failed ? controlsButton.current : session?.surface;
    target?.focus({ preventScroll: true });
  }, [failed, session]);

  useEffect(() => {
    function restoreLocation() {
      measurement.current?.abort();
      const next = parseSettings(location.search);
      if (isPlan(next.scene)) {
        writeLocation(next);
      } else {
        mapMode.current = next.mode;
      }
      updateSettings(next);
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
      if (
        event.key === 'Escape' &&
        session?.engine.placement &&
        (event.repeat || session.engine.placement.cancel())
      ) {
        event.preventDefault();
        return;
      }
      const drawer = visibleDrawer(latest.current, failed);
      if (event.key.toLowerCase() !== 'd' && !(event.key === 'Escape' && drawer !== 'closed')) {
        return;
      }
      event.preventDefault();
      change({ drawer: drawer === 'closed' ? (failed ? 'controls' : 'assets') : 'closed' });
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
  }, [change, failed, returnFocus, session, updateSettings]);

  function closeNarrowPanel() {
    if (panel.current && panel.current.getBoundingClientRect().left <= window.innerWidth / 2) {
      change({ drawer: 'closed' });
    }
  }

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
        try {
          if (started) {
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
        flushSync(() => {
          setReport(nextReport);
          setRunning(false);
        });
        const run =
          session.engine.getStats().state === 'ready' && !runButton.current?.disabled
            ? runButton.current
            : null;
        (run ?? controlsButton.current)?.focus();
      }
    }
  }
  // Drawer callbacks can share a closure with the cleanup for a longer-lived report.
  // Capture the source kind without retaining the document and its draft.
  const sourceKind = source?.kind;
  const available = isPlan(settings.scene)
    ? sourceKind === 'diagram'
    : settings.scene !== 'precomputed' || mapState === 'ready';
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
  const notice = flowchart && flowchartNotice(source, backend);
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
  const placement = source?.kind === 'placed' ? source.placement : null;
  const placementActions = !running && !failed && session && placement && (
    <PlacementActions
      engine={session.engine}
      actions={placement}
      editing={settings.edit}
      disabled={backend !== 'ready'}
      onEdit={(edit) => change({ edit })}
      onBegin={closeNarrowPanel}
      onReset={() => session.apply(latest.current, 'reopen')}
    />
  );
  return (
    <main aria-label="StrateGL Workbench" className={flowchart ? 'flowchart' : undefined}>
      <div className="graph-host" ref={host} inert={running || failed} />
      <h1 className={placementActions && settings.edit ? 'brand editing' : 'brand'}>
        <span className="brand-symbol" aria-hidden="true">
          ◇
        </span>
        StrateGL<span className="brand-product">Workbench</span>
      </h1>
      {drawer !== 'controls' && placementActions && (
        <div className="placement-panel">{placementActions}</div>
      )}
      {notice && (
        <span className="plan-notice" role={showRecovery ? 'alert' : 'status'}>
          {showRecovery ? 'Rendering failed. Open Controls to copy the source.' : notice}
        </span>
      )}
      {!running && backend === 'ready' && source?.kind === 'diagram' && source.overview && (
        <button
          className="plan-overview"
          onClick={() => {
            const width = session?.readPlan();
            if (width !== undefined) {
              focusPlan(width);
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
          {drawer === 'assets' && placement && (
            <PlacementFeedback actions={placement} editing={settings.edit} />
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
              />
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
                placementActions={placementActions}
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
                        closeNarrowPanel();
                        returnFocus();
                      }}
                    />
                  )
                }
                source={source}
                onPlanFocused={focusPlan}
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
