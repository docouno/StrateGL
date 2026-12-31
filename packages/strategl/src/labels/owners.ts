import { check, snapshotField } from '../guards.js';
import type { PathSpanColumns } from '../layout/columns.js';
import { COARSE, FULL, SUMMARY } from '../layout/detail.js';
import { boundary, cellAt } from '../layout/grid.js';
import { copyLabelValue } from '../layout/label-value.js';
import type { PlacementGeometryEdit } from '../layout/placement-geometry.js';
import type { SceneSnapshot } from '../layout/snapshot.js';
import { forEachRow, unique } from '../layout/validation.js';
import { INSTANCE_STRIDE } from '../render/descriptors.js';
import type { ObjectEntry } from '../runtime/instances.js';
import type { RegionView } from '../runtime/region-view.js';
import type { ExplicitSceneBinding } from '../runtime/scene.js';
import type { CameraView } from '../viewport/camera.js';
import { sortIndices } from '../viewport/frustum.js';
import { ISO_HEIGHT } from '../viewport/geometry.js';
import type { AssemblyDetail } from '../world/types.js';
import { TextCache, type TextEntry } from './text-cache.js';

export interface MapLabel {
  readonly kind: 'container' | 'node' | 'landmark' | 'corridor';
  readonly id: string;
  readonly text: string;
  readonly priority: number;
}

const kinds = ['container', 'corridor', 'landmark', 'node'] as const;

export function copyLabels(input: readonly MapLabel[]): MapLabel[] {
  const labels: MapLabel[] = [];
  forEachRow(input, 'labels', (row) => {
    const { text, priority } = copyLabelValue(row);
    const { kind, id } = row;
    check(kinds.includes(kind) && typeof id === 'string', 'Invalid label owner');
    labels.push({ kind, id, text, priority });
  });
  return labels.sort(compareLabels);
}

