import { check, isAttachedArrayBuffer } from '../guards.js';
import type { TargetSnapshot } from '../interaction/target-index.js';
import { createObjectColumns, objectColumns } from '../layout/columns.js';
import type { Container } from '../layout/model.js';
import { drain } from '../layout/steps.js';
import type { PyramidAddress, PyramidObject, PyramidPart } from '../layout/pyramid.js';
import { readPyramidPart } from '../layout/pyramid-codec.js';
import type { InternalPyramidPart } from '../layout/pyramid-format.js';
import type {
  Chunk,
  PackedFragment,
  PackedLandmark,
  PackedNode,
  SceneSnapshot,
} from '../layout/snapshot.js';
import type { SummaryTree, SummaryRegion } from '../layout/summary.js';
import {
  coarseSilhouette,
  getFastSilhouetteResolver,
  placementRequest,
  readAssemblyResolver,
  resolveAssemblyRender,
} from '../world/compile.js';
import type { AssemblySilhouette, CompiledWorldPack } from '../world/types.js';
import type { AssemblyRender } from './instances.js';

export type SceneData = SceneSnapshot | PyramidView;
type ObjectChunk = Pick<
  Chunk,
  'origin' | 'bounds' | 'nodes' | 'landmarks' | 'geometryRevision' | 'attributeRevision'
>;

/** Only loaded primaries and unique promoted or terminal objects have slots.
 * Local ranks index these arrays. Source ranks stay on the original records. */
export interface PyramidPickView {
  readonly part: InternalPyramidPart;
  readonly world: CompiledWorldPack;
  readonly model: SummaryTree;
  readonly objects: readonly PyramidObject[];
  readonly addresses: readonly PyramidAddress[];
  readonly silhouettes: readonly AssemblySilhouette[];
}

export interface PyramidView extends PyramidPickView {
  readonly geometryRevision: number;
  readonly containers: readonly Container[];
  readonly fragments: readonly PackedFragment[];
  readonly nodes: readonly PackedNode[];
  readonly landmarks: readonly PackedLandmark[];
  readonly chunks: readonly ObjectChunk[];
  readonly ranks: ReadonlyMap<string, number>;
  readonly recipes: readonly AssemblyRender[];
}

const views = new WeakMap<PyramidPart, PyramidPickView>();
const known = new WeakSet<PyramidView>();

export function isPyramidView(data: TargetSnapshot): data is PyramidView {
  return known.has(data as PyramidView);
}

export function assertPyramidAttached(view: PyramidPickView): void {
  check(isAttachedArrayBuffer(view.part.index.boxes.buffer), 'Detached pyramid index');
}

function collectRows(part: InternalPyramidPart) {
  const summaries = [part.summary, ...part.children.map((entry) => entry.summary)];
  const containers: Container[] = [];
  const fragments: PackedFragment[] = [];
  const primaries: number[] = [];
  const owners = new Map<string, number>();
  const entries = new Map<
    string,
    { object: PyramidObject; region: number; source: 'object' | 'peak'; row: number }
  >();
  for (const [region, summary] of summaries.entries()) {
    if (region === 0 || summary.kind === 'primary') {
      owners.set(summary.id, containers.length);
      containers.push({ id: summary.id, parentId: summary.parentId });
      fragments.push(summary.fragment);
      primaries.push(region);
    }
    const object = summary.peak;
    if (region > 0 && object) {
      entries.set(object.id, { object, region, source: 'peak', row: region - 1 });
    }
  }
  for (const [row, object] of part.objects.entries()) {
    entries.set(object.id, { object, region: 0, source: 'object', row });
  }

  const ranks = new Map<string, number>();
  const objects: PyramidObject[] = [];
  const addresses: PyramidAddress[] = [];
  const regionByRank = new Int32Array(entries.size);
  // Assign stable local slots in entity order, even when both summaries
  // promote the same row. Its public address belongs to the loaded part.
  const ordered = [...entries.values()].sort((a, b) => a.object.rank - b.object.rank);
  for (const [rank, { object, region, source, row }] of ordered.entries()) {
    ranks.set(object.id, rank);
    regionByRank[rank] = region;
    objects.push(object);
    addresses.push(
      Object.freeze({ version: part.ref.version, partId: part.ref.partId, source, row }),
    );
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
              address: {
                chunk: rank,
                row: 0,
                kind: peak.landmarkKind === undefined ? 'nodes' : 'landmarks',
              },
            }
          : null,
      parent: i === 0 ? -1 : 0,
      end: i === 0 ? summaries.length : i + 1,
      children: i === 0 ? part.children.map((_, j) => j + 1) : [],
      rows: i === 0 ? part.objects.map((object) => ranks.get(object.id)!) : [],
      unloaded: i > 0,
    };
  });
  const model: SummaryTree = {
    regions,
    root: 0,
    regionByFragment: Int32Array.from(primaries),
    regionByRank,
    coarseOnly: true,
  };
  return { part, model, containers, fragments, objects, ranks, addresses };
}

