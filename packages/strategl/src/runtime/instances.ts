import type { InstancePatch, RenderBackend, RenderChunk, VolumeBatch } from '../render/backend.js';
import { fitsVolumeCoordinate, MAX_VOLUME_COORDINATE } from '../render/limits.js';
import type { Scalar } from '../layout/model.js';
import type { Chunk, PackedNode, SceneSnapshot } from '../layout/snapshot.js';
import { lower, upper } from '../viewport/geometry.js';
import { resolveAssemblyRender } from '../world/compile.js';
import type { AssemblyRequest, AssemblyTint, CompiledWorldPack } from '../world/types.js';

export const SCENE_BOX = 'runtime-box';
const REPRESENTATIONS = ['full', 'coarse', 'plan'] as const;
export type Representation = (typeof REPRESENTATIONS)[number];
export const INSTANCE_PAGE_SIZE = 64;
type AssemblyRender = ReturnType<typeof resolveAssemblyRender>;

interface Page {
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

interface InstanceEdit {
  readonly page: Page;
  readonly update: InstancePatch;
  readonly representation: Representation;
}

export interface ObjectEntry {
  readonly record: PackedNode;
  readonly request: AssemblyRequest;
  readonly u: number;
  readonly v: number;
  readonly z: number;
  readonly addresses: readonly [Address, Address, Address];
  readonly mappedAttributes: ReadonlySet<string>;
}

function makePage(id: string, rows: number, fallback: string): Page {
  return {
    id,
    geometry: new Float64Array(rows * 6),
    attributes: new Float32Array(rows * 4),
    materials: new Array<string>(rows).fill(fallback),
  };
}

function encode(
  page: Page,
  offset: number,
  representation: Representation,
  u: number,
  v: number,
  baseZ: number,
  data: AssemblyRender,
): void {
  const { assembly, boxes, boxTints, tints } = data;

  function write(index: number, geometry: number[], material: string, tint: AssemblyTint) {
    page.geometry.set(geometry, index * 6);
    page.attributes.set([...tint, assembly.emissive], index * 4);
    page.materials[index] = material;
  }

  if (boxes.length === 0) {
    const plan = representation === 'plan';
    write(
      offset,
      [u, v, plan ? 0 : baseZ, assembly.footprint[0], assembly.footprint[1], plan ? 1 : 0],
      assembly.parts[0]!.material,
      tints[0]!,
    );
    return;
  }
  const [scaleU, scaleV, scaleZ] = assembly.scale;
  for (let i = 0; i < boxes.length; i++) {
    const { min, max, material } = boxes[i]!;
    write(
      offset + i,
      [
        u + min[0] * scaleU,
        v + min[1] * scaleV,
        baseZ + min[2] * scaleZ,
        (max[0] - min[0]) * scaleU,
        (max[1] - min[1]) * scaleV,
        (max[2] - min[2]) * scaleZ,
      ],
      material,
      boxTints[i]!,
    );
  }
}

function representationRequest(request: AssemblyRequest, representation: Representation) {
  if (representation === 'full') {
    return request;
  }
  return representation === 'plan'
    ? { ...request, view: { mode: 'plan' as const } }
    : { ...request, detail: 'coarse' as const };
}

function volumeFor(chunk: Chunk, page: Page, plan: boolean): VolumeBatch {
  const { bounds, origin } = chunk;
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
      minU: pageEdge(bounds.minU, origin[0]!, lower),
      minV: pageEdge(bounds.minV, origin[1]!, lower),
      maxU: pageEdge(bounds.maxU, origin[0]!, upper),
      maxV: pageEdge(bounds.maxV, origin[1]!, upper),
      minZ: plan ? 0 : pageEdge(bounds.minZ, 0, lower),
      maxHeightZ: plan ? 0 : pageEdge(bounds.maxHeightZ, 0, upper),
    },
  };
}

export function prepareInstances(
  snapshot: SceneSnapshot,
  chunk: Chunk,
  world: CompiledWorldPack,
  accents: ReadonlyMap<string, string>,
  prefix: string,
  byId: Map<string, ObjectEntry>,
  register: (id: string, descriptor: RenderChunk) => void,
): Record<Representation, string[]> {
  const originU = chunk.origin[0]!;
  const originV = chunk.origin[1]!;
  const fallback = world.atlas.materials[0]!.id;
  const pages: Record<Representation, string[]> = { full: [], coarse: [], plan: [] };
  const rows = (['nodes', 'landmarks'] as const).flatMap((kind) => {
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
      return { record, request, u: col.u[row]!, v: col.v[row]!, z: col.baseZ[row]! };
    });
  });
  for (let start = 0; start < rows.length; start += INSTANCE_PAGE_SIZE) {
    const source = rows.slice(start, start + INSTANCE_PAGE_SIZE);
    const full = source.map(({ request }) => resolveAssemblyRender(world, request));
    const fullRows = full.reduce((count, row) => count + row.maxBoxes, 0);
    const fullPage = makePage(prefix + ':full:' + start, fullRows, fallback);
    const coarsePage = makePage(prefix + ':coarse:' + start, source.length, fallback);
    const planPage = makePage(prefix + ':plan:' + start, source.length, fallback);
    let offset = 0;
    for (let row = 0; row < source.length; row++) {
      const entry = source[row]!;
      const { record, request, u, v, z } = entry;
      const fullAssembly = full[row]!;
      const capacity = fullAssembly.maxBoxes;
      encode(fullPage, offset, 'full', u, v, z, fullAssembly);
      encode(
        coarsePage,
        row,
        'coarse',
        u,
        v,
        z,
        resolveAssemblyRender(world, representationRequest(request, 'coarse')),
      );
      encode(
        planPage,
        row,
        'plan',
        u,
        v,
        z,
        resolveAssemblyRender(world, representationRequest(request, 'plan')),
      );
      byId.set(record.id, {
        ...entry,
        addresses: [
          { page: fullPage, offset, capacity },
          { page: coarsePage, offset: row, capacity: 1 },
          { page: planPage, offset: row, capacity: 1 },
        ],
        mappedAttributes: fullAssembly.mappedAttributes,
      });
      offset += capacity;
    }
    for (const [i, page] of [fullPage, coarsePage, planPage].entries()) {
      const representation = REPRESENTATIONS[i]!;
      pages[representation].push(page.id);
      register(page.id, {
        originU,
        originV,
        geometryRevision: 0,
        volumes: [volumeFor(chunk, page, representation === 'plan')],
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
  key: string,
  value: Scalar,
): InstanceEdit[] {
  const updates: InstanceEdit[] = [];
  if (!target.mappedAttributes.has(key)) {
    return updates;
  }
  const fallback = world.atlas.materials[0]!.id;
  const edit = { key, value };
  for (const [i, representation] of REPRESENTATIONS.entries()) {
    const { page, offset, capacity } = target.addresses[i]!;
    const next = makePage(page.id, capacity, fallback);
    const resolved = resolveAssemblyRender(
      world,
      representationRequest(target.request, representation),
      edit,
    );
    encode(next, 0, representation, target.u, target.v, target.z, resolved);
    const geometry = sameRange(page.geometry, offset * 6, next.geometry)
      ? undefined
      : next.geometry;
    const attributes = sameRange(page.attributes, offset * 4, next.attributes)
      ? undefined
      : next.attributes;
    const materials = sameRange(page.materials, offset, next.materials)
      ? undefined
      : next.materials;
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
  return updates;
}

export function publishInstanceEdits(
  backend: RenderBackend,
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
