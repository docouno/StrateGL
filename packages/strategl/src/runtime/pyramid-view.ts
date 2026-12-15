import { check, isAttachedArrayBuffer } from '../guards.js';
import type { TargetSnapshot } from '../interaction/target-index.js';
import { createObjectColumns, objectColumns } from '../layout/columns.js';
import type { Container } from '../layout/model.js';
import type { PyramidAddress, PyramidObject, PyramidPart } from '../layout/pyramid.js';
import { readPyramidPart } from '../layout/pyramid-codec.js';
import type { InternalPyramidEntry, InternalPyramidPart } from '../layout/pyramid-format.js';
import type {
  Chunk,
  PackedFragment,
  PackedLandmark,
  PackedNode,
  SceneSnapshot,
} from '../layout/snapshot.js';
import type { RuntimeSummaryRegion, RuntimeSummaryTree } from './selector.js';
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
  readonly parts: ReadonlyMap<number, InternalPyramidPart>;
  readonly regionByPart: ReadonlyMap<number, number>;
  /** Physical depth excludes technical groups and direct leaves. */
  readonly fragmentDepths: Uint32Array;
  /** Address for a summary on the presented side, indexed by region. */
  readonly peakAddresses: readonly (PyramidAddress | null)[];
  /** Best available address for a resident ID between presentations. */
  addressAt(rank: number): PyramidAddress | undefined;
  readonly world: CompiledWorldPack;
  readonly model: RuntimeSummaryTree;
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
  readonly resolve: (object: PyramidObject) => AssemblyRender;
  evict(partId: number): void;
}

const views = new WeakMap<PyramidPart, PyramidPickView>();
const known = new WeakSet<PyramidView>();

export function isPyramidView(data: TargetSnapshot): data is PyramidView {
  return known.has(data as PyramidView);
}

export function assertPyramidAttached(view: PyramidPickView): void {
  check(isAttachedArrayBuffer(view.part.index.boxes.buffer), 'Detached pyramid index');
}

interface ProjectedRegion {
  readonly entry: InternalPyramidEntry;
  readonly parent: number;
  readonly children: number[];
  end: number;
}

interface ProjectedObject {
  readonly object: PyramidObject;
  readonly first: PyramidAddress;
  address: PyramidAddress;
  region: number;
}

// Keep each surviving entity column at its old local slot when possible.
// Only incoming rows and the tail past the new end fill the gaps. Page,
// keyboard and hit order all use the source records, never this permutation.
function compact(rows: ProjectedObject[], previous?: PyramidView): ProjectedObject[] {
  if (!previous || !rows.length) {
    return rows;
  }
  const slots = new Array<ProjectedObject>(rows.length);
  const displaced: ProjectedObject[] = [];
  const offset = rows[0]!.object.landmarkKind === undefined ? 0 : previous.nodes.length;
  for (const row of rows) {
    const rank = previous.ranks.get(row.object.id);
    if (
      rank !== undefined &&
      rank - offset < rows.length &&
      previous.objects[rank] === row.object
    ) {
      slots[rank - offset] = row;
    } else {
      displaced.push(row);
    }
  }
  let next = 0;
  for (let i = 0; i < slots.length; i++) {
    slots[i] ??= displaced[next++]!;
  }
  return slots;
}

/** Traverse the resident prefix in source order. The packet owning a summary
 * remains the parent, including after the next packet arrives. Only a
 * terminal contributes exact rows. No local ordinal survives this walk. */
