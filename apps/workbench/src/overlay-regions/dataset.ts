import type * as layout from 'strategl/layout';
import type { LayoutGraph, PyramidLimits, PyramidRef } from 'strategl/layout';
import type {
  HostFixedIndex,
  HostGroupData,
  HostMembership,
  HostMeta,
  HostRegionCount,
  OverlayAccess,
  OverlayEdition,
  OverlayGroupId,
  OverlayRegionsDescriptor,
  OverlayVariantDescriptor,
  OverlayVariantKey,
} from './host.js';

export const OVERLAY_BASE = '/assets/overlay-regions';
export const OVERLAY_LIMITS: PyramidLimits = { maxBytes: 2_097_152, maxRecords: 32_768 };
export const OVERLAY_DEFAULT_CACHE: PyramidLimits = {
  maxBytes: 33_554_432,
  maxRecords: 1_048_576,
};
export const OVERLAY_MAX_INSTANCES = 32_000;
export const PARTIAL_CAP = 20;
const REF_RECORDS = 6;
const ASSET_KEY = /^[A-Za-z0-9_-]+$/;

const KEY_NODES = new Set([
  'requests',
  'returns',
  'delivery',
  'warranty',
  'audit',
  'billing',
  'ledger',
  'bay-01',
]);

const PEAK_NODES = new Set(['order-64', 'fin-64', 'bay-64', 'arch-64']);

const CONTAINER_LABELS: Record<string, string> = {
  campus: 'Campus',
  orders: 'Orders',
  finance: 'Finance',
  warehouse: 'Warehouse',
  archive: 'Archive',
};

const NODE_LABELS: Record<string, string> = {
  requests: 'Requests',
  returns: 'Returns',
  delivery: 'Delivery',
  warranty: 'Warranty',
  audit: 'Audit',
  billing: 'Billing',
  ledger: 'Ledger',
  'bay-01': 'Bay 01',
};

const GROUPS: HostMeta['groups'] = [
  { id: 'tag-urgent', label: '#urgent', kind: 'tag' },
  { id: 'container-orders', label: 'Orders (hierarchy)', kind: 'hierarchy' },
  { id: 'tag-review', label: '#review', kind: 'tag' },
];

export const VARIANTS: readonly {
  readonly key: OverlayVariantKey;
  readonly edition: OverlayEdition;
  readonly access: OverlayAccess;
}[] = [
  { key: 'v1-all', edition: 'v1', access: 'all' },
  { key: 'v2-all', edition: 'v2', access: 'all' },
  { key: 'v1-restricted', edition: 'v1', access: 'restricted' },
  { key: 'v2-restricted', edition: 'v2', access: 'restricted' },
];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function makeNode(id: string, containerId: string): LayoutGraph['nodes'][number] {
  if (KEY_NODES.has(id)) {
    return {
      id,
      containerId,
      footprint: [1, 1],
      heightEnvelope: 1,
      attributes: { metric: 0 },
    };
  }
  if (PEAK_NODES.has(id)) {
    return {
      id,
      containerId,
      footprint: [10, 10],
      heightEnvelope: 4,
      attributes: { metric: 1 },
    };
  }
  return {
    id,
    containerId,
    footprint: [10, 10],
    heightEnvelope: 1,
    attributes: { metric: 0 },
  };
}

function assertKey(id: string): void {
  if (!ASSET_KEY.test(id)) {
    throw new Error('Invalid overlay asset key: ' + id);
  }
}

function descriptorCost({ source, view, data, access, layout }: PyramidRef['version']) {
  return {
    bytes: [source, view, data, access, layout].reduce((sum, v) => sum + v.length * 2, 32),
    records: REF_RECORDS,
  };
}

export interface VariantSpec {
  readonly key: OverlayVariantKey;
  readonly edition: OverlayEdition;
  readonly access: OverlayAccess;
  readonly graph: LayoutGraph;
  readonly version: PyramidRef['version'];
  readonly containerOrder: readonly string[];
  readonly containerLabels: Record<string, string>;
  readonly groupIds: Record<OverlayGroupId, readonly string[]>;
  readonly membership: Record<string, HostMembership>;
}

