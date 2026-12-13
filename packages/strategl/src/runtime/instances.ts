import { afterRead, type ReadSignal } from '../guards.js';
import type { InstancePatch, RenderBackend, RenderChunk, VolumeBatch } from '../render/backend.js';
import { fitsVolumeCoordinate, MAX_VOLUME_COORDINATE } from '../render/limits.js';
import type { Bounds, Chunk, PackedNode, SceneSnapshot } from '../layout/snapshot.js';
import { lower, upper } from '../viewport/geometry.js';
import { OUTLINE_TINT, resolveAssemblyRender } from '../world/compile.js';
import type { AssemblyRequest, AssemblySelection, CompiledWorldPack } from '../world/types.js';

export const SCENE_BOX = 'runtime-box';
const REPRESENTATIONS = ['full', 'coarse', 'plan'] as const;
export type Representation = (typeof REPRESENTATIONS)[number];
const INSTANCE_PAGE_SIZE = 64;
export const PORTS_PER_PAGE = 512;
export const VOLUME_ROWS_PER_BATCH = 24_576;
export type AssemblyRender = ReturnType<typeof resolveAssemblyRender>;

export interface Page {
  readonly id: string;
  readonly geometry: Float64Array;
  readonly attributes: Float32Array;
  readonly materials: string[];
}

interface Address {
  readonly page: Page;
  readonly offset: number;
  readonly capacity: number;
}

export interface InstanceEdit {
  readonly page: Page;
  readonly update: InstancePatch;
  readonly representation: Representation;
}

export interface PlanRun {
  readonly id: string;
  order: number;
}

export interface InstancePage {
  readonly first: number;
  readonly end: number;
  readonly portCount: number;
  readonly region: number;
  readonly full: string;
  readonly coarse: string;
  readonly plan: string | PlanRun[];
  readonly decor: string | readonly string[];
  visible: number;
}

export interface ObjectEntry {
  readonly region: number;
  readonly record: PackedNode;
  readonly request: AssemblyRequest & { readonly source: AssemblySelection };
  readonly u: number;
  readonly v: number;
  readonly z: number;
  readonly addresses: readonly [full: Address, coarse: Address, plan: Address];
  readonly mappedAttributes: ReadonlySet<string>;
}

export function makePage(id: string, rows: number, fallback: string): Page {
  return {
    id,
    geometry: new Float64Array(rows * 6),
    attributes: new Float32Array(rows * 4),
    materials: new Array<string>(rows).fill(fallback),
  };
}

export function encode(
  page: Page,
  offset: number,
  representation: Representation,
  u: number,
  v: number,
  baseZ: number,
  data: AssemblyRender,
): void {
  const {
    footprint: [scaleU, scaleV],
    height,
    emissive,
  } = data;

  function write(
    index: number,
    localU: number,
    localV: number,
    localZ: number,
    spanU: number,
    spanV: number,
    spanZ: number,
    material: string,
  ) {
    const g = index * 6;
    page.geometry[g] = localU;
    page.geometry[g + 1] = localV;
    page.geometry[g + 2] = localZ;
    page.geometry[g + 3] = spanU;
    page.geometry[g + 4] = spanV;
    page.geometry[g + 5] = spanZ;
    const tint = data.outlineMaterials.has(material) ? OUTLINE_TINT : data.accent;
    const a = index * 4;
    page.attributes[a] = tint[0];
    page.attributes[a + 1] = tint[1];
    page.attributes[a + 2] = tint[2];
    page.attributes[a + 3] = emissive;
    page.materials[index] = material;
  }

  const plan = representation === 'plan';
  if (plan || height === 0) {
    write(offset, u, v, plan ? 0 : baseZ, scaleU, scaleV, plan ? 1 : 0, data.flatPart.material);
    return;
  }
  const boxes = representation === 'coarse' ? data.coarseBoxes : data.boxes;
  for (let i = 0; i < boxes.length; i++) {
    const { min, max, material } = boxes[i]!;
    write(
      offset + i,
      u + min[0] * scaleU,
      v + min[1] * scaleV,
      baseZ + min[2] * height,
      (max[0] - min[0]) * scaleU,
      (max[1] - min[1]) * scaleV,
      (max[2] - min[2]) * height,
      material,
    );
  }
}

