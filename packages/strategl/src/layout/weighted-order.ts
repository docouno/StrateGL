import { finite } from '../finite.js';
import type { GraphEdges } from './edges.js';
import type { Group } from './graph.js';
import { uint32 } from './validation.js';

export interface Adjacency {
  readonly offsets: Uint32Array;
  readonly peers: Uint32Array;
  readonly weights: Float64Array;
}

const LINK_BATCH = 16_384;

function countLinksSlice(
  owners: Group[] | null,
  ownerIndices: Uint32Array | null,
  from: Uint32Array,
  to: Uint32Array,
  weights: Float64Array,
  offsets: Uint32Array,
  count: number,
  start: number,
  end: number,
): void {
  if (owners === null && ownerIndices === null) {
    for (let i = start; i < end; i++) {
      const a = from[i]!;
      const b = to[i]!;
      if (a < count && b < count && a !== b && weights[i] !== 0) {
        offsets[a] = offsets[a]! + 1;
        offsets[b] = offsets[b]! + 1;
      }
    }
  } else if (ownerIndices !== null) {
    for (let i = start; i < end; i++) {
      const a = from[i]!;
      const b = to[i]!;
      if (
        a < count &&
        b < count &&
        a !== b &&
        ownerIndices[a] === ownerIndices[b] &&
        weights[i] !== 0
      ) {
        offsets[a] = offsets[a]! + 1;
        offsets[b] = offsets[b]! + 1;
      }
    }
  } else {
    for (let i = start; i < end; i++) {
      const a = from[i]!;
      const b = to[i]!;
      if (a < count && b < count && a !== b && owners![a] === owners![b] && weights[i] !== 0) {
        offsets[a] = offsets[a]! + 1;
        offsets[b] = offsets[b]! + 1;
      }
    }
  }
}

function fillLinksSlice(
  owners: Group[] | null,
  ownerIndices: Uint32Array | null,
  from: Uint32Array,
  to: Uint32Array,
  weights: Float64Array,
  offsets: Uint32Array,
  peers: Uint32Array,
  arcs: Float64Array,
  count: number,
  high: number,
  low: number,
): void {
  if (owners === null && ownerIndices === null) {
    for (let i = high; i >= low; i--) {
      const a = from[i]!;
      const b = to[i]!;
      if (a < count && b < count && a !== b && weights[i] !== 0) {
        const first = offsets[a]! - 1;
        offsets[a] = first;
        const second = offsets[b]! - 1;
        offsets[b] = second;
        peers[first] = b;
        peers[second] = a;
        const w = weights[i]!;
        arcs[first] = w;
        arcs[second] = w;
      }
    }
  } else if (ownerIndices !== null) {
    for (let i = high; i >= low; i--) {
      const a = from[i]!;
      const b = to[i]!;
      if (
        a < count &&
        b < count &&
        a !== b &&
        ownerIndices[a] === ownerIndices[b] &&
        weights[i] !== 0
      ) {
        const first = offsets[a]! - 1;
        offsets[a] = first;
        const second = offsets[b]! - 1;
        offsets[b] = second;
        peers[first] = b;
        peers[second] = a;
        const w = weights[i]!;
        arcs[first] = w;
        arcs[second] = w;
      }
    }
  } else {
    for (let i = high; i >= low; i--) {
      const a = from[i]!;
      const b = to[i]!;
      if (a < count && b < count && a !== b && owners![a] === owners![b] && weights[i] !== 0) {
        const first = offsets[a]! - 1;
        offsets[a] = first;
        const second = offsets[b]! - 1;
        offsets[b] = second;
        peers[first] = b;
        peers[second] = a;
        const w = weights[i]!;
        arcs[first] = w;
        arcs[second] = w;
      }
    }
  }
}

