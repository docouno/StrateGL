import { check } from '../guards.js';
import type { Box } from './graph.js';
import type { PyramidEntry, PyramidSummary } from './pyramid.js';
import {
  FAR_GRID_SIDE,
  RUN_STRIDE,
  checkGridBox,
  gridFor,
  type SummaryCell,
} from './summary-grid.js';

/** Positive terms summed by different trees can differ in their last bits. */
function sameSum(a: number, b: number, count: number): boolean {
  return Math.abs(a - b) <= Number.EPSILON * (2 * count + 2) * Math.max(a, b);
}

function intersection(a: Box, b: Box): number {
  const width = Math.min(a.u + a.spanU, b.u + b.spanU) - Math.max(a.u, b.u);
  const height = Math.min(a.v + a.spanV, b.v + b.spanV) - Math.max(a.v, b.v);
  return width > 0 && height > 0 ? width * height : 0;
}

function hasCenter(cell: Box, box: Box): boolean {
  const u = box.u - cell.u + box.spanU / 2;
  const v = box.v - cell.v + box.spanV / 2;
  return u >= 0 && u < cell.spanU && v >= 0 && v < cell.spanV;
}

function containsPeakCenter(cell: SummaryCell, peak: Box): boolean {
  if (!cell.far) {
    return cell.peakOffset !== -1;
  }
  const { minU, minV } = cell.bounds;
  return hasCenter({ u: minU, v: minV, spanU: cell.spanU, spanV: cell.spanV }, peak);
}

function checkHeights(c: SummaryCell, s: PyramidSummary, promoted: boolean): void {
  const { count, heightSum, meanHeight, maxHeight, blockCount, blockHeight } = c;
  const peak = s.peak!;
  const rest = count - Number(promoted);
  check(
    maxHeight >= 0 &&
      maxHeight <= peak.height &&
      (!promoted || maxHeight === peak.height) &&
      maxHeight <= c.bounds.maxHeightZ &&
      heightSum >= maxHeight &&
      (heightSum <= maxHeight * count || sameSum(heightSum, maxHeight * count, count)) &&
      meanHeight === (count ? heightSum / count : 0) &&
      blockHeight >= 0 &&
      (blockHeight <= peak.height || sameSum(blockHeight, peak.height, blockCount)) &&
      (blockHeight <= c.bounds.maxHeightZ ||
        sameSum(blockHeight, c.bounds.maxHeightZ, blockCount)) &&
      (blockCount !== 0 || blockHeight === 0),
    'Invalid pyramid cell heights',
  );
  if (rest > 0 || !c.far) {
    check(
      (c.far ? blockCount >= rest && blockCount < s.count : blockCount === rest) &&
        sameSum(blockHeight * rest + (promoted ? peak.height : 0), heightSum, count),
      'Invalid pyramid block mean',
    );
  } else {
    // When no other center is in the cell the visual mean uses intersections.
    check(rest === 0 && blockCount < s.count, 'Invalid pyramid block count');
  }
}

