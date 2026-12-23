import { fast2SumErr } from '../finite.js';
import { check } from '../guards.js';
import type { BaseMetrics } from '../labels/font.js';
import { fitsWorldOrigin } from '../render/limits.js';
import { packedLineCoordinate } from '../segment.js';
import type { DiagramLayout, DiagramStep } from './diagram-model.js';
import type { DiagramTopology } from './diagram-paths.js';
import { fitsStepText, stepContour, type StepContour } from './diagram-contour.js';
import { boundary, cellAt, CHUNK_SIZE, groundAxisRange, local, positiveEnd } from './grid.js';
import type { Footprint, Point } from './model.js';
import { preparePath, representablePath, type PathSegment } from './path.js';
import { isDistinctSpan } from './validation.js';

/** CSS pixels per world unit at the recommended reading scale in plan view. */
export const diagramReadingZoom = 48;
export const diagramEm = 16;
export const diagramRowLimit = 32_000;
const padding = 6 / diagramReadingZoom;
const clearance = 8 / diagramReadingZoom;
// The field budget bounds the span in either direction. Cover rounding when
// rebasing both packed anchors and computing their distance. This band only
// selects the exact comparison, never relaxes the minimum.
const uncertainty = 8 * Number.EPSILON * diagramRowLimit * CHUNK_SIZE;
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
  readonly contours: readonly StepContour[];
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

// Subtraction is exact for two same-sign values within a factor of two
// (Sterbenz's lemma). Keep the original axis otherwise. An arbitrary first
// step can round a tie or a segment length in either direction.
function localOrigin({ steps, segments, connections }: DiagramLayout): Point {
  let left = Infinity,
    right = -Infinity,
    top = Infinity,
    bottom = -Infinity;
  function add({ u, v }: Point) {
    left = Math.min(left, u);
    right = Math.max(right, u);
    top = Math.min(top, v);
    bottom = Math.max(bottom, v);
  }
  for (const step of steps) {
    add(step);
  }
  for (const { from, to } of segments) {
    add(from);
    add(to);
  }
  for (const { exit } of connections) {
    if (exit) {
      add(exit);
    }
  }
  function offset(min: number, max: number) {
    return max <= 2 * min ? min : min >= 2 * max ? max : 0;
  }
  return { u: offset(left, right), v: offset(top, bottom) };
}

const zero = box(0, 0);

// Opposing corners are anchor + offset. Either subtraction can round
// before cancellation, even on a small sheet with fractional step sizes.
function separation(start: number, end: number, left: number, right: number): number {
  const span = start - end;
  if (span <= 0 || (left === 0 && right === 0)) {
    return span;
  }
  const extent = right - left;
  const gap = span - extent;
  const error = fast2SumErr(start, -end, span) - fast2SumErr(right, -left, extent);
  return gap + (error + fast2SumErr(span, -extent, gap));
}

function distanceSquared(a: Box, b: Box): number {
  const x = Math.max(0, a.left - b.right, b.left - a.right);
  const y = Math.max(0, a.top - b.bottom, b.top - a.bottom);
  return x * x + y * y;
}

interface PackedGrid {
  steps: readonly DiagramStep[];
  origin: Point;
  base: Point;
}

// Every finite binary64 coordinate is an integer multiple of 2^-1074.
// Scale fractions in exact powers of two before converting, without overflow.
function units(value: number): bigint {
  let shift = 1074;
  while (!Number.isInteger(value)) {
    value *= 2 ** 512;
    shift -= 512;
  }
  return BigInt(value) << BigInt(shift);
}

function edge(part: Part | Exit, side: keyof Box, grid?: PackedGrid): bigint {
  let offset = units(part.offset[side]);
  if (part.kind === 'exit') {
    offset += units(side === 'left' || side === 'top' ? -padding : padding);
  }
  if (grid && part.kind === 'step') {
    // Keep the chunk origin separate until the opposing edges cancel.
    const axis = side === 'top' || side === 'bottom' ? 'v' : 'u';
    const world = grid.steps[part.index]![axis];
    const start = grid.origin[axis];
    const anchor = boundary(start, cellAt(world, start));
    return units(anchor) - units(grid.base[axis]) + units(local(world, anchor)) + offset;
  }
  return units(part.anchor[side]) + offset;
}

