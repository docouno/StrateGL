import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { PyramidEdge, PyramidEdgeEnd, PyramidNavigation, PyramidRevealResult } from 'strategl';
import type { useMapEdges } from './use-map-edges.js';
import type { PerfMonitor } from './perf-monitor.js';

const feedback: Record<PyramidRevealResult, string> = {
  focused: 'Map target focused.',
  missing: 'No target found for this ID.',
  cancelled: 'Navigation cancelled.',
  budget: 'This target exceeds the current budget.',
  error: 'Could not load this target. Try again.',
};

function describe(edge: PyramidEdge) {
  function name({ entityId, portId }: PyramidEdgeEnd) {
    return portId ? entityId + '.' + portId : entityId;
  }
  return edge.id + ' · ' + name(edge.source) + (edge.directed ? ' → ' : ' — ') + name(edge.target);
}

function TraceFrame({ monitor, sceneFrameId }: { monitor: PerfMonitor; sceneFrameId: number }) {
  const { frame } = useSyncExternalStore(monitor.subscribe, monitor.snapshot);
  if (!frame || frame.frameId <= sceneFrameId) {
    return null;
  }
  const trace = frame.edgeHighlight;
  return <p>Last frame · {trace ? trace.edgeId + ' · ' + trace.status : 'Off'}</p>;
}

export function MapActions({
  edges,
  partial,
  onFocused,
  onReopen,
  disabled,
  monitor,
  sceneFrameId,
}: {
  edges: ReturnType<typeof useMapEdges>;
  partial: boolean;
  onFocused: () => void;
  onReopen: () => void;
  disabled: boolean;
  monitor: PerfMonitor;
  sceneFrameId: number;
}) {
  const { navigation, page, selection, read, select, message, retry } = edges;
  const field = useId();
  const edgeField = useId();
  const active = useRef<AbortController | null>(null);
  const [status, setStatus] = useState('');
  useLayoutEffect(
    () => () => {
      active.current?.abort();
      active.current = null;
    },
    [navigation],
  );

  function reveal(container: HTMLElement, map: PyramidNavigation, target: string | PyramidEdgeEnd) {
    const id = typeof target === 'string' ? target : target.entityId;
    const request = new AbortController();
    active.current = request;
    setStatus('Finding target…');
    const finish = (result: PyramidRevealResult) => {
      window.__observeWorkbench?.({ type: 'reveal', id, result });
      if (active.current !== request || !container.isConnected) {
        return;
      }
      active.current = null;
      setStatus(feedback[result]);
      // Never steal focus if the user moved on while waiting for the host.
      if (result === 'focused' && container.contains(document.activeElement)) {
        onFocused();
      }
    };
    const location =
      typeof target === 'string' && window.__observeWorkbench
        ? window.__navigationLocation?.(id)
        : undefined;
    map.reveal(location ?? target, { signal: request.signal }).then(finish, () => finish('error'));
  }

  return (
    <>
      {navigation && (
        <fieldset className="map-actions" disabled={disabled}>
          <legend>Map navigation</legend>
          <form
            className="map-jump"
            onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              const id = new FormData(form).get('id');
              if (typeof id !== 'string' || !id) {
                return;
              }
              if (event.nativeEvent.submitter?.getAttribute('name') === 'adjacent') {
                read({ kind: 'adjacent', entityId: id });
              } else {
                reveal(form, navigation, id);
              }
            }}
          >
            <label htmlFor={field}>Map ID</label>
            <input
              id={field}
              name="id"
              required
              autoComplete="off"
              placeholder="e.g. n1"
              onChange={() => {
                active.current?.abort();
                active.current = null;
                setStatus('');
              }}
            />
            <button type="submit" className="primary">
              Go
            </button>
            <button type="submit" name="adjacent">
              List edges
            </button>
            {status && <span role="status">{status}</span>}
          </form>
          <form
            className="map-jump"
            onSubmit={(event) => {
              event.preventDefault();
              const edgeId = new FormData(event.currentTarget).get('edgeId');
              if (typeof edgeId === 'string' && edgeId) {
                read({ kind: 'edge', edgeId });
              }
            }}
          >
            <label htmlFor={edgeField}>Edge ID</label>
            <input
              id={edgeField}
              name="edgeId"
              required
              autoComplete="off"
              placeholder="e.g. e13"
            />
            <button type="submit">Find edge</button>
          </form>
          {message && <p aria-live="polite">{message}</p>}
          {retry && <button onClick={() => read(retry)}>Retry edges</button>}
          {page?.rows.map((edge) => (
            <button
              key={edge.id}
              className="map-edge"
              aria-pressed={edge.id === selection?.edge.id}
              onClick={() => select(edge)}
            >
              {describe(edge)}
            </button>
          ))}
          {page?.continuation && (
            <button onClick={() => read({ kind: 'continue', continuation: page.continuation! })}>
              Next page
            </button>
          )}
          {selection && (
            <>
              {!page?.rows.some((row) => row.id === selection.edge.id) && (
                <p>Tracing {describe(selection.edge)}</p>
              )}
              <div className="choices">
                <button
                  onClick={(event) =>
                    reveal(event.currentTarget, navigation, selection.destination)
                  }
                >
                  Go to {selection.destination.entityId}
                </button>
                <button onClick={() => select(null)}>Off</button>
              </div>
            </>
          )}
          <TraceFrame monitor={monitor} sceneFrameId={sceneFrameId} />
        </fieldset>
      )}
      <div className="choices graph-actions">
        {navigation && partial && (
          <button disabled={disabled} onClick={() => navigation.retry()}>
            Retry details
          </button>
        )}
        <button disabled={disabled} onClick={onReopen}>
          Reopen map
        </button>
      </div>
    </>
  );
}
