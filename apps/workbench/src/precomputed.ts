import type { PyramidLimits, PyramidLocation, PyramidRef, PyramidSource } from 'strategl/layout';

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

// Bound the decoded response even when the network length is compressed or absent.
async function read(response: Response, limit: number) {
  if (!response.ok || !response.body) {
    discard(response.body);
    throw new Error('Map data unavailable (' + response.status + ')');
  }
  const length = response.headers.has('content-encoding')
    ? null
    : response.headers.get('content-length');
  const size = length === null ? limit : Number(length);
  if (!Number.isSafeInteger(size) || size <= 0 || size > limit) {
    discard(response.body);
    throw new Error('Invalid map response length');
  }
  const data = new Uint8Array(size);
  const reader = response.body.getReader();
  let offset = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return data.subarray(0, offset);
    }
    if (value.length > size - offset) {
      discard(reader);
      throw new Error('Oversized map response');
    }
    data.set(value, offset);
    offset += value.length;
  }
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
      const data = await read(response, ref.byteLength);
      if (data.byteLength !== ref.byteLength) {
        throw new Error('Truncated map part');
      }
      window.__observeWorkbench?.({ type: 'part', signal });
      return data.buffer;
    },
    async locate(id, signal) {
      const response = await fetch(base + '/location/' + encodeURIComponent(id) + '.json', {
        headers: { Accept: 'application/json' },
        signal,
        cache: 'no-store',
      });
      if (response.status === 404) {
        discard(response.body);
        return null;
      }
      const data = await read(response, limits.maxBytes);
      return JSON.parse(new TextDecoder().decode(data)) as PyramidLocation | null;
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
