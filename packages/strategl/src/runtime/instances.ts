import type { InstancePatch, RenderBackend, RenderChunk, VolumeBatch } from '../render/backend.js';
import { fitsVolumeCoordinate, MAX_VOLUME_COORDINATE } from '../render/limits.js';
import type { Bounds, Chunk, PackedNode, SceneSnapshot } from '../layout/snapshot.js';
import { lower, upper } from '../viewport/geometry.js';
import { OUTLINE_TINT, resolveAssemblyRender } from '../world/compile.js';
import type { AssemblyRequest, CompiledWorldPack } from '../world/types.js';

export const SCENE_BOX = 'runtime-box';
const REPRESENTATIONS = ['full', 'coarse', 'plan'] as const;
export type Representation = (typeof REPRESENTATIONS)[number];
const INSTANCE_PAGE_SIZE = 64;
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

export interface InstancePage {
  readonly first: number;
  readonly end: number;
  readonly region: number;
  readonly full: string;
  readonly coarse: string;
  readonly plan: string;
  order: number;
  visible: number;
}

export interface ObjectEntry {
  readonly region: number;
  readonly record: PackedNode;
  readonly request: AssemblyRequest;
  readonly u: number;
  readonly v: number;
  readonly z: number;
  readonly addresses: readonly [Address, Address, Address];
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
    // Keep numeric padding within the coordinate domain of a valid edge.
    return Math.max(-MAX_VOLUME_COORDINATE, Math.min(MAX_VOLUME_COORDINATE, widen(value) - anchor));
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
  fragment: number;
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
    return Array.from(col.entityIndex, (index, row) => {
      const record = snapshot[kind][index]!;
      const footprint = [col.spanU[row]!, col.spanV[row]!] as const;
      const heightEnvelope = col.heightEnvelope[row]!;
      const source =
        kind === 'landmarks'
          ? {
              type: 'landmark' as const,
              kind: snapshot.landmarks[index]!.kind,
              footprint,
              heightEnvelope,
            }
          : { type: 'node' as const, footprint, heightEnvelope };
      const accent = accents.get(record.containerId);
      const request: AssemblyRequest = {
        source,
        view: { mode: 'isometric' },
        attributes: record.attributes,
        ...(accent === undefined ? {} : { appearance: { accent } }),
      };
      const rank = kind === 'nodes' ? index : snapshot.nodes.length + index;
      return {
        rank,
        fragment: col.fragmentIndex[row]!,
        recipe: resolveAssemblyRender(world, request),
        record,
        request,
        u: col.u[row]!,
        v: col.v[row]!,
        z: col.baseZ[row]!,
      };
    });
  });
}

export function prepareInstances(
  rows: PreparedRow[],
  chunk: Chunk,
  fallback: string,
  prefix: string,
  byId: Map<string, ObjectEntry>,
  register: (id: string, descriptor: RenderChunk) => void,
  regionByFragment: Int32Array | undefined,
  ordered: InstancePage[] | undefined,
): InstancePage[] {
  const originU = chunk.origin[0]!;
  const originV = chunk.origin[1]!;
  const pages: InstancePage[] = [];
  for (let start = 0; start < rows.length;) {
    const region = regionByFragment?.[rows[start]!.fragment] ?? -1;
    let end = start + 1;
    while (
      end < rows.length &&
      end - start < INSTANCE_PAGE_SIZE &&
      (regionByFragment?.[rows[end]!.fragment] ?? -1) === region &&
      (!ordered || rows[end]!.rank === rows[end - 1]!.rank + 1)
    ) {
      end++;
    }
    const source = rows.slice(start, end);
    const fullRows = source.reduce((count, row) => count + row.recipe.maxBoxes, 0);
    const fullPage = makePage(prefix + ':full:' + start, fullRows, fallback);
    const coarsePage = makePage(prefix + ':coarse:' + start, source.length, fallback);
    const planPage = makePage(prefix + ':plan:' + start, source.length, fallback);
    let offset = 0;
    for (let row = 0; row < source.length; row++) {
      const entry = source[row]!;
      const { record, request, u, v, z, recipe } = entry;
      const capacity = recipe.maxBoxes;
      encode(fullPage, offset, 'full', u, v, z, recipe);
      encode(coarsePage, row, 'coarse', u, v, z, recipe);
      encode(planPage, row, 'plan', u, v, z, recipe);
      byId.set(record.id, {
        region,
        record,
        request,
        u,
        v,
        z,
        addresses: [
          { page: fullPage, offset, capacity },
          { page: coarsePage, offset: row, capacity: 1 },
          { page: planPage, offset: row, capacity: 1 },
        ],
        mappedAttributes: recipe.mappedAttributes,
      });
      offset += capacity;
    }
    const descriptor: InstancePage = {
      first: start,
      end,
      region,
      full: fullPage.id,
      coarse: coarsePage.id,
      plan: planPage.id,
      order: ordered ? source[0]!.rank : -1,
      visible: 0,
    };
    pages.push(descriptor);
    ordered?.push(descriptor);
    start = end;
    for (const page of [fullPage, coarsePage, planPage]) {
      register(page.id, {
        originU,
        originV,
        geometryRevision: 0,
        volumes: [volumeFor(chunk.bounds, originU, originV, page, page === planPage)],
      });
    }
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
        batch: 0,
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