export function buildVariantSpec(edition: OverlayEdition, access: OverlayAccess): VariantSpec {
  const key: OverlayVariantKey = `${edition}-${access}`;
  const includeFinance = access === 'all';
  const containerOrder = includeFinance
    ? ['orders', 'finance', 'warehouse', 'archive']
    : ['orders', 'warehouse', 'archive'];

  const containers = [
    { id: 'campus', parentId: null as string | null },
    ...containerOrder.map((id) => ({ id, parentId: 'campus' })),
  ];

  const orderIds =
    edition === 'v1'
      ? [
          'requests',
          'returns',
          'delivery',
          ...Array.from({ length: 61 }, (_, i) => `order-${pad2(i + 4)}`),
        ]
      : [
          'requests',
          'warranty',
          'delivery',
          ...Array.from({ length: 61 }, (_, i) => `order-${pad2(i + 4)}`),
        ];
  const financeIds = includeFinance
    ? edition === 'v1'
      ? [
          'audit',
          'billing',
          'ledger',
          ...Array.from({ length: 61 }, (_, i) => `fin-${pad2(i + 4)}`),
        ]
      : [
          'audit',
          'billing',
          'ledger',
          'returns',
          ...Array.from({ length: 61 }, (_, i) => `fin-${pad2(i + 4)}`),
        ]
    : [];
  const warehouseIds = Array.from({ length: 64 }, (_, i) => `bay-${pad2(i + 1)}`);
  const archiveIds = Array.from({ length: 64 }, (_, i) => `arch-${pad2(i + 1)}`);

  const nodes: LayoutGraph['nodes'][number][] = [
    ...orderIds.map((id) => makeNode(id, 'orders')),
    ...financeIds.map((id) => makeNode(id, 'finance')),
    ...warehouseIds.map((id) => makeNode(id, 'warehouse')),
    ...archiveIds.map((id) => makeNode(id, 'archive')),
  ];

  const urgentIds: string[] = [
    ...(edition === 'v1' ? ['requests', 'returns', 'delivery'] : ['requests', 'delivery']),
    ...(includeFinance
      ? [
          'audit',
          'billing',
          'ledger',
          ...(edition === 'v2' ? ['returns'] : []),
          ...Array.from({ length: 11 }, (_, i) => `fin-${pad2(i + 4)}`),
        ]
      : []),
    ...Array.from({ length: 31 }, (_, i) => `bay-${pad2(i + 1)}`),
  ];

  const reviewIds: string[] = [
    ...(edition === 'v1' ? ['returns'] : ['warranty']),
    ...(includeFinance ? (edition === 'v1' ? ['audit'] : ['audit', 'returns']) : []),
    ...(edition === 'v1' ? ['bay-01'] : []),
  ];

  const groupIds: Record<OverlayGroupId, readonly string[]> = {
    'container-orders': orderIds,
    'tag-urgent': urgentIds,
    'tag-review': reviewIds,
  };

  const membership: Record<string, HostMembership> = {};
  const urgentSet = new Set(urgentIds);
  const reviewSet = new Set(reviewIds);
  const ordersSet = new Set(orderIds);
  for (const node of nodes) {
    assertKey(node.id);
    const groups: OverlayGroupId[] = [];
    if (ordersSet.has(node.id)) {
      groups.push('container-orders');
    }
    if (urgentSet.has(node.id)) {
      groups.push('tag-urgent');
    }
    if (reviewSet.has(node.id)) {
      groups.push('tag-review');
    }
    membership[node.id] = { containerId: node.containerId, groups };
  }

  const containerLabels: Record<string, string> = { campus: CONTAINER_LABELS.campus! };
  for (const id of containerOrder) {
    assertKey(id);
    containerLabels[id] = CONTAINER_LABELS[id]!;
  }

  return {
    key,
    edition,
    access,
    graph: { containers, nodes, landmarks: [], edges: [] },
    version: {
      source: 'workbench-overlay',
      view: 'prisms',
      data: edition === 'v1' ? '1' : '2',
      access,
      layout: '1',
    },
    containerOrder,
    containerLabels,
    groupIds,
    membership,
  };
}

export interface BuiltOverlayRegions {
  readonly descriptor: OverlayRegionsDescriptor;
  readonly files: Map<string, string | Uint8Array>;
  readonly stats: Record<
    OverlayVariantKey,
    {
      readonly root: PyramidRef;
      readonly leaves: readonly PyramidRef[];
      readonly tightCache: PyramidLimits;
      readonly maxTwoBytes: number;
      readonly minThreeBytes: number;
      readonly maxTwoRecords: number;
      readonly minThreeRecords: number;
    }
  >;
}

