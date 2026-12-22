import { useId, useState, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import type { EdgeEnd, RenderBackendState, SceneSnapshot } from 'strategl';
import type { PerfMonitor } from './perf-monitor.js';
import type { SourceState, WorkbenchSession } from './session.js';
import { placements, sceneLabels, type Settings, type ScenePreset } from './settings.js';

function endpoint({ entityId, portId }: EdgeEnd) {
  return portId ? entityId + '.' + portId : entityId;
}

function EdgeControls({
  session,
  monitor,
  edges,
}: {
  session: WorkbenchSession;
  monitor: PerfMonitor;
  edges: SceneSnapshot['edges'];
}) {
  const reading = useSyncExternalStore(monitor.subscribe, monitor.snapshot);
  const [, setRevision] = useState(0);
  const unavailable = reading.activity === 'failed' || reading.activity === 'disposed';
  const selectedId = session.engine.highlightedEdgeId;
  const currentFrame =
    reading.frame && reading.frame.frameId > session.sceneFrameId ? reading.frame : null;
  const highlight = currentFrame?.edgeHighlight;
  const current = edges.find((edge) => edge.id === highlight?.edgeId);
  function select(edgeId: string | null) {
    session.engine.setEdgeHighlight(edgeId);
    setRevision((value) => value + 1);
  }
  return (
    <fieldset>
      <legend>Highlight edge</legend>
      <div className="choices">
        <button
          type="button"
          disabled={unavailable}
          aria-pressed={selectedId === null}
          onClick={() => select(null)}
        >
          Off
        </button>
        {edges.map(({ id }) => (
          <button
            key={id}
            type="button"
            disabled={unavailable}
            aria-pressed={selectedId === id}
            onClick={() => select(id)}
          >
            {id}
          </button>
        ))}
      </div>
      <p role="status">
        {unavailable
          ? 'Renderer unavailable.'
          : highlight === undefined
            ? 'Waiting for a frame.'
            : current && highlight
              ? `${current.id} · ${endpoint(current.source)} → ${endpoint(current.target)} · ${highlight.status}`
              : 'Choose an edge to trace its route.'}
      </p>
    </fieldset>
  );
}

function PlanControls({
  session,
  source,
  onFocused,
}: {
  session: WorkbenchSession;
  source: Extract<SourceState, { kind: 'diagram' }>;
  onFocused: ((widthCss: number) => void) | undefined;
}) {
  function read(id?: string) {
    const width = session.readPlan(id);
    onFocused?.(width);
  }
  return (
    <div className="plan-actions">
      <fieldset>
        <legend>Revision {source.plan.revision}</legend>
        <div className="choices">
          <button onClick={() => session.editPlan()}>
            Switch to {source.plan.revision === 'A' ? 'B' : 'A'}
          </button>
          <button onClick={() => read()}>Read plan</button>
        </div>
      </fieldset>
      {source.error && <p role="alert">{source.error}</p>}
      <fieldset>
        <legend>Trace path</legend>
        <div className="choices">
          {([0, 1] as const).map((index) => (
            <button
              key={index}
              aria-pressed={source.branch === index}
              onClick={() => session.tracePlan(index)}
            >
              {source.plan.branches[index].exit}
            </button>
          ))}
          <button aria-pressed={source.branch === null} onClick={() => session.tracePlan(null)}>
            Clear
          </button>
        </div>
      </fieldset>
      <fieldset>
        <legend>Go to step</legend>
        <div className="choices plan-steps">
          {source.plan.diagram.steps.map(({ id, text }) => (
            <button key={id} onClick={() => read(id)}>
              {text}
            </button>
          ))}
        </div>
      </fieldset>
    </div>
  );
}

export function Controls({
  settings,
  session,
  monitor,
  onChange,
  onRun,
  download,
  status,
  runButton,
  backend,
  available = true,
  mapLoading = false,
  mapActions,
  source,
  onRevoke,
  onReopen,
  onPlanFocused,
}: {
  settings: Settings;
  session: WorkbenchSession | null;
  monitor: PerfMonitor;
  onChange: (patch: Partial<Settings>) => void;
  runButton: Ref<HTMLButtonElement>;
  backend: RenderBackendState;
  available?: boolean;
  mapLoading?: boolean;
  mapActions?: ReactNode;
  source: SourceState;
  onRevoke: () => void;
  onReopen: () => void;
  onPlanFocused?: (widthCss: number) => void;
  onRun: () => void;
  download: string | null;
  status: string | null;
}) {
  const statusId = useId();
  const isGraph = source?.kind === 'graph';
  const graph = isGraph ? source.state : null;
  const color = settings.mono ? 'Monochrome' : settings.night ? 'Dark' : 'Light';
  const failed = backend === 'failed';
  const preparing =
    backend === 'ready' &&
    (mapLoading ||
      (isGraph && !graph) ||
      graph?.stage === 'loading' ||
      graph?.stage === 'overview');
  const canRun =
    backend === 'ready' && available && !preparing && (!graph || graph.stage === 'ready');
  return (
    <div className="controls">
      <section>
        <h2>Scene</h2>
        <label>
          Scene preset
          <select
            disabled={failed}
            value={settings.scene}
            onChange={(e) => onChange({ scene: e.target.value as ScenePreset })}
          >
            {Object.entries(sceneLabels).map(([scene, label]) => (
              <option value={scene} key={scene}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {settings.scene === 'placement-modes' && (
          <fieldset disabled={failed}>
            <legend>Placement</legend>
            <div className="choices">
              {placements.map((placement) => (
                <button
                  key={placement}
                  type="button"
                  aria-pressed={settings.placement === placement}
                  onClick={() => onChange({ placement })}
                >
                  {placement.charAt(0).toUpperCase() + placement.slice(1)}
                </button>
              ))}
            </div>
          </fieldset>
        )}
        {(settings.scene.startsWith('labels-') || settings.scene === 'precomputed') && (
          <label className="label-toggle">
            <input
              type="checkbox"
              disabled={failed}
              checked={settings.labels}
              onChange={(e) => onChange({ labels: e.target.checked })}
            />
            Labels
          </label>
        )}
        {settings.scene === 'routed-plan' &&
          (session && source?.kind === 'diagram' && !failed ? (
            <PlanControls session={session} source={source} onFocused={onPlanFocused} />
          ) : (
            <p role="status">Diagram unavailable.</p>
          ))}
        {session && source?.kind === 'placed' && source.routes && (
          <EdgeControls session={session} monitor={monitor} edges={source.routes} />
        )}
        <dl className="pack-name">
          <dt>World pack</dt>
          <dd>Prisms</dd>
        </dl>
        {mapActions}
        {isGraph && (
          <div className="choices graph-actions">
            <button disabled={failed || graph?.stage === 'revoked'} onClick={onRevoke}>
              Revoke access
            </button>
            <button disabled={backend !== 'ready'} onClick={onReopen}>
              Reopen graph
            </button>
          </div>
        )}
      </section>
      <section>
        <h2>Viewport</h2>
        <fieldset disabled={failed || settings.scene === 'routed-plan'}>
          <legend>Projection</legend>
          <div className="choices">
            {(['isometric', 'plan'] as const).map((mode) => (
              <button
                key={mode}
                aria-pressed={settings.mode === mode}
                onClick={() => onChange({ mode })}
              >
                {mode === 'isometric' ? 'Isometric' : 'Plan'}
              </button>
            ))}
          </div>
        </fieldset>
        <fieldset disabled={failed}>
          <legend>Color</legend>
          <div className="choices">
            {(['Dark', 'Light', 'Monochrome'] as const).map((option) => (
              <button
                key={option}
                aria-pressed={color === option}
                onClick={() =>
                  onChange(
                    option === 'Monochrome'
                      ? { mono: true }
                      : { mono: false, night: option === 'Dark' },
                  )
                }
              >
                {option}
              </button>
            ))}
          </div>
        </fieldset>
        <label>
          Reduced motion
          <select
            disabled={failed}
            value={settings.motion}
            onChange={(e) => onChange({ motion: e.target.value as Settings['motion'] })}
          >
            <option value="system">System preference</option>
            <option value="reduce">Reduce</option>
            <option value="allow">Allow motion</option>
          </select>
        </label>
      </section>
      <section>
        <h2>Benchmark</h2>
        <p>Measure warm initialization and five camera trajectories on Prisms 10k.</p>
        {/* Keep the return target focusable while the previous graph opens again. */}
        <button
          className="primary"
          ref={runButton}
          disabled={!canRun && !preparing}
          aria-disabled={preparing || undefined}
          aria-describedby={status ? statusId : undefined}
          onClick={canRun ? onRun : undefined}
        >
          Run benchmark
        </button>
        {status && (
          <p id={statusId} role="status">
            {status}
          </p>
        )}
        {download && (
          <a download="strategl-benchmark.json" href={download}>
            Download report
          </a>
        )}
      </section>
    </div>
  );
}
