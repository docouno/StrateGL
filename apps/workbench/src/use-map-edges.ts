import { useLayoutEffect, useRef, useState } from 'react';
import type {
  PyramidEdge,
  PyramidEdgeContinuation,
  PyramidEdgeEnd,
  PyramidEdgeRequest,
  PyramidEdgeResult,
  PyramidNavigation,
} from 'strategl';

interface Page {
  readonly entityId: string | null;
  readonly rows: readonly PyramidEdge[];
  readonly continuation: PyramidEdgeContinuation | null;
}
interface EdgeState {
  navigation: PyramidNavigation | null;
  page: Page | null;
  selection: { edge: PyramidEdge; destination: PyramidEdgeEnd } | null;
  message: string;
  retry: PyramidEdgeRequest | null;
}

function initial(navigation: PyramidNavigation | null): EdgeState {
  return { navigation, page: null, selection: null, message: '', retry: null };
}

export function useMapRequest(navigation: PyramidNavigation | null) {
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

// The drawer can close while a read is pending. Scope this one page and
// selection to the installation instead of the form's DOM lifetime.
export function useMapEdges(navigation: PyramidNavigation | null) {
  const [state, setState] = useState(() => initial(navigation));
  const pendingRef = useMapRequest(navigation);
  if (state.navigation !== navigation) {
    setState(initial(navigation));
  }

  function read(request: PyramidEdgeRequest) {
    if (!navigation) {
      return;
    }
    pendingRef.current?.abort();
    const owner = new AbortController();
    pendingRef.current = owner;
    setState((previous) => ({ ...previous, message: 'Loading edges…', retry: null }));
    const finish = (result: PyramidEdgeResult) => {
      if (owner !== pendingRef.current) {
        return;
      }
      pendingRef.current = null;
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
          case 'page': {
            const entityId =
              request.kind === 'adjacent' ? request.entityId : previous.page!.entityId;
            return {
              ...previous,
              page: { entityId, rows: result.edges, continuation: result.continuation },
              message: result.edges.length
                ? result.complete
                  ? 'Last page'
                  : 'More edges available'
                : 'No adjacent edges.',
            };
          }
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
  return { ...state, read, select };
}
