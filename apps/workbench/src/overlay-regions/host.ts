import type {
  PyramidLimits,
  PyramidLocation,
  PyramidRef,
  PyramidSource,
  PyramidVersion,
} from 'strategl/layout';
import { observe } from '../observations.js';

export type OverlayEdition = 'v1' | 'v2';
export type OverlayAccess = 'all' | 'restricted';
export type OverlayCache = 'default' | 'tight';
export type OverlayGroupId = 'container-orders' | 'tag-urgent' | 'tag-review';
export type OverlayVariantKey = `${OverlayEdition}-${OverlayAccess}`;
export type CountMode = 'mixed' | 'complete';

export interface ContainerCount {
  readonly containerId: string;
  readonly count: number;
  readonly completeness: 'complete' | 'partial';
}

export interface HostMembership {
  readonly containerId: string;
  readonly groups: readonly OverlayGroupId[];
}

export interface HostRegionCount {
  readonly total: number;
  readonly capped: number;
  readonly completeness: 'complete' | 'partial';
}

export interface HostGroupMeta {
  readonly id: OverlayGroupId;
  readonly label: string;
  readonly kind: 'hierarchy' | 'tag';
}

export interface HostMeta {
  readonly version: PyramidVersion;
  readonly edition: OverlayEdition;
  readonly access: OverlayAccess;
  readonly groups: readonly HostGroupMeta[];
  readonly containerOrder: readonly string[];
  readonly containerLabels: Readonly<Record<string, string>>;
}

export interface HostGroupData {
  readonly version: PyramidVersion;
  readonly groupId: OverlayGroupId;
  readonly ids: readonly string[];
  readonly membership: Readonly<Record<string, HostMembership>>;
  readonly regionCounts: Readonly<Record<string, HostRegionCount>>;
}

export interface HostFixedIndex {
  readonly version: PyramidVersion;
  readonly entries: Readonly<Record<string, HostMembership>>;
}

export interface OverlayVariantDescriptor {
  readonly root: PyramidRef;
  readonly tightCache: PyramidLimits;
}

export interface OverlayRegionsDescriptor {
  readonly base: string;
  readonly maxInstances: number;
  readonly limits: PyramidLimits;
  readonly cache: PyramidLimits;
  readonly variants: Readonly<Record<OverlayVariantKey, OverlayVariantDescriptor>>;
}

export interface OverlayHostClient {
  readonly edition: OverlayEdition;
  readonly access: OverlayAccess;
  readonly cache: OverlayCache;
  readonly version: PyramidVersion;
  loadMeta(signal: AbortSignal): Promise<HostMeta>;
  loadGroup(groupId: OverlayGroupId, signal: AbortSignal): Promise<HostGroupData>;
  loadFixedIndex(signal: AbortSignal): Promise<HostFixedIndex>;
}

const ASSET_KEY = /^[A-Za-z0-9_-]+$/;

function sameVersion(a: PyramidVersion, b: PyramidVersion): boolean {
  return (
    a.source === b.source &&
    a.view === b.view &&
    a.data === b.data &&
    a.access === b.access &&
    a.layout === b.layout
  );
}

function discard(stream: { cancel(): Promise<void> } | null): void {
  stream?.cancel().catch(() => {});
}