function checkSupports(
  c: SummaryCell,
  s: PyramidSummary,
  exact: Box[],
  cell: Box,
  promoted: boolean,
): void {
  const { bounds, runs, far, peakOffset } = c;
  const { peak, fragment } = s;
  check(
    runs.length % RUN_STRIDE === 0 &&
      (far
        ? runs.length <= 4 * RUN_STRIDE && peakOffset === -1
        : promoted
          ? peakOffset >= 0 && peakOffset < c.count
          : peakOffset === -1),
    'Invalid pyramid support count or peak offset',
  );
  let minU = cell.u;
  let minV = cell.v;
  let maxU = cell.u + cell.spanU;
  let maxV = cell.v + cell.spanV;
  let area = 0;
  let items = 0;
  const start = exact.length;
  for (let i = 0; i < runs.length; i += RUN_STRIDE) {
    const step = runs[i + 4]!;
    const copies = runs[i + 5]!;
    check(
      Number.isSafeInteger(step) &&
        Number.isSafeInteger(copies) &&
        copies > 0 &&
        (copies === 1 ? step === 0 : step > 0) &&
        (far ? copies === 1 : items + copies <= c.count),
      'Invalid pyramid support run',
    );
    for (let j = 0; j < copies; j++, items++) {
      const box = {
        u: fragment.u + (runs[i]! + j * step),
        v: fragment.v + runs[i + 1]!,
        spanU: runs[i + 2]!,
        spanV: runs[i + 3]!,
      };
      checkGridBox(box, far ? cell : fragment);
      check(
        Number.isSafeInteger(runs[i]) &&
          Number.isSafeInteger(runs[i + 1]) &&
          box.spanU > 0 &&
          box.spanV > 0 &&
          s.bounds.minU <= box.u &&
          s.bounds.minV <= box.v &&
          box.u + box.spanU <= s.bounds.maxU &&
          box.v + box.spanV <= s.bounds.maxV,
        'Invalid pyramid support rectangle',
      );
      if (far) {
        check(!intersection(box, peak!), 'Pyramid block overlaps its peak');
        for (let k = start; k < exact.length; k++) {
          check(!intersection(box, exact[k]!), 'Overlapping pyramid blocks');
        }
        area += box.spanU * box.spanV;
      } else {
        check(hasCenter(cell, box), 'Pyramid support belongs to a different cell');
        if (items === peakOffset) {
          check(
            box.u === peak!.u &&
              box.v === peak!.v &&
              box.spanU === peak!.spanU &&
              box.spanV === peak!.spanV,
            'Invalid pyramid peak footprint',
          );
        }
        minU = Math.min(minU, box.u);
        minV = Math.min(minV, box.v);
        maxU = Math.max(maxU, box.u + box.spanU);
        maxV = Math.max(maxV, box.v + box.spanV);
      }
      exact.push(box);
    }
  }
  check(
    bounds.minU === minU &&
      bounds.minV === minV &&
      bounds.maxU === maxU &&
      bounds.maxV === maxV &&
      bounds.minZ === 0 &&
      bounds.maxHeightZ <= s.bounds.maxHeightZ,
    'Invalid pyramid cell bounds',
  );
  if (far) {
    const peakArea = intersection(peak!, cell);
    const residualArea = c.occupiedArea - peakArea;
    // A single rectangle clipped to one cell cannot bridge any gaps.
    check(
      (!peakArea || bounds.maxHeightZ >= peak!.heightEnvelope) &&
        c.blockCount <= residualArea &&
        residualArea <= area &&
        (c.blockCount !== 1 || (items === 1 && area === residualArea)) &&
        items > 0 === c.blockCount > 0 &&
        items > 0 === residualArea > 0,
      'Invalid pyramid residual coverage',
    );
    exact.length = start;
  } else {
    check(
      items === c.count && (!promoted || bounds.maxHeightZ >= peak!.heightEnvelope),
      'Inconsistent exact support',
    );
  }
}

// A shelf always leaves a lane between objects. Two exact clips meeting
// along an edge must come from the same rectangle, with the same height
// and the same span parallel to that edge.
function checkContactEdges(cells: readonly SummaryCell[], grid: Box & { step: number }): void {
  const stride = FAR_GRID_SIDE + 1;
  const edges = new Map<number, SummaryCell>();
  for (const cell of cells) {
    if (cell.blockCount !== 1) {
      continue;
    }
    const key = ((cell.v - grid.v) / grid.step) * stride + (cell.u - grid.u) / grid.step;
    edges.set(key, cell);
    for (let axis = 0; axis < 2; axis++) {
      const neighbor = edges.get(key - (axis ? stride : 1));
      if (!neighbor) {
        continue;
      }
      const a = neighbor.runs;
      const b = cell.runs;
      const cross = 1 - axis;
      if (
        a[axis]! + a[axis + 2]! === b[axis] &&
        a[cross]! < b[cross]! + b[cross + 2]! &&
        b[cross]! < a[cross]! + a[cross + 2]!
      ) {
        check(
          a[cross] === b[cross] &&
            a[cross + 2] === b[cross + 2] &&
            neighbor.blockHeight === cell.blockHeight,
          'Inconsistent pyramid contact edges',
        );
      }
    }
  }
}

