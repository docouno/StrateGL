import type {
  PyramidLimits,
  PyramidLocation,
  PyramidRef,
  PyramidSource,
  PyramidVersion,
} from 'strategl/layout';
import { observe } from '../observations.js';
import { readStreamBytes, readStreamJson } from '../precomputed.js';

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

function sameVersion(a: unknown, b: PyramidVersion): boolean {
  if (!a || typeof a !== 'object') {
    return false;
  }
  const record = a as Record<string, unknown>;
  return (
    record.source === b.source &&
    record.view === b.view &&
    record.data === b.data &&
    record.access === b.access &&
    record.layout === b.layout
  );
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
    const reply = (await readStreamJson(variantPrefix + subpath, signal, limitBytes, false)) as T;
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
    async loadMeta(signal) {
      const reply = await fetchChecked<HostMeta>('/host/meta.json', signal);
      if (
        reply.edition !== edition ||
        reply.access !== access ||
        !Array.isArray(reply.groups) ||
        !Array.isArray(reply.containerOrder) ||
        !reply.containerLabels ||
        typeof reply.containerLabels !== 'object'
      ) {
        throw new Error('Malformed host overlay metadata');
      }
      return reply;
    },
    async loadGroup(groupId, signal) {
      if (!ASSET_KEY.test(groupId)) {
        throw new RangeError('Invalid host group ID');
      }
      const reply = await fetchChecked<HostGroupData>('/host/groups/' + groupId + '.json', signal);
      if (
        reply.groupId !== groupId ||
        !Array.isArray(reply.ids) ||
        !reply.regionCounts ||
        typeof reply.regionCounts !== 'object' ||
        !reply.membership ||
        typeof reply.membership !== 'object'
      ) {
        throw new Error('Malformed host overlay group');
      }
      return reply;
    },
    async loadFixedIndex(signal) {
      const reply = await fetchChecked<HostFixedIndex>('/host/fixed-index.json', signal);
      if (!reply.entries || typeof reply.entries !== 'object') {
        throw new Error('Malformed host overlay fixed index');
      }
      return reply;
    },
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
  const variant =
    descriptor.variants && Object.hasOwn(descriptor.variants, variantKey)
      ? descriptor.variants[variantKey]
      : undefined;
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

  let loadCount = 0;
  const source: PyramidSource = {
    root,
    loadPart(ref, signal) {
      loadCount++;
      return request(signal, async () => {
        const response = await fetch(variantBase + '/' + ref.partId + '.bin', {
          signal,
          cache: 'no-store',
        });
        const data = await readStreamBytes(response, signal, limits.maxBytes, ref.byteLength);
        observe({ type: 'part', signal });
        return data.buffer;
      });
    },
    async locate(id, signal) {
      if (!ASSET_KEY.test(id)) {
        return null;
      }
      const result = await request(signal, () =>
        readStreamJson(variantBase + '/location/' + id + '.json', signal, limits.maxBytes, true),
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
    loadRequests: () => loadCount,
  };
}