function clearsMinimum(a: Part, b: Part, grid?: PackedGrid): boolean {
  function squaredGap(lo: keyof Box, hi: keyof Box): bigint {
    const gap =
      a.anchor[lo] > b.anchor[lo]
        ? edge(a, lo, grid) - edge(b, hi, grid)
        : edge(b, lo, grid) - edge(a, hi, grid);
    return gap > 0n ? gap * gap : 0n;
  }
  return squaredGap('left', 'right') + squaredGap('top', 'bottom') >= units(clearance) ** 2n;
}

function spacing(first: Part, second: Part): number {
  const { anchor: a, offset: da } = first;
  const { anchor: b, offset: db } = second;
  const x = Math.max(
    0,
    separation(a.left, b.right, da.left, db.right),
    separation(b.left, a.right, db.left, da.right),
  );
  const y = Math.max(
    0,
    separation(a.top, b.bottom, da.top, db.bottom),
    separation(b.top, a.bottom, db.top, da.bottom),
  );
  return x === 0 || y === 0 ? x + y : Math.sqrt(x * x + y * y);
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
  check(
    fitsStepText(step, width + 2 * padding, height + 2 * padding),
    `Text does not fit step ${id}`,
  );
  positiveEnd(u, w, `${id}.width`);
  positiveEnd(v, h, `${id}.height`);
  return box(u - base.u, v - base.v, u - base.u + w, v - base.v + h);
}

interface Region {
  anchor: Box;
  offset: Box;
  bounds: Box;
}

function marker(tip: Point, start: Point, base: Point): Region {
  const x = tip.u - base.u,
    y = tip.v - base.v;
  const offset =
    tip.u === start.u
      ? box(-arrowRadius, 0, arrowRadius, -Math.sign(tip.v - start.v) * arrowLength)
      : box(0, -arrowRadius, -Math.sign(tip.u - start.u) * arrowLength, arrowRadius);
  return {
    anchor: box(x, y),
    offset,
    bounds: box(x + offset.left, y + offset.top, x + offset.right, y + offset.bottom),
  };
}

interface Exit extends Region {
  kind: 'exit';
  id: string;
  index: number;
}

interface Part extends Region {
  kind: 'step' | 'line' | 'marker';
  index: number;
}

function touches(a: Part | Exit, b: Part | Exit, grid?: PackedGrid): boolean {
  const x = a.bounds,
    y = b.bounds;
  const gap = Math.max(x.left - y.right, y.left - x.right, x.top - y.bottom, y.top - x.bottom);
  if (Math.abs(gap) > uncertainty) {
    return gap < 0;
  }
  // An exit may neither touch another box nor block its leader. Compare
  // the centre, half extent and padding before rounding the combined edge.
  return (
    edge(a, 'left', grid) <= edge(b, 'right', grid) &&
    edge(b, 'left', grid) <= edge(a, 'right', grid) &&
    edge(a, 'top', grid) <= edge(b, 'bottom', grid) &&
    edge(b, 'top', grid) <= edge(a, 'bottom', grid)
  );
}

function linePart(index: number, line: Box): Part {
  return { kind: 'line', index, anchor: line, offset: zero, bounds: line };
}

// Do not turn the rounding bound into a forbidden band around a bisector.
// Only tied or nearly tied strokes need exact point-to-segment distances.
function nearer(center: Box, axis: Box, distance: number, other: Box): boolean {
  const rival = distanceSquared(center, other);
  if (Math.abs(distance - rival) > 4 * Number.EPSILON * distance) {
    return distance < rival;
  }
  function exact(line: Box) {
    const { left: x, top: y } = center;
    const dx = units(x) - units(Math.max(line.left, Math.min(x, line.right)));
    const dy = units(y) - units(Math.max(line.top, Math.min(y, line.bottom)));
    return dx * dx + dy * dy;
  }
  return exact(axis) < exact(other);
}