// A distinct maximum still needs one of the other votes.
function leavesMaximum(height: number, max: number, sum: number, n: number): boolean {
  return height === max || height + max <= sum || sameSum(height + max, sum, n);
}

// Contact votes come from the same population as the center votes. Bound
// their total and check that at least one group can supply a single vote.
function checkContacts(s: PyramidSummary, residualSum: number): void {
  const { cells, peak } = s;
  for (const contact of cells) {
    const { blockCount, blockHeight } = contact;
    if (!blockCount || contact.count !== Number(containsPeakCenter(contact, peak!))) {
      continue;
    }
    let below = false;
    let above = false;
    for (const group of cells) {
      const promoted = containsPeakCenter(group, peak!);
      const n = group.count - Number(promoted);
      if (!n) {
        continue;
      }
      const sum = group.blockHeight * n;
      // When the group's maximum belongs to the peak, only its residual
      // sum and the peak's own height constrain the remaining maximum.
      const max = promoted ? Math.min(sum, peak!.height) : group.maxHeight;
      const upper = blockHeight + (n - 1) * max;
      const canBeBelow = upper >= sum || sameSum(upper, sum, n + blockCount);
      const canBeAbove = max >= blockHeight || sameSum(max, blockHeight, n + blockCount);
      if (blockCount === 1) {
        if (canBeBelow && canBeAbove && (promoted || leavesMaximum(blockHeight, max, sum, n))) {
          below = above = true;
        }
      } else {
        below ||= canBeBelow;
        above ||= canBeAbove;
      }
      if (above && below) {
        break;
      }
    }
    const contacts = blockHeight * blockCount;
    const upper = contacts + (s.count - 1 - blockCount) * peak!.height;
    check(
      above &&
        below &&
        (contacts <= residualSum || sameSum(contacts, residualSum, s.count)) &&
        (upper >= residualSum || sameSum(upper, residualSum, s.count)),
      'Inconsistent pyramid contact heights',
    );
  }
}

/** Return the actual footprints exposed by this grid. Far blocks can bridge gaps,
 * so only their separately encoded peak is an exact member. */
