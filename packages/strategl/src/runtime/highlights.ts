import { check, typedArrayLength } from '../guards.js';
import type {
  HighlightRole,
  HighlightTarget,
  InteractionTarget,
} from '../interaction/controller.js';
import { idAtSlot, targetFor, type TargetIndex } from '../interaction/target-index.js';
import type { SceneSnapshot } from '../layout/snapshot.js';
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
import { addPolyline, appendObjectDecor, footprintPath, type DebugFlags } from './lines.js';
import type { RegionView } from './region-view.js';
import { traceSilhouette } from './silhouette.js';

const PAGE_SIZE = 32;
const MAX_RECOVERY_STEPS = 32;
const LAYERS = ['debugOutline', 'debugContact', 'hovered', 'selected', 'focused'] as const;

type Layer = (typeof LAYERS)[number];
type Variant = 'container' | 'plan' | 'full' | 'coarse' | 'isometric';
type LodLayer = 'mandatory' | 'hover' | 'debug';
type LodView = Pick<RegionView, 'targets' | 'detailAt'>;

export interface GroundContour {
  readonly chunk: number;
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
  readonly contours: Piece[];
  ground?: Map<number, ResourceId>;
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
  snapshot: SceneSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  initialDebug: DebugFlags,
  lod = false,
): RuntimeHighlights {
  let debug = initialDebug;
  let nextPageId = 0;
  let disposed = false;
  let busy = false;
  let patchEpoch = 0;
  let pending: (() => void)[] | undefined;
  const field = world.fieldStyle({ mode: 'isometric' });
  const entries = new Map<string, Entry>();
  // Hidden selections need no GPU resources until they first enter a view.
  const targets = lod ? new Map<string, HighlightTarget>() : undefined;
  const estimates = { coarse: new Map<string, number>(), full: new Map<string, number>() };
  const chunkPages = Array.from(
    { length: snapshot.chunks.length },
    () => new Map<string, Map<string, Page>>(),
  );
  const dirty = new Set<Page>();
  const fragmentRows = lod
    ? undefined
    : Array.from({ length: snapshot.fragments.length }, () => [] as GroundPiece[]);
  if (fragmentRows) {
    for (let ci = 0; ci < snapshot.chunks.length; ci++) {
      const fragments = snapshot.chunks[ci]!.ground.fragmentIndex;
      for (let row = 0, count = typedArrayLength(fragments); row < count; row++) {
        fragmentRows[fragments[row]!]!.push({ chunk: ci, row });
      }
    }
  }

  function checkChunkOrigin(chunk: number): void {
    const origin = snapshot.chunks[chunk]!.origin;
    check(origin[0] !== undefined && origin[1] !== undefined, 'Invalid or detached snapshot chunk');
  }

  function perimeter(piece: GroundPiece, fragmentIndex: number): number[] {
    if (!piece.segments) {
      const segments: number[] = [];
      appendFragmentPerimeter(
        segments,
        snapshot.origin,
        snapshot.chunks[piece.chunk]!,
        snapshot.fragments[fragmentIndex]!,
      );
      piece.segments = segments;
    } else {
      checkChunkOrigin(piece.chunk);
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
  ): Piece {
    const groups = chunkPages[chunk]!;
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

  function prunePieces(pieces: Piece[], page: Page): void {
    let writeIndex = 0;
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!;
      if (piece.page !== page) {
        pieces[writeIndex++] = piece;
      }
    }
    pieces.length = writeIndex;
  }

  function hasPage(pieces: readonly Piece[], page: Page): boolean {
    for (let i = 0; i < pieces.length; i++) {
      if (pieces[i]!.page === page) {
        return true;
      }
    }
    return false;
  }

  function evictEntry(id: string, entry: Entry): void {
    remove(entry.contours);
    remove(entry.decorations);
    entry.isoShapes.clear();
    entry.ground?.clear();
    entries.delete(id);
    forgetEstimate(id);
  }

  function rollbackFailedPage(page: Page, unregister: boolean): void {
    const isContour = page.layer !== 'debugOutline' && page.layer !== 'debugContact';
    for (const [id, entry] of entries) {
      if (isContour) {
        if (!hasPage(entry.contours, page)) {
          continue;
        }
        if (lod && entry.target.kind === 'container') {
          for (let i = 0; i < entry.contours.length; i++) {
            const piece = entry.contours[i]!;
            if (piece.page === page) {
              page.slots.delete(piece.row);
              dirty.add(page);
            }
          }
          prunePieces(entry.contours, page);
          if (entry.ground) {
            for (const [chunk, pageId] of entry.ground) {
              if (pageId === page.id) {
                entry.ground.delete(chunk);
              }
            }
          }
        } else {
          evictEntry(id, entry);
        }
      } else if (hasPage(entry.decorations, page)) {
        for (let i = 0; i < entry.decorations.length; i++) {
          const piece = entry.decorations[i]!;
          if (piece.page === page) {
            page.slots.delete(piece.row);
            dirty.add(page);
          }
        }
        prunePieces(entry.decorations, page);
      }
    }
    if (unregister) {
      dirty.delete(page);
      page.slots.clear();
      page.siblings.delete(page.key);
      if (page.siblings.size === 0) {
        chunkPages[page.chunk]!.delete(page.group);
      }
    }
  }

  function flush(): void {
    let failed = false;
    let failure: unknown;
    const uploads: Page[] = [];
    // Phase 1: release emptied pages first so dropped GPU buffers never leak on upload failure.
    for (const page of dirty) {
      dirty.delete(page);
      if (page.slots.size === 0) {
        page.siblings.delete(page.key);
        if (page.siblings.size === 0) {
          chunkPages[page.chunk]!.delete(page.group);
        }
        if (page.revision > 0) {
          try {
            backend.setChunk(page.id, null);
          } catch (error) {
            if (!failed) {
              failed = true;
              failure = error;
            }
          }
        }
      } else if (!disposed) {
        uploads.push(page);
      }
    }
    // Phase 2: upload remaining non-empty pages, rolling back any failed page and incomplete entries.
    for (let i = 0; i < uploads.length; i++) {
      const page = uploads[i]!;
      if (disposed || page.slots.size === 0) {
        continue;
      }
      const creating = page.revision === 0;
      let registered = !creating;
      try {
        let originU = 0;
        let originV = 0;
        if (creating) {
          const origin = snapshot.chunks[page.chunk]!.origin;
          const u = origin[0];
          const v = origin[1];
          check(u !== undefined && v !== undefined, 'Invalid or detached snapshot chunk');
          originU = u;
          originV = v;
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
        if (creating) {
          backend.setChunk(page.id, {
            originU,
            originV,
            geometryRevision: 0,
          });
          registered = true;
          if (disposed) {
            try {
              backend.setChunk(page.id, null);
            } catch {
              // Already disposed; ignore teardown error.
            }
            rollbackFailedPage(page, true);
            break;
          }
        }
        const nextRevision = page.revision + 1;
        backend.setOverlay(page.id, {
          revision: nextRevision,
          dynamic: true,
          polylines: [{ ...stroke(field, page.layer), segments }],
        });
        if (disposed) {
          if (creating) {
            try {
              backend.setChunk(page.id, null);
            } catch {
              // Already disposed; ignore teardown error.
            }
            rollbackFailedPage(page, true);
          }
          break;
        }
        page.revision = nextRevision;
      } catch (error) {
        if (creating) {
          if (registered || disposed) {
            try {
              backend.setChunk(page.id, null);
            } catch {
              // Preserve the primary upload failure.
            }
          }
          rollbackFailedPage(page, true);
        } else if (!disposed) {
          rollbackFailedPage(page, false);
        }
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
    }
    if (failed) {
      throw failure;
    }
  }

  function placement(target: Exclude<HighlightTarget | InteractionTarget, { kind: 'container' }>) {
    const { chunk, kind, row } = target.address;
    const owner = snapshot.chunks[chunk]!;
    const origin = owner.origin;
    const columns = owner[kind];
    const originU = origin[0];
    const originV = origin[1];
    const entityIndex = columns.entityIndex[row];
    const spanU = columns.spanU[row];
    const spanV = columns.spanV[row];
    const heightEnvelope = columns.heightEnvelope[row];
    const u = columns.u[row];
    const v = columns.v[row];
    const z = columns.baseZ[row];
    check(
      originU !== undefined &&
        originV !== undefined &&
        entityIndex !== undefined &&
        spanU !== undefined &&
        spanV !== undefined &&
        heightEnvelope !== undefined &&
        u !== undefined &&
        v !== undefined &&
        z !== undefined,
      'Invalid or detached snapshot chunk',
    );
    const entity = snapshot[kind][entityIndex]!;
    const footprint = [spanU, spanV] as const;
    const source: AssemblySource =
      target.kind === 'node'
        ? { type: 'node', footprint, heightEnvelope }
        : { type: 'landmark', kind: target.landmarkKind, footprint, heightEnvelope };
    return {
      source,
      attributes: entity.attributes,
      footprint,
      ports: entity.ports,
      u,
      v,
      z,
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

  function finishPending(failed: boolean, failure: unknown): void {
    let recoverySteps = 0;
    while (!disposed) {
      if (pending && pending.length > 0) {
        if (failed && ++recoverySteps > MAX_RECOVERY_STEPS) {
          break;
        }
        const next = pending.shift()!;
        try {
          next();
        } catch (error) {
          if (!failed) {
            failed = true;
            failure = error;
          }
        }
        continue;
      }
      if (dirty.size === 0) {
        break;
      }
      if (failed && ++recoverySteps > MAX_RECOVERY_STEPS) {
        break;
      }
      try {
        flush();
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
    }
    if (!disposed && dirty.size > 0) {
      try {
        flush();
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
    }
    pending = undefined;
    busy = false;
    if (failed) {
      throw failure;
    }
  }

  function run(op: () => void): void {
    if (busy) {
      (pending ??= []).push(op);
      return;
    }
    busy = true;
    let failed = false;
    let failure: unknown;
    try {
      op();
    } catch (error) {
      failed = true;
      failure = error;
    }
    finishPending(failed, failure);
  }

  function updateIso(entry: Entry, target: Exclude<HighlightTarget, { kind: 'container' }>): void {
    const { chunk, kind, row } = target.address;
    const role = dominantRole(target);
    const object = placement(target);
    if (disposed) {
      return;
    }
    for (const detail of ['full', 'coarse'] as const) {
      const { stage, scale, silhouette } = world.resolve({
        source: object.source,
        attributes: object.attributes,
        view: { mode: 'isometric' },
        detail,
      });
      if (disposed) {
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
    if (disposed) {
      return;
    }
    const { chunk, kind, row } = target.address;
    for (const mode of ['plan', 'isometric'] as const) {
      const segments = { outline: [] as number[], contact: [] as number[] };
      appendObjectDecor(segments, object, mode, field.contact.radiusWorld, false, debug);
      if (disposed) {
        return;
      }
      if (segments.outline.length > 0) {
        entry.decorations.push(write(chunk, kind, row, mode, 'debugOutline', segments.outline));
      }
      if (segments.contact.length > 0) {
        entry.decorations.push(write(chunk, kind, row, mode, 'debugContact', segments.contact));
      }
    }
  }

  function upsert(target: HighlightTarget): Entry {
    const existing = entries.get(target.id);
    const role = dominantRole(target);
    if (existing && dominantRole(existing.target) === role) {
      existing.target = target;
      return existing;
    }
    if (existing) {
      remove(existing.contours);
      remove(existing.decorations);
      existing.isoShapes.clear();
      existing.ground?.clear();
      entries.delete(target.id);
    }
    const entry: Entry = { target, contours: [], decorations: [], isoShapes: new Map() };
    entries.set(target.id, entry);
    forgetEstimate(target.id);
    try {
      updateDebug(entry);
      if (disposed) {
        return entry;
      }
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
        const { chunk, kind, row } = target.address;
        const { u, v, footprint } = placement(target);
        if (disposed) {
          return entry;
        }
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
    } catch (error) {
      if (!disposed && entries.get(target.id) === entry) {
        remove(entry.contours);
        remove(entry.decorations);
        entry.isoShapes.clear();
        entries.delete(target.id);
      }
      throw error;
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
      entry.isoShapes.clear();
      entries.delete(id);
    }
  }

  function appendTarget(
    target: HighlightTarget,
    view: LodView,
    mode: ViewMode,
    visibleGround: VisibleGround,
    layer: LodLayer,
    out: ResourceId[],
    offset: number,
  ): number {
    if (
      disposed ||
      (layer !== 'debug' && (layer === 'hover') !== (dominantRole(target) === 'hovered'))
    ) {
      return offset;
    }
    const entry = entries.get(target.id) ?? upsert(target);
    if (disposed || pending?.length) {
      return offset;
    }
    if (target.kind === 'container') {
      if (layer === 'debug') {
        return offset;
      }
      // A grid container has one primary. Share its clipped field segments
      // and upload a contour only when its chunk first enters the view.
      const fragment = target.fragmentIndices[0]!;
      const pages = (entry.ground ??= new Map<number, ResourceId>());
      for (const { chunk, perimeter } of visibleGround(fragment)) {
        if (!perimeter) {
          continue;
        }
        let id = pages.get(chunk);
        if (id === undefined) {
          checkChunkOrigin(chunk);
          const piece = write(
            chunk,
            'ground',
            fragment,
            'container',
            dominantRole(target),
            perimeter,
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
    if (layer !== 'debug' && mode === 'isometric') {
      const { chunk, kind, row } = target.address;
      const entityIndex = snapshot.chunks[chunk]![kind].entityIndex[row];
      check(entityIndex !== undefined, 'Invalid or detached snapshot chunk');
      const rank = entityIndex + (kind === 'landmarks' ? snapshot.nodes.length : 0);
      const detail = view.detailAt(rank);
      check(detail !== undefined, 'Invalid or detached snapshot chunk');
      variant = detail;
    }
    for (const { page } of layer === 'debug' ? entry.decorations : entry.contours) {
      if (page.variant === variant) {
        out[offset++] = page.id;
      }
    }
    return offset;
  }

  function doSync(incoming: readonly HighlightTarget[]): void {
    const next = new Set(incoming.map((target) => target.id));
    for (const id of (targets ?? entries).keys()) {
      if (!next.has(id)) {
        drop(id);
      }
    }
    for (const target of incoming) {
      if (disposed) {
        return;
      }
      register(target);
    }
  }

  function doApply(changes: readonly (HighlightTarget | string)[]): void {
    for (const change of changes) {
      if (disposed) {
        return;
      }
      if (typeof change === 'string') {
        drop(change);
      } else {
        register(change);
      }
    }
  }

  function doSetDebug(flags: DebugFlags): void {
    debug = flags;
    for (const entry of entries.values()) {
      if (disposed) {
        return;
      }
      updateDebug(entry);
    }
  }

  return {
    sync(incoming: readonly HighlightTarget[]): void {
      if (disposed) {
        return;
      }
      const list = busy ? [...incoming] : incoming;
      run(() => doSync(list));
    },
    apply(changes: readonly (HighlightTarget | string)[]): void {
      if (disposed) {
        return;
      }
      const list = busy ? [...changes] : changes;
      run(() => doApply(list));
    },
    patch(id) {
      if (disposed) {
        return;
      }
      patchEpoch++;
      forgetEstimate(id);
      run(() => {
        const entry = entries.get(id);
        if (entry && entry.target.kind !== 'container') {
          updateIso(entry, entry.target);
        }
      });
    },
    setDebug(flags: DebugFlags): void {
      if (disposed) {
        return;
      }
      const next = busy ? { ...flags } : flags;
      run(() => doSetDebug(next));
    },
    append(chunk, mode, detail, out, offset) {
      const groups = chunkPages[chunk]!;
      if (groups.size === 0) {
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
      if (disposed) {
        return 0;
      }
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
        // The target may be a pending focus return or a selection in a
        // deferred branch. Resolve its contour without touching the backend.
        const target = targets?.get(id) ?? targetFor(index, id)!;
        if (target.kind === 'container') {
          throw new Error('Expected an object highlight');
        }
        const epoch = patchEpoch;
        const object = placement(target);
        if (disposed) {
          return 0;
        }
        const { silhouette } = world.resolve({
          source: object.source,
          attributes: object.attributes,
          view: { mode: 'isometric' },
          detail,
        });
        if (disposed) {
          return 0;
        }
        count = isoSegments(object, silhouette, false).length / SEGMENT_STRIDE;
        if (patchEpoch === epoch) {
          costs.set(id, count);
        }
      }
      return count;
    },
    appendLod(view, mode, visibleGround, layer, out, offset) {
      if (
        disposed ||
        !targets?.size ||
        (layer === 'debug' && !(debug.ports || debug.footprint || debug.origin))
      ) {
        return offset;
      }
      busy = true;
      let failed = false;
      let failure: unknown;
      try {
        // Iterate the smaller set. A collapsed region can hide a large selection.
        const { slots } = view.targets;
        if (slots.length < targets.size) {
          for (let i = 0; i < slots.length; i++) {
            if (disposed || pending?.length) {
              break;
            }
            const target = targets.get(idAtSlot(snapshot, slots[i]!));
            if (target) {
              offset = appendTarget(target, view, mode, visibleGround, layer, out, offset);
            }
          }
        } else {
          for (const target of targets.values()) {
            if (disposed || pending?.length) {
              break;
            }
            if (view.targets.visible(target.id)) {
              offset = appendTarget(target, view, mode, visibleGround, layer, out, offset);
            }
          }
        }
      } catch (error) {
        failed = true;
        failure = error;
      }
      finishPending(failed, failure);
      return offset;
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      pending = undefined;
      for (const id of entries.keys()) {
        drop(id);
      }
      targets?.clear();
      estimates.coarse.clear();
      estimates.full.clear();
      flush();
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
