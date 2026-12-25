import type {
  PyramidEdgeReply,
  PyramidLimits,
  PyramidLocation,
  PyramidRef,
  PyramidSource,
} from 'strategl/layout';
import { observe } from './observations.js';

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

// A compressed length bounds the wire payload only. Fetch exposes decoded
// chunks, so check their size separately even with a Content-Length.
export async function readStreamBytes(
  response: Response,
  signal: AbortSignal,
  limit: number,
  partBytes?: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (response.status !== 200 || !response.body) {
    discard(response.body);
    throw new Error('Map data unavailable (' + response.status + ')');
  }
  const encoding = response.headers.get('content-encoding')?.toLowerCase();
  const length = response.headers.get('content-length');
  const declared = length === null ? null : Number(length);
  const decoded = !encoding || encoding === 'identity' ? declared : null;
  const exact = partBytes ?? decoded;
  const invalid = (bytes: number) => !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > limit;
  if (
    (length !== null && !/^\d+$/.test(length)) ||
    (declared !== null && invalid(declared)) ||
    (partBytes !== undefined && (invalid(partBytes) || (decoded !== null && decoded !== partBytes)))
  ) {
    discard(response.body);
    throw new Error('Invalid map response length');
  }
  const reader = response.body.getReader();
  const size = exact ?? limit;
  let data = new Uint8Array(partBytes ?? 0);
  let offset = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        if (exact !== null && offset !== exact) {
          throw new Error(partBytes === undefined ? 'Truncated map JSON' : 'Truncated map part');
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

export async function readStreamJson(
  path: string,
  signal: AbortSignal,
  limit: number,
  allowMissing = true,
): Promise<unknown> {
  const response = await fetch(path, {
    headers: { Accept: 'application/json' },
    signal,
    cache: 'no-store',
  });
  if (allowMissing && response.status === 404) {
    discard(response.body);
    signal.throwIfAborted();
    return undefined;
  }
  const data = await readStreamBytes(response, signal, limit);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
}

export function precomputedScene(onAbort: () => void) {
  const descriptor = document.querySelector<HTMLScriptElement>('#precomputed-root');
  if (!descriptor) {
    throw new Error('Missing precomputed map descriptor');
  }
  const { root, limits, cache, rootId, peakId, maxInstances, base } = JSON.parse(
    descriptor.textContent,
  ) as MapDescriptor;
  // Let the session withdraw stale controls before the transport observes
  // a cancellation. A completed read must not retain the session.
  async function request<T>(signal: AbortSignal, start: () => Promise<T>) {
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await start();
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
  let loadCount = 0;
  const source: PyramidSource = {
    root,
    loadPart(ref, signal) {
      loadCount++;
      return request(signal, async () => {
        const response = await fetch(base + '/' + ref.partId + '.bin', {
          signal,
          cache: 'no-store',
        });
        const data = await readStreamBytes(response, signal, limits.maxBytes, ref.byteLength);
        observe({ type: 'part', signal });
        return data.buffer;
      });
    },
    async locate(id, signal) {
      const result = await request(signal, () =>
        readStreamJson(
          base + '/location/' + encodeURIComponent(id) + '.json',
          signal,
          limits.maxBytes,
        ),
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
      const result = await request(signal, () =>
        readStreamJson(
          base + '/edges/' + path + '.json',
          signal,
          Math.min(limits.maxBytes, requested.maxBytes),
        ),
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
    loadRequests: () => loadCount,
  };
}
