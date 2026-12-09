import type { HighlightRole, HighlightTarget } from '../interaction/controller.js';
import type { SceneSnapshot } from '../layout/snapshot.js';
import type { PolylineBatch, RenderBackend, ResourceId } from '../render/backend.js';
import type { ViewMode } from '../viewport/geometry.js';
import type {
  AssemblyDetail,
  AssemblySource,
  CompiledWorldPack,
  WorldFieldStyle,
} from '../world/types.js';
import { appendFragmentPerimeter } from './ground.js';
import { addPolyline, appendObjectDecor, footprintPath, type DebugFlags } from './lines.js';
import { traceSilhouette } from './silhouette.js';

const PAGE_SIZE = 32;
const LAYERS = ['debugOutline', 'debugContact', 'hovered', 'selected', 'focused'] as const;

type Layer = (typeof LAYERS)[number];
type Variant = 'container' | 'plan' | 'full' | 'coarse' | 'isometric';

interface Page {
  readonly id: ResourceId;
  readonly chunk: number;
  readonly slots: Map<number, readonly number[]>;
  readonly siblings: Map<string, Page>;
  readonly group: string;
  readonly key: string;
  readonly layer: Layer;
  revision: number;
}

interface Piece {
  readonly page: Page;
  readonly row: number;
}

interface Entry {
  target: HighlightTarget;
  readonly contours: Piece[];
  readonly decorations: Piece[];
  readonly isoShapes: Map<AssemblyDetail, IsoShape>;
}

interface IsoShape {
  readonly stage: string;
  readonly height: number;
  readonly flat: boolean;
  readonly piece: Piece;
}

export interface RuntimeHighlights {
  sync(targets: readonly HighlightTarget[]): void;
  apply(changes: readonly (HighlightTarget | string)[]): void;
  patch(id: string): void;
  setDebug(flags: DebugFlags): void;
  append(chunk: number, mode: ViewMode, detail: AssemblyDetail, out: ResourceId[]): void;
  dispose(): void;
}

function stroke(field: WorldFieldStyle, layer: Layer): Omit<PolylineBatch, 'segments'> {
  if (layer === 'debugContact') {
    return { color: 'contact', widthUnit: 'css', width: field.contact.widthCss };
  }
  if (layer === 'debugOutline') {
    return { color: 'outline', widthUnit: 'css', width: field.outline.widthCss };
  }
  return {
    color: 'outline',
    widthUnit: 'css',
    width: layer === 'hovered' ? 1.5 : 3,
    ...(layer === 'focused' ? { dash: { onCss: 4, offCss: 2 } } : {}),
  };
}

function dominantRole(target: HighlightTarget): HighlightRole {
  return target.roles.includes('focused')
    ? 'focused'
    : target.roles.includes('selected')
      ? 'selected'
      : 'hovered';
}