async function readBytes(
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

async function readJson(
  path: string,
  signal: AbortSignal,
  limit: number,
  allowMissing = false,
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
  const data = await readBytes(response, signal, limit);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
}

export function resolveContainerCounts(
  regionCounts: Readonly<Record<string, HostRegionCount>>,
  mode: CountMode,
): ReadonlyMap<string, ContainerCount> {
  const map = new Map<string, ContainerCount>();
  for (const [containerId, entry] of Object.entries(regionCounts)) {
    if (mode === 'complete') {
      map.set(containerId, { containerId, count: entry.total, completeness: 'complete' });
    } else {
      map.set(containerId, {
        containerId,
        count: entry.completeness === 'partial' ? entry.capped : entry.total,
        completeness: entry.completeness,
      });
    }
  }
  return map;
}

export function createHostClient(
  base: string,
  edition: OverlayEdition,
  access: OverlayAccess,
  cache: OverlayCache,
  version: PyramidVersion,
  limitBytes: number,
): OverlayHostClient {
  const variantPrefix = base + '/' + edition + '-' + access;
  async function fetchChecked<T extends { readonly version: PyramidVersion }>(
    subpath: string,
    signal: AbortSignal,
  ): Promise<T> {
    signal.throwIfAborted();
    const reply = (await readJson(variantPrefix + subpath, signal, limitBytes, false)) as T;
    signal.throwIfAborted();
    if (!reply || typeof reply !== 'object' || !sameVersion(reply.version, version)) {
      throw new Error('Mismatched host overlay version');
    }
    return reply;
  }
  return {
    edition,
    access,
    cache,
    version,
    loadMeta: (signal) => fetchChecked<HostMeta>('/host/meta.json', signal),
    loadGroup: (groupId, signal) => {
      if (!ASSET_KEY.test(groupId)) {
        return Promise.reject(new RangeError('Invalid host group ID'));
      }
      return fetchChecked<HostGroupData>('/host/groups/' + groupId + '.json', signal);
    },
    loadFixedIndex: (signal) => fetchChecked<HostFixedIndex>('/host/fixed-index.json', signal),
  };
}

export function overlayRegionsScene(
  edition: OverlayEdition,
  access: OverlayAccess,
  cacheMode: OverlayCache,
  onAbort: () => void,
) {
  const element = document.querySelector<HTMLScriptElement>('#overlay-regions-root');
  if (!element) {
    throw new Error('Missing overlay-regions map descriptor');
  }
  const descriptor = JSON.parse(element.textContent) as OverlayRegionsDescriptor;
  const variantKey: OverlayVariantKey = `${edition}-${access}`;
  const variant = descriptor.variants[variantKey];
  if (!variant) {
    throw new Error('Unknown overlay-regions variant: ' + variantKey);
  }
  const { root, tightCache } = variant;
  const { limits, maxInstances, base } = descriptor;
  const cache = cacheMode === 'tight' ? tightCache : descriptor.cache;
  const variantBase = base + '/' + variantKey;

  async function request<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await start();
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  const source: PyramidSource = {
    root,
    loadPart(ref, signal) {
      return request(signal, async () => {
        const response = await fetch(variantBase + '/' + ref.partId + '.bin', {
          signal,
          cache: 'no-store',
        });
        const data = await readBytes(response, signal, limits.maxBytes, ref.byteLength);
        observe({ type: 'part', signal });
        return data.buffer;
      });
    },
    async locate(id, signal) {
      if (!ASSET_KEY.test(id)) {
        return null;
      }
      const result = await request(signal, () =>
        readJson(variantBase + '/location/' + id + '.json', signal, limits.maxBytes, true),
      );
      return result === undefined ? null : (result as PyramidLocation | null);
    },
    loadEntityEdges(header, signal) {
      signal.throwIfAborted();
      if (header.kind === 'edge') {
        return Promise.resolve({ ...header, status: 'missing' as const });
      }
      if (header.cursor !== null) {
        return Promise.reject(new Error('Missing adjacency continuation'));
      }
      return Promise.resolve({
        ...header,
        status: 'page' as const,
        edges: [],
        complete: true,
        nextCursor: null,
      });
    },
  };

  const hostClient = createHostClient(
    base,
    edition,
    access,
    cacheMode,
    root.version,
    limits.maxBytes,
  );

  return {
    kind: 'precomputed' as const,
    preset: 'overlay-regions' as const,
    scene: { source, limits, cache },
    edition,
    access,
    cache: cacheMode,
    hostClient,
    specimenSource: null,
    options: { lod: { maxInstances } },
  };
}
