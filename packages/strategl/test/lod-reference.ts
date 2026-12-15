import { expect } from 'vitest';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import type { PlacedScene, SceneSnapshot } from '../src/layout.js';
import { COARSE, FULL, HIDDEN, OPEN, SUMMARY } from '../src/layout/detail.js';
import type { SummaryTree, SummaryModel } from '../src/layout/summary.js';
import { createRegionView, type RegionView } from '../src/runtime/region-view.js';
import { createSelector, type Selection } from '../src/runtime/selector.js';
import type { Overview } from '../src/runtime/summary-pages.js';
import {
  createViewportCamera,
  type CameraView,
  type ViewportCamera,
} from '../src/viewport/camera.js';
import { drawProbe, type DrawnSupport } from './lod-draws.js';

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

function outward(value: number): number {
  return value + Math.abs(value) * (8 * Number.EPSILON);
}

function reaches(pitch: number, threshold: number): boolean {
  return pitch >= threshold * (1 - 4 * Number.EPSILON);
}

function intersects(camera: CameraView, box: Box): boolean {
  if (camera.widthCss === 0 || camera.heightCss === 0) {
    return false;
  }
  // Allow for subtraction and projection separately, only on local values.
  // Adding a span to a rounded left edge can lose an exact right-edge contact.
  const x = -outward(outward(camera.centerU - box.u));
  const y = -outward(outward(camera.centerV - box.v));
  const right = outward(outward(box.u + box.spanU - camera.centerU));
  const back = outward(outward(box.v + box.spanV - camera.centerV));
  const scale = camera.mode === 'plan' ? 2 * camera.zoom : camera.zoom;
  const w = outward(camera.widthCss / scale);
  const h = outward(camera.heightCss / scale);
  if (camera.mode === 'plan') {
    return x <= w && y <= h && right >= -w && back >= -h;
  }
  if (x - back > w || right - y < -w) {
    return false;
  }
  // Clip the projected silhouette horizontally. Each extremum moves half
  // a pixel vertically per pixel clipped along its sloping edge.
  const near = Math.max(x, y);
  const far = Math.min(right, back);
  const roof = (near + Math.max(Math.min(x, y), near - w)) / 2;
  const floor = (far + Math.min(Math.max(right, back), far + w)) / 2;
  return roof - outward(Math.sqrt(1.5) * box.top) <= h && floor >= -h;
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
      const sorted = (items as Part[]).sort((a, b) => a.v - b.v || a.u - b.u);
      if (items.length <= 8) {
        children.push(...sorted);
      } else {
        for (let i = 0; i < items.length; i += 8) {
          children.push(split(sorted.slice(i, i + 8), u, v, side));
        }
      }
    }
    const members = kind === 'direct' ? (items as Member[]) : children.flatMap((c) => c.members);
    return { ...envelope(items), id: owner.id, kind, members, children, address: -1 };
  }
  const size = Math.max(owner.spanU, owner.spanV);
  const side =
    entries.length <= (kind === 'group' ? 8 : 256) ? 16 : 2 ** Math.ceil(Math.log2(size));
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
    if (nested.length > 8) {
      if (direct.length) {
        const { u, v } = envelope(direct);
        const bands = [
          nested.filter((p) => p.v < v - 1),
          nested.filter((p) => p.v === v - 1 && p.u < u - 1),
          nested.filter((p) => p.v === v - 1 && p.u > u - 1),
          nested.filter((p) => p.v > v - 1),
        ];
        for (const band of bands) {
          if (band.length) {
            children.push(partition(part, band));
          }
        }
      } else {
        children.push(...partition(part, nested).children);
      }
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

function matchParts(model: SummaryTree, part: Part, i: number): void {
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
  overview: Overview<SummaryModel>,
  heights: number[],
) {
  const { model } = overview;
  const index = buildTargetIndex(snapshot);
  const selector = createSelector(index, model);
  const targets = createRegionView(index, overview);
  const { rows, verify } = reference(scene, model, heights);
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
    verify(camera, choice, view, history, budget === undefined);
    previous = view;
    history = choice;
    return { view };
  }
  return { frame, rows };
}

