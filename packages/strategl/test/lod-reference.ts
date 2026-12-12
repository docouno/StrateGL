import { expect } from 'vitest';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import type { PlacedScene, SceneSnapshot } from '../src/layout.js';
import { COARSE, FULL, HIDDEN, OPEN, SUMMARY } from '../src/layout/detail.js';
import { buildOverviewIndex } from '../src/layout/overview-index.js';
import type { SummaryModel } from '../src/layout/summary.js';
import { createRegionView, type RegionView } from '../src/runtime/region-view.js';
import { createSelector, type Selection } from '../src/runtime/selector.js';
import type { Overview } from '../src/runtime/summary-pages.js';
import {
  createViewportCamera,
  type CameraView,
  type ViewportCamera,
} from '../src/viewport/camera.js';

interface Box {
  u: number;
  v: number;
  spanU: number;
  spanV: number;
  top: number;
}

interface Member extends Box {
  id: string;
  rank: number;
  height: number;
}

interface Part extends Box {
  id: string;
  kind: 'primary' | 'direct' | 'group';
  children: Part[];
  members: Member[];
  address: number;
}

// Clip the projected silhouette horizontally. The roof's highest point
// and the floor's lowest point each move half a pixel per pixel clipped.
function intersects(camera: CameraView, box: Box): boolean {
  const x = box.u - camera.centerU;
  const y = box.v - camera.centerV;
  const right = x + box.spanU;
  const back = y + box.spanV;
  if (camera.mode === 'plan') {
    const w = camera.widthCss / (2 * camera.zoom);
    const h = camera.heightCss / (2 * camera.zoom);
    return x <= w && y <= h && right >= -w && back >= -h;
  }
  const w = camera.widthCss / camera.zoom;
  const h = camera.heightCss / camera.zoom;
  if (x - back > w || right - y < -w) {
    return false;
  }
  const roof = (x + y + Math.max(0, Math.abs(x - y) - w)) / 2 - Math.sqrt(1.5) * box.top;
  const floor = (right + back - Math.max(0, Math.abs(right - back) - w)) / 2;
  return roof <= h + 1e-10 && floor >= -h - 1e-10;
}

function envelope(boxes: Box[]): Box {
  let u = Infinity;
  let v = Infinity;
  let endU = -Infinity;
  let endV = -Infinity;
  let top = 0;
  for (const box of boxes) {
    u = Math.min(u, box.u);
    v = Math.min(v, box.v);
    endU = Math.max(endU, box.u + box.spanU);
    endV = Math.max(endV, box.v + box.spanV);
    top = Math.max(top, box.top);
  }
  return { u, v, spanU: endU - u, spanV: endV - v, top };
}

// Subdivide top down using the source lower corners. No chunk, leaf block,
// production child list or index participates in the reference partition.
function partition(owner: Part, entries: Member[] | Part[]): Part {
  const kind = 'rank' in entries[0]! ? 'direct' : 'group';
  function split(items: (Member | Part)[], u: number, v: number, side: number): Part {
    if (items.length === 1 && 'kind' in items[0]!) {
      return items[0];
    }
    const children: Part[] = [];
    if (side > 16) {
      const half = side / 2;
      for (const y of [v, v + half]) {
        for (const x of [u, u + half]) {
          const inside = items.filter(
            (p) => p.u >= x && p.u < x + half && p.v >= y && p.v < y + half,
          );
          if (inside.length) {
            children.push(split(inside, x, y, half));
          }
        }
      }
      if (children.length === 1) {
        return children[0]!;
      }
    } else if (kind === 'group') {
      children.push(...(items as Part[]));
    }
    const members = kind === 'direct' ? (items as Member[]) : children.flatMap((c) => c.members);
    return { ...envelope(items), id: owner.id, kind, members, children, address: -1 };
  }
  const size = Math.max(owner.spanU, owner.spanV);
  const side = entries.length <= 256 ? 16 : 2 ** Math.ceil(Math.log2(size));
  return split(entries, owner.u, owner.v, side);
}