export function createHighlights(
  backend: Pick<RenderBackend, 'setChunk' | 'setOverlay'>,
  snapshot: SceneSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  initialDebug: DebugFlags,
): RuntimeHighlights {
  let debug = initialDebug;
  let nextPageId = 0;
  const field = world.fieldStyle({ mode: 'isometric' });
  const entries = new Map<string, Entry>();
  const chunkPages = snapshot.chunks.map(() => new Map<string, Map<string, Page>>());
  const fragmentRows = snapshot.fragments.map(() => [] as { chunk: number; row: number }[]);
  const dirty = new Set<Page>();
  for (let ci = 0; ci < snapshot.chunks.length; ci++) {
    const fragments = snapshot.chunks[ci]!.ground.fragmentIndex;
    for (let row = 0; row < fragments.length; row++) {
      fragmentRows[fragments[row]!]!.push({ chunk: ci, row });
    }
  }

  function write(
    chunk: number,
    kind: string,
    row: number,
    variant: Variant,
    layer: Layer,
    segments: readonly number[],
  ): Piece {
    const groups = chunkPages[chunk]!;
    const group = variant + layer;
    let siblings = groups.get(group);
    if (!siblings) {
      siblings = new Map();
      groups.set(group, siblings);
    }
    const key = kind + Math.floor(row / PAGE_SIZE);
    let page = siblings.get(key);
    if (!page) {
      page = {
        id: namespace + nextPageId++,
        chunk,
        key,
        group,
        layer,
        siblings,
        slots: new Map(),
        revision: 0,
      };
      siblings.set(key, page);
    }
    page.slots.set(row, segments);
    dirty.add(page);
    return { page, row };
  }

  function remove(pieces: Piece[]): void {
    for (const { page, row } of pieces) {
      page.slots.delete(row);
      dirty.add(page);
    }
    pieces.length = 0;
  }

  function flush(): void {
    for (const page of dirty) {
      if (page.slots.size === 0) {
        if (page.revision > 0) {
          backend.setChunk(page.id, null);
        }
        page.siblings.delete(page.key);
        if (page.siblings.size === 0) {
          chunkPages[page.chunk]!.delete(page.group);
        }
        continue;
      }
      if (page.revision === 0) {
        const source = snapshot.chunks[page.chunk]!;
        backend.setChunk(page.id, {
          originU: source.origin[0]!,
          originV: source.origin[1]!,
          geometryRevision: 0,
          attributeRevision: 0,
        });
      }
      let length = 0;
      for (const slot of page.slots.values()) {
        length += slot.length;
      }
      const segments = new Float64Array(length);
      let offset = 0;
      // Concatenate only one bounded page. The backend compares its encoded
      // rows with the existing buffer and retains unchanged prefix/suffix rows.
      for (const slot of page.slots.values()) {
        segments.set(slot, offset);
        offset += slot.length;
      }
      backend.setOverlay(page.id, {
        revision: ++page.revision,
        dynamic: true,
        polylines: [{ ...stroke(field, page.layer), segments }],
      });
    }
    dirty.clear();
  }

  function placement(target: Exclude<HighlightTarget, { kind: 'container' }>) {
    const { chunk, kind, row } = target.address;
    const owner = snapshot.chunks[chunk]!;
    const columns = owner[kind];
    const entity = snapshot[kind][columns.entityIndex[row]!]!;
    const footprint = [columns.spanU[row]!, columns.spanV[row]!] as const;
    const heightEnvelope = columns.heightEnvelope[row]!;
    const source: AssemblySource =
      target.kind === 'node'
        ? { type: 'node', footprint, heightEnvelope }
        : { type: 'landmark', kind: target.landmarkKind, footprint, heightEnvelope };
    return {
      source,
      attributes: entity.attributes,
      footprint,
      ports: entity.ports,
      u: owner.origin[0]! + columns.u[row]!,
      v: owner.origin[1]! + columns.v[row]!,
      z: columns.baseZ[row]!,
    };
  }

  function updateIso(entry: Entry, target: Exclude<HighlightTarget, { kind: 'container' }>): void {
    const { chunk, kind, row } = target.address;
    const { source, attributes, u, v, z, footprint } = placement(target);
    const role = dominantRole(target);
    const dashView = role === 'focused' ? 'isometric' : undefined;
    for (const detail of ['full', 'coarse'] as const) {
      const { stage, scale, silhouette } = world.resolve({
        source,
        attributes,
        view: { mode: 'isometric' },
        detail,
      });
      const height = scale[2];
      const flat = silhouette.type === 'rectangle';
      const previous = entry.isoShapes.get(detail);
      if (previous?.stage === stage && previous.height === height && previous.flat === flat) {
        continue;
      }
      const segments: number[] = [];
      if (silhouette.type === 'rectangle') {
        addPolyline(segments, footprintPath(u, v, z, footprint[0], footprint[1]), true, dashView);
      } else {
        for (const contour of traceSilhouette(silhouette.boxes, u, v, z)) {
          addPolyline(segments, contour.points, contour.closed, dashView);
        }
      }
      let piece: Piece;
      if (previous) {
        piece = previous.piece;
        piece.page.slots.set(piece.row, segments);
        dirty.add(piece.page);
      } else {
        piece = write(chunk, kind, row, detail, role, segments);
        entry.contours.push(piece);
      }
      entry.isoShapes.set(detail, { stage, height, flat, piece });
    }
  }

  function updateDebug(entry: Entry): void {
    remove(entry.decorations);
    const target = entry.target;
    if (target.kind === 'container' || !(debug.footprint || debug.ports || debug.origin)) {
      return;
    }
    const object = placement(target);
    const { chunk, kind, row } = target.address;
    for (const mode of ['plan', 'isometric'] as const) {
      const segments = { outline: [] as number[], contact: [] as number[] };
      appendObjectDecor(segments, object, mode, field.contact.radiusWorld, false, debug);
      if (segments.outline.length > 0) {
        entry.decorations.push(write(chunk, kind, row, mode, 'debugOutline', segments.outline));
      }
      if (segments.contact.length > 0) {
        entry.decorations.push(write(chunk, kind, row, mode, 'debugContact', segments.contact));
      }
    }
  }

  function upsert(target: HighlightTarget): void {
    let entry = entries.get(target.id);
    if (entry && dominantRole(entry.target) === dominantRole(target)) {
      entry.target = target;
      return;
    }
    if (entry) {
      remove(entry.contours);
      entry.isoShapes.clear();
      entry.target = target;
    } else {
      entry = { target, contours: [], decorations: [], isoShapes: new Map() };
      entries.set(target.id, entry);
      updateDebug(entry);
    }
    const role = dominantRole(target);
    if (target.kind === 'container') {
      for (const fragmentIndex of target.fragmentIndices) {
        const fragment = snapshot.fragments[fragmentIndex]!;
        for (const { chunk, row } of fragmentRows[fragmentIndex]!) {
          const segments: number[] = [];
          appendFragmentPerimeter(segments, snapshot.origin, snapshot.chunks[chunk]!, fragment);
          if (segments.length > 0) {
            entry.contours.push(write(chunk, 'ground', row, 'container', role, segments));
          }
        }
      }
    } else {
      const { chunk, kind, row } = target.address;
      const { u, v, footprint } = placement(target);
      const segments: number[] = [];
      addPolyline(
        segments,
        footprintPath(u, v, 0, footprint[0], footprint[1]),
        true,
        role === 'focused' ? 'plan' : undefined,
      );
      entry.contours.push(write(chunk, kind, row, 'plan', role, segments));
      updateIso(entry, target);
    }
  }

  function drop(id: string): void {
    const entry = entries.get(id);
    if (entry) {
      remove(entry.contours);
      remove(entry.decorations);
      entries.delete(id);
    }
  }

  return {
    sync(targets: readonly HighlightTarget[]): void {
      const next = new Set(targets.map((target) => target.id));
      for (const id of entries.keys()) {
        if (!next.has(id)) {
          drop(id);
        }
      }
      for (const target of targets) {
        upsert(target);
      }
      flush();
    },
    apply(changes: readonly (HighlightTarget | string)[]): void {
      for (const change of changes) {
        if (typeof change === 'string') {
          drop(change);
        } else {
          upsert(change);
        }
      }
      flush();
    },
    patch(id: string): void {
      const entry = entries.get(id);
      if (entry && entry.target.kind !== 'container') {
        updateIso(entry, entry.target);
        flush();
      }
    },
    setDebug(flags: DebugFlags): void {
      debug = flags;
      for (const entry of entries.values()) {
        updateDebug(entry);
      }
      flush();
    },
    append(chunk: number, mode: ViewMode, detail: AssemblyDetail, out: ResourceId[]): void {
      const groups = chunkPages[chunk]!;
      if (groups.size === 0) {
        return;
      }
      const variantGroups =
        mode === 'plan' ? PLAN_GROUPS : detail === 'full' ? FULL_GROUPS : COARSE_GROUPS;
      for (const group of variantGroups) {
        const pages = groups.get(group);
        if (pages) {
          for (const page of pages.values()) {
            out.push(page.id);
          }
        }
      }
    },
    dispose(): void {
      for (const id of entries.keys()) {
        drop(id);
      }
      flush();
    },
  };
}

// Diagnostics in isometric stay the same when only the Assembly detail changes.
const PLAN_GROUPS = /* @__PURE__ */ LAYERS.flatMap((layer) => [
  'container' + layer,
  'plan' + layer,
]);
const FULL_GROUPS = /* @__PURE__ */ LAYERS.flatMap((layer) => [
  'container' + layer,
  'full' + layer,
  'isometric' + layer,
]);
const COARSE_GROUPS = /* @__PURE__ */ LAYERS.flatMap((layer) => [
  'container' + layer,
  'coarse' + layer,
  'isometric' + layer,
]);
