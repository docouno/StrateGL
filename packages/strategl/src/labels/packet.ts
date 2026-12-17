import { COARSE, FULL, SUMMARY } from '../layout/detail.js';
import type { InternalPyramidPart } from '../layout/pyramid-format.js';
import { visitPyramidLabels } from '../layout/pyramid-labels.js';
import type { RegionView } from '../runtime/region-view.js';
import type { RuntimeSummaryRegion } from '../runtime/selector.js';
import type { CameraView } from '../viewport/camera.js';
import type { AssemblyDetail } from '../world/types.js';
import { compareLabels, LabelProjection, type LabelSource, type Owner } from './owners.js';
import { TextCache, type TextEntry } from './text-cache.js';

interface PacketOwner extends Owner {
  readonly row: number;
  readonly height: number;
}

export interface PacketLabels {
  readonly owners: readonly PacketOwner[];
  readonly titles: ReadonlyMap<number, Owner> | undefined;
}

function compare(a: Owner, b: Owner): number {
  return compareLabels(a.label, b.label);
}

/** Store only packet-local addresses. The next cut may renumber every region and object. */
export function preparePacketLabels(part: InternalPyramidPart): PacketLabels | undefined {
  if (!part.labels.length) {
    return;
  }
  const owners: PacketOwner[] = [];
  let titles: Map<number, Owner> | undefined;
  visitPyramidLabels(part, (label, address) => {
    const row = address - 1 - part.children.length;
    const entry = row < 0 ? (address === 0 ? part : part.children[address - 1]!) : undefined;
    const object = row >= 0 ? part.objects[row] : undefined;
    const { u, v, spanU, spanV } = entry ? entry.summary.fragment : object!;
    const owner: PacketOwner = {
      label,
      row,
      u,
      v,
      du: spanU / 2,
      dv: spanV / 2,
      height: object?.height ?? 0,
      x: 0,
      y: 0,
      text: undefined,
      shown: undefined,
    };
    if (entry) {
      (titles ??= new Map()).set(entry.ref.partId, owner);
    }
    owners.push(owner);
  });
  return { owners: owners.sort(compare), titles };
}

type Candidates = (Owner | undefined)[];

function sift(rows: Candidates, i: number, end: number, item: Owner): void {
  for (let child = i * 2 + 1; child < end; child = i * 2 + 1) {
    if (child + 1 < end && compare(rows[child]!, rows[child + 1]!) < 0) {
      child++;
    }
    if (compare(item, rows[child]!) >= 0) {
      break;
    }
    rows[i] = rows[child]!;
    i = child;
  }
  rows[i] = item;
}

// A single terminal is already ordered. Interleaved packets use an in-place
// heap, so a moving camera never needs temporary sort storage.
function sortVisible(rows: Candidates, count: number): void {
  let i = 1;
  while (i < count && compare(rows[i - 1]!, rows[i]!) <= 0) {
    i++;
  }
  if (i >= count) {
    return;
  }
  for (let j = (count >> 1) - 1; j >= 0; j--) {
    sift(rows, j, count, rows[j]!);
  }
  for (let end = count - 1; end > 0; end--) {
    const last = rows[end]!;
    rows[end] = rows[0]!;
    sift(rows, 0, end, last);
  }
}

export class PyramidLabels implements LabelSource {
  readonly cache: TextCache = new TextCache();
  private readonly visible: Candidates = [];
  private visibleCount = 0;
  private readonly projection = new LabelProjection();

  constructor(
    private readonly installed: ReadonlyMap<number, { readonly labels: PacketLabels | undefined }>,
  ) {}

  install(packet: PacketLabels): void {
    // A packet shares its decoded strings. Comparing them with equal strings
    // from other packets can scan the entire name on each cache lookup.
    const local = new Map<string, TextEntry>();
    for (const owner of packet.owners) {
      const { label } = owner;
      const entry = local.get(label.text);
      if (entry) {
        owner.text = this.cache.retain(entry, label.kind);
      } else {
        owner.text = this.cache.add(label);
        local.set(label.text, owner.text);
      }
    }
  }

  remove(packet: PacketLabels): void {
    this.setVisibleCount(0);
    for (const owner of packet.owners) {
      this.cache.remove(owner.label, owner.text!);
      owner.text = undefined;
    }
  }

  at(i: number): Owner {
    return this.visible[i]!;
  }

  // Release owners on the first eviction in a batch without losing the
  // storage needed to collect the surviving candidates on the next frame.
  private setVisibleCount(count: number): void {
    if (count < this.visibleCount) {
      this.visible.fill(undefined, count, this.visibleCount);
    }
    this.visibleCount = count;
  }

  collect(
    camera: CameraView,
    _chunks: readonly number[],
    _detail: AssemblyDetail,
    view: RegionView,
  ): number {
    const { projection, installed, visible } = this;
    projection.set(camera);
    let count = 0;
    for (const page of view.active) {
      const region: RuntimeSummaryRegion = view.model.regions[page]!;
      const partId = region.partId!;
      const level = view.level[page];
      if (level === SUMMARY && region.kind === 'primary') {
        const owner = installed.get(region.carrierId!)?.labels?.titles?.get(partId);
        if (owner && projection.project(owner)) {
          visible[count++] = owner;
        }
      } else if (level === COARSE || level === FULL) {
        const packet = installed.get(partId)?.labels;
        if (!packet) {
          continue;
        }
        for (const owner of packet.owners) {
          if (owner.row < 0) {
            continue;
          }
          const rank = region.rows[owner.row]!;
          if (view.ownerAt(rank) !== page) {
            continue;
          }
          const address = view.targets.address?.(rank);
          if (
            address?.source === 'object' &&
            address.partId === partId &&
            address.row === owner.row &&
            projection.project(owner, owner.height)
          ) {
            visible[count++] = owner;
          }
        }
      }
    }
    this.setVisibleCount(count);
    sortVisible(visible, count);
    return count;
  }
}