function sourceTree(scene: PlacedScene, heights: readonly number[]) {
  const entities = [...scene.nodes, ...scene.landmarks];
  const placements = new Map(scene.placements.map((p) => [p.entityId, p]));
  const rows = entities.map(({ id, footprint = [1, 1] }, rank): Member => {
    const { u, v, heightEnvelope } = placements.get(id)!;
    return {
      id,
      rank,
      u,
      v,
      spanU: footprint[0],
      spanV: footprint[1],
      top: heightEnvelope,
      height: heights[rank]!,
    };
  });
  function primary(id: string): Part {
    const box = scene.fragments.find((f) => f.logicalContainerId === id)!;
    const direct = rows.filter((r) => entities[r.rank]!.containerId === id);
    const nested = scene.containers.filter((c) => c.parentId === id).map((c) => primary(c.id));
    const members = direct.concat(...nested.map((c) => c.members));
    const children: Part[] = [];
    let top = Math.max(0, ...(box.ports ?? []).map((p) => p.z));
    for (const item of [...nested, ...direct]) {
      top = Math.max(top, item.top);
    }
    const part: Part = { ...box, top, id, children, members, kind: 'primary', address: -1 };
    if (nested.length > 256) {
      const groups = partition(part, nested);
      children.push(...(direct.length ? [groups] : groups.children));
    } else {
      children.push(...nested);
    }
    if (direct.length && (nested.length || direct.length > 256)) {
      const groups = partition(part, direct);
      children.push(...(nested.length ? [groups] : groups.children));
    }
    return part;
  }
  return { rows, root: primary(scene.containers.find((c) => c.parentId === null)!.id) };
}

function peak(rows: Member[]): Member | undefined {
  let best: Member | undefined;
  for (const r of rows) {
    if (!best || r.height > best.height || (r.height === best.height && r.id < best.id)) {
      best = r;
    }
  }
  return best;
}

function matchParts(model: SummaryModel, part: Part, i: number): void {
  const region = model.regions[i]!;
  part.address = i;
  const { bounds, children } = region;
  expect([
    region.kind,
    region.id,
    bounds.minU,
    bounds.minV,
    bounds.maxU,
    bounds.maxV,
    bounds.maxHeightZ,
    region.count,
    children.length,
  ]).toEqual([
    part.kind,
    part.id,
    part.u,
    part.v,
    part.u + part.spanU,
    part.v + part.spanV,
    part.top,
    part.members.length,
    part.children.length,
  ]);
  if (!children.length) {
    const ranks = new Set(part.members.map((r) => r.rank));
    expect(region.rows.every((rank) => ranks.delete(rank)) && !ranks.size).toBe(true);
    return;
  }
  for (const child of part.children) {
    const index = children.find((j) => {
      const r = model.regions[j]!;
      return (
        r.kind === child.kind &&
        r.id === child.id &&
        r.bounds.minU === child.u &&
        r.bounds.minV === child.v
      );
    });
    expect(index).toBeDefined();
    matchParts(model, child, index!);
  }
}

