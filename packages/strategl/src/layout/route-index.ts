import { check } from '../guards.js';
import type { Box } from './graph.js';
import { groundAxisRange } from './grid.js';
import type { Edge, GraphLayout, LayoutLeaf, Point, Port } from './model.js';
import { safeInteger, SLOT_PITCH } from './shelves.js';
import {
  checkPort,
  forEachRow,
  indexScene,
  readFootprint,
  uint32,
  unique,
  verticalExtent,
  type SceneIndex,
} from './validation.js';

/** Physical ancestry only. The two offsets encode the link in the parent's
 * coordinates. Coincident wrappers retain their identity and have no run. */
export interface Region extends Point {
  readonly depth: number;
  readonly parent: Region | undefined;
  readonly offsetU: number;
  readonly offsetV: number;
}

export interface Endpoint extends Box {
  readonly region: Region;
  readonly heightEnvelope: number;
  readonly container: boolean;
  readonly ports: ReadonlyMap<string, Port> | undefined;
}

export interface RouteIndex {
  readonly origin: Point;
  readonly edges: ReadonlyMap<string, Edge>;
  readonly ends: ReadonlyMap<string, Endpoint>;
}

function region({ u, v }: Point, parent?: Region): Region {
  return {
    u,
    v,
    parent,
    depth: parent ? parent.depth + 1 : 0,
    offsetU: parent ? u - parent.u : 0,
    offsetV: parent ? v - parent.v : 0,
  };
}

function checkBox(box: Box) {
  safeInteger(box.u, 'u');
  safeInteger(box.v, 'v');
  safeInteger(box.spanU, 'spanU', 1);
  safeInteger(box.spanV, 'spanV', 1);
  safeInteger(box.u + box.spanU, 'far u');
  safeInteger(box.v + box.spanV, 'far v');
}

function sameBox(a: Box, b: Box) {
  return a.u === b.u && a.v === b.v && a.spanU === b.spanU && a.spanV === b.spanV;
}

/** One full clear row above each shelf, one clear column on each side.
 * A short item can leave on its own side, even next to a taller one. */
function shelves(parent: Box, boxes: Box[]): number {
  boxes.sort((a, b) => a.v - b.v || a.u - b.u);
  let row = -Infinity;
  let bottom = parent.v;
  let right = parent.u;
  for (const box of boxes) {
    if (box.v !== row) {
      check(box.v > bottom, 'Missing routing lane between shelves');
      row = box.v;
      right = parent.u;
    }
    check(box.u > right, 'Missing routing lane between neighbors');
    right = box.u + box.spanU;
    bottom = Math.max(bottom, box.v + box.spanV);
    check(
      right < parent.u + parent.spanU && bottom < parent.v + parent.spanV,
      'Missing routing inset',
    );
  }
  return bottom;
}

function checkLeaf(leaf: LayoutLeaf, items: Box[]) {
  const { grid } = leaf;
  const sites: Box[] = [];
  const occupied = new Set<number>();
  if (grid !== null) {
    safeInteger(grid.columns, 'columns', 1);
    safeInteger(grid.rows, 'rows', 1);
    safeInteger(grid.columns * grid.rows, 'grid capacity', 1);
    safeInteger(grid.u, 'grid u');
    safeInteger(grid.v, 'grid v');
    check(
      grid.u > leaf.u &&
        grid.u - leaf.u + grid.columns * SLOT_PITCH <= leaf.spanU &&
        grid.v - leaf.v + grid.rows * SLOT_PITCH <= leaf.spanV,
      'Invalid routing grid bounds',
    );
  }
  for (const item of items) {
    if (item.spanU !== 1 || item.spanV !== 1) {
      sites.push(item);
      continue;
    }
    check(grid !== null, 'Missing routing grid');
    const x = (item.u - grid.u) / SLOT_PITCH;
    const y = (item.v - grid.v) / SLOT_PITCH;
    const slot = y * grid.columns + (y % 2 === 0 ? x : grid.columns - 1 - x);
    check(
      Number.isInteger(x) &&
        Number.isInteger(y) &&
        x >= 0 &&
        x < grid.columns &&
        y >= 0 &&
        y < grid.rows &&
        slot < grid.occupied &&
        !occupied.has(slot),
      'Invalid routing slot',
    );
    occupied.add(slot);
  }
  const bottom = shelves(leaf, sites);
  check(
    leaf.spanU >= 3 &&
      leaf.spanV >= 3 &&
      (!grid || (grid.v > bottom && grid.occupied === occupied.size)),
    'Invalid leaf grid or inset',
  );
}

