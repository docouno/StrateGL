import type { Box } from '../layout/graph.js';
import { portalLink } from '../layout/layout-graph.js';
import type { PyramidEntry } from '../layout/pyramid.js';
import { sameBox, type Region } from '../layout/route-index.js';
import type { Bounds } from '../layout/snapshot.js';

export interface PhysicalRegion extends Region {
  readonly entry: PyramidEntry;
  readonly parent: PhysicalRegion | undefined;
  readonly box: Box;
  readonly bounds: Bounds;
  readonly connected: boolean;
}

export function inset(box: Box, outer: Box): boolean {
  return (
    box.u > outer.u &&
    box.v > outer.v &&
    box.u + box.spanU < outer.u + outer.spanU &&
    box.v + box.spanV < outer.v + outer.spanV
  );
}

function connected(entry: PyramidEntry, box: Box, parent: PhysicalRegion): boolean {
  const { kind, fragment, leaf, parentOrigin, portalLink: link } = entry.summary;
  const outer = parent.entry.summary;
  const unary =
    kind === 'primary' &&
    outer.kind === 'primary' &&
    parent.entry.childCount === 1 &&
    !outer.leaf &&
    sameBox(box, parent.box);
  const child = kind === 'primary' ? fragment.fragmentId : leaf!.id;
  if (
    !parent.connected ||
    !(unary || inset(box, parent.box)) ||
    parentOrigin?.u !== parent.u ||
    parentOrigin.v !== parent.v ||
    link?.childId !== child ||
    link.parentId !== outer.fragment.fragmentId
  ) {
    return false;
  }
  const expected = portalLink(child, link.parentId, box.u - parent.u, box.v - parent.v);
  return (
    link.points.length === expected.points.length &&
    expected.points.every(({ u, v }, i) => link.points[i]!.u === u && link.points[i]!.v === v)
  );
}

/** A technical level shares its enclosing region. A separate direct block
 * has an entrance on its own rectangle, outside the hull of its objects. */
export function physicalRegion(entry: PyramidEntry, parent?: PhysicalRegion): PhysicalRegion {
  const { kind, fragment, leaf, portalLink } = entry.summary;
  if (kind !== 'primary' && !(kind === 'direct' && leaf && portalLink)) {
    return parent!;
  }
  const box = kind === 'primary' ? fragment : leaf!;
  const { u, v, spanU, spanV } = box;
  return {
    entry,
    ...(leaf && { grid: leaf.grid, siteCount: entry.summary.count - (leaf.grid?.occupied ?? 0) }),
    parent,
    box,
    u,
    v,
    depth: parent ? parent.depth + 1 : 0,
    bounds:
      kind === 'primary'
        ? fragment.bounds
        : {
            minU: u,
            minV: v,
            minZ: 0,
            maxU: u + spanU,
            maxV: v + spanV,
            maxHeightZ: 0,
          },
    connected: !parent || connected(entry, box, parent),
  };
}
