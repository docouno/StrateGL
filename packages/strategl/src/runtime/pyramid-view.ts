import { check, isAttachedArrayBuffer } from '../guards.js';
import { createObjectColumns, objectColumns } from '../layout/columns.js';
import type { Container } from '../layout/model.js';
import type { PyramidAddress, PyramidObject, PyramidPart } from '../layout/pyramid.js';
import { readPyramidPart } from '../layout/pyramid-codec.js';
import type {
  Chunk,
  PackedFragment,
  PackedLandmark,
  PackedNode,
  SceneSnapshot,
} from '../layout/snapshot.js';
import type { SummaryTree, SummaryRegion } from '../layout/summary.js';
import { coarseSilhouette, placementRequest, resolveAssemblyRender } from '../world/compile.js';
import type { AssemblySilhouette, CompiledWorldPack } from '../world/types.js';
import type { AssemblyRender } from './instances.js';

export type SceneData = SceneSnapshot | PyramidView;
type ObjectChunk = Pick<
  Chunk,
  'origin' | 'bounds' | 'nodes' | 'landmarks' | 'geometryRevision' | 'attributeRevision'
>;

/** Only loaded primaries and unique promoted or terminal objects have slots.
 * Local ranks index these arrays. Source ranks stay on the original records. */
export interface PyramidView {
  readonly part: PyramidPart;
  readonly world: CompiledWorldPack;
  readonly geometryRevision: number;
  readonly model: SummaryTree;
  readonly containers: readonly Container[];
  readonly fragments: readonly PackedFragment[];
  readonly nodes: readonly PackedNode[];
  readonly landmarks: readonly PackedLandmark[];
  readonly chunks: readonly ObjectChunk[];
  readonly objects: readonly PyramidObject[];
  readonly ranks: ReadonlyMap<string, number>;
  readonly addresses: readonly PyramidAddress[];
  readonly recipes: readonly AssemblyRender[];
  readonly silhouettes: readonly AssemblySilhouette[];
}

const views = new WeakMap<PyramidPart, PyramidView>();
const known = new WeakSet<PyramidView>();

export function isPyramidView(data: SceneData): data is PyramidView {
  return known.has(data as PyramidView);
}

export function assertPyramidAttached(view: PyramidView): void {
  check(isAttachedArrayBuffer(view.part.index.boxes.buffer), 'Detached pyramid index');
}

export function createPyramidView(opened: PyramidPart, world: CompiledWorldPack): PyramidView {
  const part = readPyramidPart(opened);
  check(
    world !== null && typeof world === 'object' && typeof world.resolve === 'function',
    'Expected a compiled WorldPack',
  );
  const existing = views.get(opened);
  if (existing?.world === world) {
    return existing;
  }
  check(part.worldPackId === world.id, 'Pyramid WorldPack mismatch');
  const summaries = [part.summary, ...part.children.map((entry) => entry.summary)];
  const containers: Container[] = [];
  const fragments: PackedFragment[] = [];
  const primaries: number[] = [];
  const owners = new Map<string, number>();
  const entries = new Map<string, { object: PyramidObject; region: number; row: number }>();
  for (const [region, summary] of summaries.entries()) {
    if (region === 0 || summary.kind === 'primary') {
      owners.set(summary.id, containers.length);
      containers.push({ id: summary.id, parentId: summary.parentId });
      fragments.push(summary.fragment);
      primaries.push(region);
    }
    const object = summary.peak;
    if (region > 0 && object) {
      entries.set(object.id, { object, region, row: region - 1 });
    }
  }
  for (const [row, object] of part.objects.entries()) {
    entries.set(object.id, { object, region: 0, row });
  }

  const nodes: PackedNode[] = [];
  const landmarks: PackedLandmark[] = [];
  const ranks = new Map<string, number>();
  const objects: PyramidObject[] = [];
  const chunks: ObjectChunk[] = [];
  const addresses: PyramidAddress[] = [];
  const recipes: AssemblyRender[] = [];
  const silhouettes: AssemblySilhouette[] = [];
  const regionByRank = new Int32Array(entries.size);
  const empty = createObjectColumns();
  const geometryRevision = part.ref.partId;
  // Assign stable local slots in entity order, even when both summaries
  // promote the same row. Its public address belongs to the loaded part.
  const ordered = [...entries.values()].sort((a, b) => a.object.rank - b.object.rank);
  for (const [rank, { object, region, row }] of ordered.entries()) {
    const { id, containerId, u, v, spanU, spanV, heightEnvelope, landmarkKind, attributes, ports } =
      object;
    const recipe = resolveAssemblyRender(
      world,
      placementRequest(landmarkKind, [spanU, spanV], heightEnvelope, attributes),
    );
    check(recipe.actualHeight === object.height, 'Pyramid assembly height mismatch');
    recipes.push(recipe);
    silhouettes.push(coarseSilhouette(recipe));
    ranks.set(id, rank);
    regionByRank[rank] = region;
    objects.push(object);
    const kind = landmarkKind === undefined ? 'nodes' : 'landmarks';
    const entityIndex =
      landmarkKind === undefined
        ? nodes.push({ id, containerId, attributes, ports }) - 1
        : landmarks.push({ id, containerId, attributes, ports, kind: landmarkKind }) - 1;
    addresses.push(
      Object.freeze({ version: part.ref.version, partId: part.ref.partId, row, kind }),
    );
    const fragmentIndex = owners.get(summaries[region]!.id)!;
    // Every anchor is the exact lower corner, independent of world magnitude.
    const columns = objectColumns([
      { entityIndex, fragmentIndex, u: 0, v: 0, baseZ: 0, spanU, spanV, heightEnvelope },
    ]);
    chunks.push({
      origin: new Float64Array([u, v, 0]),
      bounds: {
        minU: u,
        minV: v,
        minZ: 0,
        maxU: u + spanU,
        maxV: v + spanV,
        maxHeightZ: heightEnvelope,
      },
      nodes: kind === 'nodes' ? columns : empty,
      landmarks: kind === 'landmarks' ? columns : empty,
      geometryRevision,
      attributeRevision: 0,
    });
  }

  const regions = summaries.map((summary, i): SummaryRegion => {
    const peak = summary.peak;
    const rank = peak && ranks.get(peak.id)!;
    return {
      ...summary,
      fragmentIndex: owners.get(summary.id)!,
      peak:
        peak && rank !== null
          ? {
              ...peak,
              rank,
              fragmentIndex: owners.get(summaries[regionByRank[rank]!]!.id)!,
              address: { chunk: rank, row: 0, kind: addresses[rank]!.kind },
            }
          : null,
      parent: i === 0 ? -1 : 0,
      end: i === 0 ? summaries.length : i + 1,
      children: i === 0 ? part.children.map((_, j) => j + 1) : [],
      rows: i === 0 ? part.objects.map((object) => ranks.get(object.id)!) : [],
    };
  });
  const model: SummaryTree = {
    regions,
    root: 0,
    regionByFragment: Int32Array.from(primaries),
    regionByRank,
  };
  const result = {
    part,
    world,
    geometryRevision,
    model,
    containers,
    fragments,
    nodes,
    landmarks,
    chunks,
    objects,
    ranks,
    addresses,
    recipes,
    silhouettes,
  };
  known.add(result);
  views.set(opened, result);
  return result;
}
