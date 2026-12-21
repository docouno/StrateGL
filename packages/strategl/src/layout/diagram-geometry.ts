import { check } from '../guards.js';
import type { BaseMetrics } from '../labels/font.js';
import { fitsWorldOrigin } from '../render/limits.js';
import { packedLineCoordinate } from '../segment.js';
import type { DiagramLayout, DiagramStep } from './diagram-model.js';
import type { DiagramTopology } from './diagram-paths.js';
import { boundary, cellAt, groundAxisRange, local, positiveEnd } from './grid.js';
import type { Footprint, Point } from './model.js';
import { preparePath, representablePath, type PathSegment } from './path.js';

export const diagramReadingZoom = 48;
export const diagramEm = 16;
export const diagramRowLimit = 32_000;
const padding = 6 / diagramReadingZoom;
const clearance = 8 / diagramReadingZoom;
const fieldMargin = 0.5;
// One sixteenth of a CSS pixel at the maximum plan zoom.
const packingTolerance = 2 ** -16;
export const arrowLength: number = 8 / diagramReadingZoom;
export const arrowRadius: number = 4 / diagramReadingZoom;

export function textSize(line: BaseMetrics): Footprint {
  return [
    ((line.right - line.left) * diagramEm) / diagramReadingZoom,
    ((line.bottom - line.top) * diagramEm) / diagramReadingZoom,
  ];
}

export interface DiagramGeometry {
  readonly origin: Point;
  readonly spanU: number;
  readonly spanV: number;
  readonly gap: number;
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function box(x: number, y: number, u = x, v = y): Box {
  return {
    left: Math.min(x, u),
    right: Math.max(x, u),
    top: Math.min(y, v),
    bottom: Math.max(y, v),
  };
}

function distance(a: Box, b: Box): number {
  const x = Math.max(0, a.left - b.right, b.left - a.right);
  const y = Math.max(0, a.top - b.bottom, b.top - a.bottom);
  return x === 0 || y === 0 ? x + y : Math.hypot(x, y);
}

function include(a: Box, b: Box): void {
  a.left = Math.min(a.left, b.left);
  a.top = Math.min(a.top, b.top);
  a.right = Math.max(a.right, b.right);
  a.bottom = Math.max(a.bottom, b.bottom);
}

function stepBounds(step: DiagramStep, label: BaseMetrics, base: Point): Box {
  const {
    u,
    v,
    footprint: [w, h],
    id,
  } = step;
  const [width, height] = textSize(label);
  const x = (width + 2 * padding) / w;
  const y = (height + 2 * padding) / h;
  check((step.shape === 'diamond' ? x + y : Math.max(x, y)) <= 1, `Text does not fit step ${id}`);
  positiveEnd(u, w, `${id}.width`);
  positiveEnd(v, h, `${id}.height`);
  return box(u - base.u, v - base.v, u - base.u + w, v - base.v + h);
}

function marker(tip: Point, start: Point, base: Point): Box {
  const x = tip.u - base.u,
    y = tip.v - base.v;
  if (tip.u === start.u) {
    return box(x - arrowRadius, y, x + arrowRadius, y - Math.sign(tip.v - start.v) * arrowLength);
  }
  return box(x, y - arrowRadius, x - Math.sign(tip.u - start.u) * arrowLength, y + arrowRadius);
}

interface Exit {
  id: string;
  index: number;
  center: Box;
  bounds: Box;
}

function checkExits(exits: Exit[], lines: Box[], blocks: Box[], markers: Map<number, Box>): void {
  for (const exit of exits) {
    const { id, index, center, bounds } = exit;
    const axis = lines[index]!;
    const x = center.left,
      y = center.top;
    const alongU = axis.top === axis.bottom;
    check(
      alongU ? axis.left < x && x < axis.right : axis.top < y && y < axis.bottom,
      `Exit outside first segment of ${id}`,
    );
    const gap = distance(center, axis);
    const leader = alongU ? box(x, y, x, axis.top) : box(x, y, axis.left, y);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      check(distance(bounds, line) > 0, `Exit intersects line at ${id}`);
      check(i === index || gap < distance(center, line), `Ambiguous exit of ${id}`);
    }
    function clear(other: Box) {
      check(distance(bounds, other) > 0 && distance(leader, other) > 0, `Obstructed exit of ${id}`);
    }
    for (const block of blocks) {
      clear(block);
    }
    for (const arrow of markers.values()) {
      clear(arrow);
    }
    for (const other of exits) {
      if (other !== exit) {
        clear(other.bounds);
      }
    }
  }
}

