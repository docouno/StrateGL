import type { Bounds } from 'strategl';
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
const groupIds = ['container-orders', 'tag-urgent', 'tag-review'] as const;
export type OverlayGroupId = (typeof groupIds)[number];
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
  readonly bounds: Bounds;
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

export function isGroupId(value: unknown): value is OverlayGroupId {
  return groupIds.some((id) => id === value);
}

function isKey(value: unknown): value is string {
  return typeof value === 'string' && ASSET_KEY.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validMembership(entries: Readonly<Record<string, HostMembership>>): boolean {
  return (
    isRecord(entries) &&
    Object.entries(entries).every(
      ([id, entry]) =>
        isKey(id) &&
        isRecord(entry) &&
        isKey(entry.containerId) &&
        Array.isArray(entry.groups) &&
        entry.groups.every(isGroupId) &&
        new Set(entry.groups).size === entry.groups.length,
    )
  );
}

function validCount(count: HostRegionCount): boolean {
  return (
    isRecord(count) &&
    Number.isSafeInteger(count.total) &&
    Number.isSafeInteger(count.capped) &&
    count.capped >= 0 &&
    ((count.completeness === 'partial' && count.capped < count.total) ||
      (count.completeness === 'complete' && count.capped === count.total))
  );
}

// The host supplies the complete membership even when the displayed count
// is capped. Cross-check totals once when loading, outside the draw loop.
function consistentGroup({ ids, membership, groupId, regionCounts }: HostGroupData): boolean {
  const counts = new Map<string, number>();
  for (const id of ids) {
    if (!isKey(id) || !Object.hasOwn(membership, id)) {
      return false;
    }
    const { containerId, groups } = membership[id]!;
    if (!groups.includes(groupId) || !Object.hasOwn(regionCounts, containerId)) {
      return false;
    }
    counts.set(containerId, (counts.get(containerId) ?? 0) + 1);
  }
  return (
    ids.length === Object.keys(membership).length &&
    Object.entries(regionCounts).every(
      ([id, count]) => isKey(id) && validCount(count) && count.total === (counts.get(id) ?? 0),
    )
  );
}

// Responses can arrive in any order. Join only data for the same set of
// regions, including regions with zero matches in the current group.
export function consistentHostData(
  meta: HostMeta,
  group: HostGroupData | null,
  index: HostFixedIndex | null,
): boolean {
  const regions = meta.containerOrder;
  if (
    group &&
    (regions.length !== Object.keys(group.regionCounts).length ||
      !regions.every((id) => Object.hasOwn(group.regionCounts, id)))
  ) {
    return false;
  }
  if (!index) {
    return true;
  }
  const seen = new Set<string>();
  for (const [id, entry] of Object.entries(index.entries)) {
    if (!regions.includes(entry.containerId)) {
      return false;
    }
    seen.add(entry.containerId);
    if (group && entry.groups.includes(group.groupId) !== Object.hasOwn(group.membership, id)) {
      return false;
    }
  }
  return (
    seen.size === regions.length &&
    (!group ||
      group.ids.every((id) => {
        const fixed = index.entries[id];
        const member = group.membership[id]!;
        return (
          !!fixed &&
          fixed.containerId === member.containerId &&
          fixed.groups.length === member.groups.length &&
          fixed.groups.every((g) => member.groups.includes(g))
        );
      }))
  );
}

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
  opened: string | null = null,
): ReadonlyMap<string, ContainerCount> {
  const map = new Map<string, ContainerCount>();
  for (const [containerId, entry] of Object.entries(regionCounts)) {
    if (mode === 'complete' || containerId === opened) {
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
        reply.groups.length !== groupIds.length ||
        !reply.groups.every(
          (group) =>
            isRecord(group) &&
            isGroupId(group.id) &&
            typeof group.label === 'string' &&
            (group.kind === 'tag' || group.kind === 'hierarchy'),
        ) ||
        new Set(reply.groups.map((group: HostGroupMeta) => group.id)).size !== groupIds.length ||
        !Array.isArray(reply.containerOrder) ||
        !reply.containerOrder.length ||
        new Set(reply.containerOrder).size !== reply.containerOrder.length ||
        !isRecord(reply.containerLabels) ||
        !reply.containerOrder.every(
          (id) => isKey(id) && typeof reply.containerLabels[id] === 'string',
        )
      ) {
        throw new Error('Malformed host overlay metadata');
      }
      return reply;
    },
    async loadGroup(groupId, signal) {
      if (!isGroupId(groupId)) {
        throw new RangeError('Invalid host group ID');
      }
      const reply = await fetchChecked<HostGroupData>('/host/groups/' + groupId + '.json', signal);
      if (
        reply.groupId !== groupId ||
        !Array.isArray(reply.ids) ||
        new Set(reply.ids).size !== reply.ids.length ||
        !isRecord(reply.regionCounts) ||
        !validMembership(reply.membership) ||
        !consistentGroup(reply)
      ) {
        throw new Error('Malformed host overlay group');
      }
      return reply;
    },
    async loadFixedIndex(signal) {
      const reply = await fetchChecked<HostFixedIndex>('/host/fixed-index.json', signal);
      if (!validMembership(reply.entries)) {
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
    bounds: variant.bounds,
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