/** Validate the occupied rectangles once. Keep no raster, adjacency lists
 * or sibling collections on the query path. */
export function prepareRouteIndex(
  { scene, leaves }: GraphLayout,
  edgeOwnership: 'borrow' | 'capture',
): {
  routing: RouteIndex;
  source: SceneIndex;
} {
  check(
    Array.isArray(scene.routes) &&
      !scene.routes.length &&
      Array.isArray(scene.corridors) &&
      !scene.corridors.length,
    'Expected a layout without static paths',
  );
  const { u, v } = scene.origin;
  const index = indexScene(scene);
  const ends = new Map<string, Endpoint>();
  const blocks = new Map<string, LayoutLeaf>();
  const children = new Map<string, Box[]>();
  const items = new Map<string, Box[]>();
  const leafRegions = new Map<string, Region>();
  const parents = new Map(index.containers.map(({ id, parentId }) => [id, parentId]));
  forEachRow(leaves, 'leaves', (leaf) => {
    const id = leaf.logicalContainerId;
    check(index.primary.has(id), 'Unknown leaf owner');
    checkBox(leaf);
    unique(blocks, id, leaf, 'physical block');
    items.set(id, []);
  });
  let roots = 0;
  for (const id of index.parentFirst) {
    const box = index.fragments[index.primary.get(id)!]!;
    checkBox(box);
    check(box.fragmentId === 'p:' + id, 'Invalid primary address');
    const parent = parents.get(id)!;
    if (parent === null) {
      roots++;
      check(box.u === u && box.v === v, 'Invalid routing origin');
      const us = groundAxisRange(u, u, u + box.spanU);
      const vs = groundAxisRange(v, v, v + box.spanV);
      uint32((us.last + 1) * (vs.last + 1), 'ground chunk count');
    } else {
      children.get(parent)!.push(box);
    }
    const primary = region(box, parent === null ? undefined : ends.get(parent)!.region);
    children.set(id, []);
    ends.set(id, {
      u: box.u,
      v: box.v,
      spanU: box.spanU,
      spanV: box.spanV,
      region: primary,
      heightEnvelope: 0,
      container: true,
      ports: index.ports.get(id),
    });
  }
  check(roots === 1, 'Expected one routing root');
  for (const [id, boxes] of children) {
    const primary = ends.get(id)!;
    const leaf = blocks.get(id);
    if (!boxes.length) {
      check(
        !!leaf && leaf.id === 'p:' + id && sameBox(primary, leaf),
        'Missing or mismatched physical leaf',
      );
      leafRegions.set(id, primary.region);
    } else {
      if (leaf) {
        check(leaf.id === 'b:' + id, 'Invalid mixed block address');
        boxes.push(leaf);
        leafRegions.set(id, region(leaf, primary.region));
      }
      if (boxes.length === 1) {
        check(sameBox(primary, boxes[0]!), 'Mismatched unary boundary');
      } else {
        shelves(primary, boxes);
      }
    }
  }
  for (let i = 0; i < index.sources.length; i++) {
    const { id, containerId, ports } = index.nodes[i] ?? index.landmarks[i - index.nodes.length]!;
    const place = index.placements.get(id)!;
    const group = leafRegions.get(containerId);
    const { u, v, baseZ, heightEnvelope } = place;
    check(!!group && baseZ === 0, 'Expected a grounded object in a leaf');
    const item = {
      u,
      v,
      heightEnvelope: verticalExtent(id, ports, baseZ, heightEnvelope).heightEnvelope,
      spanU: 1,
      spanV: 1,
      region: group,
      container: false,
      ports: index.ports.get(id),
    };
    readFootprint(index.sources[i]!.footprint, id, item);
    checkBox(item);
    for (const port of ports) {
      checkPort(port, item.spanU, item.spanV, id);
    }
    ends.set(id, item);
    items.get(containerId)!.push(item);
  }
  for (const [id, leaf] of blocks) {
    const objects = items.get(id)!;
    check(objects.length > 0 || !children.get(id)!.length, 'Empty mixed block');
    checkLeaf(leaf, objects);
  }
  // A standalone query can return the immutable layout's own records.
  // Frame submission must never invoke host getters after installation.
  const rows = edgeOwnership === 'borrow' ? scene.edges : index.edges;
  const edges = new Map<string, Edge>();
  for (const [id, i] of index.edgeIndices) {
    check((index.edges[i]!.weight ?? 0) >= 0, 'Invalid routing weight');
    edges.set(id, rows[i]!);
  }
  const routing: RouteIndex = { origin: { u, v }, edges, ends };
  return { routing, source: index };
}