function reference(scene: PlacedScene, model: SummaryTree, heights: readonly number[]) {
  const { rows, root } = sourceTree(scene, heights);
  matchParts(model, root, model.root);
  const slots = new Map([...scene.containers, ...rows].map(({ id }, slot) => [id, slot]));
  const positions = new Int32Array(root.spanU * root.spanV).fill(-1);
  const position = (u: number, v: number) => (v - root.v) * root.spanU + (u - root.u);
  for (const row of rows) {
    positions[position(row.u, row.v)] = row.rank;
  }
  const rowAt = (u: number, v: number) => rows[positions[position(u, v)]!];

  function verify(
    camera: ViewportCamera,
    choice: Pick<Selection, 'active' | 'level'>,
    view: RegionView,
    history: Selection | undefined,
    unlimited: boolean | 'retained',
    drawn?: DrawnSupport,
  ) {
    const active = new Set<number>();
    const parents = new Map<number, number>();
    const visible = rows.map((r) => intersects(camera, r));
    const support = new Int32Array(rows.length).fill(-1);
    const expected = new Int32Array(rows.length).fill(-1);
    const levels = new Set<number>();
    const bases = new Set<number>();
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
      if (!intersects(camera, part)) {
        return;
      }
      const extent = measure(part);
      active.add(i);
      const owner = slots.get(part.id)!;
      if (part.kind === 'primary') {
        parents.set(owner, parent);
      }
      const level = choice.level[i]!;
      const last = history?.level[i] ?? HIDDEN;
      const pitch = camera.zoom * (camera.mode === 'plan' ? 1 : Math.sqrt(1.25) / 2);
      const open = reaches(extent * pitch, last > SUMMARY ? 5.1 : 6);
      const full = reaches(pitch, last === FULL ? 8 : 10);
      const maximum = !open ? SUMMARY : part.children.length ? OPEN : full ? FULL : COARSE;
      // With unlimited space the direct traversal predicts the entire cut.
      // Under pressure, decode each admitted replacement and check its coverage.
      if (unlimited === 'retained') {
        expect(
          level === SUMMARY ||
            (extent &&
              (part.children.length ? level === OPEN : level === FULL || level === COARSE)),
        ).toBeTruthy();
      } else if (unlimited) {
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
          // In plan, only a peak with neighbors in its own 8x8 cell has a base.
          if (
            drawn &&
            !source.cells[0]?.far &&
            camera.mode === 'plan' &&
            part.members.some(
              (r) =>
                r !== leader &&
                Math.floor((r.u - root.u) / 8) === Math.floor((leader.u - root.u) / 8) &&
                Math.floor((r.v - root.v) / 8) === Math.floor((leader.v - root.v) / 8),
            )
          ) {
            bases.add(leader.rank);
          }
        }
        if (leader && source.cells[0]?.far) {
          cover(leader);
        }
        for (const { runs, far } of source.cells) {
          for (let k = 0; k < runs.length; k += 6) {
            for (let j = 0; j < runs[k + 5]!; j++) {
              const u = source.fragment.u + runs[k]! + runs[k + 4]! * j;
              const v = source.fragment.v + runs[k + 1]!;
              if (far) {
                // Every source corner is covered once. Empty slots between
                // rows may be filled within a single far cell.
                for (let x = u; x < u + runs[k + 2]!; x++) {
                  for (let y = v; y < v + runs[k + 3]!; y++) {
                    const row = rowAt(x, y);
                    if (row) {
                      cover(row);
                    }
                  }
                }
                continue;
              }
              const row = rowAt(u, v);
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
    expect(new Set(choice.active).size).toBe(active.size);
    expect(choice.active.every((i) => active.has(i))).toBe(true);
    expect(choice.level.every((level, i) => (level !== HIDDEN) === active.has(i))).toBe(true);
    let exact = 0;
    for (const { rank, id, u, v } of rows) {
      const i = expected[rank]!;
      if (support[rank]! >= 0 || (visible[rank] && support[rank] !== -2)) {
        throw new Error(`Missing support for ${id}`);
      }
      if (drawn && visible[rank]) {
        const actual = drawn.get(u, v);
        const objects = Number(i >= 0);
        const blocks = Number(i < 0 || bases.has(rank));
        if (actual?.objects !== objects || actual.blocks !== blocks) {
          throw new Error(
            `Drawn support for ${id} at ${u},${v} is ${JSON.stringify(actual)}. Expected ${JSON.stringify({ blocks, objects })}.`,
          );
        }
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
    const listed = new Set(Array.from(view.targets.slots));
    expect(view.targets.slots.length).toBe(parents.size);
    expect(listed.size).toBe(parents.size);
    for (const [id, slot] of slots) {
      if (
        listed.has(slot) !== parents.has(slot) ||
        view.targets.visible(id) !== parents.has(slot) ||
        (parents.has(slot) && view.targets.parent(slot) !== parents.get(slot))
      ) {
        throw new Error(`Unexpected presentation of ${id}`);
      }
    }
    const detail =
      levels.size > 1
        ? 'mixed'
        : levels.has(FULL)
          ? 'full'
          : levels.has(COARSE)
            ? 'coarse'
            : levels.has(SUMMARY)
              ? 'summary'
              : 'empty';
    expect(view.detail).toBe(detail);
  }
  return { rows, verify };
}

function isEditable(model: SummaryTree): model is SummaryModel {
  return 'preparePatch' in model && typeof model.preparePatch === 'function';
}

export function checkFlatCoverage(scene: PlacedScene, snapshot: SceneSnapshot): SummaryModel {
  const { binding, index, replay, decode } = drawProbe(snapshot);
  const { model } = binding.overview!;
  if (!isEditable(model)) {
    throw new Error('Expected an editable scene');
  }
  const heights = scene.placements.map(
    (p) => Math.fround(p.entityId === 'n0' ? 0.995 : 0.36) * p.heightEnvelope,
  );
  const { rows, verify } = reference(scene, model, heights);
  const { select } = createSelector(index, model);
  const prices = {
    cost(_part: number, level: number) {
      return level === SUMMARY ? 1 : level === COARSE ? 101 : 0;
    },
  };
  for (const mode of ['plan', 'isometric'] as const) {
    const zoom = mode === 'plan' ? 3 : 6 / Math.sqrt(1.25);
    const seam = createViewportCamera({
      mode,
      zoom,
      widthCss: 100,
      heightCss: 100,
      centerU: 320.5,
      centerV: 288.5,
    });
    let last: Selection | undefined;
    // At most one Coarse tile fits. Alternate across the seam with unchanged
    // intent, then explicitly reselect the same owner without moving the camera.
    for (const dx of [0.1, -0.2, 0.2, -0.2, 0]) {
      seam.panBy(dx, 0);
      last = select(seam, 175, { id: 'R', revision: dx ? 1 : 2 }, prices, last);
      const open = last.active.filter((i) => last!.level[i] === COARSE);
      expect(open).toEqual([last.focusRegion]);
      const { tileU, tileV } = model.regions[open[0]!]!;
      expect([tileU, tileV]).toEqual(dx ? [19, 17] : [20, mode === 'plan' ? 17 : 18]);
    }

    const camera = createViewportCamera({
      mode,
      zoom,
      widthCss: 1440,
      heightCss: 900,
      centerU: 332.5,
      centerV: 300,
    });
    for (const limit of [48_000, 64_000]) {
      const draw = replay(camera, 1, limit)();
      verify(camera, draw.choice, draw.view, undefined, false, decode(camera, draw));
    }
    const draws = [replay(camera, 1), replay(camera, 2)] as const;
    function frame() {
      const a = draws[0]();
      const b = draws[1]();
      // Both submissions use the same immutable resources at this step.
      // Compare all page IDs and addresses before decoding the common geometry.
      const first = a.view.targets.slots;
      const second = b.view.targets.slots;
      expect(first.length).toBe(second.length);
      expect(Array.from(first).every((slot, i) => slot === second[i])).toBe(true);
      expect(a.choice.level.every((level, i) => level === b.choice.level[i])).toBe(true);
      expect(a.ids.length).toBe(b.ids.length);
      expect(a.ids.every((id, i) => id === b.ids[i])).toBe(true);
      expect(rows.every(({ rank }) => a.view.ownerAt(rank) === b.view.ownerAt(rank))).toBe(true);
      expect(a.count).toBe(b.count);
      verify(camera, a.choice, a.view, a.previous, false, decode(camera, a));
      return a;
    }
    const start = frame();
    expect(start.view.detail).toBe('mixed');
    expect(start.choice.deferredExpansions).toBeGreaterThan(0);
    // Raise an unpromoted but visible member of an active summary.
    const row = rows.find((r) => intersects(camera, r) && start.view.ownerAt(r.rank) < 0)!;
    for (const metric of [1, 0]) {
      binding.patch({ patchInstances() {} }, row.id, 'metric', metric);
      row.height = Math.fround(metric ? 0.995 : 0.36);
      const changed = frame();
      expect(changed.view.targets.visible(row.id)).toBe(Boolean(metric));
      camera.flyTo({ centerU: metric ? 336.1 : 335.9, centerV: 300, zoom }, 0);
      frame();
    }
    camera.flyTo({ centerU: 665, centerV: 300, zoom }, 0);
    frame();
    camera.flyTo({ centerU: 332.5, centerV: 332.5, zoom: zoom / 6 }, 0);
    const far = frame();
    expect(far.choice.visited).toBe(1);
    expect(far.view.visibleInstances).toBe(1);

    // Price and decode both submitted lists during a real zoom. The stationary
    // selector sees the same successful inputs, independent of the displayed cut.
    const moving = replay(camera, 1);
    const discrete = replay(camera, 1);
    moving(0);
    discrete();
    camera.flyTo({ centerU: 332.5, centerV: 300, zoom }, 0);
    moving(1);
    discrete();
    const mixed = moving(46);
    const exact = discrete();
    expect(mixed.blend?.weightB).toBe(0.25);
    expect(mixed.choice.level).toEqual(exact.choice.level);
    verify(
      camera,
      mixed.view,
      mixed.view,
      undefined,
      'retained',
      decode(camera, { choice: mixed.view, ids: mixed.ids }),
    );
    verify(
      camera,
      exact.choice,
      exact.view,
      exact.previous,
      false,
      decode(camera, { choice: exact.choice, ids: mixed.blend!.chunksB }),
    );
    for (const u of [336.1, 335.9, 665]) {
      camera.flyTo({ centerU: u, centerV: 300, zoom }, 0);
      const shown = moving(u === 665 ? 135 : 90);
      const next = discrete();
      expect(shown.choice.level).toEqual(next.choice.level);
      expect(shown.choice.openOrder).toEqual(next.choice.openOrder);
      const ids = shown.blend?.active === 'b' ? shown.blend.chunksB : shown.ids;
      verify(
        camera,
        shown.view,
        shown.view,
        undefined,
        'retained',
        decode(camera, { choice: shown.view, ids }),
      );
    }
    const final = moving(500);
    expect(final.blend).toBeUndefined();
    expect(final.ids).toEqual(discrete().ids);
  }
  return model;
}
