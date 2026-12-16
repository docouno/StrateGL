import type {
  PyramidEdgeReply,
  PyramidLimits,
  PyramidLocation,
  PyramidRef,
  PyramidSource,
} from 'strategl/layout';

interface MapDescriptor {
  readonly root: PyramidRef;
  readonly rootId: string;
  readonly peakId: string;
  readonly limits: PyramidLimits;
  readonly cache: PyramidLimits;
  readonly maxInstances: number;
  /** A separate directory per immutable release. */
  readonly base: string;
}

// Free the connection without delaying or replacing the original result.
function discard(stream: { cancel(): Promise<void> } | null) {
  stream?.cancel().catch(() => {});
}

// Only a part has a fixed decoded size. Compressed responses may declare
// their smaller wire length, so enforce the ceiling again while decoding.
async function read(response: Response, kind: 'part' | 'json', limit: number, signal: AbortSignal) {
  if (response.status !== 200 || !response.body) {
    discard(response.body);
    throw new Error('Map data unavailable (' + response.status + ')');
  }
  const encoding = response.headers.get('content-encoding')?.toLowerCase();
  const length =
    !encoding || encoding === 'identity' ? response.headers.get('content-length') : null;
  const size = length === null ? limit : Number(length);
  if (
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > limit ||
    (kind === 'part' && size !== limit)
  ) {
    discard(response.body);
    throw new Error('Invalid map response length');
  }
  const reader = response.body.getReader();
  let data = new Uint8Array(kind === 'part' ? size : 0);
  let offset = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        if ((length !== null || kind === 'part') && offset !== size) {
          throw new Error('Truncated map ' + kind);
        }
        return data.subarray(0, offset);
      }
      if (value.length > size - offset) {
        throw new Error('Oversized map response');
      }
      if (offset + value.length > data.length) {
        const grown = new Uint8Array(
          Math.min(size, Math.max(offset + value.length, 2 * data.length)),
        );
        grown.set(data);
        data = grown;
      }
      data.set(value, offset);
      offset += value.length;
    }
  } catch (error) {
    discard(reader);
    throw error;
  }
}

async function json(path: string, signal: AbortSignal, limit: number): Promise<unknown> {
  const response = await fetch(path, {
    headers: { Accept: 'application/json' },
    signal,
    cache: 'no-store',
  });
  if (response.status === 404) {
    discard(response.body);
    signal.throwIfAborted();
    return undefined;
  }
  const data = await read(response, 'json', limit, signal);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
}

export function precomputedScene() {
  const descriptor = document.querySelector<HTMLScriptElement>('#precomputed-root');
  if (!descriptor) {
    throw new Error('Missing precomputed map descriptor');
  }
  const { root, limits, cache, rootId, peakId, maxInstances, base } = JSON.parse(
    descriptor.textContent,
  ) as MapDescriptor;
  const source: PyramidSource = {
    root,
    async loadPart(ref, signal) {
      const response = await fetch(base + '/' + ref.partId + '.bin', { signal, cache: 'no-store' });
      const data = await read(response, 'part', ref.byteLength, signal);
      window.__observeWorkbench?.({ type: 'part', signal });
      return data.buffer;
    },
    async locate(id, signal) {
      const result = await json(
        base + '/location/' + encodeURIComponent(id) + '.json',
        signal,
        limits.maxBytes,
      );
      return result === undefined ? null : (result as PyramidLocation | null);
    },
    async loadEntityEdges({ limits: requested, ...header }, signal) {
      const path =
        header.kind === 'edge'
          ? 'by-id/' + encodeURIComponent(header.edgeId)
          : 'adjacent/e_' +
            encodeURIComponent(header.entityId) +
            '/' +
            (header.cursor === null ? 'first' : 'c_' + encodeURIComponent(header.cursor));
      const result = await json(
        base + '/edges/' + path + '.json',
        signal,
        Math.min(limits.maxBytes, requested.maxBytes),
      );
      if (result !== undefined) {
        return result as PyramidEdgeReply;
      }
      if (header.kind === 'edge') {
        return { ...header, status: 'missing' };
      }
      if (header.cursor !== null) {
        throw new Error('Missing adjacency continuation');
      }
      return { ...header, status: 'page', edges: [], complete: true, nextCursor: null };
    },
  };
  return {
    kind: 'precomputed' as const,
    scene: { source, limits, cache },
    rootId,
    peakId,
    specimenSource: null,
    options: { lod: { maxInstances } },
  };
}
