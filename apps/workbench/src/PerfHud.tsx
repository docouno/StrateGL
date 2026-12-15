import { useId, useState, useSyncExternalStore } from 'react';
import type { GraphState } from 'strategl';
import type { Activity, PerfMonitor } from './perf-monitor.js';
import './hud.css';

const label: Record<Activity, string> = {
  pending: 'STARTING',
  loading: 'LOADING MAP',
  unavailable: 'MAP UNAVAILABLE',
  ready: 'STARTING',
  disposed: 'STOPPED',
  lost: 'CONTEXT LOST',
  failed: 'FAILED',
  idle: 'IDLE 0 FPS',
  drawing: 'RENDERING',
  measuring: 'MEASURING',
};

function graphStatus(graph: GraphState) {
  if (graph.stage === 'revoked') {
    return 'Access revoked';
  }
  const path = { worker: 'Worker', main: 'Main thread', snapshot: 'Snapshot' }[graph.execution];
  return `Graph ${graph.stage} · ${path}${graph.reason ? ' · ' + graph.reason : ''}`;
}

export function PerfHud({
  monitor,
  graph,
  partial,
}: {
  monitor: PerfMonitor;
  graph: GraphState | null;
  partial: boolean;
}) {
  const reading = useSyncExternalStore(monitor.subscribe, monitor.snapshot);
  const [expanded, setExpanded] = useState(false);
  const panel = useId();
  const statusId = useId();
  const { activity, maxInstances, frame, fps, p95 } = reading;
  const blend = frame?.detailTransition;
  const blocked = frame?.pyramid?.state === 'ready' && frame.pyramid.detail.budgetBlocked > 0;
  const unavailable =
    graph?.stage === 'revoked' || graph?.stage === 'failed' || graph?.stage === 'cancelled';
  const status =
    activity === 'drawing' && fps !== null
      ? `${fps.toFixed(1)} FPS`
      : activity === 'ready' && unavailable
        ? 'NO GRAPH'
        : label[activity];
  return (
    <div className="perf-hud" data-activity={activity}>
      {graph && (
        <div className="perf-hud-graph" role="status">
          {graphStatus(graph)}
        </div>
      )}
      {(partial || blocked) && (
        <div className="perf-hud-budget" role="status">
          {partial
            ? 'Some details failed to load. Retry in Controls.'
            : 'Map data limits prevent loading some details.'}
        </div>
      )}
      {frame && maxInstances !== null && frame.requiredInstances !== null && (
        <div className="perf-hud-budget" role="status">
          Overview needs {frame.requiredInstances.toLocaleString('en-US')} instances. Limit is{' '}
          {maxInstances.toLocaleString('en-US')}.
        </div>
      )}
      {expanded && (
        <section id={panel} aria-label="Renderer metrics" className="perf-hud-metrics">
          <dl>
            <dt>Backend</dt>
            <dd>{frame?.backend === 'webgl2' ? 'WebGL 2' : '—'}</dd>
            <dt>Projection</dt>
            <dd>{frame?.viewMode ?? '—'}</dd>
            <dt>Visible instances</dt>
            <dd>{frame?.visibleInstances.toLocaleString('en-US') ?? '—'}</dd>
            <dt>{blend ? 'Total submitted' : 'Submitted instances'}</dt>
            <dd>{frame?.submittedInstances.toLocaleString('en-US') ?? '—'}</dd>
            {blend && (
              <>
                <dt>View A{blend.active === 'a' && ' (active)'}</dt>
                <dd>{blend.submittedA.toLocaleString('en-US')}</dd>
                <dt>View B{blend.active === 'b' && ' (active)'}</dt>
                <dd>{blend.submittedB.toLocaleString('en-US')}</dd>
              </>
            )}
            {maxInstances !== null && (
              <>
                <dt>Limit per view</dt>
                <dd>{maxInstances.toLocaleString('en-US')}</dd>
                <dt>Deferred expansions</dt>
                <dd>{frame?.deferredExpansions.toLocaleString('en-US') ?? '—'}</dd>
              </>
            )}
            <dt>Detail</dt>
            <dd>{frame?.detail ?? '—'}</dd>
            <dt>FPS</dt>
            <dd>{fps === null ? '—' : fps === 0 ? '0' : fps.toFixed(1)}</dd>
            <dt>p95 frame</dt>
            <dd>{p95 === null ? '—' : `${p95.toFixed(1)} ms`}</dd>
          </dl>
        </section>
      )}
      <button
        type="button"
        className="perf-hud-toggle"
        aria-label="Performance and state"
        aria-expanded={expanded}
        aria-describedby={statusId}
        aria-controls={expanded ? panel : undefined}
        onClick={() => setExpanded(!expanded)}
      >
        <span className="perf-hud-indicator" aria-hidden="true" />
        <span id={statusId}>{status}</span>
        <span className="perf-hud-arrow" aria-hidden="true" />
      </button>
    </div>
  );
}