export function validatePyramidCells(s: PyramidSummary): Box[] {
  const { fragment, bounds, cells, peak } = s;
  check(cells.length <= 256 && cells.length > 0 === !!peak, 'Invalid pyramid grid size');
  if (!peak) {
    return [];
  }
  const grid = gridFor(fragment, bounds, s.count, false);
  const exact: Box[] = [];
  let count = 0;
  let area = 0;
  let sum = 0;
  let residualSum = 0;
  let peakArea = 0;
  let found = false;
  let previous: SummaryCell | undefined;
  for (const c of cells) {
    const du = c.u - grid.u;
    const dv = c.v - grid.v;
    check(
      c.far === grid.far &&
        du >= 0 &&
        dv >= 0 &&
        du % grid.step === 0 &&
        dv % grid.step === 0 &&
        c.spanU === Math.min(grid.step, grid.spanU - du) &&
        c.spanV === Math.min(grid.step, grid.spanV - dv) &&
        c.spanU > 0 &&
        c.spanV > 0 &&
        (!previous || previous.v < c.v || (previous.v === c.v && previous.u < c.u)) &&
        Number.isSafeInteger(c.occupiedArea) &&
        c.occupiedArea > 0 &&
        c.occupiedArea <= c.spanU * c.spanV &&
        c.count <= c.occupiedArea &&
        c.density === c.occupiedArea / (c.spanU * c.spanV) &&
        count + c.count <= s.count,
      'Invalid pyramid cell position or density',
    );
    const cell = { u: fragment.u + c.u, v: fragment.v + c.v, spanU: c.spanU, spanV: c.spanV };
    const promoted = hasCenter(cell, peak);
    peakArea += intersection(cell, peak);
    checkHeights(c, s, promoted);
    if (grid.far && c.count > Number(promoted)) {
      // Sum the disjoint center votes without subtracting a dominant peak.
      residualSum += c.blockHeight * (c.count - Number(promoted));
    }
    checkSupports(c, s, exact, cell, promoted);
    found ||= promoted;
    count += c.count;
    area += c.occupiedArea;
    sum += c.heightSum;
    previous = c;
  }
  check(
    found &&
      peakArea === peak.spanU * peak.spanV &&
      count === s.count &&
      area === s.occupiedArea &&
      sameSum(sum, s.heightSum, count),
    'Inconsistent pyramid cell totals',
  );
  if (!grid.far) {
    check(
      exact.reduce((sum, item) => sum + item.spanU * item.spanV, 0) === area,
      'Incomplete pyramid support area',
    );
    for (const c of cells) {
      const box = { u: fragment.u + c.u, v: fragment.v + c.v, spanU: c.spanU, spanV: c.spanV };
      let covered = 0;
      for (const support of exact) {
        covered += intersection(box, support);
      }
      check(covered === c.occupiedArea, 'Inconsistent pyramid support area');
    }
    return exact;
  }
  checkContacts(s, residualSum);
  checkContactEdges(cells, grid);
  return [peak];
}

// A near grid exposes every footprint. A far block supplies its sum
// when the parent cell contains the residual votes together.
function knownVotes(
  cell: Box,
  centers: number,
  block: SummaryCell,
  child: PyramidSummary,
  rows: Box[],
  start: number,
): number {
  if (block.far) {
    const b = block.bounds;
    if (
      b.maxU <= cell.u ||
      b.maxV <= cell.v ||
      b.minU >= cell.u + cell.spanU ||
      b.minV >= cell.v + cell.spanV
    ) {
      return 0;
    }
    // The clipped runs contain every residual contact. A single contact
    // is an exact rectangle, even across a parent grid line.
    const single = !centers && block.blockCount === 1;
    const { runs } = block;
    for (let i = 0; i < runs.length; i += RUN_STRIDE) {
      const u = child.fragment.u + runs[i]!;
      const v = child.fragment.v + runs[i + 1]!;
      const endU = u + runs[i + 2]!;
      const endV = v + runs[i + 3]!;
      if (single) {
        return Number(
          u < cell.u + cell.spanU && v < cell.v + cell.spanV && endU > cell.u && endV > cell.v,
        );
      }
      if (u < cell.u || v < cell.v || endU > cell.u + cell.spanU || endV > cell.v + cell.spanV) {
        return 0;
      }
    }
    return centers
      ? block.count - Number(containsPeakCenter(block, child.peak!))
      : block.blockCount;
  }
  let votes = 0;
  for (let i = 0; i < block.count; i++) {
    if (i === block.peakOffset) {
      continue;
    }
    const member = rows[start + i]!;
    if (centers ? hasCenter(cell, member) : intersection(cell, member)) {
      votes++;
    }
  }
  return votes;
}

/** Project known child votes onto the parent grid. A far cell with no
 * residual centers averages contacts instead. */