export function volumeFor(
  bounds: Bounds,
  originU: number,
  originV: number,
  page: Page,
  plan: boolean,
): VolumeBatch {
  function pageEdge(value: number, anchor: number, widen: (edge: number) => number): number {
    const local = value - anchor;
    if (!fitsVolumeCoordinate(local)) {
      return local;
    }
    // Cover both world-space rounding and local part offset + size rounding.
    // A world edge at zero can still have a nonzero local coordinate.
    const padded = widen(widen(value) - anchor);
    return Math.max(-MAX_VOLUME_COORDINATE, Math.min(MAX_VOLUME_COORDINATE, padded));
  }
  return {
    template: plan ? 'rectangle' : SCENE_BOX,
    material: page.materials,
    geometry: page.geometry,
    attributes: page.attributes,
    bounds: {
      minU: pageEdge(bounds.minU, originU, lower),
      minV: pageEdge(bounds.minV, originV, lower),
      maxU: pageEdge(bounds.maxU, originU, upper),
      maxV: pageEdge(bounds.maxV, originV, upper),
      minZ: plan ? 0 : pageEdge(bounds.minZ, 0, lower),
      maxHeightZ: plan ? 0 : pageEdge(bounds.maxHeightZ, 0, upper),
    },
  };
}

interface PreparedRow extends Pick<ObjectEntry, 'record' | 'request' | 'u' | 'v' | 'z'> {
  rank: number;
  recipe: AssemblyRender;
}

export function assemblyRequest(
  record: PackedNode,
  landmarkKind: string | undefined,
  spanU: number,
  spanV: number,
  heightEnvelope: number,
  accents: ReadonlyMap<string, string>,
  signal?: ReadSignal,
): ObjectEntry['request'] {
  const footprint = [spanU, spanV] as const;
  const accent = accents.get(afterRead(record.containerId, signal));
  return {
    source:
      landmarkKind === undefined
        ? { type: 'node', footprint, heightEnvelope }
        : { type: 'landmark', kind: landmarkKind, footprint, heightEnvelope },
    view: { mode: 'isometric' },
    attributes: afterRead(record.attributes, signal),
    ...(accent === undefined ? {} : { appearance: { accent } }),
  };
}

export function prepareRows(
  snapshot: SceneSnapshot,
  chunk: Chunk,
  world: CompiledWorldPack,
  accents: ReadonlyMap<string, string>,
  signal?: ReadSignal,
): PreparedRow[] {
  return (['nodes', 'landmarks'] as const).flatMap((kind) => {
    const col = chunk[kind];
    return Array.from(col.entityIndex, (index, row) => {
      const record = afterRead(snapshot[kind][index]!, signal);
      const request = assemblyRequest(
        record,
        kind === 'landmarks' ? afterRead(snapshot.landmarks[index]!.kind, signal) : undefined,
        col.spanU[row]!,
        col.spanV[row]!,
        col.heightEnvelope[row]!,
        accents,
        signal,
      );
      const rank = kind === 'nodes' ? index : snapshot.nodes.length + index;
      return {
        rank,
        recipe: afterRead(resolveAssemblyRender(world, request), signal),
        record,
        request,
        u: col.u[row]!,
        v: col.v[row]!,
        z: col.baseZ[row]!,
      };
    });
  });
}