/** One undirected CSR for all leaves. Preserve parallel links and direction in the source. */
export function* localLinks(
  owners: Group[],
  { from, to, weights }: Pick<GraphEdges, 'from' | 'to' | 'weights'>,
  ownerIndices?: Uint32Array,
  singleContainer = false,
): Generator<void, Adjacency> {
  const count = ownerIndices ? ownerIndices.length : owners.length;
  const offsets = new Uint32Array(count + 1);
  const totalEdges = from.length;
  const groupOwners = singleContainer || ownerIndices ? null : owners;
  const numericOwners = singleContainer ? null : (ownerIndices ?? null);
  for (let start = 0; start < totalEdges; start += LINK_BATCH) {
    if (start > 0) {
      yield;
    }
    countLinksSlice(
      groupOwners,
      numericOwners,
      from,
      to,
      weights,
      offsets,
      count,
      start,
      Math.min(totalEdges, start + LINK_BATCH),
    );
  }
  let end = 0;
  for (let i = 0; i <= count; i++) {
    end += offsets[i]!;
    offsets[i] = end;
  }
  const peers = new Uint32Array(uint32(end, 'local link count'));
  const arcs = new Float64Array(end);
  // Fill backwards so contributions accumulate in input order.
  for (let high = totalEdges - 1; high >= 0; high -= LINK_BATCH) {
    if (high < totalEdges - 1) {
      yield;
    }
    fillLinksSlice(
      groupOwners,
      numericOwners,
      from,
      to,
      weights,
      offsets,
      peers,
      arcs,
      count,
      high,
      Math.max(0, high - LINK_BATCH + 1),
    );
  }
  return { offsets, peers, weights: arcs };
}

function walkWeightedBatch(
  members: number[],
  order: number[],
  used: Uint8Array,
  links: Float64Array,
  offsets: Uint32Array,
  peers: Uint32Array,
  weights: Float64Array,
  cursor: { seedIndex: number; rank: number; volume: number; budget: number },
): boolean {
  let { seedIndex, rank, volume, budget } = cursor;
  const memberCount = members.length;
  while (budget > 0) {
    while (rank < 0 || used[rank]) {
      if (seedIndex >= memberCount) {
        cursor.seedIndex = seedIndex;
        cursor.rank = -1;
        cursor.volume = volume;
        cursor.budget = budget;
        return true;
      }
      rank = members[seedIndex++]!;
    }
    order.push(rank);
    used[rank] = 1;
    let next = -1;
    let best = 0;
    const start = offsets[rank]!;
    const end = offsets[rank + 1]!;
    budget -= 1 + (end - start);
    for (let i = start; i < end; i++) {
      const peer = peers[i]!;
      const weight = weights[i]!;
      volume += weight;
      if (!used[peer]) {
        const total = links[peer]! + weight;
        links[peer] = total;
        if (total > best || (total === best && peer < next)) {
          best = total;
          next = peer;
        }
      }
    }
    for (let i = start; i < end; i++) {
      links[peers[i]!] = 0;
    }
    rank = next;
  }
  cursor.seedIndex = seedIndex;
  cursor.rank = rank;
  cursor.volume = volume;
  cursor.budget = budget;
  return false;
}

const WEIGHTED_BATCH = 16_384;

/** Walk the strongest remaining link to choose cell membership. */
export function* weightedOrder(
  groups: Group[],
  { offsets, peers, weights }: Adjacency,
): Generator<void> {
  if (!peers.length) {
    return;
  }
  const used = new Uint8Array(offsets.length);
  const links = new Float64Array(offsets.length);
  const cursor = { seedIndex: 0, rank: -1, volume: 0, budget: WEIGHTED_BATCH };
  for (const group of groups) {
    const { members } = group;
    if (members.length < 2) {
      if (--cursor.budget <= 0) {
        yield;
        cursor.budget = WEIGHTED_BATCH;
      }
      continue;
    }
    const order: number[] = [];
    cursor.seedIndex = 0;
    cursor.rank = -1;
    cursor.volume = 0;
    while (!walkWeightedBatch(members, order, used, links, offsets, peers, weights, cursor)) {
      yield;
      cursor.budget = WEIGHTED_BATCH;
    }
    finite(cursor.volume, 'leaf weight sum');
    group.members = order;
  }
}

