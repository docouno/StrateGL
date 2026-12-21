import { contactMiddle } from './contacts.js';
import type { LayoutBranch, LayoutContact, Point, Port } from './model.js';
import type { Endpoint, Region } from './route-index.js';

type Side = Port['side'];

/** Positions along a face are local to the child, just like named ports. */
interface Face {
  readonly neighbor: Region;
  readonly side: Side;
  readonly start: number;
  readonly end: number;
  readonly docked: boolean;
}

type PortExit = { readonly neighbor: Region } | { readonly turn: number };

export interface RegionContacts {
  readonly neighbors: Map<Region, Face>;
  readonly ports: Map<Port | undefined, PortExit>;
  top: number;
}

type Sides = Partial<Record<Side, Face[]>>;

/** The validated contacts arrive in increasing order along each side. */
function addFace(
  sides: Map<Region, Sides>,
  region: Region,
  neighbor: Region,
  side: Side,
  contact: LayoutContact,
): void {
  const offset = contact.axis === 'u' ? region.v - region.parent!.v : region.u - region.parent!.u;
  const face: Face = {
    neighbor,
    side,
    start: contact.start - offset,
    end: contact.end - offset,
    docked: contact.portal !== null,
  };
  let lists = sides.get(region);
  if (!lists) {
    sides.set(region, (lists = {}));
    region.contacts = { neighbors: new Map(), ports: new Map(), top: 0.5 };
  }
  (lists[side] ??= []).push(face);
  region.contacts!.neighbors.set(neighbor, face);
  if (side === 'vMin' && face.start === 0) {
    region.contacts!.top = contactMiddle(face.start, face.end);
  }
}

/**
 * Locate one container exit at installation, including the unnamed exit.
 * A closed seam or a junction has no exit. On a free interval use one of
 * its ends to turn back onto the shelf boundary after the outward step.
 */
function indexPort(region: Region, sides: Sides, port: Port | undefined): void {
  const side = port?.side ?? 'vMin';
  const horizontal = side === 'vMin' || side === 'vMax';
  const at = port ? (horizontal ? port.u : port.v) : region.box.spanU / 2;
  const faces = sides[side] ?? [];
  let lo = 0;
  let hi = faces.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (faces[mid]!.end < at) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const face = faces[lo];
  const { ports } = region.contacts!;
  if (face && at >= face.start) {
    if (
      at > face.start &&
      at < face.end &&
      (!face.docked || at === contactMiddle(face.start, face.end))
    ) {
      ports.set(port, { neighbor: face.neighbor });
    }
    return;
  }
  const start = lo ? faces[lo - 1]!.end : 0;
  const length = horizontal ? region.box.spanU : region.box.spanV;
  const turn = at === start ? (face?.start ?? length) : start;
  ports.set(port, { turn });
}

/** Index physical pairs and port decisions without storing a path per edge. */
export function prepareRouteContacts(
  branches: readonly LayoutBranch[],
  regions: ReadonlyMap<string, Region>,
  ends: ReadonlyMap<string, Endpoint>,
): void {
  const sides = new Map<Region, Sides>();
  for (const { contacts } of branches) {
    for (const contact of contacts) {
      const before = regions.get(contact.beforeId)!;
      const after = regions.get(contact.afterId)!;
      addFace(sides, before, after, contact.axis === 'u' ? 'uMax' : 'vMax', contact);
      addFace(sides, after, before, contact.axis === 'u' ? 'uMin' : 'vMin', contact);
    }
  }
  // Ends are parent-first. The same wall governs every coincident wrapper,
  // but named ports in those wrappers are independent captured records.
  for (const end of ends.values()) {
    if (!end.container) {
      continue;
    }
    const { region } = end;
    const { parent } = region;
    if (parent?.contacts && region.u === parent.u && region.v === parent.v) {
      region.contacts = parent.contacts;
      sides.set(region, sides.get(parent)!);
    } else if (region.contacts) {
      indexPort(region, sides.get(region)!, undefined);
    }
    if (region.contacts && end.ports) {
      const lists = sides.get(region)!;
      for (const port of end.ports.values()) {
        indexPort(region, lists, port);
      }
    }
  }
}

/** A free half-unit strip reaches the end of the opening. From there the
 * exact edges of the rectangle are safe tangents all the way to the row top. */
export function leaveFreeSide(
  region: Region,
  side: Side,
  turn: number,
  sameRow: boolean,
  points: Point[],
): boolean {
  const { u, v } = points[0]!;
  if (side === 'vMin' || side === 'vMax') {
    const outside = side === 'vMin' ? v - 0.5 : v + 0.5;
    if (Number.isInteger(outside)) {
      return false;
    }
    const lane = region.u + turn;
    points.push({ u, v: outside }, { u: lane, v: outside }, { u: lane, v });
    if (side === 'vMax') {
      const edge = turn === region.box.spanU ? lane : region.u;
      points.push({ u: edge, v }, { u: edge, v: region.v });
    }
  } else {
    const outside = side === 'uMin' ? u - 0.5 : u + 0.5;
    if (Number.isInteger(outside)) {
      return false;
    }
    if (side === 'uMin' && v === region.v && !sameRow) {
      // The parent inset continues this normal. A trip around the
      // rectangle would return through the source corner.
      points.push({ u: outside, v });
      return true;
    }
    const lane = region.v + turn;
    points.push({ u: outside, v }, { u: outside, v: lane });
    if (turn > 0) {
      // A free upper corner faces out of the entire row. Follow the
      // bottom and opposite edge to avoid reversing through the port.
      const opposite = side === 'uMin' ? region.u + region.box.spanU : region.u;
      const edge = turn === region.box.spanV ? opposite : u;
      points.push({ u: edge, v: lane }, { u: edge, v: region.v });
    }
  }
  return true;
}

/** Start on the left inset. The top and bottom have a direct turn; only
 * the opposite vertical side needs a choice, clockwise (via top) on ties.
 * Near a corner a fractional port extends the chosen lane past the turn. */
export function approach(region: Region, points: Point[], side: Side, crossing: Point): boolean {
  const { u, v, spanU, spanV } = region.box;
  const from = points[points.length - 1]!.v;
  const viaTop = side === 'vMin' || (side === 'uMax' && from - v + (crossing.v - v) <= spanV);
  const lane = side === 'uMin' ? crossing.v : viaTop ? v + 0.5 : v + spanV - 0.5;
  // A horizontal run already on its lane never uses the left inset.
  // For a left exit the inset itself is the required normal.
  if (side === 'uMin' || from !== lane) {
    const left = u + 0.5;
    if (Number.isInteger(left)) {
      return false;
    }
    points.push({ u: left, v: from }, { u: left, v: lane });
  }
  if (side !== 'uMin') {
    const to = side === 'uMax' ? u + spanU - 0.5 : crossing.u;
    if (Number.isInteger(lane) || (side === 'uMax' && Number.isInteger(to))) {
      return false;
    }
    points.push({ u: to, v: lane });
    if (side === 'uMax') {
      points.push({ u: to, v: crossing.v });
    }
  }
  points.push(crossing);
  return true;
}

export function midpoint(region: Region, face: Face): Point | undefined {
  const { u, v, spanU, spanV } = region.box;
  const offset = contactMiddle(face.start, face.end);
  if (face.side === 'uMin' || face.side === 'uMax') {
    const y = v + offset;
    return y - v === offset ? { u: face.side === 'uMin' ? u : u + spanU, v: y } : undefined;
  }
  const x = u + offset;
  return x - u === offset ? { u: x, v: face.side === 'vMin' ? v : v + spanV } : undefined;
}