export function compareLabels(a: MapLabel, b: MapLabel): number {
  return (
    b.priority - a.priority ||
    kinds.indexOf(a.kind) - kinds.indexOf(b.kind) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

interface Anchor {
  u: number;
  v: number;
  du: number;
  dv: number;
}

function anchorCell(base: number, offset: number, origin: number): number {
  const cell = cellAt(base + offset, origin);
  // Adding a half slot at a large origin can round up to the next seam.
  // Compare the residual in local coordinates. Exact seams belong on the right.
  return boundary(origin, cell) - base > offset ? cell - 1 : cell;
}

function continues(spans: PathSpanColumns, a: number, b: number): boolean {
  const { startU, startV, endU, endV } = spans;
  return (
    Math.sign(endU[a]! - startU[a]!) === Math.sign(endU[b]! - startU[b]!) &&
    Math.sign(endV[a]! - startV[a]!) === Math.sign(endV[b]! - startV[b]!)
  );
}

// Merge only forward continuations. Compare canonical endpoints, so reversing
// a path or cutting it at a chunk seam cannot move its single anchor.
export function longestRun(spans: PathSpanColumns, index: number): Anchor {
  const first = spans.offsets[index]!;
  const end = spans.offsets[index + 1]!;
  check(end > first, 'Empty corridor');
  // Start a closed path at a turn, even if its first point splits a run.
  let start = first;
  if (spans.startU[first] === spans.endU[end - 1] && spans.startV[first] === spans.endV[end - 1]) {
    while (start + 1 < end && continues(spans, start, end - 1)) {
      start++;
    }
  }
  const count = end - first;
  const row = (i: number) => (i < end ? i : i - count);
  let length = 0;
  let u = 0;
  let v = 0;
  let du = 0;
  let dv = 0;
  for (let i = start; i < start + count;) {
    const from = row(i++);
    while (i < start + count && continues(spans, from, row(i))) {
      i++;
    }
    const to = row(i - 1);
    const startU = spans.startU[from]!;
    const startV = spans.startV[from]!;
    const endU = spans.endU[to]!;
    const endV = spans.endV[to]!;
    const a = Math.min(startU, endU);
    const b = Math.min(startV, endV);
    const w = Math.abs(endU - startU);
    const h = Math.abs(endV - startV);
    if (
      w + h > length ||
      (w + h === length && (a < u || (a === u && (b < v || (b === v && w < du * 2)))))
    ) {
      length = w + h;
      u = a;
      v = b;
      du = w / 2;
      dv = h / 2;
    }
  }
  return { u, v, du, dv };
}

export type Position = 'above' | 'below' | 'ground';

export interface Owner extends Anchor {
  readonly label: MapLabel;
  object?: ObjectEntry;
  x: number;
  y: number;
  text: TextEntry | undefined;
  pending?: Position;
  shown: Position | undefined;
}

export function objectTop(entry: ObjectEntry, full: boolean): number {
  const { page, offset, capacity } = entry.addresses[full ? 0 : 1];
  const geometry = page.geometry;
  let z = entry.z;
  const end = (offset + capacity) * INSTANCE_STRIDE;
  for (let i = offset * INSTANCE_STRIDE; i < end; i += INSTANCE_STRIDE) {
    z = Math.max(z, geometry[i + 2]! + geometry[i + 5]!);
  }
  return z;
}

// Capture the camera once per query, including for large sets of rejected anchors.
export class LabelProjection {
  private iso = false;
  private scale = 0;
  private width = 0;
  private height = 0;
  private u = 0;
  private v = 0;

  set(camera: CameraView): void {
    this.iso = camera.mode === 'isometric';
    this.scale = this.iso ? camera.zoom / 2 : camera.zoom;
    this.width = camera.widthCss;
    this.height = camera.heightCss;
    this.u = camera.centerU;
    this.v = camera.centerV;
  }

  project(owner: Owner, height = 0, full = false): boolean {
    const a = owner.u - this.u + owner.du;
    const b = owner.v - this.v + owner.dv;
    const x = this.width / 2 + this.scale * (this.iso ? a - b : a);
    if (x < 0 || x >= this.width) {
      return false;
    }
    const z = this.iso && owner.object ? objectTop(owner.object, full) : height;
    const y = this.height / 2 + this.scale * (this.iso ? a / 2 + b / 2 - ISO_HEIGHT * z : b);
    if (y < 0 || y >= this.height) {
      return false;
    }
    owner.x = x;
    owner.y = y;
    return true;
  }
}

interface GroundCell {
  readonly ranks: number[];
  visited: number;
}

interface Page {
  readonly ranks: number[];
  ground?: GroundCell;
}

export interface LabelInput {
  readonly labels: readonly MapLabel[];
  readonly corridors: ReadonlyMap<string, number>;
}

export function readLabelInput(
  labels: readonly MapLabel[],
  snapshot: SceneSnapshot,
): LabelInput | undefined {
  if (!labels.length) {
    return;
  }
  const corridors = new Map<string, number>();
  if (labels.some((label) => label.kind === 'corridor')) {
    const ids = snapshot.corridorIds;
    for (let i = 0; i < ids.length; i++) {
      check(Object.hasOwn(ids, i), 'Missing corridor ID');
      unique(corridors, snapshotField(ids, i), i, 'corridor ID');
    }
  }
  return { labels, corridors };
}

function pageAt(pages: Map<number, Page>, index: number): Page {
  let page = pages.get(index);
  if (!page) {
    page = { ranks: [] };
    pages.set(index, page);
  }
  return page;
}

// Always use the snapshot's own catalog. The interaction controller may
// still be presenting a previous scene during a synchronous replacement.
export function bindOwners(
  { labels, corridors }: LabelInput,
  scene: ExplicitSceneBinding,
  previous?: Owners,
): Owners {
  const { snapshot, targets: index, overview } = scene;
  const byKind = {
    node: new Map<string, Owner>(),
    landmark: new Map<string, Owner>(),
    container: new Map<string, Owner>(),
    corridor: new Map<string, Owner>(),
  };
  const owners: Owner[] = [];
  const cache = new TextCache();
  const projection = new LabelProjection();
  const pages = new Map<number, Page>();
  const ground = new Map<number, Map<number, GroundCell>>();
  for (const label of labels) {
    const { kind, id, text } = label;
    const table = byKind[kind];
    check(!table.has(id), 'Duplicate map label');
    const prior = previous?.byKind[kind].get(id);
    const same = prior?.label.text === text ? prior : undefined;
    const base = {
      label,
      x: 0,
      y: 0,
      shown: same?.shown,
      text: cache.add(label, previous?.cache),
    };
    let owner: Owner;
    const rank = owners.length;
    if (kind === 'node' || kind === 'landmark') {
      const object = scene.objectById(id);
      check(object?.request.source.type === kind, 'Unknown object label owner');
      const [width, height] = object.request.source.footprint;
      const chunk = index.entityChunks[object.rank]!;
      const { origin } = snapshot.chunks[chunk]!;
      owner = {
        ...base,
        object,
        u: origin[0]!,
        v: origin[1]!,
        du: object.u + width / 2,
        dv: object.v + height / 2,
      };
      pageAt(pages, overview ? object.region : chunk).ranks.push(rank);
    } else {
      if (kind === 'container') {
        const slot = index.slots.get(id);
        check(slot !== undefined && slot < index.containerCount, 'Unknown container label owner');
        const fi = index.primaryFragments[slot]!;
        if (overview) {
          pageAt(pages, overview.model.regionByFragment[fi]!).ranks.push(rank);
        }
        const { u, v, spanU, spanV } = snapshot.fragments[fi]!;
        // The ground ends at the representable world endpoint. At large
        // origins its width may differ from the requested fractional span.
        owner = { ...base, u, v, du: (u + spanU - u) / 2, dv: (v + spanV - v) / 2 };
      } else {
        const path = corridors.get(id);
        check(path !== undefined, 'Unknown corridor label owner');
        check(
          snapshotField(scene.sourceTables.corridorIds, path) === id,
          'Scene changed during preparation',
        );
        owner = { ...base, ...longestRun(snapshot.corridorSpans, path) };
      }
      if (!overview) {
        const a = anchorCell(owner.u, owner.du, snapshot.origin.u);
        const b = anchorCell(owner.v, owner.dv, snapshot.origin.v);
        let column = ground.get(a);
        if (!column) {
          column = new Map<number, GroundCell>();
          ground.set(a, column);
        }
        const cell = column.get(b);
        if (cell) {
          cell.ranks.push(rank);
        } else {
          column.set(b, { ranks: [rank], visited: 0 });
        }
      }
    }
    table.set(id, owner);
    owners.push(owner);
  }
  if (ground.size) {
    snapshot.chunks.forEach(({ cellU, cellV }, i) => {
      const cell = ground.get(cellU)?.get(cellV);
      if (cell) {
        pageAt(pages, i).ground = cell;
      }
    });
  }

  const visible: number[] = [];
  let query = 0;
  return {
    labels,
    byKind,
    cache,
    at(i) {
      return owners[visible[i]!]!;
    },
    owners,
    visible,
    prepareMove({ moved, addresses, chunks }, objects) {
      // Repacked rows can keep their coordinates but acquire new volume
      // pages. Only moved labels can change their anchors or membership.
      const bindings = new Map<Owner, ObjectEntry>();
      for (const [row, object] of objects) {
        const node = row < snapshot.nodes.length;
        const record = node
          ? snapshot.nodes[row]!
          : snapshot.landmarks[row - snapshot.nodes.length]!;
        const owner = byKind[node ? 'node' : 'landmark'].get(record.id);
        if (owner) {
          bindings.set(owner, object);
        }
      }
      const relocations: (() => void)[] = [];
      const next = new Map<number, Page>();
      function editPage(index: number) {
        let copy = next.get(index);
        if (!copy) {
          const page = pages.get(index);
          copy = { ...page, ranks: page?.ranks.slice() ?? [] };
          next.set(index, copy);
        }
        return copy;
      }
      for (const rank of moved.keys()) {
        const owner = byKind.node.get(snapshot.nodes[rank]!.id);
        if (!owner) {
          continue;
        }
        const target = objects.get(rank)!;
        const address = addresses.get(rank)!;
        const { origin } = chunks.get(address.chunk)!;
        const to = overview ? target.region : address.chunk;
        const from = overview ? owner.object!.region : index.entityChunks[rank]!;
        if (from !== to) {
          const { ranks } = editPage(from);
          const position = ranks.findIndex((i) => owners[i] === owner);
          check(position >= 0, 'Unknown label page');
          editPage(to).ranks.push(ranks.splice(position, 1)[0]!);
        }
        relocations.push(() => {
          owner.u = origin[0]!;
          owner.v = origin[1]!;
          owner.du = target.u + 0.5;
          owner.dv = target.v + 0.5;
        });
      }
      return () => {
        for (const [label, object] of bindings) {
          label.object = object;
        }
        for (const relocate of relocations) {
          relocate();
        }
        for (const [index, page] of next) {
          if (page.ranks.length || page.ground) {
            pages.set(index, page);
          } else {
            pages.delete(index);
          }
        }
      };
    },
    collect(
      camera: CameraView,
      chunks: readonly number[],
      detail: AssemblyDetail,
      view?: RegionView,
    ) {
      projection.set(camera);
      let count = 0;
      query++;
      for (const page of view ? view.active : chunks) {
        const list = pages.get(page);
        if (!list) {
          continue;
        }
        const level = view?.level[page];
        // A received snapshot can split one cell across chunks. Its ground
        // anchors are shared, while objects belong to individual chunks.
        const { ranks, ground } = list;
        let size = ranks.length;
        if (ground && ground.visited !== query) {
          ground.visited = query;
          size += ground.ranks.length;
        }
        for (let i = 0; i < size; i++) {
          const rank = i < ranks.length ? ranks[i]! : ground!.ranks[i - ranks.length]!;
          const owner = owners[rank]!;
          const { object } = owner;
          // A promoted peak is pickable but still part of the summary.
          if (
            view &&
            (object
              ? (level !== COARSE && level !== FULL) || !view.targets.visible(owner.label.id)
              : level !== SUMMARY)
          ) {
            continue;
          }
          if (projection.project(owner, 0, view ? level === FULL : detail === 'full')) {
            visible[count++] = rank;
          }
        }
      }
      sortIndices(visible, owners.length, count);
      return count;
    },
  };
}

export interface LabelSource {
  readonly cache: TextCache;
  at(i: number): Owner;
  collect(
    camera: CameraView,
    chunks: readonly number[],
    detail: AssemblyDetail,
    view?: RegionView,
  ): number;
}

export interface Owners extends LabelSource {
  readonly labels: readonly MapLabel[];
  readonly owners: readonly Owner[];
  readonly visible: readonly number[];
  readonly byKind: Record<MapLabel['kind'], ReadonlyMap<string, Owner>>;
  prepareMove(edit: PlacementGeometryEdit, objects: ReadonlyMap<number, ObjectEntry>): () => void;
}