function request({ landmarkKind, spanU, spanV, heightEnvelope, attributes }: PyramidObject) {
  return placementRequest(landmarkKind, [spanU, spanV], heightEnvelope, attributes);
}

/** Standalone picking needs only the public Coarse silhouette, including for
 * a host-supplied resolver. Height is physical even when picking in plan. */
export function createPyramidPickView(
  opened: PyramidPart,
  world: CompiledWorldPack,
): PyramidPickView {
  const part = readPyramidPart(opened);
  const existing = views.get(opened);
  if (existing && existing.world === world) {
    return existing;
  }
  const resolve = readAssemblyResolver(world);
  check(part.worldPackId === world.id, 'Pyramid WorldPack mismatch');
  const rows = collectRows(part);
  const silhouettes = rows.objects.map((object) => {
    const { silhouette } = Reflect.apply(resolve, world, [
      {
        ...request(object),
        detail: 'coarse',
      },
    ]);
    const height =
      silhouette.type === 'rectangle'
        ? 0
        : silhouette.boxes.reduce((top, box) => Math.max(top, box.max[2]), -Infinity);
    check(height === object.height, 'Pyramid assembly height mismatch');
    return silhouette;
  });
  const result = { ...rows, world, silhouettes };
  // Only the library compiler guarantees a stable resolver across calls.
  if (getFastSilhouetteResolver(world)) {
    views.set(opened, result);
  }
  return result;
}

export function createPyramidView(opened: PyramidPart, world: CompiledWorldPack): PyramidView {
  const part = readPyramidPart(opened);
  check(part.worldPackId === world.id, 'Pyramid WorldPack mismatch');
  const rows = collectRows(part);
  const { model } = rows;
  const nodes: PackedNode[] = [];
  const landmarks: PackedLandmark[] = [];
  const chunks: ObjectChunk[] = [];
  const recipes: AssemblyRender[] = [];
  const silhouettes: AssemblySilhouette[] = [];
  const empty = createObjectColumns();
  const geometryRevision = part.ref.partId;
  for (const [rank, object] of rows.objects.entries()) {
    const { id, containerId, u, v, spanU, spanV, heightEnvelope, landmarkKind, attributes, ports } =
      object;
    const recipe = resolveAssemblyRender(world, request(object));
    check(recipe.actualHeight === object.height, 'Pyramid assembly height mismatch');
    recipes.push(recipe);
    silhouettes.push(coarseSilhouette(recipe));
    const entityIndex =
      landmarkKind === undefined
        ? nodes.push({ id, containerId, attributes, ports }) - 1
        : landmarks.push({ id, containerId, attributes, ports, kind: landmarkKind }) - 1;
    const kind = landmarkKind === undefined ? 'nodes' : 'landmarks';
    const fragmentIndex = model.regions[model.regionByRank[rank]!]!.fragmentIndex;
    // Every anchor is the exact lower corner, independent of world magnitude.
    const columns = drain(
      objectColumns([
        { entityIndex, fragmentIndex, u: 0, v: 0, baseZ: 0, spanU, spanV, heightEnvelope },
      ]),
    );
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

  const result = {
    ...rows,
    world,
    geometryRevision,
    nodes,
    landmarks,
    chunks,
    recipes,
    silhouettes,
  };
  known.add(result);
  return result;
}
