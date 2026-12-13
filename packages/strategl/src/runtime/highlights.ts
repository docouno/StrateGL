import type {
  HighlightRole,
  HighlightTarget,
  InteractionTarget,
} from '../interaction/controller.js';
import {
  idAtSlot,
  targetFor,
  type TargetCatalog,
  type TargetIndex,
} from '../interaction/target-index.js';
import type { PolylineBatch, RenderBackend, ResourceId } from '../render/backend.js';
import { SEGMENT_STRIDE } from '../render/descriptors.js';
import type { ViewMode } from '../viewport/geometry.js';
import type {
  AssemblyDetail,
  AssemblySilhouette,
  AssemblySource,
  CompiledWorldPack,
  WorldFieldStyle,
} from '../world/types.js';
import { appendFragmentPerimeter } from './ground.js';
import {
  addPolyline,
  appendObjectDecor,
  footprintPath,
  gridDebugRows,
  type DebugFlags,
} from './lines.js';
import type { RegionView } from './region-view.js';
import { traceSilhouette } from './silhouette.js';

const PAGE_SIZE = 32;
const LAYERS = ['debugOutline', 'debugContact', 'hovered', 'selected', 'focused'] as const;

// A borrowed record can synchronously replace the scene in the middle of
// an edit or a nested LOD price query. Only those two owners catch this token.
export const RETIRED_HIGHLIGHTS: Error = /* @__PURE__ */ new Error('Retired highlights');

type Layer = (typeof LAYERS)[number];
type Variant = 'container' | 'plan' | 'full' | 'coarse' | 'isometric';
type LodLayer = 'mandatory' | 'hover' | 'debug';
type LodView = Pick<RegionView, 'targets' | 'detailAt'>;

export interface GroundContour {
  readonly chunk: number;
  readonly origin: Float64Array;
  readonly perimeter: Float64Array | undefined;
}

type VisibleGround = (fragment: number) => readonly GroundContour[];

interface GroundPiece {
  readonly chunk: number;
  readonly row: number;
  segments?: number[];
}

interface Page {
  readonly id: ResourceId;
  readonly chunk: number;
  readonly origin: ArrayLike<number>;
  readonly slots: Map<number, ArrayLike<number>>;
  readonly siblings: Map<string, Page>;
  readonly group: string;
  readonly key: string;
  readonly layer: Layer;
  readonly variant: Variant;
  revision: number;
}

interface Piece {
  readonly page: Page;
  readonly row: number;
}

interface Entry {
  target: HighlightTarget;
  contourRevision: number;
  readonly contours: Piece[];
  ground?: Map<number, ResourceId>;
  readonly decorations: Piece[];
  debugRows: number | undefined;
  readonly isoShapes: Map<AssemblyDetail, IsoShape>;
}

interface IsoShape {
  readonly stage: string;
  readonly height: number;
  readonly flat: boolean;
  readonly piece: Piece;
}