function checkExits(
  exits: Exit[],
  lines: Box[],
  parts: Part[],
  wide: boolean,
  grid?: PackedGrid,
): void {
  for (const exit of exits) {
    const { id, index, anchor: center } = exit;
    const axis = lines[index]!;
    const x = center.left,
      y = center.top;
    const alongU = axis.top === axis.bottom;
    check(
      alongU ? axis.left < x && x < axis.right : axis.top < y && y < axis.bottom,
      `Exit outside first segment of ${id}`,
    );
    const gapSquared = distanceSquared(center, axis);
    const leader = linePart(index, alongU ? box(x, y, x, axis.top) : box(x, y, axis.left, y));
    // Only strokes within this radius can compete for the label. The
    // same window covers the entire leader and the padded text box.
    const radius = Math.sqrt(gapSquared);
    const area = box(x - radius, y - radius, x + radius, y + radius);
    include(area, exit.bounds);
    const left = area.left - uncertainty,
      right = area.right + uncertainty;
    const top = area.top - uncertainty,
      bottom = area.bottom + uncertainty;
    function outside(b: Box) {
      return b.left > right || b.right < left || b.top > bottom || b.bottom < top;
    }
    function clear(other: Part | Exit) {
      if (touches(exit, other, grid) || touches(leader, other, grid)) {
        throw new RangeError(`Obstructed exit of ${id}`);
      }
    }
    for (const part of parts) {
      // The clearance pass has already sorted anchors on this axis.
      if (wide ? part.anchor.left > right + arrowLength : part.anchor.top > bottom + arrowLength) {
        break;
      }
      if (outside(part.bounds)) {
        continue;
      }
      if (part.kind !== 'line') {
        clear(part);
      } else if (touches(exit, part, grid)) {
        throw new RangeError(`Exit intersects line at ${id}`);
      } else if (part.index !== index && !nearer(center, axis, gapSquared, part.bounds)) {
        throw new RangeError(`Ambiguous exit of ${id}`);
      }
    }
    for (const other of exits) {
      if (other !== exit && !outside(other.bounds)) {
        clear(other);
      }
    }
  }
}

function checkSpacing(
  layout: DiagramLayout,
  topology: DiagramTopology,
  lines: Box[],
  blocks: Box[],
  markers: Map<number, Region>,
  field: { u: ReturnType<typeof fieldAxis>; v: ReturnType<typeof fieldAxis> },
  exits: Exit[],
  grid?: PackedGrid,
): number {
  const wide = field.u.span >= field.v.span;
  const { links } = topology;
  const { steps, segments } = layout;
  const parts: Part[] = blocks.map(({ left, top }, index) => ({
    kind: 'step',
    index,
    anchor: box(left, top),
    bounds: blocks[index]!,
    offset: box(0, 0, ...steps[index]!.footprint),
  }));
  let gap = Infinity;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const arrow = markers.get(i);
    const vertical = line.left === line.right;
    const start = vertical ? line.top : line.left;
    const end = vertical ? line.bottom : line.right;
    const length = end - start;
    const minimum = arrow ? 12 / diagramReadingZoom : clearance;
    check(
      length > minimum || (length === minimum && fast2SumErr(end, -start, length) >= 0),
      `Short segment ${segments[i]!.id}`,
    );
    gap = Math.min(gap, length);
    parts.push(linePart(i, line));
    if (arrow) {
      parts.push({ kind: 'marker', index: i, ...arrow });
    }
  }

  field.u.checkMargins(parts, exits, grid);
  field.v.checkMargins(parts, exits, grid);

  function attached(a: Part, b: Part): boolean {
    if (a.kind === 'step') {
      if (b.kind === 'step') {
        return false;
      }
      const step = steps[a.index]!;
      const link = links[b.index]!;
      return link.to.owner === step || (b.kind === 'line' && link.from.owner === step);
    }
    if (b.kind === 'step') {
      return attached(b, a);
    }
    if (a.kind === 'marker' || b.kind === 'marker') {
      return a.index === b.index;
    }
    const { from, to } = links[a.index]!;
    const other = links[b.index]!;
    return from === other.from || from === other.to || to === other.from || to === other.to;
  }

  // Only arrows can extend before their anchor. Account for the longest
  // such reach when bounding all remaining pairs along the longer axis.
  const reach = markers.size ? arrowLength : 0;
  const lo = wide ? 'left' : 'top';
  const hi = wide ? 'right' : 'bottom';
  parts.sort((a, b) => a.anchor[lo] - b.anchor[lo]);
  for (let i = 0; i < parts.length; i++) {
    const a = parts[i]!;
    for (let j = i + 1; j < parts.length; j++) {
      const b = parts[j]!;
      if (
        separation(b.anchor[lo], a.anchor[hi], -reach, a.offset[hi]) >
        Math.max(lines.length ? gap : clearance, clearance + uncertainty)
      ) {
        break;
      }
      let d = spacing(a, b);
      if (Math.abs(d - clearance) <= uncertainty) {
        d = clearsMinimum(a, b, grid) ? Math.max(d, clearance) : 0;
      }
      if (d >= gap || attached(a, b)) {
        continue;
      }
      if (d < clearance) {
        throw new RangeError(
          `Insufficient clearance between ${a.kind}[${a.index}] and ${b.kind}[${b.index}]`,
        );
      }
      if ((a.kind === 'line' || b.kind === 'line') && a.kind !== 'marker' && b.kind !== 'marker') {
        gap = d;
      }
    }
  }
  checkExits(exits, lines, parts, wide, grid);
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
  // A positive ground slice can still collapse to [1, 1] on the outline.
  check(representablePath(range), `Collapsed field outline on ${axis}`);
  const last = boundary(start, range.last);
  const tail = local(end, last);
  const low = start - base;
  const high = last - base + tail;
  const minimum = fieldMargin - packingTolerance;
  const lo = axis === 'u' ? 'left' : 'top';
  const hi = axis === 'u' ? 'right' : 'bottom';

  // An extremum may already have rounded away part of a step's width.
  // Compare its components to the actual ground cells at the cutoff.
  function checkMargins(parts: Part[], exits: Exit[], grid?: PackedGrid): void {
    function fits(part: Part | Exit) {
      return (
        (part.bounds[lo] - low > minimum + uncertainty ||
          edge(part, lo, grid) + units(base) - units(start) >= units(minimum)) &&
        (high - part.bounds[hi] > minimum + uncertainty ||
          units(last) + units(tail) - units(base) - edge(part, hi, grid) >= units(minimum))
      );
    }
    check(parts.every(fits) && exits.every(fits), `Lost diagram field margin on ${axis}`);
  }
  return { start, span, count: range.last - range.first + 1, checkMargins };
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
): StepContour[] {
  // The root highlight follows the perimeter, split at every cell boundary.
  let cost = cols * rows + 2 * (cols + rows) + topology.arrows.size * 4;
  for (const label of labels) {
    cost += label.count;
  }
  check(cost <= diagramRowLimit, 'Diagram field, figures or text exceed row budget');
  const contours = layout.steps.map((step) => {
    const u = local(step.u, boundary(origin.u, cellAt(step.u, origin.u)));
    const v = local(step.v, boundary(origin.v, cellAt(step.v, origin.v)));
    const contour = stepContour(step, u, v);
    cost += 2 * contour.vertices.length + (contour.bar ? 1 : 0);
    check(cost <= diagramRowLimit, 'Diagram figures exceed row budget');
    return contour;
  });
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
  return contours;
}