export function coverage(
  scene: PlacedScene,
  snapshot: SceneSnapshot,
  overview: Overview,
  heights: number[],
) {
  const { model } = overview;
  const index = buildTargetIndex(snapshot);
  const selector = createSelector(index, model);
  const targets = createRegionView(index, overview);
  const { rows, root } = sourceTree(scene, heights);
  matchParts(model, root, model.root);
  const slots = new Map([...scene.containers, ...rows].map(({ id }, slot) => [id, slot]));
  const positions = new Map(rows.map((r) => [r.u + ',' + r.v, r]));
  let previous: RegionView | undefined;
  let history: Selection | undefined;

  function frame(camera: ViewportCamera, budget?: number) {
    const choice = selector.select(
      camera,
      budget ?? 1_000_000,
      { id: null, revision: 0 },
      {
        cost(i, level) {
          return level === SUMMARY
            ? 1
            : level === OPEN
              ? 0
              : model.regions[i]!.rows.length * (level === FULL ? 3 : 1);
        },
      },
      history,
    );
    const view = targets.prepare(camera, choice, previous);
    const active = new Set<number>();
    const parents = new Map<number, number>();
    const visible = rows.map((r) => intersects(camera, r));
    const support = new Int32Array(rows.length).fill(-1);
    const expected = new Int32Array(rows.length).fill(-1);
    const levels = new Set<number>();
    function measure(part: Part): number {
      let span = 0;
      if (!part.children.length) {
        return part.members.some((r) => visible[r.rank]) ? 2 : 0;
      }
      for (const child of part.children) {
        if (child.kind !== 'primary') {
          span = Math.max(span, measure(child));
        } else if (intersects(camera, child)) {
          span = Math.max(span, child.spanU, child.spanV);
        }
      }
      return span;
    }
    function visit(part: Part, parent: number) {
      const i = part.address;
      const extent = measure(part);
      if (part.kind === 'primary' ? !intersects(camera, part) : !extent) {
        return;
      }
      active.add(i);
      const owner = slots.get(part.id)!;
      if (part.kind === 'primary') {
        parents.set(owner, parent);
      }
      const level = choice.level[i]!;
      const last = history?.level[i] ?? HIDDEN;
      const pitch = camera.zoom * (camera.mode === 'plan' ? 1 : Math.sqrt(1.25) / 2);
      const open = extent * pitch >= (last > SUMMARY ? 5.1 : 6);
      const full = pitch >= (last === FULL ? 8 : 10);
      const maximum = !open ? SUMMARY : part.children.length ? OPEN : full ? FULL : COARSE;
      // With unlimited space the direct traversal predicts the entire cut.
      // Under pressure, decode each admitted replacement and check its coverage.
      if (budget === undefined) {
        expect(level).toBe(maximum);
      } else {
        expect(
          level === maximum || level === SUMMARY || (level === COARSE && maximum === FULL),
        ).toBe(true);
      }
      if (level === OPEN) {
        for (const child of part.children) {
          visit(child, owner);
        }
        return;
      }
      levels.add(level);
      const source = model.regions[i]!;
      for (const member of part.members) {
        support[member.rank] = i;
      }
      function cover(row: Member) {
        if (support[row.rank] !== i) {
          throw new Error(`Duplicate or foreign support for ${row.id} in part ${i}`);
        }
        support[row.rank] = -2;
      }
      if (level === SUMMARY) {
        const leader = peak(part.members);
        expect(source.peak?.id).toBe(leader?.id);
        if (leader && visible[leader.rank]) {
          expected[leader.rank] = i;
        }
        for (const { runs } of source.cells) {
          for (let k = 0; k < runs.length; k += 6) {
            for (let j = 0; j < runs[k + 5]!; j++) {
              const u = source.fragment.u + runs[k]! + runs[k + 4]! * j;
              const v = source.fragment.v + runs[k + 1]!;
              const row = positions.get(u + ',' + v);
              if (!row || row.spanU !== runs[k + 2] || row.spanV !== runs[k + 3]) {
                throw new Error(`Invalid support at ${u}, ${v}`);
              }
              cover(row);
            }
          }
        }
      } else {
        for (const rank of source.rows) {
          cover(rows[rank]!);
        }
        for (const member of part.members) {
          if (visible[member.rank]) {
            expected[member.rank] = i;
          }
        }
      }
    }
    visit(root, -1);
    expect(choice.active.length).toBe(active.size);
    expect(new Set(choice.active)).toEqual(active);
    expect(choice.level.every((level, i) => (level !== HIDDEN) === active.has(i))).toBe(true);
    let exact = 0;
    for (const { rank, id } of rows) {
      const i = expected[rank]!;
      if (support[rank]! >= 0 || (visible[rank] && support[rank] !== -2)) {
        throw new Error(`Missing support for ${id}`);
      }
      if (i !== -1) {
        exact++;
        parents.set(slots.get(id)!, slots.get(model.regions[i]!.id)!);
      }
      const detail = i < 0 ? undefined : choice.level[i] === FULL ? 'full' : 'coarse';
      if (view.ownerAt(rank) !== i || view.detailAt(rank) !== detail) {
        throw new Error(`Wrong part or detail for ${id}`);
      }
    }
    expect(view.visibleInstances).toBe(exact);
    expect(Array.from(view.targets.slots).sort((a, b) => a - b)).toEqual(
      [...parents.keys()].sort((a, b) => a - b),
    );
    for (const [id, slot] of slots) {
      if (
        view.targets.visible(id) !== parents.has(slot) ||
        (parents.has(slot) && view.targets.parent(slot) !== parents.get(slot))
      ) {
        throw new Error(`Unexpected presentation of ${id}`);
      }
    }
    previous = view;
    history = choice;
    return { view, choice, levels };
  }
  return { frame, rows };
}

export function checkFlatCoverage(
  scene: PlacedScene,
  snapshot: SceneSnapshot,
  model: SummaryModel,
) {
  const overview = {
    model,
    index: buildOverviewIndex(model.regions, snapshot.geometryRevision),
    silhouettes: model.regions.map(() => null),
  };
  const heights = scene.placements.map((p) => (p.entityId === 'n0' ? 3.98 : 0.36));
  const { frame } = coverage(scene, snapshot, overview, heights);
  for (const mode of ['plan', 'isometric'] as const) {
    const pose = (pitch: number, centerU: number) =>
      createViewportCamera({
        widthCss: 1440,
        heightCss: 900,
        mode,
        centerU,
        centerV: 300,
        zoom: mode === 'plan' ? pitch : (pitch * 2) / Math.sqrt(1.25),
      });
    const far = frame(pose(0.5, 332.5));
    expect(far.choice.visited).toBe(1);
    expect(far.view.visibleInstances).toBe(1);
    for (const center of [332.5, 336.1, 665]) {
      const mixed = frame(pose(3, center), 16000);
      expect(mixed.levels).toEqual(new Set([COARSE, SUMMARY]));
      expect(mixed.choice.deferredExpansions).toBeGreaterThan(0);
    }
  }
}
