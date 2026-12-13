import { finite } from '../finite.js';
import type { GraphEdges } from './edges.js';
import type { Box, Group } from './graph.js';
import { uint32 } from './validation.js';

export interface Adjacency {
  readonly offsets: Uint32Array;
  readonly peers: Uint32Array;
  readonly weights: Float64Array;
}

/** One undirected CSR for all leaves. Preserve parallel links and direction in the source. */
export function* localLinks(
  owners: Group[],
  { from, to, weights }: GraphEdges,
): Generator<void, Adjacency> {
  const count = owners.length;
  const offsets = new Uint32Array(count + 1);
  function local(a: number, b: number, i: number): boolean {
    return a < count && b < count && a !== b && owners[a] === owners[b] && weights[i] !== 0;
  }
  for (let i = 0; i < from.length; i++) {
    if (i && i % 8192 === 0) {
      yield;
    }
    const a = from[i]!;
    const b = to[i]!;
    if (local(a, b, i)) {
      offsets[a]!++;
      offsets[b]!++;
    }
  }
  let end = 0;
  for (let i = 0; i <= count; i++) {
    end += offsets[i]!;
    offsets[i] = end;
  }
  const peers = new Uint32Array(uint32(end, 'local link count'));
  const arcs = new Float64Array(end);
  // Fill backwards so contributions accumulate in input order.
  for (let i = from.length - 1; i >= 0; i--) {
    if (i && i % 8192 === 0) {
      yield;
    }
    const a = from[i]!;
    const b = to[i]!;
    if (local(a, b, i)) {
      const first = --offsets[a]!;
      const second = --offsets[b]!;
      peers[first] = b;
      peers[second] = a;
      arcs[first] = arcs[second] = weights[i]!;
    }
  }
  return { offsets, peers, weights: arcs };
}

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
  let work = 0;
  for (const group of groups) {
    const { members } = group;
    if (members.length < 2) {
      continue;
    }
    const order: number[] = [];
    let volume = 0;
    for (const seed of members) {
      let rank = seed;
      while (rank >= 0 && !used[rank]) {
        if (++work % 8192 === 0) {
          yield;
        }
        order.push(rank);
        used[rank] = 1;
        let next = -1;
        let best = 0;
        const start = offsets[rank]!;
        const end = offsets[rank + 1]!;
        for (let i = start; i < end; i++) {
          if (++work % 8192 === 0) {
            yield;
          }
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
    }
    finite(volume, 'leaf weight sum');
    group.members = order;
  }
}

export interface SlotGroup {
  readonly fragmentId: string;
  readonly members: number[];
  readonly slots: Box[];
}

/**
 * At most 4 × 4 units. Start with the strongest internal degree, then
 * favor links to nearby assigned slots. Read no neighboring positions.
 */
export function* assignSlots(
  { members, slots }: SlotGroup,
  { offsets, peers, weights }: Adjacency,
): Generator<void, number[]> {
  const n = members.length;
  const links = new Float64Array(n * n);
  const degree = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const rank = members[i]!;
    const end = offsets[rank + 1]!;
    for (let p = offsets[rank]!; p < end; p++) {
      if (p && p % 8192 === 0) {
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
  const visit: number[] = [];
  let reverse = false;
  for (let start = 0; start < n;) {
    let end = start + 1;
    while (end < n && slots[start]!.v === slots[end]!.v) {
      end++;
    }
    for (let i = 0; i < end - start; i++) {
      visit.push(reverse ? end - i - 1 : start + i);
    }
    start = end;
    reverse = !reverse;
  }
  const order: number[] = [];
  const assigned = new Array<number>(n);
  for (const position of visit) {
    const slot = slots[position]!;
    let best = -1;
    let chosen = -1;
    for (let i = 0; i < n; i++) {
      if (degree[i]! < 0) {
        continue;
      }
      let score = order.length ? 0 : degree[i]!;
      for (let j = 0; j < order.length; j++) {
        const other = slots[visit[j]!]!;
        const distance = Math.abs(slot.u - other.u) + Math.abs(slot.v - other.v);
        score += links[i * n + order[j]!]! / distance;
      }
      if (score > best || (score === best && members[i]! < members[chosen]!)) {
        best = score;
        chosen = i;
      }
    }
    order.push(chosen);
    degree[chosen] = -1;
    assigned[position] = members[chosen]!;
  }
  return assigned;
}