/** Compact representation of a cell's unassigned members and their slot coordinates. */
export interface SlotGroup {
  readonly fragmentId: string;
  readonly fragmentIndex: number;
  readonly members: readonly number[];
  /** Interleaved [u0, v0, u1, v1, ...] coordinates for each slot in geometric order. */
  readonly slots: Float64Array;
  readonly spanU: number;
  readonly spanV: number;
}

export interface AssignScratch {
  readonly links: Float64Array;
  readonly degree: Float64Array;
  readonly visit: Uint8Array;
  readonly order: Uint8Array;
}

const MAX_SCRATCH_SLOTS = 16;

export function createAssignScratch(): AssignScratch {
  return {
    links: new Float64Array(MAX_SCRATCH_SLOTS * MAX_SCRATCH_SLOTS),
    degree: new Float64Array(MAX_SCRATCH_SLOTS),
    visit: new Uint8Array(MAX_SCRATCH_SLOTS),
    order: new Uint8Array(MAX_SCRATCH_SLOTS),
  };
}

/**
 * At most 4 × 4 units. Start with the strongest internal degree, then
 * favor links to nearby assigned slots. Read no neighboring positions.
 */
export function* assignSlots(
  { members, slots }: SlotGroup,
  { offsets, peers, weights }: Adjacency,
  scratch?: AssignScratch,
): Generator<void, number[]> {
  const n = members.length;
  const useScratch = scratch !== undefined && n <= MAX_SCRATCH_SLOTS;
  const links = useScratch ? scratch.links : new Float64Array(n * n);
  const degree = useScratch ? scratch.degree : new Float64Array(n);
  const visit = useScratch ? scratch.visit : new Uint8Array(n);
  const order = useScratch ? scratch.order : new Uint8Array(n);
  if (useScratch) {
    links.fill(0, 0, n * n);
    degree.fill(0, 0, n);
  }
  for (let i = 0; i < n; i++) {
    const rank = members[i]!;
    const end = offsets[rank + 1]!;
    for (let p = offsets[rank]!; p < end; p++) {
      if (p && (p & 8191) === 0) {
        yield;
      }
      const j = members.indexOf(peers[p]!);
      if (j >= 0) {
        links[i * n + j]! += weights[p]!;
        degree[i]! += weights[p]!;
      }
    }
  }
  // Snake inside this occupied cell. The support list is in geometric
  // order, so only a change of row reverses the visiting direction.
  let visitLen = 0;
  let reverse = false;
  for (let start = 0; start < n;) {
    const startV = slots[2 * start + 1]!;
    let end = start + 1;
    while (end < n && slots[2 * end + 1] === startV) {
      end++;
    }
    for (let i = 0; i < end - start; i++) {
      visit[visitLen++] = reverse ? end - i - 1 : start + i;
    }
    start = end;
    reverse = !reverse;
  }
  const assigned = new Array<number>(n);
  for (let placed = 0; placed < n; placed++) {
    const position = visit[placed]!;
    const slotU = slots[2 * position]!;
    const slotV = slots[2 * position + 1]!;
    let best = -1;
    let chosen = -1;
    for (let i = 0; i < n; i++) {
      if (degree[i]! < 0) {
        continue;
      }
      let score = placed ? 0 : degree[i]!;
      for (let j = 0; j < placed; j++) {
        const otherPos = visit[j]!;
        const distance =
          Math.abs(slotU - slots[2 * otherPos]!) + Math.abs(slotV - slots[2 * otherPos + 1]!);
        score += links[i * n + order[j]!]! / distance;
      }
      if (score > best || (score === best && members[i]! < members[chosen]!)) {
        best = score;
        chosen = i;
      }
    }
    order[placed] = chosen;
    degree[chosen] = -1;
    assigned[position] = members[chosen]!;
  }
  return assigned;
}
