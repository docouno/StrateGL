import { afterRead, type ReadSignal } from '../guards.js';
import type {
  HighlightRole,
  HighlightTarget,
  InteractionTarget,
} from '../interaction/controller.js';
import {
  idAtSlot,
  recordAt,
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
import { resolveAssemblyOutline } from '../world/compile.js';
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
// Grid footprints have positive, integer sides.
const PLAN_EDGES = 4;
// Cap speculative geometry by segment count across both levels of detail.
const MAX_PENDING_SEGMENTS = 16_384;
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
  readonly target: HighlightTarget;
  contourRevision: number;
  readonly contours: Piece[];
  ground?: Map<number, ResourceId>;
  readonly decorations: Piece[];
  debugRows: number | undefined;
  readonly isoShapes: Map<AssemblyDetail, IsoShape>;
}

interface IsoProfile {
  readonly stage: string;
  readonly height: number;
  readonly flat: boolean;
}

interface IsoShape extends IsoProfile {
  revision: number;
  readonly piece: Piece;
}

interface Estimate {
  readonly count: number;
  contour: (IsoProfile & { segments: ArrayLike<number> }) | undefined;
}

export interface RuntimeHighlights {
  checkActive(): void;
  setFocusOrigin(id: string | null): void;
  sync(targets: readonly HighlightTarget[]): void;
  apply(changes: readonly (HighlightTarget | string)[]): void;
  patch(id: string, displayed?: AssemblyDetail): void;
  setDebug(flags: DebugFlags): void;
  append(
    chunk: number,
    mode: ViewMode,
    detail: AssemblyDetail,
    out: ResourceId[],
    offset: number,
  ): number;
  objectCost(id: string, detail: AssemblyDetail, mode: ViewMode, index: TargetIndex): number;
  knownFullCost(id: string, mode: ViewMode): number | undefined;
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
  owner?: ReadSignal,
): RuntimeHighlights {
  let debug = initialDebug;
  let disposed = false;
  let shapeRevision = 0;
  let nextPageId = 0;
  const field = world.fieldStyle({ mode: 'isometric' });
  const entries = new Map<string, Entry>();
  const pending = lod ? undefined : new Set<Entry>();
  // Hidden selections need no GPU resources until they first enter a view.
  const targets = lod ? new Map<string, HighlightTarget>() : undefined;
  const estimates = { coarse: new Map<string, Estimate>(), full: new Map<string, Estimate>() };
  const speculative = new Set<Estimate>();
  let pendingSegments = 0;
  let focusOrigin: string | null = null;
  const chunkPages = new Map<number, Map<string, Map<string, Page>>>();
  const dirty = new Set<Page>();
  const fragmentRows = lod
    ? undefined
    : Array.from(
        { length: afterRead(afterRead(snapshot.fragments, owner).length, owner) },
        () => [] as GroundPiece[],
      );
  if (fragmentRows) {
    const chunks = afterRead(snapshot.chunks, owner);
    const count = afterRead(chunks.length, owner);
    for (let ci = 0; ci < count; ci++) {
      const chunk = afterRead(chunks[ci]!, owner);
      const ground = afterRead(chunk.ground, owner);
      const fragments = afterRead(ground.fragmentIndex, owner);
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

  const lifetime = { throwIfAborted: checkActive };

  function perimeter(piece: GroundPiece, fragmentIndex: number): number[] {
    if (!piece.segments) {
      const segments: number[] = [];
      appendFragmentPerimeter(
        segments,
        afterRead(snapshot.origin, lifetime),
        recordAt(snapshot, 'chunks', piece.chunk, lifetime),
        recordAt(snapshot, 'fragments', fragmentIndex, lifetime),
        lifetime,
      );
      checkActive();
      piece.segments = segments;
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
    origin: ArrayLike<number>,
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
    const owner = address && recordAt(snapshot, 'chunks', address.chunk, lifetime);
    const columns = afterRead(owner?.[kind], lifetime);
    const row = address?.row ?? 0;
    const index = columns ? afterRead(columns.entityIndex, lifetime)[row]! : 0;
    const entity = recordAt(snapshot, kind, index, lifetime);
    const footprint = columns
      ? ([
          afterRead(columns.spanU, lifetime)[row]!,
          afterRead(columns.spanV, lifetime)[row]!,
        ] as const)
      : ([bounds.maxU - bounds.minU, bounds.maxV - bounds.minV] as const);
    const heightEnvelope = columns
      ? afterRead(columns.heightEnvelope, lifetime)[row]!
      : bounds.maxHeightZ;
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
      anchor: afterRead(owner?.origin, lifetime) ?? [bounds.minU, bounds.minV],
      kind,
      row,
      u: afterRead(columns?.u, lifetime)?.[row] ?? 0,
      v: afterRead(columns?.v, lifetime)?.[row] ?? 0,
      z: afterRead(columns?.baseZ, lifetime)?.[row] ?? 0,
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

  function resolveIso(object: ReturnType<typeof placement>, detail: AssemblyDetail) {
    return resolveAssemblyOutline(
      world,
      {
        source: object.source,
        attributes: object.attributes,
        view: { mode: 'isometric' },
        detail,
      },
      lifetime,
    );
  }

  function release(estimate: Estimate) {
    const contour = estimate.contour;
    if (contour) {
      speculative.delete(estimate);
      pendingSegments -= estimate.count;
      estimate.contour = undefined;
    }
    return contour;
  }

  function takeEstimate(id: string, detail: AssemblyDetail) {
    const estimate = estimates[detail].get(id);
    if (estimate) {
      estimates[detail].delete(id);
      return release(estimate);
    }
  }

  function rememberContour(
    id: string,
    detail: AssemblyDetail,
    { stage, height, flat }: IsoProfile,
    segments: ArrayLike<number>,
  ): void {
    const count = segments.length / SEGMENT_STRIDE;
    const estimate: Estimate = { count, contour: undefined };
    estimates[detail].set(id, estimate);
    // Keep cheap exact prices even when a rejected proposal fills the cache.
    if (count && count <= MAX_PENDING_SEGMENTS) {
      while (pendingSegments + count > MAX_PENDING_SEGMENTS) {
        release(speculative.values().next().value!);
      }
      estimate.contour = { stage, height, flat, segments };
      speculative.add(estimate);
      pendingSegments += count;
    }
  }

  function knownIsoCost(id: string, detail: AssemblyDetail): number | undefined {
    const entry = entries.get(id);
    const shape = entry?.isoShapes.get(detail);
    if (shape && shape.revision === entry!.contourRevision) {
      const { piece } = shape;
      return piece.page.slots.get(piece.row)!.length / SEGMENT_STRIDE;
    }
    return estimates[detail].get(id)?.count;
  }

  function contourCost(id: string, detail: 'plan' | AssemblyDetail, index?: TargetIndex): number {
    if (detail === 'plan') {
      return PLAN_EDGES;
    }
    const known = knownIsoCost(id, detail);
    if (known !== undefined) {
      return known;
    }
    const revision = shapeRevision;
    // A pending focus return may not yet be a registered target. Include
    // the path prefixes now so either stroke can use the same segments.
    const registered = targets?.get(id);
    const target = registered ?? (index && targetFor(index, id, lifetime));
    checkActive();
    if (!target || target.kind === 'container') {
      throw new Error('Expected an object highlight');
    }
    const object = placement(target);
    const shape = resolveIso(object, detail);
    const segments = isoSegments(object, shape.silhouette, true);
    if (revision === shapeRevision && registered === targets?.get(id)) {
      rememberContour(id, detail, shape, segments);
    }
    return segments.length / SEGMENT_STRIDE;
  }

  // Reading borrowed geometry may drop a target, change its role, or even
  // reinsert it with the same ID. Each registration owns its own pages.
  function current(entry: Entry): boolean {
    checkActive();
    return entries.get(entry.target.id) === entry;
  }

  function updateObject(
    entry: Entry,
    target: Exclude<HighlightTarget, { kind: 'container' }>,
    requested?: 'plan' | AssemblyDetail,
  ): void {
    const revision = entry.contourRevision;
    const object = placement(target);
    if (!current(entry) || revision !== entry.contourRevision) {
      return;
    }
    const { chunk, kind, row, anchor: origin, u, v, footprint } = object;
    const role = dominantRole(target);
    if (!entry.contours.length) {
      const segments: number[] = [];
      addPolyline(
        segments,
        footprintPath(u, v, 0, footprint[0], footprint[1]),
        true,
        role === 'focused' ? 'plan' : undefined,
      );
      entry.contours.push(write(chunk, kind, row, 'plan', role, segments, origin));
    }
    // Direct pages serve both detail levels. A LOD page only needs the
    // silhouette selected for this frame, even after the complete delivery.
    for (const detail of ['full', 'coarse'] as const) {
      if (requested && requested !== detail) {
        continue;
      }
      const shape = takeEstimate(target.id, detail) ?? resolveIso(object, detail);
      // A channel getter may already have updated both contours for this entry.
      if (!current(entry) || revision !== entry.contourRevision) {
        return;
      }
      const { stage, height, flat } = shape;
      const previous = entry.isoShapes.get(detail);
      if (previous?.stage === stage && previous.height === height && previous.flat === flat) {
        previous.revision = revision;
        continue;
      }
      const segments =
        'segments' in shape
          ? shape.segments
          : isoSegments(object, shape.silhouette, role === 'focused');
      let piece: Piece;
      if (previous) {
        piece = previous.piece;
        piece.page.slots.set(piece.row, segments);
        dirty.add(piece.page);
      } else {
        piece = write(chunk, kind, row, detail, role, segments, origin);
        entry.contours.push(piece);
      }
      entry.isoShapes.set(detail, { stage, height, flat, piece, revision });
    }
  }

  function writeDebug(entry: Entry, mode: ViewMode): void {
    const target = entry.target;
    if (target.kind === 'container' || !current(entry)) {
      return;
    }
    for (const { page } of entry.decorations) {
      if (page.variant === mode) {
        return;
      }
    }
    const flags = debug;
    const object = placement(target);
    const { chunk, kind, row, anchor: origin } = object;
    const segments = { outline: [] as number[], contact: [] as number[] };
    appendObjectDecor(segments, object, mode, field.contact.radiusWorld, false, flags, lifetime);
    if (!current(entry) || flags !== debug) {
      return;
    }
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

  function prepareDebug(entry: Entry): void {
    if (!lod && (debug.footprint || debug.ports || debug.origin)) {
      writeDebug(entry, 'plan');
      writeDebug(entry, 'isometric');
    }
  }

  function removeContours(entry: Entry): void {
    // A projected focus can return after its pages are gone. Move only the
    // current dashed geometry back into the bounded pool used for pricing.
    if (entry.target.id === focusOrigin && dominantRole(entry.target) === 'focused') {
      for (const [detail, shape] of entry.isoShapes) {
        if (shape.revision === entry.contourRevision) {
          const { page, row } = shape.piece;
          rememberContour(focusOrigin, detail, shape, page.slots.get(row)!);
        }
      }
    }
    remove(entry.contours);
  }

  function upsert(target: HighlightTarget): Entry {
    const previous = entries.get(target.id);
    if (previous && dominantRole(previous.target) === dominantRole(target)) {
      return previous;
    }
    if (previous) {
      pending?.delete(previous);
      removeContours(previous);
    }
    const entry: Entry = {
      target,
      contourRevision: 0,
      contours: [],
      decorations: previous?.decorations ?? [],
      debugRows: previous?.debugRows,
      isoShapes: new Map(),
    };
    entries.set(target.id, entry);
    pending?.add(entry);
    return entry;
  }

  function prepareDirect(entry: Entry): void {
    const { target } = entry;
    if (target.kind !== 'container') {
      updateObject(entry, target);
      prepareDebug(entry);
      return;
    }
    const role = dominantRole(target);
    for (const fragmentIndex of target.fragmentIndices) {
      for (const piece of fragmentRows![fragmentIndex]!) {
        const segments = perimeter(piece, fragmentIndex);
        const origin = recordAt(snapshot, 'chunks', piece.chunk, lifetime).origin;
        if (!current(entry)) {
          return;
        }
        if (segments.length > 0) {
          entry.contours.push(
            write(piece.chunk, 'ground', piece.row, 'container', role, segments, origin),
          );
        }
      }
    }
  }

  function register(target: HighlightTarget): void {
    targets?.set(target.id, target);
    if (!targets || entries.has(target.id)) {
      upsert(target);
    }
  }

  function forgetEstimate(id: string): void {
    takeEstimate(id, 'coarse');
    takeEstimate(id, 'full');
  }

  function drop(id: string): void {
    targets?.delete(id);
    if (id !== focusOrigin) {
      forgetEstimate(id);
    }
    const entry = entries.get(id);
    if (entry) {
      pending?.delete(entry);
      removeContours(entry);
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
    remaining: number,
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
      const flags = debug;
      const rows = gridDebugRows(placement(target), field.contact.radiusWorld, flags, lifetime);
      checkActive();
      if (entry && flags === debug && current(entry)) {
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
      const visible = visibleGround(fragment);
      if (layer === 'hover') {
        for (const { perimeter } of visible) {
          remaining -= (perimeter?.length ?? 0) / SEGMENT_STRIDE;
          if (remaining < 0) {
            return offset;
          }
        }
      }
      const pages = (entry.ground ??= new Map<number, ResourceId>());
      for (const { chunk, origin, perimeter } of visible) {
        if (!current(entry)) {
          return offset;
        }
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
    } else {
      if (mode === 'plan') {
        variant = 'plan';
      } else if (target.address) {
        const { chunk, kind, row } = target.address;
        const columns = afterRead(recordAt(snapshot, 'chunks', chunk, lifetime)[kind], lifetime);
        const rank =
          afterRead(columns.entityIndex, lifetime)[row]! +
          (kind === 'landmarks'
            ? afterRead(afterRead(snapshot.nodes, lifetime).length, lifetime)
            : 0);
        variant = view.detailAt(rank)!;
      } else {
        variant = 'coarse';
      }
      // Only one target can own the hover stroke. Price it before writing
      // any pages, including when a previously visible contour no longer fits.
      if (layer === 'hover') {
        const revision = entry.contourRevision;
        if (
          !current(entry) ||
          contourCost(target.id, variant) > remaining ||
          revision !== entry.contourRevision ||
          !current(entry)
        ) {
          return offset;
        }
      }
      if (
        !entry.contours.length ||
        (variant !== 'plan' && entry.isoShapes.get(variant)?.revision !== entry.contourRevision)
      ) {
        updateObject(entry, target, variant);
      }
    }
    if (!current(entry)) {
      return offset;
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
    remaining = Infinity,
  ): number {
    if (!targets?.size) {
      return offset;
    }
    // Iterate the smaller set. A collapsed region can hide a large selection.
    const { slots } = view.targets;
    if (slots.length < targets.size) {
      for (let i = 0; i < slots.length; i++) {
        const target = targets.get(idAtSlot(snapshot, slots[i]!, lifetime));
        if (target) {
          offset = visitTarget(target, view, mode, visibleGround, layer, out, offset, remaining);
        }
      }
    } else {
      for (const target of targets.values()) {
        if (view.targets.visible(target.id)) {
          offset = visitTarget(target, view, mode, visibleGround, layer, out, offset, remaining);
        }
      }
    }
    return offset;
  }

  function edit<T, U>(update: (value: T, option?: U) => void) {
    return (value: T, option?: U) => {
      try {
        checkActive();
        update(value, option);
        // Register the whole edit before reading any borrowed record. A
        // nested change can then cancel even entries we haven't built yet.
        if (pending) {
          for (const entry of pending) {
            pending.delete(entry);
            prepareDirect(entry);
          }
        }
        flush();
      } catch (error) {
        if (error !== RETIRED_HIGHLIGHTS) {
          throw error;
        }
      }
    };
  }

  return {
    checkActive,
    setFocusOrigin(id) {
      if (focusOrigin !== null && focusOrigin !== id && !targets?.has(focusOrigin)) {
        forgetEstimate(focusOrigin);
      }
      focusOrigin = id;
    },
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
    patch: edit((id: string, displayed?: AssemblyDetail) => {
      shapeRevision++;
      forgetEstimate(id);
      const entry = entries.get(id);
      if (entry && entry.target.kind !== 'container') {
        entry.contourRevision++;
        // Refresh required visible contours in the same edit. A hover
        // contour can change price and must wait for the next frame budget.
        if (
          !lod ||
          (displayed && entry.isoShapes.has(displayed) && dominantRole(entry.target) !== 'hovered')
        ) {
          updateObject(entry, entry.target, lod ? displayed : undefined);
        }
      }
    }),
    setDebug: edit((flags: DebugFlags) => {
      debug = flags;
      for (const entry of entries.values()) {
        remove(entry.decorations);
        entry.debugRows = undefined;
        prepareDebug(entry);
        if (debug !== flags) {
          break;
        }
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
      return contourCost(id, mode === 'plan' ? 'plan' : detail, index);
    },
    knownFullCost(id, mode) {
      return mode === 'plan' ? PLAN_EDGES : knownIsoCost(id, 'full');
    },
    appendLod(view, mode, visibleGround, layer, out, offset, remaining = Infinity) {
      if (remaining <= 0) {
        return offset;
      }
      if (
        layer === 'debug' &&
        (!(debug.ports || debug.footprint || debug.origin) ||
          visitLod(view, mode, visibleGround, layer, undefined, 0) > remaining)
      ) {
        return offset;
      }
      offset = visitLod(view, mode, visibleGround, layer, out, offset, remaining);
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
      focusOrigin = null;
      for (const id of entries.keys()) {
        drop(id);
      }
      targets?.clear();
      estimates.coarse.clear();
      estimates.full.clear();
      speculative.clear();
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
