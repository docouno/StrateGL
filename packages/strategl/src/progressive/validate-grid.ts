import { check, isAttachedArrayBuffer, isTypedArray } from '../guards.js';
import { SLOT_PITCH } from '../layout/shelves.js';
import type { SummaryRegion } from '../layout/summary.js';
import { cellStats, CELL_WIDTH, gridHeight, RUN_STRIDE } from '../layout/summary-grid.js';
import { objectAt, type GraphObjects, type Heights } from './heights.js';

interface Membership {
  rankAt(ordinal: number, u: number, v: number, spanU: number, spanV: number): number;
  /** A root overview carries unordered member ranks, not final addresses. */
  readonly unordered?: Uint32Array;
  /** Previous delivery, only when checking the final root. */
  readonly acceptedMembers?: Uint32Array;
}

/** Detect accidental changes between the planned slots and the decoded runs.
 * Mix both words of each safe integer, since a local offset can exceed 32 bits.
 * Only the set of members is fixed within a cell, so sort a cell-sized scratch
 * list independently of the physical order of its occupied slots. */
export function coverageChecksum(
  members: Uint32Array,
  width: number,
  depth: number,
  extent: number,
) {
  let hash = 0x811c9dc5;
  function add(value: number): void {
    hash = Math.imul(hash ^ value, 0x01000193);
    hash = Math.imul(hash ^ Math.floor(value / 2 ** 32), 0x01000193);
  }
  add(width);
  add(depth);
  add(extent);
  const ranks: number[] = [];
  return {
    slot(u: number, v: number, spanU: number, spanV: number): void {
      add(u);
      add(v);
      add(spanU);
      add(spanV);
    },
    cell(start: number, count: number, peakOffset: number): void {
      add(count);
      add(peakOffset + 1);
      ranks.length = 0;
      for (let i = 0; i < count; i++) {
        ranks.push(members[start + i]!);
      }
      for (const rank of ranks.sort((a, b) => a - b)) {
        add(rank);
      }
    },
    value: (): number => hash >>> 0,
  };
}

/** Decode the occupied rectangles independently of the index. One byte
 * per clipped row detects duplicate coverage, including across grid seams. */