// Keep one permutation for volumes, decor, culling and patch addresses.
// Grid members never overlap. Preserve source order within each part.
// For direct scenes only reorder already rank-sorted rows by their plan layer.
export function groupRegionRows(
  rows: PreparedRow[],
  regions: Int32Array | undefined,
  plan: Uint32Array | undefined,
): Uint32Array | undefined {
  if (!regions && !plan?.length) {
    return;
  }
  const key = (i: number) => (regions ? regions[rows[i]!.rank]! : plan![i]!);
  let grouped = true;
  for (let i = 1; i < rows.length; i++) {
    if (!regions && rows[i - 1]!.rank > rows[i]!.rank) {
      return;
    }
    grouped &&= key(i - 1) <= key(i);
  }
  if (!grouped) {
    const order = new Uint32Array(rows.length);
    for (let i = 0; i < order.length; i++) {
      order[i] = i;
    }
    return order.sort((a, b) => key(a) - key(b));
  }
}

export function* prepareInstances(
  rows: PreparedRow[],
  chunk: Chunk,
  fallback: string,
  prefix: string,
  byId: Map<string, ObjectEntry> | undefined,
  register: (id: string, descriptor: RenderChunk) => void,
  regionByRank: Int32Array | undefined,
  order: Uint32Array | undefined,
  ordered: PlanRun[],
  signal?: ReadSignal,
): Generator<void, InstancePage[]> {
  const originU = chunk.origin[0]!;
  const originV = chunk.origin[1]!;
  const pages: InstancePage[] = [];
  function fullCapacity(recipe: AssemblyRender): number {
    // Only editable scenes need stable offsets across stage changes.
    if (byId) {
      return recipe.maxBoxes;
    }
    return recipe.height === 0 ? 1 : recipe.boxes.length;
  }

  function install(page: Page, plan: boolean, bounds: Bounds) {
    register(page.id, {
      originU,
      originV,
      geometryRevision: 0,
      volumes: [volumeFor(bounds, originU, originV, page, plan)],
    });
  }

  // Split only plan batches. A page's source rows continue to share their
  // isometric pages, decorations and culling decisions.
  function runEnd(first: number, end: number): number {
    if (!order?.length) {
      return end;
    }
    let i = first + 1;
    while (i < end && order[i] === order[first]) {
      i++;
    }
    return i;
  }
  // Editable scenes install synchronously and keep their original patch pages.
  const limit = byId ? Infinity : VOLUME_ROWS_PER_BATCH;
  let remaining = limit;
  for (let start = 0; start < rows.length;) {
    const region = regionByRank?.[rows[start]!.rank] ?? -1;
    let portCount = 0;
    let pageRows = 0;
    let fullRows = 0;
    let maxHeightZ = 0;
    let end = start;
    while (
      end < rows.length &&
      end - start < INSTANCE_PAGE_SIZE &&
      (regionByRank?.[rows[end]!.rank] ?? -1) === region
    ) {
      const row = rows[end]!;
      const count = afterRead(row.record.ports.length, signal);
      const capacity = fullCapacity(row.recipe);
      const cost = capacity + 2; // One coarse row and one plan row.
      // An indivisible object over either limit owns the entire page.
      if (end > start && (portCount + count > PORTS_PER_PAGE || pageRows + cost > limit)) {
        break;
      }
      portCount += count;
      pageRows += cost;
      fullRows += capacity;
      if (regionByRank) {
        maxHeightZ = Math.max(maxHeightZ, row.request.source.heightEnvelope);
      }
      end++;
    }
    if (start > 0 && pageRows > remaining) {
      yield;
      remaining = limit;
    }
    remaining -= pageRows;
    // Grid objects are grounded. Ports and unrelated pages sharing this
    // chunk may extend much higher and must not consume depth precision.
    const bounds = regionByRank ? { ...chunk.bounds, minZ: 0, maxHeightZ } : chunk.bounds;
    const fullPage = makePage(prefix + ':full:' + start, fullRows, fallback);
    const coarsePage = makePage(prefix + ':coarse:' + start, end - start, fallback);
    let plan: string | PlanRun[] = order ? [] : '';
    let offset = 0;
    for (let first = start; first < end;) {
      const next = runEnd(first, end);
      const planPage = makePage(prefix + ':plan:' + first, next - first, fallback);
      for (let i = first; i < next; i++) {
        const entry = rows[i]!;
        const { record, request, u, v, z, recipe } = entry;
        const capacity = fullCapacity(recipe);
        encode(fullPage, offset, 'full', u, v, z, recipe);
        encode(coarsePage, i - start, 'coarse', u, v, z, recipe);
        encode(planPage, i - first, 'plan', u, v, z, recipe);
        byId?.set(afterRead(record.id, signal), {
          region,
          record,
          request,
          u,
          v,
          z,
          addresses: [
            { page: fullPage, offset, capacity },
            { page: coarsePage, offset: i - start, capacity: 1 },
            { page: planPage, offset: i - first, capacity: 1 },
          ],
          mappedAttributes: recipe.mappedAttributes,
        });
        offset += capacity;
      }
      install(planPage, true, bounds);
      if (typeof plan === 'string') {
        plan = planPage.id;
      } else {
        const run = {
          id: planPage.id,
          order: order?.[first] ?? rows[0]!.rank,
        };
        plan.push(run);
        ordered.push(run);
      }
      first = next;
    }
    install(fullPage, false, bounds);
    install(coarsePage, false, bounds);
    // Separate uploads still share one culling decision and one LOD price.
    const decor = prefix + ':decor:' + pages.length;
    pages.push({
      first: start,
      end,
      portCount,
      region,
      full: fullPage.id,
      coarse: coarsePage.id,
      plan,
      decor:
        portCount <= PORTS_PER_PAGE
          ? decor
          : Array.from(
              { length: Math.ceil(portCount / PORTS_PER_PAGE) },
              (_, i) => decor + ':' + i,
            ),
      visible: 0,
    });
    start = end;
  }
  return pages;
}

