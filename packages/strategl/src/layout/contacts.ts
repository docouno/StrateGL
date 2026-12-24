import { check, forEachDense, isPlainObject } from '../guards.js';
import type { Box } from './graph.js';
import type { LayoutBranch, LayoutContact, PlacementMode, Point } from './model.js';

export interface PhysicalChild extends Box {
  readonly id: string;
}

export function contactMiddle(start: number, end: number): number {
  return start + (end - start) / 2;
}

export function checkMode(mode: unknown, parentId: string): asserts mode is PlacementMode {
  check(
    mode === 'separated' || mode === 'continuous' || mode === 'docked',
    'Invalid placementMode for ' + parentId,
  );
}

/** Capture the host's records once. Exact geometry and order are checked against the shelves. */
export function captureBranches(value: unknown): LayoutBranch[] {
  const branches: LayoutBranch[] = [];
  forEachDense(value, 'branches', (branch) => {
    check(isPlainObject(branch), 'Invalid layout branch');
    const { parentId, mode, contacts: rawContacts } = branch;
    check(typeof parentId === 'string', 'Invalid branch parent');
    checkMode(mode, parentId);
    const contacts: LayoutContact[] = [];
    forEachDense(rawContacts, 'contacts', (contact) => {
      check(isPlainObject(contact), 'Invalid layout contact');
      const { beforeId, afterId, axis, at, start, end, portal: rawPortal } = contact;
      check(
        typeof beforeId === 'string' &&
          typeof afterId === 'string' &&
          (axis === 'u' || axis === 'v') &&
          typeof at === 'number' &&
          typeof start === 'number' &&
          typeof end === 'number',
        'Invalid contact interval',
      );
      let portal: Point | null = null;
      if (rawPortal !== null) {
        check(isPlainObject(rawPortal), 'Invalid contact portal');
        const { u, v } = rawPortal;
        check(typeof u === 'number' && typeof v === 'number', 'Invalid contact portal coordinates');
        portal = { u, v };
      }
      contacts.push({ beforeId, afterId, axis, at, start, end, portal });
    });
    branches.push({ parentId, mode, contacts });
  });
  return branches;
}

export function checkContacts(
  actual: readonly LayoutContact[],
  expected: readonly LayoutContact[],
): void {
  check(actual.length === expected.length, 'Missing or unexpected contact');
  for (let i = 0; i < actual.length; i++) {
    const a = actual[i]!;
    const b = expected[i]!;
    check(
      a.beforeId === b.beforeId &&
        a.afterId === b.afterId &&
        a.axis === b.axis &&
        a.at === b.at &&
        a.start === b.start &&
        a.end === b.end &&
        a.portal?.u === b.portal?.u &&
        a.portal?.v === b.portal?.v,
      'Mismatched contact or portal',
    );
  }
}

/**
 * Inside a row only consecutive boxes touch. Between rows, merge the two
 * sorted lists of intervals, skipping short boxes that end above the seam.
 * Work in parent coordinates even when the world origin is very large.
 */
export function contactShelves(
  parent: Pick<Box, 'spanU' | 'spanV'>,
  boxes: PhysicalChild[],
  mode: 'continuous' | 'docked',
): { contacts: LayoutContact[]; exits: Map<string, number> } {
  const contacts: LayoutContact[] = [];
  const exits = new Map<string, number>();
  const docked = mode === 'docked';
  boxes.sort((a, b) => a.v - b.v || a.u - b.u);
  const left = boxes[0]!.u;
  let bottom = boxes[0]!.v;
  check(left >= 1 && bottom >= 1, 'Missing contact shelf inset');
  let previous = 0;
  let row = 0;
  while (row < boxes.length) {
    const top = boxes[row]!.v;
    check(top === bottom, 'Gap or overlap between contact shelves');
    let right = left;
    let end = row;
    while (end < boxes.length && boxes[end]!.v === top) {
      const current = boxes[end]!;
      check(current.u === right, 'Gap or overlap in contact shelf');
      if (end > row) {
        const before = boxes[end - 1]!;
        const length = Math.min(before.spanV, current.spanV);
        contacts.push({
          beforeId: before.id,
          afterId: current.id,
          axis: 'u',
          at: right,
          start: top,
          end: top + length,
          portal: docked ? { u: right, v: contactMiddle(top, top + length) } : null,
        });
      }
      right += current.spanU;
      bottom = Math.max(bottom, top + current.spanV);
      end++;
    }
    check(right < parent.spanU && bottom < parent.spanV, 'Missing contact shelf inset');

    let above = previous;
    let below = row;
    let joined = row === 0;
    while (above < row && below < end) {
      const a = boxes[above]!;
      const b = boxes[below]!;
      const ar = a.u + a.spanU;
      const br = b.u + b.spanU;
      const start = Math.max(a.u, b.u);
      const stop = Math.min(ar, br);
      if (a.v + a.spanV === top && start < stop) {
        const middle = contactMiddle(start, stop);
        contacts.push({
          beforeId: a.id,
          afterId: b.id,
          axis: 'v',
          at: top,
          start,
          end: stop,
          portal: docked ? { u: middle, v: top } : null,
        });
        // With integral faces, a contact covering the first half-unit
        // must start on this child's left edge.
        if (start === b.u) {
          exits.set(b.id, middle);
        }
        joined = true;
      }
      if (ar <= br) {
        above++;
      }
      if (br <= ar) {
        below++;
      }
    }
    check(joined, 'Disconnected contact shelves');
    previous = row;
    row = end;
  }
  contacts.sort((a, b) =>
    a.axis === b.axis ? a.at - b.at || a.start - b.start || a.end - b.end : a.axis === 'u' ? -1 : 1,
  );
  return { contacts, exits };
}