export function validateChildVotes(
  s: PyramidSummary,
  children: readonly PyramidEntry[],
  cuts: Box[][],
): void {
  const { peak, fragment } = s;
  if (!peak) {
    return;
  }
  for (const c of s.cells) {
    const cell = { u: fragment.u + c.u, v: fragment.v + c.v, spanU: c.spanU, spanV: c.spanV };
    const centers = c.count - Number(hasCenter(cell, peak));
    if (!centers && !c.far) {
      continue;
    }
    const voters = centers || c.blockCount;
    let votes = 0;
    let sum = 0;
    let uncertainty = 0;
    let max = 0;
    let exactMax = true;
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!.summary;
      const { peak: item, cells, bounds } = child;
      if (
        !item ||
        bounds.minU >= cell.u + cell.spanU ||
        bounds.minV >= cell.v + cell.spanV ||
        bounds.maxU <= cell.u ||
        bounds.maxV <= cell.v
      ) {
        continue;
      }
      const center = hasCenter(cell, item);
      if (item.id !== peak.id && (center || (c.far && intersection(cell, item)))) {
        check(c.bounds.maxHeightZ >= item.heightEnvelope, 'Pyramid cell excludes a child peak');
        if (center) {
          max = Math.max(max, item.height);
        }
        if (center || centers === 0) {
          sum += item.height;
          votes++;
        }
      }
      let start = 0;
      let contacts = 0;
      let lower = 0;
      let upper = 0;
      for (const block of cells) {
        const offset = start;
        start += block.count;
        if (!block.blockCount) {
          continue;
        }
        const known = knownVotes(cell, centers, block, child, cuts[i]!, offset);
        if (!known) {
          continue;
        }
        const promoted = containsPeakCenter(block, item);
        const n = block.count - Number(promoted);
        if (block.far && !centers) {
          // A footprint can touch several nested cells. Each cell gives
          // independent bounds on the same set of parent contacts. Only
          // different children are guaranteed to have disjoint members.
          check(!n || block.blockCount === 1, 'Pyramid contact cell excludes child centers');
          const size = block.blockCount;
          const height = size * block.blockHeight;
          const next = Math.max(contacts, size);
          lower = Math.max(lower, height);
          upper = Math.min(
            upper + (next - contacts) * item.height,
            height + (next - size) * item.height,
          );
          contacts = next;
          continue;
        }
        if (!n) {
          continue;
        }
        votes += known;
        const groupSum = block.blockHeight * n;
        if (known < n) {
          // A near group can straddle two parent cells. Bound what each
          // side can contribute without assigning heights to hidden IDs.
          if (voters === 1 && !promoted) {
            check(
              leavesMaximum(c.blockHeight, block.maxHeight, groupSum, n),
              'Pyramid cell heights contradict child votes',
            );
          }
          const error = groupSum * Number.EPSILON * (2 * n + 2);
          const least = Math.max(0, groupSum - error - (n - known) * block.maxHeight);
          const most = Math.min(groupSum + error, known * block.maxHeight);
          sum += least;
          uncertainty += most - least;
          exactMax = false;
          continue;
        }
        sum += groupSum;
        if (!promoted || n === 1) {
          max = Math.max(max, promoted ? block.blockHeight : block.maxHeight);
        } else if (!center) {
          // The block's maximum belonged to its peak in another cell.
          exactMax = false;
        }
      }
      votes += contacts;
      sum += lower;
      uncertainty += upper - lower;
    }
    const total = c.blockHeight * voters;
    const upper = sum + uncertainty + (voters - votes) * (centers ? c.maxHeight : peak.height);
    check(
      (!centers ||
        (c.maxHeight >= max && (!exactMax || votes !== c.count || c.maxHeight === max))) &&
        votes <= voters &&
        (total >= sum || sameSum(total, sum, voters)) &&
        (total <= upper || sameSum(total, upper, voters)),
      'Pyramid cell heights contradict child votes',
    );
  }
}

interface Coverage {
  area: number;
  centers: number;
  contacts: number;
  clipped: boolean;
  minU: number;
  minV: number;
  maxU: number;
  maxV: number;
}

/** Project only known child footprints onto the parent's bounded far grid.
 * The work follows the supplied rectangles and the cells they actually touch. */
