import { CHUNK_SIZE } from '../layout/grid.js';
import type { LayoutContact } from '../layout/model.js';
import type { Bounds, Chunk, PackedFragment, SceneSnapshot } from '../layout/snapshot.js';
import type { SummaryTree } from '../layout/summary.js';
import type { PolylineBatch, RenderChunk } from '../render/backend.js';

interface Interval {
  readonly start: number;
  readonly end: number;
}

/** Missing intervals along each edge in clockwise perimeter order. */
export type Cuts = Interval[][];

export interface WallSide {
  /** Opening this summary exposes the side, possibly through a technical group. */
  readonly owner: number;
  /** Direct blocks have no primary of their own. */
  readonly primary: number | null;
}

export interface WallPage {
  readonly contact: LayoutContact;
  readonly before: WallSide;
  readonly after: WallSide;
  readonly bounds: Bounds;
  readonly closed: string;
  readonly open: string;
}

/** Physical sides keyed by target. A unary chain is ordered outside in. */
export type DockedSides = ReadonlyMap<string, readonly string[] | null>;

export interface Boundaries {
  readonly width: number;
  readonly docked: DockedSides;
  readonly outlines: Map<number, Cuts | null>;
  readonly noGuides: Set<number>;
  readonly fixed: Map<Chunk, number[]>;
  readonly walls: Map<number, WallPage[]>;
}

function removeSharedEdge(
  cuts: Cuts,
  parent: PackedFragment,
  child: PackedFragment,
  contact: LayoutContact,
  before: boolean,
) {
  const vertical = contact.axis === 'u';
  const base = vertical ? child.v - parent.v : child.u - parent.u;
  const from = contact.start - base;
  const to = contact.end - base;
  const side = vertical ? (before ? 1 : 3) : before ? 2 : 0;
  const length = vertical ? child.spanV : child.spanU;
  cuts[side]!.push(
    side < 2 ? { start: from, end: to } : { start: length - to, end: length - from },
  );
}

// Keep the uncut endpoints and normalized clip parameters so adjacent chunks
// meet on the same pixel, even at a fractional opening.
function section(
  rows: number[],
  vertical: boolean,
  at: number,
  anchor: number,
  start: number,
  end: number,
) {
  const lo = Math.max(start, anchor);
  const hi = Math.min(end, anchor + CHUNK_SIZE);
  if (lo >= hi) {
    return;
  }
  const a = start - anchor;
  const b = end - anchor;
  rows.push(
    vertical ? at : a,
    vertical ? a : at,
    0,
    vertical ? at : b,
    vertical ? b : at,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    (lo - start) / (end - start),
    (hi - start) / (end - start),
  );
}