function checkSpacing(
  layout: DiagramLayout,
  topology: DiagramTopology,
  lines: Box[],
  blocks: Box[],
  markers: Map<number, Box>,
): number {
  const { links } = topology;
  const { steps, segments } = layout;
  let gap = Infinity;
  for (let i = 0; i < blocks.length; i++) {
    for (let j = 0; j < i; j++) {
      if (distance(blocks[i]!, blocks[j]!) < clearance) {
        throw new RangeError(
          `Insufficient clearance between steps ${steps[i]!.id} and ${steps[j]!.id}`,
        );
      }
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const { from, to } = links[i]!;
    const { id } = segments[i]!;
    const arrow = markers.get(i);
    const length = line.right - line.left + (line.bottom - line.top);
    check(length >= (arrow ? 12 / diagramReadingZoom : clearance), `Short segment ${id}`);
    gap = Math.min(gap, length);
    for (let j = 0; j < blocks.length; j++) {
      const block = blocks[j]!;
      if (from.owner !== steps[j] && to.owner !== steps[j]) {
        gap = Math.min(gap, distance(block, line));
      }
      if (arrow && to.owner !== steps[j] && distance(block, arrow) < clearance) {
        throw new RangeError(`Marker near step at ${id}`);
      }
    }
    for (let j = 0; j < i; j++) {
      const other = links[j]!;
      if (from !== other.from && from !== other.to && to !== other.from && to !== other.to) {
        gap = Math.min(gap, distance(line, lines[j]!));
      }
    }
    check(gap >= clearance, `Crossing or insufficient clearance at segment ${id}`);
    for (const [j, other] of markers) {
      if (
        i !== j &&
        (distance(line, other) < clearance ||
          (arrow && j < i && distance(arrow, other) < clearance))
      ) {
        throw new RangeError(`Obstructed marker at segment ${id}`);
      }
    }
  }
  return gap;
}

// Compare in the owner's local coordinates. Adding a large world anchor
// before this comparison can round a real port-to-stroke gap to zero.
function checkEndpoint(
  origin: Point,
  path: PathSegment,
  atStart: boolean,
  joint: DiagramTopology['links'][number]['from'],
  id: string,
): void {
  const { owner, port } = joint;
  if (!owner || !port) {
    return;
  }
  const moving = path.horizontal ? 'u' : 'v';
  const endCell = atStart !== path.reverse ? path.range.first : path.range.last;
  for (const axis of ['u', 'v'] as const) {
    const grid = origin[axis];
    const anchor = boundary(grid, cellAt(owner[axis], grid));
    const stroke = boundary(grid, axis === moving ? endCell : path.fixedCell);
    const end =
      axis === 'u' ? (atStart ? path.startU : path.endU) : atStart ? path.startV : path.endV;
    const actual = stroke - anchor + packedLineCoordinate(end - stroke);
    const expected = local(owner[axis], anchor) + port[axis];
    check(
      Math.abs(actual - expected) <= packingTolerance,
      `Packed port mismatch on ${axis} of ${id}`,
    );
  }
}

// Check the field actually drawn by the first and last ground cells.
// At large origins, adding a margin in world coordinates may absorb it.
function fieldAxis(base: number, min: number, max: number, axis: 'u' | 'v') {
  const start = base + (min - fieldMargin);
  const span = max - min + 2 * fieldMargin;
  const end = positiveEnd(start, span, 'diagram field');
  check(fitsWorldOrigin(start) && fitsWorldOrigin(end), 'Diagram field exceeds world range');
  const range = groundAxisRange(start, start, end);
  const last = boundary(start, range.last);
  const low = min - (start - base);
  const high = last - base + local(end, last) - max;
  check(
    Math.min(low, high) >= fieldMargin - packingTolerance,
    `Lost diagram field margin on ${axis}`,
  );
  return { start, span, count: range.last - range.first + 1 };
}

// Count sections arithmetically before any cell or glyph is expanded.
// Include all highlights, one root outline and one shared tip per final stroke.
function checkPacking(
  layout: DiagramLayout,
  topology: DiagramTopology,
  labels: readonly BaseMetrics[],
  origin: Point,
  cols: number,
  rows: number,
): void {
  // The root highlight follows the perimeter, split at every cell boundary.
  let cost = cols * rows + 2 * (cols + rows) + layout.steps.length * 8 + topology.arrows.size * 4;
  for (const label of labels) {
    cost += label.count;
  }
  check(cost <= diagramRowLimit, 'Diagram field, figures or text exceed row budget');
  for (let i = 0; i < layout.segments.length; i++) {
    const { id, from, to } = layout.segments[i]!;
    const path = preparePath([from, to], origin, id)[0]!;
    const { range } = path;
    cost += 2 * (range.last - range.first + 1);
    check(cost <= diagramRowLimit, `Diagram row budget exceeded at segment ${id}`);
    check(representablePath(range), `Collapsed section of ${id}`);
    const link = topology.links[i]!;
    checkEndpoint(origin, path, true, link.from, id);
    checkEndpoint(origin, path, false, link.to, id);
  }
}

export function checkDiagramGeometry(
  layout: DiagramLayout,
  topology: DiagramTopology,
  labels: readonly BaseMetrics[],
): DiagramGeometry {
  const { steps, segments, connections } = layout;
  const base = steps[0]!;
  const blocks = steps.map((s, i) => stepBounds(s, labels[i]!, base));
  const field = { ...blocks[0]! };
  for (const block of blocks) {
    include(field, block);
  }
  const markers = new Map<number, Box>();
  const lines = segments.map(({ from, to }, i) => {
    const line = box(from.u - base.u, from.v - base.v, to.u - base.u, to.v - base.v);
    include(field, line);
    if (topology.arrows.has(i)) {
      const arrow = marker(to, from, base);
      markers.set(i, arrow);
      include(field, arrow);
    }
    return line;
  });
  const exits: Exit[] = [];
  for (const { exit, id } of connections) {
    if (!exit) {
      continue;
    }
    const [w, h] = textSize(labels[steps.length + exits.length]!);
    const x = exit.u - base.u,
      y = exit.v - base.v;
    const bounds = box(
      x - w / 2 - padding,
      y - h / 2 - padding,
      x + w / 2 + padding,
      y + h / 2 + padding,
    );
    include(field, bounds);
    exits.push({ id, index: topology.paths.get(id)![0]!, bounds, center: box(x, y) });
  }
  const horizontal = fieldAxis(base.u, field.left, field.right, 'u');
  const vertical = fieldAxis(base.v, field.top, field.bottom, 'v');
  const origin = { u: horizontal.start, v: vertical.start };
  const spanU = horizontal.span,
    spanV = vertical.span;
  checkPacking(layout, topology, labels, origin, horizontal.count, vertical.count);
  let gap = checkSpacing(layout, topology, lines, blocks, markers);
  checkExits(exits, lines, blocks, markers);

  // Steps alone store a Float32 lower corner. Recheck tight clearances
  // with the same chunk-local values that picking and outlines will use.
  let shifted = false;
  for (let i = 0; i < steps.length; i++) {
    const {
      u,
      v,
      footprint: [w, h],
    } = steps[i]!;
    const ou = boundary(origin.u, cellAt(u, origin.u)),
      ov = boundary(origin.v, cellAt(v, origin.v));
    const x = ou - base.u + local(u, ou),
      y = ov - base.v + local(v, ov);
    if (x !== blocks[i]!.left || y !== blocks[i]!.top) {
      blocks[i] = box(x, y, x + w, y + h);
      shifted = true;
    }
  }
  if (shifted) {
    gap = Math.min(gap, checkSpacing(layout, topology, lines, blocks, markers));
    checkExits(exits, lines, blocks, markers);
  }
  return { origin, spanU, spanV, gap };
}