export function validateFarExpansion(
  s: PyramidSummary,
  members: readonly Box[],
  children: readonly PyramidEntry[],
): void {
  const { fragment, bounds, cells } = s;
  const peak = s.peak!;
  const { step, spanU } = gridFor(fragment, bounds, s.count, false);
  const { minU, minV } = bounds;
  const columns = Math.ceil(spanU / step);
  const seen = new Map<number, Coverage>();
  function project(row: Box, clipped: boolean) {
    const u = row.u - minU;
    const v = row.v - minV;
    const promoted = !clipped && row.u === peak.u && row.v === peak.v;
    const cx = Math.floor((u + row.spanU / 2) / step);
    const cy = Math.floor((v + row.spanV / 2) / step);
    for (let y = Math.floor(v / step); y * step < v + row.spanV; y++) {
      for (let x = Math.floor(u / step); x * step < u + row.spanU; x++) {
        const key = y * columns + x;
        let part = seen.get(key);
        if (!part) {
          part = {
            area: 0,
            centers: 0,
            contacts: 0,
            clipped: false,
            minU: Infinity,
            minV: Infinity,
            maxU: -Infinity,
            maxV: -Infinity,
          };
          seen.set(key, part);
        }
        const left = Math.max(u, x * step);
        const top = Math.max(v, y * step);
        const right = Math.min(u + row.spanU, (x + 1) * step);
        const bottom = Math.min(v + row.spanV, (y + 1) * step);
        part.area += (right - left) * (bottom - top);
        part.centers += Number(!clipped && x === cx && y === cy);
        if (!promoted) {
          part.contacts += Number(!clipped || !part.clipped);
          part.clipped ||= clipped;
          part.minU = Math.min(part.minU, left);
          part.minV = Math.min(part.minV, top);
          part.maxU = Math.max(part.maxU, right);
          part.maxV = Math.max(part.maxV, bottom);
        }
      }
    }
  }
  for (const member of members) {
    project(member, false);
  }
  // Each known clipped rectangle contributes its area once. Multiple
  // pieces may belong to one member whose center is in another cell.
  for (const { summary } of children) {
    if (!summary.cells[0]?.far) {
      continue;
    }
    for (const block of summary.cells) {
      if (block.blockCount === 1) {
        const { runs } = block;
        project(
          {
            u: summary.fragment.u + runs[0]!,
            v: summary.fragment.v + runs[1]!,
            spanU: runs[2]!,
            spanV: runs[3]!,
          },
          true,
        );
      }
    }
  }
  for (const cell of cells) {
    const { bounds: b, runs } = cell;
    const key = ((b.minV - minV) / step) * columns + (b.minU - minU) / step;
    const part = seen.get(key);
    if (!part) {
      continue;
    }
    seen.delete(key);
    const complete = part.area === cell.occupiedArea;
    const allMembers = complete && !part.clipped;
    check(
      part.area <= cell.occupiedArea &&
        part.centers <= cell.count &&
        (!allMembers || part.centers === cell.count) &&
        (allMembers ? part.contacts === cell.blockCount : part.contacts <= cell.blockCount),
      'Pyramid cell totals contradict child footprints',
    );
    if (!part.contacts) {
      continue;
    }
    // The non-peak hull can only grow with hidden members. Once every occupied
    // unit is accounted for, the runs must cover exactly this hull minus the peak.
    const hull = {
      u: minU + part.minU,
      v: minV + part.minV,
      spanU: part.maxU - part.minU,
      spanV: part.maxV - part.minV,
    };
    let covered = 0;
    let area = 0;
    for (let i = 0; i < runs.length; i += RUN_STRIDE) {
      const box = {
        u: fragment.u + runs[i]!,
        v: fragment.v + runs[i + 1]!,
        spanU: runs[i + 2]!,
        spanV: runs[i + 3]!,
      };
      covered += intersection(box, hull);
      area += box.spanU * box.spanV;
    }
    check(
      covered === hull.spanU * hull.spanV - intersection(hull, peak) &&
        (!complete || area === covered),
      'Pyramid blocks contradict child footprints',
    );
  }
  check(!seen.size, 'Missing pyramid cell for a child footprint');
}