export function prepareBoundaries(
  snapshot: SceneSnapshot,
  model: SummaryTree | undefined,
  namespace: string,
  outlineWidth: number,
  register: (id: string, page: RenderChunk) => void,
): Boundaries | undefined {
  const { branches, fragments, chunks, origin } = snapshot;
  if (!branches.some((branch) => branch.mode !== 'separated')) {
    return;
  }
  const byId = new Map(fragments.map((fragment, i) => [fragment.fragmentId, i]));
  // The backend accepts all positive finite Float32 widths.
  const width = Math.min(2 * outlineWidth, 3.4028234663852886e38);
  const sides = new Set<number>();
  const outlines = new Map<number, Cuts | null>();
  const noGuides = new Set<number>();
  const walls = new Map<number, WallPage[]>();
  const fixed = new Map<Chunk, number[]>();
  // The validated root covers a dense grid from (0, 0), ordered by u then v.
  const rowsPerColumn = chunks[chunks.length - 1]!.cellV + 1;
  let serial = 0;

  function add(owner: number, page: WallPage) {
    const pages = walls.get(owner);
    if (pages) {
      pages.push(page);
    } else {
      walls.set(owner, [page]);
    }
  }

  function side(id: string, parent: number): WallSide {
    const child = byId.get(id);
    if (child === undefined) {
      return { owner: model!.regionByFragment[parent]!, primary: null };
    }
    const primary = model!.regionByFragment[child]!;
    return { owner: model!.regions[primary]!.parent, primary };
  }

  const shapes = new Map<string, PolylineBatch>();

  function line(id: string, chunk: Chunk, batch: PolylineBatch) {
    register(id, {
      originU: chunk.origin[0]!,
      originV: chunk.origin[1]!,
      geometryRevision: chunk.geometryRevision,
      polylines: [batch],
    });
  }

  function buildWall(parentIndex: number, contact: LayoutContact) {
    const parent = fragments[parentIndex]!;
    const { axis, start, end, portal } = contact;
    const vertical = axis === 'u';
    const along = vertical ? 'v' : 'u';
    const offset = parent[along] - origin[along];
    const normal = parent[axis] - origin[axis] + contact.at;
    const cell = Math.floor(normal / CHUNK_SIZE);
    const at = normal - cell * CHUNK_SIZE;
    const center = portal![along];
    const radius = Math.min(0.5, (end - start) / 4);
    const first = Math.floor((offset + start) / CHUNK_SIZE);
    const last = Math.ceil((offset + end) / CHUNK_SIZE);
    const before = model && side(contact.beforeId, parentIndex);
    const after = model && side(contact.afterId, parentIndex);
    const gapStart = center - radius;
    const gapEnd = center + radius;
    function opening(rows: number[], anchor: number) {
      section(rows, vertical, at, anchor, start, gapStart);
      section(rows, vertical, at, anchor, gapEnd, end);
      return rows;
    }
    function stroke(anchor: number, open: boolean): PolylineBatch {
      // Only segments reaching this chunk determine its mesh. Keep their
      // uncut endpoints: two full-width clips can have different parameters.
      const from = open && gapStart <= anchor ? gapEnd : start;
      const to = open && gapEnd >= anchor + CHUNK_SIZE ? gapStart : end;
      const split = open && from === start && to === end;
      const key = axis + at + ':' + (from - anchor) + ':' + (to - anchor) + (split ? ':gap' : '');
      let batch = shapes.get(key);
      if (!batch) {
        const rows: number[] = [];
        if (split) {
          opening(rows, anchor);
        } else {
          section(rows, vertical, at, anchor, from, to);
        }
        batch = { segments: new Float64Array(rows), color: 'outline', width, widthUnit: 'css' };
        shapes.set(key, batch);
      }
      return batch;
    }
    for (let i = first; i < last; i++) {
      const chunk = chunks[vertical ? cell * rowsPerColumn + i : i * rowsPerColumn + cell]!;
      const anchor = i * CHUNK_SIZE - offset;
      if (!before || !after) {
        fixed.set(chunk, opening(fixed.get(chunk) ?? [], anchor));
        continue;
      }
      const closed = namespace + ':wall:' + serial++;
      const open = closed + ':open';
      line(closed, chunk, stroke(anchor, false));
      line(open, chunk, stroke(anchor, true));
      const lo = parent[along] + Math.max(start, anchor);
      const hi = parent[along] + Math.min(end, anchor + CHUNK_SIZE);
      const edge = parent[axis] + contact.at;
      const bounds = {
        minU: vertical ? edge : lo,
        maxU: vertical ? edge : hi,
        minV: vertical ? lo : edge,
        maxV: vertical ? hi : edge,
        minZ: 0,
        maxHeightZ: 0,
      };
      const page = { contact, before, after, bounds, closed, open };
      add(before.owner, page);
      if (before.owner !== after.owner) {
        add(after.owner, page);
      }
    }
  }

  for (const branch of branches) {
    if (branch.mode === 'separated') {
      continue;
    }
    const parent = byId.get(branch.parentId)!;
    if (branch.mode === 'docked') {
      // A guide from any ancestor on the same integral line would seal the opening.
      let ancestor = parent;
      while (!noGuides.has(ancestor)) {
        noGuides.add(ancestor);
        ancestor = byId.get('p:' + fragments[ancestor]!.spatialHostId)!;
      }
    }
    for (const contact of branch.contacts) {
      for (const id of [contact.beforeId, contact.afterId]) {
        const child = byId.get(id);
        if (child === undefined) {
          continue;
        }
        if (branch.mode === 'continuous') {
          outlines.set(child, null);
        } else {
          sides.add(child);
          const cuts = outlines.get(child) ?? [[], [], [], []];
          removeSharedEdge(
            cuts,
            fragments[parent]!,
            fragments[child]!,
            contact,
            id === contact.beforeId,
          );
          outlines.set(child, cuts);
        }
      }
      if (contact.portal) {
        buildWall(parent, contact);
      }
    }
  }
  for (const cuts of outlines.values()) {
    if (cuts) {
      for (const edge of cuts) {
        edge.sort((a, b) => a.start - b.start);
      }
    }
  }
  // The outermost primary owns a coincident perimeter, whether the
  // wrappers are above a contact branch or on one of its sides.
  const wrappers = new Map<number, number>();
  for (let i = 0; i < fragments.length; i++) {
    const child = fragments[i]!;
    const parent = byId.get('p:' + child.spatialHostId)!;
    const outer = fragments[parent]!;
    if (
      i !== parent &&
      child.u === outer.u &&
      child.v === outer.v &&
      child.spanU === outer.spanU &&
      child.spanV === outer.spanV
    ) {
      outlines.set(i, null);
      wrappers.set(parent, i);
    }
  }
  const docked = new Map<string, readonly string[] | null>();
  for (const i of sides) {
    const id = fragments[i]!.logicalContainerId;
    if (!wrappers.has(i)) {
      docked.set(id, null);
      continue;
    }
    const group = [id];
    for (let child = wrappers.get(i); child !== undefined; child = wrappers.get(child)) {
      group.push(fragments[child]!.logicalContainerId);
    }
    for (const member of group) {
      docked.set(member, group);
    }
  }
  return { width, docked, outlines, noGuides, fixed, walls };
}