export interface RuntimeHighlights {
  readonly shapeRevision: number;
  checkActive(): void;
  sync(targets: readonly HighlightTarget[]): void;
  apply(changes: readonly (HighlightTarget | string)[]): void;
  patch(id: string): void;
  setDebug(flags: DebugFlags): void;
  append(
    chunk: number,
    mode: ViewMode,
    detail: AssemblyDetail,
    out: ResourceId[],
    offset: number,
  ): number;
  objectCost(id: string, detail: AssemblyDetail, mode: ViewMode, index: TargetIndex): number;
  appendLod(
    view: LodView,
    mode: ViewMode,
    visibleGround: VisibleGround,
    layer: LodLayer,
    out: ResourceId[],
    offset: number,
    remaining?: number,
  ): number;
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
  snapshot: TargetCatalog,
  world: CompiledWorldPack,
  namespace: string,
  initialDebug: DebugFlags,
  lod = false,
): RuntimeHighlights {
  let debug = initialDebug;
  let disposed = false;
  let shapeRevision = 0;
  let nextPageId = 0;
  const field = world.fieldStyle({ mode: 'isometric' });
  const entries = new Map<string, Entry>();
  // Hidden selections need no GPU resources until they first enter a view.
  const targets = lod ? new Map<string, HighlightTarget>() : undefined;
  const estimates = { coarse: new Map<string, number>(), full: new Map<string, number>() };
  const chunkPages = new Map<number, Map<string, Map<string, Page>>>();
  const dirty = new Set<Page>();
  const fragmentRows = lod ? undefined : snapshot.fragments.map(() => [] as GroundPiece[]);
  if (fragmentRows) {
    for (let ci = 0; ci < snapshot.chunks.length; ci++) {
      const fragments = snapshot.chunks[ci]!.ground.fragmentIndex;
      for (let row = 0; row < fragments.length; row++) {
        fragmentRows[fragments[row]!]!.push({ chunk: ci, row });
      }
    }
  }

  function checkActive(): void {
    if (disposed) {
      throw RETIRED_HIGHLIGHTS;
    }
  }

  function perimeter(piece: GroundPiece, fragmentIndex: number): number[] {
    if (!piece.segments) {
      piece.segments = [];
      appendFragmentPerimeter(
        piece.segments,
        snapshot.origin,
        snapshot.chunks[piece.chunk]!,
        snapshot.fragments[fragmentIndex]!,
      );
      checkActive();
    }
    return piece.segments;
  }

  function write(
    chunk: number,
    kind: string,
    row: number,
    variant: Variant,
    layer: Layer,
    segments: ArrayLike<number>,
    origin: ArrayLike<number> = snapshot.chunks[chunk]!.origin,
  ): Piece {
    checkActive();
    let groups = chunkPages.get(chunk);
    if (!groups) {
      groups = new Map();
      chunkPages.set(chunk, groups);
    }
    const group = variant + layer;
    let siblings = groups.get(group);
    if (!siblings) {
      siblings = new Map();
      groups.set(group, siblings);
    }
    // A single LOD target can leave a chunk or become its only promoted object.
    // Keep its contour addressable without repacking adjacent selections on pan.
    const key = kind + (lod ? row : Math.floor(row / PAGE_SIZE));
    let page = siblings.get(key);
    if (!page) {
      page = {
        id: namespace + nextPageId++,
        chunk,
        origin,
        key,
        group,
        layer,
        variant,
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
    checkActive();
    for (const page of dirty) {
      if (page.slots.size === 0) {
        if (page.revision > 0) {
          backend.setChunk(page.id, null);
          checkActive();
        }
        page.siblings.delete(page.key);
        if (page.siblings.size === 0) {
          const groups = chunkPages.get(page.chunk)!;
          groups.delete(page.group);
          if (!groups.size) {
            chunkPages.delete(page.chunk);
          }
        }
        continue;
      }
      const revision = ++page.revision;
      if (revision === 1) {
        backend.setChunk(page.id, {
          originU: page.origin[0]!,
          originV: page.origin[1]!,
          geometryRevision: 0,
        });
        checkActive();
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
        revision,
        dynamic: true,
        polylines: [{ ...stroke(field, page.layer), segments }],
      });
    }
    dirty.clear();
  }

  function placement(target: Exclude<HighlightTarget | InteractionTarget, { kind: 'container' }>) {
    // A promoted object has its own local overlay page, anchored at its
    // physical corner. It never needs a row or a chunk from the final scene.
    const { bounds, address } = target;
    const kind = target.kind === 'node' ? 'nodes' : 'landmarks';
    const owner = address && snapshot.chunks[address.chunk]!;
    const columns = owner?.[kind];
    const row = address?.row ?? 0;
    const entity = snapshot[kind][columns ? columns.entityIndex[row]! : 0]!;
    const footprint = columns
      ? ([columns.spanU[row]!, columns.spanV[row]!] as const)
      : ([bounds.maxU - bounds.minU, bounds.maxV - bounds.minV] as const);
    const heightEnvelope = columns ? columns.heightEnvelope[row]! : bounds.maxHeightZ;
    const source: AssemblySource =
      target.kind === 'node'
        ? { type: 'node', footprint, heightEnvelope }
        : { type: 'landmark', kind: target.landmarkKind, footprint, heightEnvelope };
    const attributes = entity.attributes;
    checkActive();
    const ports = entity.ports;
    checkActive();
    return {
      source,
      attributes,
      footprint,
      ports,
      chunk: address?.chunk ?? -1,
      anchor: owner?.origin ?? [bounds.minU, bounds.minV],
      kind,
      row,
      u: columns?.u[row] ?? 0,
      v: columns?.v[row] ?? 0,
      z: columns?.baseZ[row] ?? 0,
    };
  }

  function isoSegments(
    object: ReturnType<typeof placement>,
    silhouette: AssemblySilhouette,
    dashed: boolean,
  ): number[] {
    const { u, v, z, footprint } = object;
    const dashView = dashed ? 'isometric' : undefined;
    const segments: number[] = [];
    if (silhouette.type === 'rectangle') {
      addPolyline(segments, footprintPath(u, v, z, footprint[0], footprint[1]), true, dashView);
    } else {
      for (const contour of traceSilhouette(silhouette.boxes, u, v, z)) {
        addPolyline(segments, contour.points, contour.closed, dashView);
      }
    }
    return segments;
  }

  function updateIso(entry: Entry, target: Exclude<HighlightTarget, { kind: 'container' }>): void {
    const revision = ++entry.contourRevision;
    const object = placement(target);
    const { chunk, kind, row, anchor: origin } = object;
    const role = dominantRole(target);
    for (const detail of ['full', 'coarse'] as const) {
      // The overview only ever shows the coarse silhouette. A complete
      // delivery gets its own binding with addressable detail pages.
      if (target.address === null && detail === 'full') {
        continue;
      }
      const { stage, scale, silhouette } = world.resolve({
        source: object.source,
        attributes: object.attributes,
        view: { mode: 'isometric' },
        detail,
      });
      checkActive();
      // A channel getter may already have updated both contours for this entry.
      if (revision !== entry.contourRevision || entries.get(target.id) !== entry) {
        return;
      }
      const height = scale[2];
      const flat = silhouette.type === 'rectangle';
      const previous = entry.isoShapes.get(detail);
      if (previous?.stage === stage && previous.height === height && previous.flat === flat) {
        continue;
      }
      const segments = isoSegments(object, silhouette, role === 'focused');
      let piece: Piece;
      if (previous) {
        piece = previous.piece;
        piece.page.slots.set(piece.row, segments);
        dirty.add(piece.page);
      } else {
        piece = write(chunk, kind, row, detail, role, segments, origin);
        entry.contours.push(piece);
      }
      entry.isoShapes.set(detail, { stage, height, flat, piece });
    }
  }

  function writeDebug(entry: Entry, mode: ViewMode): void {
    const target = entry.target;
    if (target.kind === 'container') {
      return;
    }
    for (const { page } of entry.decorations) {
      if (page.variant === mode) {
        return;
      }
    }
    const object = placement(target);
    const { chunk, kind, row, anchor: origin } = object;
    const segments = { outline: [] as number[], contact: [] as number[] };
    appendObjectDecor(segments, object, mode, field.contact.radiusWorld, false, debug);
    checkActive();
    if (segments.outline.length > 0) {
      entry.decorations.push(
        write(chunk, kind, row, mode, 'debugOutline', segments.outline, origin),
      );
    }
    if (segments.contact.length > 0) {
      entry.decorations.push(
        write(chunk, kind, row, mode, 'debugContact', segments.contact, origin),
      );
    }
  }

  function updateDebug(entry: Entry): void {
    remove(entry.decorations);
    entry.debugRows = undefined;
    if (!lod && (debug.footprint || debug.ports || debug.origin)) {
      writeDebug(entry, 'plan');
      writeDebug(entry, 'isometric');
    }
  }

  function upsert(target: HighlightTarget): Entry {
    let entry = entries.get(target.id);
    if (entry && dominantRole(entry.target) === dominantRole(target)) {
      entry.target = target;
      return entry;
    }
    if (entry) {
      remove(entry.contours);
      entry.isoShapes.clear();
      entry.ground?.clear();
      entry.target = target;
    } else {
      entry = {
        target,
        contourRevision: 0,
        contours: [],
        decorations: [],
        debugRows: undefined,
        isoShapes: new Map(),
      };
      entries.set(target.id, entry);
      forgetEstimate(target.id);
      updateDebug(entry);
    }
    const role = dominantRole(target);
    if (target.kind === 'container') {
      if (!fragmentRows) {
        return entry;
      }
      for (const fragmentIndex of target.fragmentIndices) {
        for (const piece of fragmentRows[fragmentIndex]!) {
          const segments = perimeter(piece, fragmentIndex);
          if (segments.length > 0) {
            entry.contours.push(
              write(piece.chunk, 'ground', piece.row, 'container', role, segments),
            );
          }
        }
      }
    } else {
      const { chunk, kind, row, anchor: origin, u, v, footprint } = placement(target);
      const segments: number[] = [];
      addPolyline(
        segments,
        footprintPath(u, v, 0, footprint[0], footprint[1]),
        true,
        role === 'focused' ? 'plan' : undefined,
      );
      entry.contours.push(write(chunk, kind, row, 'plan', role, segments, origin));
      updateIso(entry, target);
    }
    return entry;
  }

  function register(target: HighlightTarget): void {
    targets?.set(target.id, target);
    if (!targets || entries.has(target.id)) {
      upsert(target);
    }
  }

  function forgetEstimate(id: string): void {
    estimates.coarse.delete(id);
    estimates.full.delete(id);
  }

  function drop(id: string): void {
    targets?.delete(id);
    forgetEstimate(id);
    const entry = entries.get(id);
    if (entry) {
      remove(entry.contours);
      remove(entry.decorations);
      entries.delete(id);
    }
  }

  function visitTarget(
    target: HighlightTarget,
    view: LodView,
    mode: ViewMode,
    visibleGround: VisibleGround,
    layer: LodLayer,
    out: ResourceId[] | undefined,
    offset: number,
  ): number {
    if (!out) {
      // Price the entire diagnostic layer before generating any of its strokes.
      if (target.kind === 'container') {
        return offset;
      }
      const entry = entries.get(target.id);
      if (entry?.debugRows !== undefined) {
        return offset + entry.debugRows;
      }
      const rows = gridDebugRows(placement(target), field.contact.radiusWorld, debug);
      checkActive();
      if (entry) {
        entry.debugRows = rows;
      }
      return offset + rows;
    }
    if (layer !== 'debug' && (layer === 'hover') !== (dominantRole(target) === 'hovered')) {
      return offset;
    }
    const entry = entries.get(target.id) ?? upsert(target);
    if (target.kind === 'container') {
      if (layer === 'debug') {
        return offset;
      }
      // A grid container has one primary. Share its clipped field segments
      // and upload a contour only when its chunk first enters the view.
      const fragment = target.fragmentIndices[0]!;
      const pages = (entry.ground ??= new Map<number, ResourceId>());
      for (const { chunk, origin, perimeter } of visibleGround(fragment)) {
        if (!perimeter) {
          continue;
        }
        let id = pages.get(chunk);
        if (id === undefined) {
          const piece = write(
            chunk,
            'ground',
            fragment,
            'container',
            dominantRole(target),
            perimeter,
            origin,
          );
          entry.contours.push(piece);
          id = piece.page.id;
          pages.set(chunk, id);
        }
        out[offset++] = id;
      }
      return offset;
    }
    let variant: Variant = mode;
    if (layer === 'debug') {
      if (entry.debugRows === 0) {
        return offset;
      }
      writeDebug(entry, mode);
    } else if (mode === 'isometric') {
      if (target.address === null) {
        variant = 'coarse';
      } else {
        const { chunk, kind, row } = target.address;
        const rank =
          snapshot.chunks[chunk]![kind].entityIndex[row]! +
          (kind === 'landmarks' ? snapshot.nodes.length : 0);
        variant = view.detailAt(rank)!;
      }
    }
    for (const { page } of layer === 'debug' ? entry.decorations : entry.contours) {
      if (page.variant === variant) {
        out[offset++] = page.id;
      }
    }
    return offset;
  }

  function visitLod(
    view: LodView,
    mode: ViewMode,
    visibleGround: VisibleGround,
    layer: LodLayer,
    out: ResourceId[] | undefined,
    offset: number,
  ): number {
    if (!targets?.size) {
      return offset;
    }
    // Iterate the smaller set. A collapsed region can hide a large selection.
    const { slots } = view.targets;
    if (slots.length < targets.size) {
      for (let i = 0; i < slots.length; i++) {
        const target = targets.get(idAtSlot(snapshot, slots[i]!));
        checkActive();
        if (target) {
          offset = visitTarget(target, view, mode, visibleGround, layer, out, offset);
        }
      }
    } else {
      for (const target of targets.values()) {
        if (view.targets.visible(target.id)) {
          offset = visitTarget(target, view, mode, visibleGround, layer, out, offset);
        }
      }
    }
    return offset;
  }

  function edit<T>(update: (value: T) => void): (value: T) => void {
    return (value) => {
      try {
        checkActive();
        update(value);
        flush();
      } catch (error) {
        if (error !== RETIRED_HIGHLIGHTS) {
          throw error;
        }
      }
    };
  }

  return {
    get shapeRevision() {
      return shapeRevision;
    },
    checkActive,
    sync: edit((incoming: readonly HighlightTarget[]) => {
      const next = new Set(incoming.map((target) => target.id));
      for (const id of (targets ?? entries).keys()) {
        if (!next.has(id)) {
          drop(id);
        }
      }
      for (const target of incoming) {
        register(target);
      }
    }),
    apply: edit((changes: readonly (HighlightTarget | string)[]) => {
      for (const change of changes) {
        if (typeof change === 'string') {
          drop(change);
        } else {
          register(change);
        }
      }
    }),
    patch: edit((id: string) => {
      shapeRevision++;
      forgetEstimate(id);
      const entry = entries.get(id);
      if (entry && entry.target.kind !== 'container') {
        updateIso(entry, entry.target);
      }
    }),
    setDebug: edit((flags: DebugFlags) => {
      debug = flags;
      for (const entry of entries.values()) {
        updateDebug(entry);
      }
    }),
    append(chunk, mode, detail, out, offset) {
      const groups = chunkPages.get(chunk);
      if (!groups) {
        return offset;
      }
      const variantGroups = mode === 'plan' ? PLAN_GROUPS : ISO_GROUPS;
      for (const group of variantGroups) {
        const pages = groups.get(group);
        if (pages) {
          for (const page of pages.values()) {
            if ((page.variant === 'full' || page.variant === 'coarse') && page.variant !== detail) {
              continue;
            }
            out[offset++] = page.id;
          }
        }
      }
      return offset;
    },
    objectCost(id, detail, mode, index) {
      // The pack's outline is opaque. Focus only adds dashes, never segments.
      if (mode === 'plan') {
        // Grid footprints have positive, integer sides.
        return 4;
      }
      const piece = entries.get(id)?.isoShapes.get(detail)?.piece;
      if (piece) {
        return piece.page.slots.get(piece.row)!.length / SEGMENT_STRIDE;
      }
      const costs = estimates[detail];
      let count = costs.get(id);
      if (count === undefined) {
        const revision = shapeRevision;
        // The target may be a pending focus return or a selection in a
        // deferred branch. Resolve its contour without touching the backend.
        const target = targets?.get(id) ?? targetFor(index, id)!;
        checkActive();
        if (target.kind === 'container') {
          throw new Error('Expected an object highlight');
        }
        const object = placement(target);
        const { silhouette } = world.resolve({
          source: object.source,
          attributes: object.attributes,
          view: { mode: 'isometric' },
          detail,
        });
        checkActive();
        count = isoSegments(object, silhouette, false).length / SEGMENT_STRIDE;
        if (revision === shapeRevision) {
          costs.set(id, count);
        }
      }
      return count;
    },
    appendLod(view, mode, visibleGround, layer, out, offset, remaining = Infinity) {
      if (
        layer === 'debug' &&
        (!(debug.ports || debug.footprint || debug.origin) ||
          visitLod(view, mode, visibleGround, layer, undefined, 0) > remaining)
      ) {
        return offset;
      }
      offset = visitLod(view, mode, visibleGround, layer, out, offset);
      if (dirty.size) {
        flush();
      }
      return offset;
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      for (const id of entries.keys()) {
        drop(id);
      }
      targets?.clear();
      estimates.coarse.clear();
      estimates.full.clear();
      // Include pages already detached from an entry by an interrupted edit.
      for (const page of dirty) {
        if (page.revision > 0) {
          backend.setChunk(page.id, null);
        }
      }
      dirty.clear();
      chunkPages.clear();
    },
  };
}

// Diagnostics in isometric stay the same when only the Assembly detail changes.
const PLAN_GROUPS = /* @__PURE__ */ LAYERS.flatMap((layer) => [
  'container' + layer,
  'plan' + layer,
]);
const ISO_GROUPS = /* @__PURE__ */ LAYERS.flatMap((layer) => [
  'container' + layer,
  'full' + layer,
  'coarse' + layer,
  'isometric' + layer,
]);