export function* validateGrid(
  region: SummaryRegion,
  input: GraphObjects,
  heights: Heights,
  membership: Membership,
): Generator<void, number | undefined> {
  const { fragment, cells, peak } = region;
  const { spanU: width, spanV: depth } = fragment;
  const stride = Math.ceil(width / CELL_WIDTH);
  const flat = region.kind === 'primary' && input.containers.length === 1;
  const unitGrid = flat && region.occupiedArea === region.count;
  const columns = (width - 1) / SLOT_PITCH;
  const { acceptedMembers, unordered } = membership;
  const checksum = unordered && coverageChecksum(unordered, width, depth, region.extent);
  const allowed = acceptedMembers && new Uint8Array(heights.values.length);
  check(
    Array.isArray(region.cells) && cells.length <= stride * Math.ceil(depth / CELL_WIDTH),
    'Invalid summary grid',
  );
  const indices = new Map<number, number>();
  let last = -1;
  for (let i = 0; i < cells.length; i++) {
    if (i && !(i % 2048)) {
      yield;
    }
    const { u, v, spanU, spanV, occupiedArea, density } = cells[i]!;
    const key = (v / CELL_WIDTH) * stride + u / CELL_WIDTH;
    check(
      Number.isSafeInteger(u) &&
        Number.isSafeInteger(v) &&
        u >= 0 &&
        v >= 0 &&
        u % CELL_WIDTH === 0 &&
        v % CELL_WIDTH === 0 &&
        key > last &&
        spanU === Math.min(CELL_WIDTH, width - u) &&
        spanV === Math.min(CELL_WIDTH, depth - v) &&
        occupiedArea > 0 &&
        occupiedArea <= spanU * spanV &&
        spanU > 0 &&
        spanV > 0 &&
        density === occupiedArea / (spanU * spanV),
      'Invalid summary grid cell',
    );
    indices.set(key, i);
    last = key;
  }
  const masks = new Uint8Array(cells.length * CELL_WIDTH);
  const areas = new Uint8Array(cells.length);
  // The root includes all objects. Test their one-unit lanes against
  // earlier footprints, but record only the occupied area.
  const lane = region.parent === -1 && !unitGrid ? 1 : 0;
  function cover(u: number, v: number, w: number, h: number): void {
    const endU = u + w,
      endV = v + h;
    for (let y = Math.floor((v - lane) / CELL_WIDTH); y * CELL_WIDTH < endV + lane; y++) {
      for (let x = Math.floor((u - lane) / CELL_WIDTH); x * CELL_WIDTH < endU + lane; x++) {
        const index = indices.get(y * stride + x);
        const left = x * CELL_WIDTH,
          top = y * CELL_WIDTH;
        const lo = Math.max(0, u - left),
          hi = Math.min(CELL_WIDTH, endU - left),
          from = Math.max(0, v - top),
          to = Math.min(CELL_WIDTH, endV - top);
        if (index === undefined) {
          check(lo === hi || from === to, 'Missing summary support');
          continue;
        }
        const mask = (1 << hi) - (1 << lo);
        const clearance = (1 << (hi + lane)) - (1 << Math.max(0, lo - lane));
        for (let i = Math.max(0, from - lane); i < Math.min(CELL_WIDTH, to + lane); i++) {
          const at = index * CELL_WIDTH + i;
          check(!(masks[at]! & clearance), 'Overlapping summary support or lane');
          if (i >= from && i < to) {
            masks[at]! |= mask;
          }
        }
        areas[index]! += (hi - lo) * (to - from);
      }
    }
  }

  let ordinal = 0;
  let area = 0;
  let selected = false;
  const values: number[] = [];
  const shapes = new Map<number, number>();
  function recordShape(w: number, h: number, delta: number): void {
    const key = w * (depth + 1) + h;
    shapes.set(key, (shapes.get(key) ?? 0) + delta);
  }
  for (let i = 0; i < cells.length; i++) {
    if (i && !(i % 64)) {
      yield;
    }
    const cell = cells[i]!;
    const { runs, count, bounds } = cell;
    check(
      Number.isSafeInteger(count) &&
        count >= 0 &&
        count <= CELL_WIDTH * CELL_WIDTH &&
        isTypedArray(runs, 'Float64Array') &&
        isAttachedArrayBuffer(runs.buffer) &&
        runs.length % RUN_STRIDE === 0 &&
        runs.length <= count * RUN_STRIDE,
      'Invalid summary runs',
    );
    let minU = cell.u,
      minV = cell.v,
      maxU = minU + cell.spanU,
      maxV = minV + cell.spanV;
    let previousU = -1,
      previousV = -1;
    let maximum = 0;
    let peakOffset = -1;
    let winner = false;
    values.length = 0;
    shapes.clear();
    if (allowed && acceptedMembers) {
      for (let j = 0; j < count; j++) {
        allowed[acceptedMembers[ordinal + j]!] = 1;
      }
    }
    for (let j = 0; j < runs.length; j += RUN_STRIDE) {
      const start = runs[j]!,
        v = runs[j + 1]!,
        w = runs[j + 2]!,
        h = runs[j + 3]!,
        step = runs[j + 4]!,
        copies = runs[j + 5]!;
      const fixedPitch = flat && w === 1 && h === 1;
      check(
        Number.isSafeInteger(copies) &&
          copies > 0 &&
          copies + values.length <= count &&
          Number.isSafeInteger(step) &&
          (copies === 1 ? step === 0 : fixedPitch ? step === SLOT_PITCH : step > w) &&
          Number.isSafeInteger(start) &&
          Number.isSafeInteger(v) &&
          start > 0 &&
          v > 0 &&
          Number.isSafeInteger(w) &&
          Number.isSafeInteger(h) &&
          w > 0 &&
          h > 0 &&
          start + (copies - 1) * step + w < width &&
          v + h < depth,
        'Invalid summary run',
      );
      for (let n = 0; n < copies; n++) {
        const u = start + n * step;
        if (unitGrid) {
          const column = (u - 1) / SLOT_PITCH;
          const row = (v - 1) / SLOT_PITCH;
          const slot = row * columns + (row % 2 ? columns - column - 1 : column);
          check(
            Number.isInteger(columns) &&
              Number.isInteger(column) &&
              Number.isInteger(row) &&
              slot < region.count,
            'Invalid unit slot',
          );
        }
        check(
          (v > previousV || (v === previousV && u > previousU)) &&
            Math.floor((u + w / 2) / CELL_WIDTH) * CELL_WIDTH === cell.u &&
            Math.floor((v + h / 2) / CELL_WIDTH) * CELL_WIDTH === cell.v,
          'Invalid summary slot',
        );
        previousU = u;
        previousV = v;
        checksum?.slot(u, v, w, h);
        cover(u, v, w, h);
        minU = Math.min(minU, u);
        minV = Math.min(minV, v);
        maxU = Math.max(maxU, u + w);
        maxV = Math.max(maxV, v + h);
        const worldU = fragment.u + u,
          worldV = fragment.v + v;
        const rank = membership.rankAt(ordinal++, worldU, worldV, w, h);
        if (allowed) {
          check(allowed[rank] === 1, 'Graph cell membership changed');
          allowed[rank] = 0;
        }
        const { heightEnvelope = 1, footprint } = objectAt(input, rank);
        maximum = Math.max(maximum, Math.fround(heightEnvelope));
        if (unordered && (w !== 1 || h !== 1)) {
          recordShape(w, h, 1);
        }
        if (peak && peak.u === worldU && peak.v === worldV) {
          check(w === peak.spanU && h === peak.spanV, 'Invalid promoted support');
          peakOffset = values.length;
          selected = true;
        }
        winner ||= rank === peak?.rank;
        values.push(heights.values[rank]!);
        if (unordered && footprint && (footprint[0] !== 1 || footprint[1] !== 1)) {
          // Check the multiset of non-unit shapes independently of order.
          recordShape(footprint[0], footprint[1], -1);
        }
      }
    }
    for (const delta of shapes.values()) {
      check(delta === 0, 'Invalid summary footprint');
    }
    check(
      values.length === count &&
        winner === peakOffset >= 0 &&
        bounds.minU === fragment.u + minU &&
        bounds.minV === fragment.v + minV &&
        bounds.maxU === fragment.u + maxU &&
        bounds.maxV === fragment.v + maxV &&
        bounds.minZ === 0 &&
        bounds.maxHeightZ === maximum,
      'Invalid summary cell bounds',
    );
    const stats = cellStats(cell, values, peakOffset);
    check(
      cell.peakOffset === peakOffset &&
        cell.heightSum === stats.heightSum &&
        cell.meanHeight === stats.meanHeight &&
        cell.blockCount === stats.blockCount &&
        cell.blockHeight === stats.blockHeight,
      'Invalid summary cell heights',
    );
    checksum?.cell(ordinal - count, count, peakOffset);
    area += cell.occupiedArea;
  }
  for (let i = 0; i < cells.length; i++) {
    check(areas[i] === cells[i]!.occupiedArea, 'Invalid summary coverage');
  }
  const bounds = region.bounds;
  const denominator =
    region.kind === 'primary'
      ? width * depth
      : (bounds.maxU - bounds.minU) * (bounds.maxV - bounds.minV);
  check(
    ordinal === region.count &&
      selected === (peak !== null) &&
      area === region.occupiedArea &&
      region.density === area / denominator &&
      region.heightSum === gridHeight(cells) &&
      region.meanHeight === (ordinal ? region.heightSum / ordinal : 0),
    'Invalid summary totals',
  );
  return checksum?.value();
}
