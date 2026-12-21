import { check, typedArrayLength } from '../guards.js';
import type { InstancePatch, RenderBackend, RenderChunk, VolumeBatch } from '../render/backend.js';
import { fitsVolumeCoordinate, MAX_VOLUME_COORDINATE } from '../render/limits.js';
import type { Bounds, Chunk, PackedNode, SceneSnapshot } from '../layout/snapshot.js';
import { lower, upper } from '../viewport/geometry.js';
import { OUTLINE_TINT, placementRequest, resolveAssemblyRender } from '../world/compile.js';
import type { CompiledWorldPack } from '../world/types.js';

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
  readonly region: number;
  readonly full: string;
  readonly coarse: string;
  readonly plan: string | PlanRun[];
  readonly decor: string | readonly string[];
  visible: number;
}

export interface ChunkInstances {
  readonly pages: InstancePage[];
  readonly portTops: Float64Array;
  readonly ordinals: Uint32Array | undefined;
}

export interface ObjectEntry {
  readonly region: number;
  readonly rank: number;
  readonly request: ReturnType<typeof placementRequest>;
  readonly u: number;
  readonly v: number;
  readonly z: number;
  readonly addresses: readonly [full: Address, coarse: Address, plan: Address];
  readonly mappedAttributes: ReadonlySet<string>;
}

export function makePage(id: string, rows: number, fallback?: string): Page {
  return {
    id,
    geometry: new Float64Array(rows * 6),
    attributes: new Float32Array(rows * 4),
    materials: fallback ? new Array<string>(rows).fill(fallback) : [],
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

interface PreparedRow extends Pick<ObjectEntry, 'request' | 'u' | 'v' | 'z'> {
  readonly record: PackedNode;
  rank: number;
  recipe: AssemblyRender;
}

export function prepareRows(
  snapshot: SceneSnapshot,
  chunk: Chunk,
  world: CompiledWorldPack,
  accents: ReadonlyMap<string, string>,
): PreparedRow[] {
  return (['nodes', 'landmarks'] as const).flatMap((kind) => {
    const col = chunk[kind];
    return Array.from({ length: typedArrayLength(col.entityIndex) }, (_, row) => {
      const index = col.entityIndex[row];
      const u = col.u[row];
      const v = col.v[row];
      const z = col.baseZ[row];
      const spanU = col.spanU[row];
      const spanV = col.spanV[row];
      const heightEnvelope = col.heightEnvelope[row];
      check(
        index !== undefined &&
          u !== undefined &&
          v !== undefined &&
          z !== undefined &&
          spanU !== undefined &&
          spanV !== undefined &&
          heightEnvelope !== undefined,
        'Invalid or detached snapshot chunk',
      );
      const record = snapshot[kind][index]!;
      const request = placementRequest(
        kind === 'landmarks' ? snapshot.landmarks[index]!.kind : undefined,
        [spanU, spanV],
        heightEnvelope,
        record.attributes,
        accents.get(record.containerId),
      );
      const rank = kind === 'nodes' ? index : snapshot.nodes.length + index;
      return {
        rank,
        recipe: resolveAssemblyRender(world, request),
        record,
        request,
        u,
        v,
        z,
      };
    });
  });
}

// Keep one permutation for volumes, decor, culling and patch addresses.
// Grid members never overlap. Preserve source order within each part.
// For direct scenes only reorder already rank-sorted rows by their plan layer.
export function groupRegionRows(
  rows: PreparedRow[],
  regionFor: ((rank: number) => number) | undefined,
  plan: Uint32Array | undefined,
): Uint32Array | undefined {
  if (!regionFor && !plan?.length) {
    return;
  }
  const key = (i: number) => (regionFor ? regionFor(rows[i]!.rank) : plan![i]!);
  let grouped = true;
  for (let i = 1; i < rows.length; i++) {
    if (!regionFor && rows[i - 1]!.rank > rows[i]!.rank) {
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

interface InstancePacking {
  readonly editable: boolean;
  readonly regionFor: ((rank: number) => number) | undefined;
  readonly order: Uint32Array | undefined;
  readonly ordered: PlanRun[];
  readonly put: (entry: ObjectEntry) => void;
  readonly register: (id: string, descriptor: RenderChunk) => void;
  readonly retain:
    ((first: number, end: number, region: number) => InstancePage | undefined) | undefined;
}

export function prepareInstances(
  rows: PreparedRow[],
  origin: Float64Array,
  chunkBounds: Bounds,
  fallback: string,
  prefix: string,
  { editable, put, register, regionFor, order, ordered, retain }: InstancePacking,
): InstancePage[] {
  const u0 = origin[0];
  const v0 = origin[1];
  check(u0 !== undefined && v0 !== undefined, 'Invalid or detached snapshot chunk');
  const originU = u0;
  const originV = v0;
  const pages: InstancePage[] = [];
  const grid = editable || !!regionFor;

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
  for (let start = 0; start < rows.length;) {
    const region = regionFor?.(rows[start]!.rank) ?? -1;
    let portCount = 0;
    let fullRows = 0;
    let maxHeightZ = 0;
    let end = start;
    while (
      end < rows.length &&
      end - start < INSTANCE_PAGE_SIZE &&
      (regionFor?.(rows[end]!.rank) ?? -1) === region
    ) {
      const row = rows[end]!;
      const count = row.record.ports.length;
      const capacity = row.recipe.maxBoxes;
      // An indivisible object over the port limit owns the entire page.
      if (end > start && portCount + count > PORTS_PER_PAGE) {
        break;
      }
      portCount += count;
      fullRows += capacity;
      if (grid) {
        maxHeightZ = Math.max(maxHeightZ, row.request.source.heightEnvelope);
      }
      end++;
    }
    const previous = retain?.(start, end, region);
    if (previous) {
      pages.push({ ...previous, first: start, end, visible: 0 });
      start = end;
      continue;
    }
    // Grid objects are grounded. Ports and unrelated pages sharing this
    // chunk may extend much higher and must not consume depth precision.
    const bounds = grid ? { ...chunkBounds, minZ: 0, maxHeightZ } : chunkBounds;
    // Inserting an earlier rank must not claim an unchanged page's IDs.
    const key = editable ? rows[start]!.rank : start;
    const fullPage = makePage(prefix + ':full:' + key, fullRows, fallback);
    const coarsePage = makePage(prefix + ':coarse:' + key, end - start, fallback);
    let plan: string | PlanRun[] = order ? [] : '';
    let offset = 0;
    for (let first = start; first < end;) {
      const next = runEnd(first, end);
      const planPage = makePage(prefix + ':plan:' + (order ? first : key), next - first, fallback);
      for (let i = first; i < next; i++) {
        const entry = rows[i]!;
        const { request, u, v, z, recipe } = entry;
        const capacity = recipe.maxBoxes;
        encode(fullPage, offset, 'full', u, v, z, recipe);
        encode(coarsePage, i - start, 'coarse', u, v, z, recipe);
        encode(planPage, i - first, 'plan', u, v, z, recipe);
        put({
          region,
          rank: entry.rank,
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
    const decor = prefix + ':decor:' + (editable ? key : pages.length);
    pages.push({
      first: start,
      end,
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