function sameRange<T>(a: ArrayLike<T>, offset: number, b: ArrayLike<T>): boolean {
  for (let i = 0; i < b.length; i++) {
    if (a[offset + i] !== b[i]) {
      return false;
    }
  }
  return true;
}

export function prepareInstanceEdits(
  world: CompiledWorldPack,
  target: ObjectEntry,
  resolved: AssemblyRender,
): InstanceEdit[] {
  const updates: InstanceEdit[] = [];
  const fallback = world.atlas.materials[0]!.id;
  for (const [i, representation] of REPRESENTATIONS.entries()) {
    const { page, offset, capacity } = target.addresses[i]!;
    const next = makePage(page.id, capacity, fallback);
    encode(next, 0, representation, target.u, target.v, target.z, resolved);
    diffPage(updates, page, next, representation, offset);
  }
  return updates;
}

export function diffPage(
  updates: InstanceEdit[],
  page: Page,
  next: Page,
  representation: Representation,
  offset = 0,
  batch = 0,
): void {
  const geometry = sameRange(page.geometry, offset * 6, next.geometry) ? undefined : next.geometry;
  const attributes = sameRange(page.attributes, offset * 4, next.attributes)
    ? undefined
    : next.attributes;
  const materials = sameRange(page.materials, offset, next.materials) ? undefined : next.materials;
  if (geometry || attributes || materials) {
    updates.push({
      page,
      representation,
      update: {
        batch,
        offset,
        ...(geometry && { geometry }),
        ...(attributes && { attributes }),
        ...(materials && { materials }),
      },
    });
  }
}

export function publishInstanceEdits(
  backend: Pick<RenderBackend, 'patchInstances'>,
  updates: readonly InstanceEdit[],
): void {
  for (const { page, update } of updates) {
    const { geometry, attributes, materials, offset } = update;
    backend.patchInstances(page.id, [update]);
    if (geometry) {
      page.geometry.set(geometry, offset * 6);
    }
    if (attributes) {
      page.attributes.set(attributes, offset * 4);
    }
    if (materials) {
      for (let i = 0; i < materials.length; i++) {
        page.materials[offset + i] = materials[i]!;
      }
    }
  }
}
