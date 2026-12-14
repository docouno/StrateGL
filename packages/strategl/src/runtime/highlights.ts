import type {
  HighlightRole,
  HighlightTarget,
  InteractionTarget,
} from '../interaction/controller.js';
import { idAtSlot, targetFor, type TargetIndex } from '../interaction/target-index.js';
import type { RowAddress } from '../layout/handle.js';
import { isPyramidView, type SceneData } from './pyramid-view.js';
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
const LAYERS = ['debugOutline', 'debugContact', 'hovered', 'selected', 'focused'] as const;

type Layer = (typeof LAYERS)[number];
type Variant = 'container' | 'plan' | 'full' | 'coarse' | 'isometric';
type LodLayer = 'mandatory' | 'hover' | 'debug';
type LodView = Pick<RegionView, 'targets' | 'detailAt'>;

export interface GroundContour {
  readonly originU: number;
  readonly originV: number;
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
  ground?: Map<GroundContour, ResourceId>;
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
  snapshot: SceneData,
  world: CompiledWorldPack,
  namespace: string,
  initialDebug: DebugFlags,
  lod = false,
): RuntimeHighlights {
  let debug = initialDebug;
  let nextPageId = 0;
  const field = world.fieldStyle({ mode: 'isometric' });
  const entries = new Map<string, Entry>();
  // Hidden selections need no GPU resources until they first enter a view.
  const targets = lod ? new Map<string, HighlightTarget>() : undefined;
  const estimates = { coarse: new Map<string, number>(), full: new Map<string, number>() };
  const chunkPages = snapshot.chunks.map(() => new Map<string, Map<string, Page>>());
  const dirty = new Set<Page>();
  const pyramid = isPyramidView(snapshot) ? snapshot : undefined;
  const primary = pyramid && new Map(pyramid.fragments.map((f, i) => [f.logicalContainerId, i]));
  const direct = !lod && !isPyramidView(snapshot) ? snapshot : undefined;
  const fragmentRows = direct?.fragments.map(() => [] as GroundPiece[]);
  if (direct && fragmentRows) {
    for (let ci = 0; ci < direct.chunks.length; ci++) {
      const fragments = direct.chunks[ci]!.ground.fragmentIndex;
      for (let row = 0; row < fragments.length; row++) {
        fragmentRows[fragments[row]!]!.push({ chunk: ci, row });
      }
    }
  }

  function perimeter(piece: GroundPiece, fragmentIndex: number): number[] {
    if (!piece.segments) {
      piece.segments = [];
      appendFragmentPerimeter(
        piece.segments,
        direct!.origin,
        direct!.chunks[piece.chunk]!,
        direct!.fragments[fragmentIndex]!,
      );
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

  type HighlightObject = Exclude<HighlightTarget | InteractionTarget, { kind: 'container' }>;

  function localRow(target: HighlightObject): RowAddress {
    if (target.storage === 'snapshot') {
      return target.address;
    }
    return {
      chunk: pyramid!.ranks.get(target.id)!,
      kind: target.kind === 'node' ? 'nodes' : 'landmarks',
      row: 0,
    };
  }

  function placement(target: HighlightObject) {
    const { chunk, kind, row } = localRow(target);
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
      chunk,
      kind,
      row,
      source,
      attributes: entity.attributes,
      footprint,
      ports: entity.ports,
      u: columns.u[row]!,
      v: columns.v[row]!,
      z: columns.baseZ[row]!,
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
    const object = placement(target);
    const { chunk, kind, row } = object;
    const role = dominantRole(target);
    for (const detail of ['full', 'coarse'] as const) {
      if (pyramid && detail === 'full') {
        continue;
      }
      const { stage, scale, silhouette } = world.resolve({
        source: object.source,
        attributes: object.attributes,
        view: { mode: 'isometric' },
        detail,
      });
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
    const { chunk, kind, row } = object;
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

  function releaseGround(entry: Entry): void {
    if (!entry.ground) {
      return;
    }
    for (const id of entry.ground.values()) {
      backend.setChunk(id, null);
    }
    entry.ground.clear();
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
      releaseGround(entry);
      entry.target = target;
    } else {
      entry = { target, contours: [], decorations: [], isoShapes: new Map() };
      entries.set(target.id, entry);
      forgetEstimate(target.id);
      updateDebug(entry);
    }
    const role = dominantRole(target);
    if (target.kind === 'container') {
      if (target.storage !== 'snapshot' || !fragmentRows) {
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
      const { chunk, kind, row, u, v, footprint } = placement(target);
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
      releaseGround(entry);
      remove(entry.contours);
      remove(entry.decorations);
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
    if (layer !== 'debug' && (layer === 'hover') !== (dominantRole(target) === 'hovered')) {
      return offset;
    }
    const entry = entries.get(target.id) ?? upsert(target);
    if (target.kind === 'container') {
      if (layer === 'debug') {
        return offset;
      }
      // Ground pages have their own anchors, even in a package that has
      // no object rows. Retain the contour by the resident page identity.
      const fragment =
        target.storage === 'snapshot' ? target.fragmentIndices[0]! : primary!.get(target.id)!;
      const pages = (entry.ground ??= new Map<GroundContour, ResourceId>());
      for (const piece of visibleGround(fragment)) {
        const { originU, originV, perimeter } = piece;
        if (!perimeter) {
          continue;
        }
        let id = pages.get(piece);
        if (id === undefined) {
          id = namespace + nextPageId++;
          backend.setChunk(id, { originU, originV, geometryRevision: 0 });
          backend.setOverlay(id, {
            revision: 1,
            polylines: [{ ...stroke(field, dominantRole(target)), segments: perimeter }],
          });
          pages.set(piece, id);
        }
        out[offset++] = id;
      }
      return offset;
    }
    let variant: Variant = mode;
    if (layer !== 'debug' && mode === 'isometric') {
      if (target.storage === 'pyramid') {
        variant = view.detailAt(pyramid!.ranks.get(target.id)!)!;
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

  return {
    sync(incoming: readonly HighlightTarget[]): void {
      const next = new Set(incoming.map((target) => target.id));
      for (const id of (targets ?? entries).keys()) {
        if (!next.has(id)) {
          drop(id);
        }
      }
      for (const target of incoming) {
        register(target);
      }
      flush();
    },
    apply(changes: readonly (HighlightTarget | string)[]): void {
      for (const change of changes) {
        if (typeof change === 'string') {
          drop(change);
        } else {
          register(change);
        }
      }
      flush();
    },
    patch(id) {
      forgetEstimate(id);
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
        const object = placement(target);
        const { silhouette } = world.resolve({
          source: object.source,
          attributes: object.attributes,
          view: { mode: 'isometric' },
          detail,
        });
        count = isoSegments(object, silhouette, false).length / SEGMENT_STRIDE;
        costs.set(id, count);
      }
      return count;
    },
    appendLod(view, mode, visibleGround, layer, out, offset) {
      if (
        !targets?.size ||
        (layer === 'debug' && !(debug.ports || debug.footprint || debug.origin))
      ) {
        return offset;
      }
      // Iterate the smaller set. A collapsed region can hide a large selection.
      const { slots } = view.targets;
      if (slots.length < targets.size) {
        for (let i = 0; i < slots.length; i++) {
          const target = targets.get(idAtSlot(snapshot, slots[i]!));
          if (target) {
            offset = appendTarget(target, view, mode, visibleGround, layer, out, offset);
          }
        }
      } else {
        for (const target of targets.values()) {
          if (view.targets.visible(target.id)) {
            offset = appendTarget(target, view, mode, visibleGround, layer, out, offset);
          }
        }
      }
      if (dirty.size) {
        flush();
      }
      return offset;
    },
    dispose(): void {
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