function collectRows(
  part: InternalPyramidPart,
  resident?: ReadonlyMap<number, PyramidPart>,
  previous?: PyramidView,
) {
  const { version } = part.ref;
  const parts = new Map<number, InternalPyramidPart>();
  const regionByPart = new Map<number, number>();
  const tree: ProjectedRegion[] = [];
  const containers: Container[] = [];
  const fragments: PackedFragment[] = [];
  const primaries: number[] = [];
  const owners = new Map<string, number>();
  const peakAddresses: (PyramidAddress | null)[] = [];
  const peaks = new Map<string, ProjectedObject>();
  const nodes: ProjectedObject[] = [];
  const landmarks: ProjectedObject[] = [];
  function record(object: PyramidObject, address: PyramidAddress, region: number) {
    const known = peaks.get(object.id);
    if (known) {
      // The deepest known region witnesses the complete focus path. For a
      // hidden target prefer its exact row, then the peak nearest the root.
      known.region = region;
      if (address.source === 'object') {
        known.address = address;
      }
    } else {
      const row = { object, first: address, address, region };
      // A repeated ID can only follow its chain of promoted peaks.
      if (address.source === 'peak' || object.id === part.summary.peak?.id) {
        peaks.set(object.id, row);
      }
      (object.landmarkKind === undefined ? nodes : landmarks).push(row);
    }
  }

  const stack: { entry: InternalPyramidEntry; parent: number; row: number }[] = [
    { entry: part, parent: -1, row: 0 },
  ];
  while (stack.length) {
    const { entry, parent, row } = stack.pop()!;
    const i = tree.length;
    const {
      ref: { partId },
      summary,
    } = entry;
    tree.push({ entry, parent, children: [], end: i + 1 });
    regionByPart.set(partId, i);
    if (i === 0 || summary.kind === 'primary') {
      owners.set(summary.id, containers.length);
      containers.push({ id: summary.id, parentId: summary.parentId });
      fragments.push(summary.fragment);
      primaries.push(i);
    }
    const ancestor = tree[parent];
    if (ancestor) {
      ancestor.children.push(i);
    }
    if (ancestor && summary.peak) {
      const carrier = ancestor.entry.ref.partId;
      const address = Object.freeze({ version, partId: carrier, source: 'peak', row });
      record(summary.peak, address, i);
      peakAddresses.push(address);
    } else {
      peakAddresses.push(null);
    }
    const opened = resident?.get(partId);
    const packet = i === 0 ? part : opened && readPyramidPart(opened);
    if (packet) {
      parts.set(partId, packet);
      for (let j = packet.children.length - 1; j >= 0; j--) {
        stack.push({ entry: packet.children[j]!, parent: i, row: j });
      }
      const old = previous?.parts.get(partId) === packet ? previous : undefined;
      const priorRows = old?.model.regions[old.regionByPart.get(partId)!]!.rows;
      for (const [j, object] of packet.objects.entries()) {
        const address = priorRows
          ? old.addresses[priorRows[j]!]!
          : Object.freeze({ version, partId, source: 'object', row: j });
        record(object, address, i);
      }
    }
  }
  for (let i = tree.length - 1; i > 0; i--) {
    const region = tree[i]!;
    const parent = tree[region.parent]!;
    parent.end = Math.max(parent.end, region.end);
  }
  if (part.summary.peak) {
    peakAddresses[0] = peaks.get(part.summary.peak.id)!.first;
  }

  const ranks = new Map<string, number>();
  const objects: PyramidObject[] = [];
  const addresses: PyramidAddress[] = [];
  const first: PyramidAddress[] = [];
  const regionByRank = new Int32Array(nodes.length + landmarks.length);
  // Dense slots need only the node/landmark partition. The original source
  // rank remains on each object for plan ties, independent of packet order.
  for (const rows of [compact(nodes, previous), compact(landmarks, previous)]) {
    for (const item of rows) {
      const rank = objects.length;
      ranks.set(item.object.id, rank);
      regionByRank[rank] = item.region;
      objects.push(item.object);
      addresses.push(item.address);
      first.push(item.first);
    }
  }
  const fragmentDepths = new Uint32Array(fragments.length);
  const regions = tree.map(({ entry, parent, end, children }): RuntimeSummaryRegion => {
    const {
      summary,
      ref: { partId },
    } = entry;
    const packet = parts.get(partId);
    const fragmentIndex = owners.get(summary.id)!;
    if (parent >= 0 && summary.kind === 'primary') {
      const host = owners.get(summary.parentId!)!;
      fragmentDepths[fragmentIndex] = fragmentDepths[host]! + 1;
    }
    const peak = summary.peak;
    const rank = peak && ranks.get(peak.id)!;
    return {
      ...summary,
      partId,
      carrierId: parent < 0 ? partId : tree[parent]!.entry.ref.partId,
      fragmentIndex,
      peak:
        peak && rank !== null
          ? {
              ...peak,
              rank,
              fragmentIndex: owners.get(tree[regionByRank[rank]!]!.entry.summary.id)!,
              address: {
                chunk: rank,
                row: 0,
                kind: peak.landmarkKind === undefined ? 'nodes' : 'landmarks',
              },
            }
          : null,
      parent,
      end,
      children,
      rows: packet ? packet.objects.map((object) => ranks.get(object.id)!) : [],
      unloaded: !packet && (entry.childCount > 0 || summary.count > 0),
    };
  });
  const model: RuntimeSummaryTree = {
    regions,
    root: 0,
    regionByFragment: Int32Array.from(primaries),
    regionByRank,
    coarseOnly: true,
  };
  return {
    part,
    parts,
    regionByPart,
    fragmentDepths,
    model,
    containers,
    fragments,
    objects,
    ranks,
    addresses,
    peakAddresses,
    ...residency(parts, regionByPart, regions, addresses, first),
  };
}