export function buildOverlayRegionsDataset({
  buildLayoutPyramid,
  openPyramidPart,
}: Pick<typeof layout, 'buildLayoutPyramid' | 'openPyramidPart'>): BuiltOverlayRegions {
  const files = new Map<string, string | Uint8Array>();
  const variants = {} as Record<OverlayVariantKey, OverlayVariantDescriptor>;
  const stats = {} as BuiltOverlayRegions['stats'];

  for (const { key, edition, access } of VARIANTS) {
    const spec = buildVariantSpec(edition, access);
    const prefix = '/' + key;
    const emitted: PyramidRef[] = [];

    const root = buildLayoutPyramid(
      spec.graph,
      {
        limits: OVERLAY_LIMITS,
        version: spec.version,
        layout: { padding: 40, gap: 80 },
        labelFor(id) {
          const containerText = spec.containerLabels[id];
          if (containerText) {
            return { text: containerText, priority: 1 };
          }
          const nodeText = NODE_LABELS[id];
          if (nodeText) {
            return { text: nodeText, priority: 2 };
          }
          return undefined;
        },
        onLocation(id, terminal) {
          assertKey(id);
          files.set(
            prefix + '/location/' + id + '.json',
            JSON.stringify({ version: spec.version, id, terminal }),
          );
        },
      },
      (ref, buffer) => {
        emitted.push(ref);
        files.set(prefix + '/' + ref.partId + '.bin', new Uint8Array(buffer));
      },
    );

    const leaves = emitted.filter((ref) => ref.partId !== root.partId);
    if (leaves.length < 3) {
      throw new Error('Expected at least 3 leaf parts for ' + key);
    }
    const desc = descriptorCost(spec.version);
    const rootBytes = desc.bytes + root.byteLength;
    const rootRecords = desc.records + root.recordCount;

    let maxTwoBytes = 0;
    let maxTwoRecords = 0;
    for (let i = 0; i < leaves.length; i++) {
      for (let j = i + 1; j < leaves.length; j++) {
        maxTwoBytes = Math.max(
          maxTwoBytes,
          rootBytes + leaves[i]!.byteLength + leaves[j]!.byteLength,
        );
        maxTwoRecords = Math.max(
          maxTwoRecords,
          rootRecords + leaves[i]!.recordCount + leaves[j]!.recordCount,
        );
      }
    }
    let minThreeBytes = Infinity;
    let minThreeRecords = Infinity;
    for (let i = 0; i < leaves.length; i++) {
      for (let j = i + 1; j < leaves.length; j++) {
        for (let k = j + 1; k < leaves.length; k++) {
          minThreeBytes = Math.min(
            minThreeBytes,
            rootBytes + leaves[i]!.byteLength + leaves[j]!.byteLength + leaves[k]!.byteLength,
          );
          minThreeRecords = Math.min(
            minThreeRecords,
            rootRecords + leaves[i]!.recordCount + leaves[j]!.recordCount + leaves[k]!.recordCount,
          );
        }
      }
    }
    const tightCache: PyramidLimits = {
      maxBytes: Math.floor((maxTwoBytes + minThreeBytes) / 2),
      maxRecords: Math.floor((maxTwoRecords + minThreeRecords) / 2),
    };
    if (
      !(maxTwoBytes <= tightCache.maxBytes && tightCache.maxBytes < minThreeBytes) ||
      !(maxTwoRecords <= tightCache.maxRecords && tightCache.maxRecords < minThreeRecords)
    ) {
      throw new Error('Cannot isolate tight cache window for ' + key);
    }

    const meta: HostMeta = {
      version: spec.version,
      edition,
      access,
      groups: GROUPS,
      containerOrder: spec.containerOrder,
      containerLabels: spec.containerLabels,
    };
    files.set(prefix + '/host/meta.json', JSON.stringify(meta));

    for (const group of GROUPS) {
      assertKey(group.id);
      const ids = spec.groupIds[group.id];
      const countByContainer = new Map<string, number>(spec.containerOrder.map((cid) => [cid, 0]));
      const groupMembership: Record<string, HostMembership> = {};
      for (const id of ids) {
        const entry = spec.membership[id]!;
        groupMembership[id] = entry;
        countByContainer.set(entry.containerId, (countByContainer.get(entry.containerId) ?? 0) + 1);
      }
      const regionCounts: Record<string, HostRegionCount> = {};
      for (const cid of spec.containerOrder) {
        const total = countByContainer.get(cid) ?? 0;
        regionCounts[cid] = {
          total,
          capped: Math.min(total, PARTIAL_CAP),
          completeness: total > PARTIAL_CAP ? 'partial' : 'complete',
        };
      }
      const payload: HostGroupData = {
        version: spec.version,
        groupId: group.id,
        ids,
        membership: groupMembership,
        regionCounts,
      };
      files.set(prefix + '/host/groups/' + group.id + '.json', JSON.stringify(payload));
    }

    const fixedIndex: HostFixedIndex = {
      version: spec.version,
      entries: spec.membership,
    };
    files.set(prefix + '/host/fixed-index.json', JSON.stringify(fixedIndex));

    // History can return from a view with no visible containers. Keep the
    // opening fit numeric so the descriptor carries no entity identities.
    const rootBytesView = files.get(prefix + '/' + root.partId + '.bin') as Uint8Array;
    const { summary } = openPyramidPart(
      new Uint8Array(rootBytesView).buffer,
      { kind: 'root', ref: root },
      OVERLAY_LIMITS,
    );
    const bounds = { ...summary.bounds, maxHeightZ: summary.peak?.height ?? 0 };
    variants[key] = { root, tightCache, bounds };
    stats[key] = {
      root,
      leaves,
      tightCache,
      maxTwoBytes,
      minThreeBytes,
      maxTwoRecords,
      minThreeRecords,
    };
  }

  return {
    descriptor: {
      base: OVERLAY_BASE,
      maxInstances: OVERLAY_MAX_INSTANCES,
      limits: OVERLAY_LIMITS,
      cache: OVERLAY_DEFAULT_CACHE,
      variants,
    },
    files,
    stats,
  };
}