export function checkDiagramGeometry(
  layout: DiagramLayout,
  topology: DiagramTopology,
  labels: readonly BaseMetrics[],
): DiagramGeometry {
  const { steps, segments, connections } = layout;
  const base = localOrigin(layout);
  const blocks = steps.map((s, i) => stepBounds(s, labels[i]!, base));
  const field = { ...blocks[0]! };
  for (const block of blocks) {
    include(field, block);
  }
  const markers = new Map<number, Region>();
  const lines = segments.map(({ from, to }, i) => {
    const line = box(from.u - base.u, from.v - base.v, to.u - base.u, to.v - base.v);
    include(field, line);
    if (topology.arrows.has(i)) {
      const arrow = marker(to, from, base);
      markers.set(i, arrow);
      include(field, arrow.bounds);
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
    exits.push({
      kind: 'exit',
      id,
      index: topology.paths.get(id)![0]!,
      bounds,
      anchor: box(x, y),
      offset: box(-w / 2, -h / 2, w / 2, h / 2),
    });
  }
  const horizontal = fieldAxis(base.u, field.left, field.right, 'u');
  const vertical = fieldAxis(base.v, field.top, field.bottom, 'v');
  const origin = { u: horizontal.start, v: vertical.start };
  const spanU = horizontal.span,
    spanV = vertical.span;
  const contours = checkPacking(layout, topology, labels, origin, horizontal.count, vertical.count);
  const axes = { u: horizontal, v: vertical };
  const validate = (grid?: PackedGrid) =>
    checkSpacing(layout, topology, lines, blocks, markers, axes, exits, grid);
  let gap = validate();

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
    const localU = local(u, ou),
      localV = local(v, ov);
    check(
      isDistinctSpan(ou, localU, w) && isDistinctSpan(ov, localV, h),
      `Collapsed footprint of ${steps[i]!.id}`,
    );
    const x = ou - base.u + localU,
      y = ov - base.v + localV;
    if (
      u - ou !== localU ||
      v - ov !== localV ||
      fast2SumErr(u, -ou, localU) !== 0 ||
      fast2SumErr(v, -ov, localV) !== 0
    ) {
      blocks[i] = box(x, y, x + w, y + h);
      shifted = true;
    }
  }
  if (shifted) {
    gap = Math.min(gap, validate({ origin, base, steps }));
  }
  return { origin, spanU, spanV, gap, contours };
}