// Keep the projection's accessors separate from the construction walk.
// An evicted packet must not survive through a captured stack or entry.
function residency(
  parts: Map<number, InternalPyramidPart>,
  regionByPart: ReadonlyMap<number, number>,
  regions: RuntimeSummaryRegion[],
  addresses: readonly PyramidAddress[],
  first: readonly PyramidAddress[],
) {
  return {
    addressAt(rank: number) {
      const exact = addresses[rank];
      const address = exact && parts.has(exact.partId) ? exact : first[rank];
      return address && parts.has(address.partId) ? address : undefined;
    },
    evict(partId: number) {
      if (parts.delete(partId)) {
        // Until the next successful draw inactive slots can still exist in
        // this projection. Detach all zero-copy views of the evicted packet.
        for (const child of regions[regionByPart.get(partId)!]!.children) {
          regions[child] = { ...regions[child]!, cells: [] };
        }
      }
    },
  };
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

/** Validate the physical height before a packet becomes resident. The
 * selected recipe lives only as long as its row and this installation. */
function createPyramidResolver(world: CompiledWorldPack) {
  const resolved = new WeakMap<PyramidObject, AssemblyRender>();
  return (object: PyramidObject): AssemblyRender => {
    let recipe = resolved.get(object);
    if (!recipe) {
      recipe = resolveAssemblyRender(world, request(object));
      check(recipe.actualHeight === object.height, 'Pyramid assembly height mismatch');
      resolved.set(object, recipe);
    }
    return recipe;
  };
}

export function createPyramidView(
  opened: PyramidPart,
  world: CompiledWorldPack,
  resident?: ReadonlyMap<number, PyramidPart>,
  previous?: PyramidView,
): PyramidView {
  const part = readPyramidPart(opened);
  check(part.worldPackId === world.id, 'Pyramid WorldPack mismatch');
  const resolve = previous?.resolve ?? createPyramidResolver(world);
  const rows = collectRows(part, resident, previous);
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
    const former = previous?.ranks.get(id);
    const old = former !== undefined && previous!.objects[former] === object ? former : undefined;
    const recipe = resolve(object);
    recipes.push(recipe);
    silhouettes.push(old === undefined ? coarseSilhouette(recipe) : previous!.silhouettes[old]!);
    const entityIndex = landmarkKind === undefined ? nodes.length : landmarks.length;
    if (landmarkKind === undefined) {
      nodes.push(
        old === undefined ? { id, containerId, attributes, ports } : previous!.nodes[old]!,
      );
    } else {
      landmarks.push(
        old === undefined
          ? { id, containerId, attributes, ports, kind: landmarkKind }
          : previous!.landmarks[old - previous!.nodes.length]!,
      );
    }
    const kind = landmarkKind === undefined ? 'nodes' : 'landmarks';
    const fragmentIndex = model.regions[model.regionByRank[rank]!]!.fragmentIndex;
    const chunk = old === undefined ? undefined : previous!.chunks[old];
    if (
      chunk &&
      chunk[kind].entityIndex[0] === entityIndex &&
      chunk[kind].fragmentIndex[0] === fragmentIndex
    ) {
      chunks.push(chunk);
      continue;
    }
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

  const result = {
    ...rows,
    world,
    geometryRevision,
    nodes,
    landmarks,
    chunks,
    recipes,
    resolve,
    silhouettes,
  };
  known.add(result);
  return result;
}
