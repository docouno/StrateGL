import { check, isPlainObject } from '../guards.js';
import type { TargetIndex } from '../interaction/target-index.js';
import type { PathSpanColumns } from '../layout/columns.js';
import { COARSE, FULL, SUMMARY } from '../layout/detail.js';
import { cellAt } from '../layout/grid.js';
import { forEachRow } from '../layout/validation.js';
import { INSTANCE_STRIDE } from '../render/descriptors.js';
import type { ObjectEntry } from '../runtime/instances.js';
import type { RegionView } from '../runtime/region-view.js';
import type { SceneBinding } from '../runtime/scene.js';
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

// Merge only forward continuations. Compare canonical endpoints, so reversing
// a path or cutting it at a chunk seam cannot move its single anchor.
export function longestRun(spans: PathSpanColumns, index: number): Anchor {
  const end = spans.offsets[index + 1]!;
  let length = 0;
  let u = 0;
  let v = 0;
  let du = 0;
  let dv = 0;
  for (let i = spans.offsets[index]!; i < end;) {
    const startU = spans.startU[i]!;
    const startV = spans.startV[i]!;
    let endU = spans.endU[i]!;
    let endV = spans.endV[i]!;
    const stepU = Math.sign(endU - startU);
    const stepV = Math.sign(endV - startV);
    i++;
    while (
      i < end &&
      Math.sign(spans.endU[i]! - endU) === stepU &&
      Math.sign(spans.endV[i]! - endV) === stepV
    ) {
      endU = spans.endU[i]!;
      endV = spans.endV[i]!;
      i++;
    }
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
  readonly object?: ObjectEntry;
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

/** One sparse list per contributing chunk or adaptive part. The list positions
 * are priority ranks for this binding only. History belongs to (kind, id). */
export function bindOwners(
  labels: readonly MapLabel[],
  scene: SceneBinding,
  index: TargetIndex,
  previous?: Owners,
): Owners {
  const { snapshot, overview, objectsById } = scene;
  const byKind = {
    node: new Map<string, Owner>(),
    landmark: new Map<string, Owner>(),
    container: new Map<string, Owner>(),
    corridor: new Map<string, Owner>(),
  };
  const owners: Owner[] = [];
  const pages = new Map<number, number[]>();
  const corridors = new Map<string, number>();
  if (labels.some((l) => l.kind === 'corridor')) {
    snapshot.corridorIds.forEach((id, i) => corridors.set(id, i));
  }

  function add(page: number, rank: number): void {
    const list = pages.get(page);
    if (list) {
      list.push(rank);
    } else {
      pages.set(page, [rank]);
    }
  }
  const ground = new Map<number, Map<number, number[]>>();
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
      const chunk = index.entityChunks[index.slots.get(id)! - index.containerCount]!;
      const { origin } = snapshot.chunks[chunk]!;
      const [width, height] = object.request.source.footprint;
      owner = {
        ...base,
        object,
        u: origin[0]!,
        v: origin[1]!,
        du: object.u + width / 2,
        dv: object.v + height / 2,
      };
      add(overview ? object.region : chunk, rank);
    } else {
      if (kind === 'container') {
        const slot = index.slots.get(id);
        check(slot !== undefined && slot < index.containerCount, 'Unknown container label owner');
        const fi = index.primaryFragments[slot]!;
        const { u, v, spanU, spanV } = snapshot.fragments[fi]!;
        owner = { ...base, u, v, du: spanU / 2, dv: spanV / 2 };
        if (overview) {
          add(overview.model.regionByFragment[fi]!, rank);
        }
      } else {
        const path = corridors.get(id);
        check(path !== undefined, 'Unknown corridor label owner');
        owner = { ...base, ...longestRun(snapshot.corridorSpans, path) };
      }
      if (!overview) {
        const a = cellAt(owner.u + owner.du, snapshot.origin.u);
        const b = cellAt(owner.v + owner.dv, snapshot.origin.v);
        let column = ground.get(a);
        if (!column) {
          column = new Map<number, number[]>();
          ground.set(a, column);
        }
        const list = column.get(b);
        if (list) {
          list.push(rank);
        } else {
          column.set(b, [rank]);
        }
      }
    }
    table.set(id, owner);
    owners.push(owner);
  }
  if (ground.size) {
    snapshot.chunks.forEach(({ cellU, cellV }, i) => {
      const list = ground.get(cellU)?.get(cellV);
      if (list) {
        for (const rank of list) {
          add(i, rank);
        }
      }
    });
  }

  const visible: number[] = [];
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
      const { widthCss, heightCss } = camera;
      let count = 0;
      for (const page of view ? view.active : chunks) {
        const list = pages.get(page);
        if (!list) {
          continue;
        }
        const level = view?.level[page];
        for (const rank of list) {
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
          const a = owner.u - camera.centerU + owner.du;
          const b = owner.v - camera.centerV + owner.dv;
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
      visible.length = count;
      sortIndices(visible, owners.length);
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
  ): void;
  readonly byKind: Record<MapLabel['kind'], ReadonlyMap<string, Owner>>;
}
