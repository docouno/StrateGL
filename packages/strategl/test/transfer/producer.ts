import { check, isAttachedArrayBuffer, isDetachedArrayBuffer } from '../../src/guards.js';
import {
  buildSpatialIndex,
  getTransferList,
  layoutGraph,
  packScene,
  type PlacedScene,
  type RowAddress,
} from '../../src/layout.js';
import { buildOverviewIndex } from '../../src/layout/overview-index.js';
import { buildSummaries } from '../../src/layout/summary.js';
import { coarseSilhouette, resolveAssemblyRender } from '../../src/world/compile.js';
import { regionShape, summaryGraph } from '../summary-fixture.js';
import {
  buffers,
  builds,
  dataset,
  detailHits,
  geometryRevision,
  indexBuffer,
  measure,
  measureBuffers,
  rejects,
  verify,
  world,
  type Delivery,
  type Detail,
  type Overview,
  type Request,
} from './parts.js';

const { scene } = layoutGraph(summaryGraph());
const source = packScene(scene, { geometryRevision });
const retained = getTransferList(source);
const links = ['B', 'A'] as const;

function shape({ chunk, kind, row }: RowAddress) {
  check(kind === 'nodes', 'Unexpected landmark');
  const columns = source.chunks[chunk]!.nodes;
  const { attributes } = source.nodes[columns.entityIndex[row]!]!;
  return resolveAssemblyRender(world, {
    source: {
      type: 'node',
      footprint: [columns.spanU[row]!, columns.spanV[row]!],
      heightEnvelope: columns.heightEnvelope[row]!,
    },
    view: { mode: 'isometric' },
    attributes,
  });
}

function overview(): Overview {
  const model = buildSummaries(source, (address) => shape(address).actualHeight);
  const root = model.regions[model.root]!;
  // Send exactly the frontier after expanding the root once.
  const regions = root.children.map((index) => regionShape(model.regions[index]!));
  const ground = source.fragments.filter((f) => ['R', ...links].includes(f.logicalContainerId));
  const silhouettes = regions.map(({ peak }) => peak && coarseSilhouette(shape(peak.address!)));
  return {
    id: 'overview',
    data: { ground, regions, silhouettes, links },
    index: buildOverviewIndex(regions, geometryRevision, ground),
  };
}

function branch(id: Detail['id']): PlacedScene {
  const owners = id === 'A' ? ['A', 'A1', 'A2'] : ['B'];
  const fragments = scene.fragments.filter((f) => owners.includes(f.logicalContainerId));
  const nodes = scene.nodes.filter((n) => owners.includes(n.containerId));
  const selected = new Set(nodes.map((n) => n.id));
  return {
    ...scene,
    containers: scene.containers
      .filter((c) => owners.includes(c.id))
      .map((c) => (c.id === id ? { ...c, parentId: null } : c)),
    fragments: fragments.map((f) =>
      f.logicalContainerId === id ? { ...f, spatialHostId: id } : f,
    ),
    nodes,
    placements: scene.placements.filter((p) => selected.has(p.entityId)),
  };
}

function detail(id: Detail['id']): Detail {
  const { parentId } = scene.containers.find((c) => c.id === id)!;
  const { spatialHostId } = scene.fragments.find((f) => f.logicalContainerId === id)!;
  const snapshot = packScene(branch(id), { geometryRevision });
  return { id, data: { parentId, spatialHostId, snapshot }, index: buildSpatialIndex(snapshot) };
}

function checkForeignIndex(delivery: Delivery): void {
  // A second part with identical counts, revision and byte size at another origin.
  const a = branch('A');
  const shifted = packScene(
    {
      ...a,
      origin: { ...a.origin, u: a.origin.u + 16 },
      placements: a.placements.map((p) => ({ ...p, u: p.u + 16 })),
      fragments: a.fragments.map((f) => ({ ...f, u: f.u + 16 })),
    },
    { geometryRevision },
  );
  const index = buildSpatialIndex(shifted);
  const { part } = delivery;
  check(
    part.id === 'A' &&
      index.entityCount === part.index.entityCount &&
      index.buffer.byteLength === part.index.buffer.byteLength,
    'Bad foreign index control',
  );
  rejects(
    () => verify({ ...delivery, part: { ...part, index } }, delivery.receipt),
    'Wrong delivery',
  );
}

let sequence = 0;
self.onmessage = ({ data: request }: MessageEvent<Request>) => {
  const { id } = request;
  check(
    request.dataset === dataset &&
      request.geometryRevision === geometryRevision &&
      id === ['overview', ...links][sequence++],
    'Unexpected request',
  );
  const part = id === 'overview' ? overview() : detail(id);
  const delivery: Delivery = {
    part,
    receipt: { ...request, data: part.data, indexBuffer: indexBuffer(part) },
    sent: measure(part),
    before: part.id === 'overview' ? [] : detailHits(part),
  };
  if (id === 'A') {
    checkForeignIndex(delivery);
  }
  const transfer =
    part.id === 'overview'
      ? [
          ...part.data.regions.flatMap((region) => region.cells.map((cell) => cell.runs.buffer)),
          part.index.boxes.buffer,
        ]
      : [...getTransferList(part.data.snapshot), ...getTransferList(part.index)];
  const found = buffers(delivery);
  check(
    found.size === transfer.length &&
      new Set(transfer).size === found.size &&
      transfer.every((buffer) => found.has(buffer)),
    'Missing or duplicate transfer buffer',
  );

  self.postMessage(delivery, { transfer });
  check(transfer.every(isDetachedArrayBuffer), 'Sender retained a transferred buffer');
  check(
    retained.every(isAttachedArrayBuffer) &&
      source.nodes.length === 36 &&
      source.chunks.some(({ nodes }) => nodes.entityIndex.includes(12)),
    'Detached the canonical source',
  );
  const confirmation = { id, detached: transfer.length, builds: builds() };
  // Measure the full control separately after the last request.
  const control =
    id === links.at(-1)
      ? measureBuffers({ data: source, index: buildSpatialIndex(source) })
      : undefined;
  self.postMessage({ ...confirmation, control });
};
