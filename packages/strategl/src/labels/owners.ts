import { check, isPlainObject, snapshotField } from '../guards.js';
import type { PathSpanColumns } from '../layout/columns.js';
import { COARSE, FULL, SUMMARY } from '../layout/detail.js';
import { boundary, cellAt } from '../layout/grid.js';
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
import type { LabelMetrics } from './font.js';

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
    check(isPlainObject(row), 'Invalid map label');
    const { kind, id, text, priority } = row;
    check(kinds.includes(kind) && typeof id === 'string', 'Invalid label owner');
    check(typeof text === 'string' && text.trim().length > 0, 'Invalid label text');
    check(Number.isFinite(priority), 'Invalid label priority');
    labels.push({ kind, id, text, priority });
  });
  return labels.sort(
    (a, b) =>
      b.priority - a.priority ||
      kinds.indexOf(a.kind) - kinds.indexOf(b.kind) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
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
  metrics?: LabelMetrics | null;
  shown: Position | undefined;
}

function top(entry: ObjectEntry, full: boolean): number {
  const { page, offset, capacity } = entry.addresses[full ? 0 : 1];
  const geometry = page.geometry;
  let z = entry.z;
  const end = (offset + capacity) * INSTANCE_STRIDE;
  for (let i = offset * INSTANCE_STRIDE; i < end; i += INSTANCE_STRIDE) {
    z = Math.max(z, geometry[i + 2]! + geometry[i + 5]!);
  }
  return z;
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

/** Read the corridor table before indexing the snapshot. Resolving the
 * table can change the candidate. Its ID entries must be data fields. */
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

// Preparation and teardown can change a key even if the table itself is
// unchanged. Check named owners against the single validated catalog.
export function assertLabelOwners(scene: ExplicitSceneBinding, input: LabelInput): void {
  const {
    targets,
    tables: { containers, fragments, nodes, landmarks, corridorIds: ids },
  } = scene;
  const { labels, corridors } = input;
  const error = 'Scene changed during preparation';
  if (corridors.size) {
    check(ids.length === corridors.size, error);
    for (let i = 0; i < ids.length; i++) {
      check(corridors.get(snapshotField(ids, i)) === i, error);
    }
  }
  for (const { kind, id } of labels) {
    if (kind === 'corridor') {
      continue;
    }
    const slot = targets.slots.get(id)!;
    if (kind === 'container') {
      const fragment = snapshotField(fragments, targets.primaryFragments[slot]!);
      check(
        snapshotField(snapshotField(containers, slot), 'id') === id &&
          snapshotField(fragment, 'logicalContainerId') === id,
        error,
      );
    } else {
      const rank = slot - targets.containerCount;
      const row =
        kind === 'node'
          ? snapshotField(nodes, rank)
          : snapshotField(landmarks, rank - targets.nodeCount);
      check(snapshotField(row, 'id') === id, error);
    }
  }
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
  const { snapshot, targets: index, objectsById, overview } = scene;
  const byKind = {
    node: new Map<string, Owner>(),
    landmark: new Map<string, Owner>(),
    container: new Map<string, Owner>(),
    corridor: new Map<string, Owner>(),
  };
  const owners: Owner[] = [];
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
      ...(same?.metrics && { metrics: same.metrics }),
    };
    let owner: Owner;
    const rank = owners.length;
    if (kind === 'node' || kind === 'landmark') {
      const object = objectsById.get(id);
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
    owners,
    visible,
    collect(
      camera: CameraView,
      chunks: readonly number[],
      detail: AssemblyDetail,
      view?: RegionView,
    ) {
      const iso = camera.mode === 'isometric';
      const scale = iso ? camera.zoom / 2 : camera.zoom;
      const { widthCss, heightCss, centerU, centerV } = camera;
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
          const a = owner.u - centerU + owner.du;
          const b = owner.v - centerV + owner.dv;
          const x = widthCss / 2 + scale * (iso ? a - b : a);
          if (x < 0 || x >= widthCss) {
            continue;
          }
          const z = iso && object ? top(object, view ? level === FULL : detail === 'full') : 0;
          const y = heightCss / 2 + scale * (iso ? a / 2 + b / 2 - ISO_HEIGHT * z : b);
          if (y < 0 || y >= heightCss) {
            continue;
          }
          owner.x = x;
          owner.y = y;
          visible[count++] = rank;
        }
      }
      sortIndices(visible, owners.length, count);
      return count;
    },
  };
}

export interface Owners {
  readonly labels: readonly MapLabel[];
  readonly owners: readonly Owner[];
  readonly visible: readonly number[];
  collect(
    camera: CameraView,
    chunks: readonly number[],
    detail: AssemblyDetail,
    view?: RegionView,
  ): number;
  readonly byKind: Record<MapLabel['kind'], ReadonlyMap<string, Owner>>;
}
