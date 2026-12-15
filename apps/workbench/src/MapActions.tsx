import { useId, useRef, useState } from 'react';
import type { PyramidNavigation, PyramidRevealResult } from 'strategl';

const feedback: Record<PyramidRevealResult, string> = {
  focused: 'Map target focused.',
  missing: 'No target found for this ID.',
  cancelled: 'Navigation cancelled.',
  budget: 'This target exceeds the current budget.',
  error: 'Could not load this target. Try again.',
};

export function MapActions({
  navigation,
  partial,
  onFocused,
  onReopen,
}: {
  navigation: PyramidNavigation | null;
  partial: boolean;
  onFocused: () => void;
  onReopen: () => void;
}) {
  const field = useId();
  const active = useRef<AbortController | null>(null);
  const [status, setStatus] = useState('');

  function submit(form: HTMLFormElement, map: PyramidNavigation) {
    const id = new FormData(form).get('id');
    if (typeof id !== 'string' || !id) {
      return;
    }
    const request = new AbortController();
    active.current = request;
    setStatus('Finding target…');
    const finish = (result: PyramidRevealResult) => {
      window.__observeWorkbench?.({ type: 'reveal', id, result });
      if (active.current !== request || !form.isConnected) {
        return;
      }
      active.current = null;
      setStatus(feedback[result]);
      // Never steal focus if the user moved on while waiting for the host.
      if (result === 'focused' && form.contains(document.activeElement)) {
        onFocused();
      }
    };
    const location = window.__observeWorkbench && window.__navigationLocation?.(id);
    map
      .reveal(id, { signal: request.signal, ...(location && { location }) })
      .then(finish, () => finish('error'));
  }

  return (
    <>
      {navigation && (
        <form
          className="map-jump"
          onSubmit={(event) => {
            event.preventDefault();
            submit(event.currentTarget, navigation);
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
          {status && <span role="status">{status}</span>}
        </form>
      )}
      <div className="choices graph-actions">
        {navigation && partial && <button onClick={() => navigation.retry()}>Retry details</button>}
        <button onClick={onReopen}>Reopen map</button>
      </div>
    </>
  );
}
