import { useLayoutEffect, useRef, useState } from 'react';
import type {
  PyramidEdge,
  PyramidEdgeContinuation,
  PyramidEdgeEnd,
  PyramidEdgeRequest,
  PyramidEdgeResult,
  PyramidNavigation,
  PyramidRevealResult,
} from 'strategl';
import { observe } from './observations.js';

const feedback: Record<PyramidRevealResult, string> = {
  focused: 'Map target focused.',
  missing: 'No target found for this ID.',
  cancelled: 'Navigation cancelled.',
  budget: 'This target exceeds the current budget.',
  error: 'Could not load this target. Try again.',
};

interface Page {
  readonly entityId: string | null;
  readonly rows: readonly PyramidEdge[];
  readonly continuation: PyramidEdgeContinuation | null;
}
interface MapActionsState {
  navigation: PyramidNavigation | null;
  page: Page | null;
  selection: { edge: PyramidEdge; destination: PyramidEdgeEnd } | null;
  status: string;
  message: string;
  retry: PyramidEdgeRequest | null;
}

function initial(navigation: PyramidNavigation | null): MapActionsState {
  return { navigation, page: null, selection: null, status: '', message: '', retry: null };
}

function useMapRequest(navigation: PyramidNavigation | null) {
  const pendingRef = useRef<AbortController | null>(null);
  useLayoutEffect(
    () => () => {
      // Disown the result now. A synchronous scene change must detach both
      // the form and the engine's map before a supplier can observe abort.
      const request = pendingRef.current;
      pendingRef.current = null;
      if (request) {
        queueMicrotask(() => request.abort());
      }
    },
    [navigation],
  );
  return pendingRef;
}

// The drawer can close during either command. The map owns both requests,
// one page of rows and the current selection.
export function useMapActions(navigation: PyramidNavigation | null) {
  const [state, setState] = useState(() => initial(navigation));
  const readRef = useMapRequest(navigation);
  const revealRef = useMapRequest(navigation);
  if (state.navigation !== navigation) {
    setState(initial(navigation));
  }

  function read(request: PyramidEdgeRequest) {
    if (!navigation) {
      return;
    }
    const entityId =
      request.kind === 'adjacent' ? request.entityId : (state.page?.entityId ?? null);
    // The map cancels the last read on entry. Its supplier may submit a
    // newer command synchronously, so publish our owner before calling it.
    const owner = new AbortController();
    readRef.current = owner;
    setState((previous) => ({ ...previous, message: 'Loading edges…', retry: null }));
    const finish = (result: PyramidEdgeResult) => {
      if (owner !== readRef.current) {
        return;
      }
      readRef.current = null;
      setState((previous) => {
        if (previous.navigation !== navigation) {
          return previous;
        }
        switch (result.status) {
          case 'found':
            return {
              ...previous,
              page: { rows: [result.edge], entityId: null, continuation: null },
              message: 'Edge found.',
            };
          case 'page':
            return {
              ...previous,
              page: { entityId, rows: result.edges, continuation: result.continuation },
              message: result.edges.length
                ? result.complete
                  ? 'Last page'
                  : 'More edges available'
                : 'No adjacent edges.',
            };
          case 'missing':
            return { ...previous, page: null, message: 'No edge found for this ID.' };
          case 'budget':
            return { ...previous, message: 'Edges exceed the current budget.' };
          case 'cancelled':
            return { ...previous, message: 'Edge request cancelled.' };
          case 'error':
            return { ...previous, message: result.error.message, retry: request };
        }
      });
    };
    navigation
      .loadEntityEdges(request, { signal: owner.signal })
      .then(finish, () => finish({ status: 'error', error: new Error('Could not load edges.') }));
  }

  function select(edge: PyramidEdge | null) {
    navigation?.setEdgeHighlight(edge);
    const destination =
      edge && (state.page?.entityId === edge.target.entityId ? edge.source : edge.target);
    setState((previous) => ({
      ...previous,
      selection: edge && destination ? { edge, destination } : null,
    }));
  }

  function cancelReveal() {
    const current = revealRef.current;
    revealRef.current = null;
    setState((previous) => (previous.status ? { ...previous, status: '' } : previous));
    current?.abort();
  }

  function reveal(target: string | PyramidEdgeEnd, onFocused: () => void) {
    if (!navigation) {
      return;
    }
    const id = typeof target === 'string' ? target : target.entityId;
    const request = new AbortController();
    revealRef.current = request;
    setState((previous) => ({ ...previous, status: 'Finding target…' }));
    const finish = (result: PyramidRevealResult) => {
      observe({ type: 'reveal', id, result });
      if (revealRef.current !== request) {
        return;
      }
      revealRef.current = null;
      setState((previous) =>
        previous.navigation === navigation ? { ...previous, status: feedback[result] } : previous,
      );
      if (result === 'focused') {
        onFocused();
      }
    };
    const location =
      typeof target === 'string' && window.__observeWorkbench
        ? window.__navigationLocation?.(id)
        : undefined;
    navigation
      .reveal(location ?? target, { signal: request.signal })
      .then(finish, () => finish('error'));
  }

  return { ...state, read, select, reveal, cancelReveal };
}
