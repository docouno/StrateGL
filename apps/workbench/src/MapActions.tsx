import { useId, useSyncExternalStore } from 'react';
import type { PyramidEdge, PyramidEdgeEnd } from 'strategl';
import type { useMapActions } from './use-map-actions.js';
import type { PerfMonitor } from './perf-monitor.js';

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
  actions,
  partial,
  onFocused,
  onReopen,
  disabled,
  monitor,
  sceneFrameId,
}: {
  actions: ReturnType<typeof useMapActions>;
  partial: boolean;
  onFocused: () => void;
  onReopen: () => void;
  disabled: boolean;
  monitor: PerfMonitor;
  sceneFrameId: number;
}) {
  const {
    navigation,
    page,
    selection,
    read,
    select,
    message,
    retry,
    reveal,
    status,
    cancelReveal,
  } = actions;
  const field = useId();
  const edgeField = useId();
  function jump(container: HTMLElement, target: string | PyramidEdgeEnd) {
    reveal(target, () => {
      // Only the original form can hand its DOM focus to the canvas.
      if (container.isConnected && container.contains(document.activeElement)) {
        onFocused();
      }
    });
  }

  return (
    <>
      {navigation ? (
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
                jump(form, id);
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
              onChange={cancelReveal}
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
                <button onClick={(event) => jump(event.currentTarget, selection.destination)}>
                  Go to {selection.destination.entityId}
                </button>
                <button onClick={() => select(null)}>Off</button>
              </div>
            </>
          )}
          <TraceFrame monitor={monitor} sceneFrameId={sceneFrameId} />
        </fieldset>
      ) : (
        <p role="alert">Map unavailable. Reopen to try again.</p>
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
