import type { PickOverview } from '../interaction/pick.js';
import type { TargetIndex, TargetView } from '../interaction/target-index.js';
import { buildPartRanges } from '../layout/overview-index.js';
import { sortIndices } from '../viewport/frustum.js';
import { COARSE, FULL, SUMMARY } from '../layout/detail.js';
import type { PyramidAddress } from '../layout/pyramid.js';
import type { CameraView } from '../viewport/camera.js';
import type { AssemblyDetail } from '../world/types.js';
import type { RuntimeSummaryTree, Selection } from './selector.js';
import type { Overview } from './summary-pages.js';
import { contains, visibleRank } from './visibility.js';

export type FrameDetail = AssemblyDetail | 'empty' | 'summary' | 'mixed';

export interface RegionView extends PickOverview {
  readonly model: RuntimeSummaryTree;
  readonly targetIndex: TargetIndex;
  readonly targets: TargetView;
  readonly visibleInstances: number;
  readonly detail: FrameDetail;
  readonly detailChanged: boolean;
  readonly revision: number;
}

function targetBuffer(index: TargetIndex) {
  const slots: number[] = [];
  let count = 0;
  // Store parent + 2 so zero-initialized memory represents absent entries without an O(N) fill.
  const parents = new Int32Array(index.slots.size);
  const addresses =
    index.storage === 'pyramid'
      ? new Array<PyramidAddress | undefined>(index.entityRows.length)
      : undefined;
  return {
    slots,
    unsupported: false,
    visible(id: string) {
      const slot = index.slots.get(id);
      return slot !== undefined && parents[slot] !== 0;
    },
    parent(slot: number) {
      return parents[slot]! - 2;
    },
    address(rank: number) {
      return addresses?.[rank];
    },
    reset(unsupported: boolean) {
      for (let i = 0; i < count; i++) {
        const slot = slots[i]!;
        parents[slot] = 0;
        if (addresses && slot >= index.containerCount) {
          addresses[slot - index.containerCount] = undefined;
        }
      }
      count = 0;
      this.unsupported = unsupported;
    },
    add(slot: number, parent: number, address?: PyramidAddress) {
      slots[count++] = slot;
      parents[slot] = parent + 2;
      if (addresses && address) {
        addresses[slot - index.containerCount] = address;
      }
    },
    finish(other?: TargetView): TargetView {
      // Truncate only the unused tail. Clearing and regrowing this array
      // on every pan would allocate storage for every visible object.
      slots.length = count;
      if (!other || other.unsupported !== this.unsupported || count !== other.slots.length) {
        return this;
      }
      for (let i = 0; i < count; i++) {
        const slot = slots[i]!;
        if (other.parent(slot) !== parents[slot]! - 2) {
          return this;
        }
        if (addresses && slot >= index.containerCount) {
          const rank = slot - index.containerCount;
          if (other.address?.(rank) !== addresses[rank]) {
            return this;
          }
        }
      }
      return other;
    },
  };
}

/** Targets and geometry have separate lifetimes. A change of detail can keep
 * every keyboard address and parent, even when the hit silhouettes change. */
export function createRegionView(index: TargetIndex, overview: Overview) {
  const { regions } = overview.model;
  let partRanges: ReturnType<typeof buildPartRanges> | undefined;
  const { containerCount, snapshot } = index;
  const pyramid = index.storage === 'pyramid' ? index.snapshot : undefined;
  const peak = index.peak;
  const first = targetBuffer(index);
  const second = targetBuffer(index);
  function buffer() {
    // Store part + 1 so zero-initialized memory represents absent owners without an O(N) fill.
    const owners = new Int32Array(peak ? 1 : index.entityRows.length);
    const ranks: number[] = [];
    const detailChunks = new Uint8Array(snapshot.chunks.length);
    // A move can change a rank's chunk while the previous cut is still displayed.
    const displayedChunks: number[] | undefined = overview.sections ? [] : undefined;
    let displayed = 0;
    return {
      // A spread here can leave the first getter (and its packet) reachable
      // from V8's cached object shape after the scene has been released.
      model: overview.model,
      targetIndex: index,
      index: overview.index,
      sections: overview.sections,
      silhouettes: overview.silhouettes,
      get partRanges() {
        return (partRanges ??= buildPartRanges(overview.index));
      },
      active: [] as number[],
      level: new Uint8Array() as Uint8Array,
      targets: first as TargetView,
      visibleInstances: 0,
      detail: 'empty' as FrameDetail,
      detailChanged: false,
      revision: 0,
      detailChunks,
      ownerAt(rank: number) {
        return (peak ? (rank === peak.rank ? owners[0]! : 0) : owners[rank]!) - 1;
      },
      detailAt(rank: number) {
        const part = this.ownerAt(rank);
        return part < 0 ? undefined : this.level[part] === FULL ? 'full' : 'coarse';
      },
      clear() {
        for (let i = 0; i < this.visibleInstances; i++) {
          const rank = ranks[i]!;
          owners[rank] = 0;
          if (!peak && !displayedChunks) {
            detailChunks[index.entityChunks[rank]!] = 0;
          }
        }
        if (displayedChunks) {
          while (displayed > 0) {
            detailChunks[displayedChunks[--displayed]!] = 0;
          }
        }
        this.visibleInstances = 0;
      },
      add(rank: number, part: number) {
        owners[rank] = part + 1;
        ranks[this.visibleInstances++] = rank;
        if (this.level[part] !== SUMMARY) {
          const chunk = index.entityChunks[rank]!;
          if (displayedChunks && !detailChunks[chunk]) {
            displayedChunks[displayed++] = chunk;
          }
          detailChunks[chunk] = 1;
        }
      },
    };
  }
  const front = buffer();
  const back = buffer();
  let revision = 0;
  return {
    prepare(
      camera: CameraView,
      selection: Pick<Selection, 'level' | 'active' | 'requiredInstances'>,
      previous?: RegionView,
      awaitingCoverage = false,
    ): RegionView {
      const view = previous === front ? back : front;
      const targets = previous?.targets === first ? second : first;
      targets.reset(selection.requiredInstances !== null || awaitingCoverage);
      view.clear();
      view.revision = ++revision;
      view.level = selection.level;
      let mask = 0;
      let hasPrimary = false;
      view.detailChanged = false;
      // Share this order with picking, including speculative hover before drawing.
      const { active } = view;
      active.length = selection.active.length;
      for (let i = 0; i < active.length; i++) {
        active[i] = selection.active[i]!;
      }
      sortIndices(active, regions.length);
      for (const part of active) {
        const region = regions[part]!;
        view.detailChanged ||= previous?.level[part] !== selection.level[part];
        // Empty technical sections keep their place in the cut but draw
        // nothing. An empty primary still contributes ground and a target.
        if (region.kind !== 'primary' && region.count === 0) {
          continue;
        }
        const owner = index.slots.get(region.id)!;
        if (region.kind === 'primary') {
          hasPrimary = true;
          const parentId = snapshot.containers[owner]!.parentId;
          targets.add(owner, parentId === null ? -1 : (index.slots.get(parentId) ?? -1));
        }
        const level = view.level[part]!;
        if (level === SUMMARY) {
          mask |= 1;
          const rank = region.peak?.rank;
          if (rank !== undefined && visibleRank(index, camera, rank)) {
            // The first delivery names the source rank but owns just one object slot.
            const row = peak ? 0 : rank;
            targets.add(containerCount + row, owner, pyramid?.peakAddresses[part] ?? undefined);
            view.add(row, part);
          }
        } else if (level === COARSE || level === FULL) {
          mask |= level === COARSE ? 2 : 4;
          const whole = contains(camera, region.bounds);
          for (let i = 0; i < region.rows.length; i++) {
            const rank = region.rows[i]!;
            if (whole || visibleRank(index, camera, rank)) {
              targets.add(containerCount + rank, owner, pyramid?.addresses[rank]);
              view.add(rank, part);
            }
          }
        }
      }
      view.detail =
        mask === 0
          ? hasPrimary
            ? 'summary'
            : 'empty'
          : mask === 1
            ? 'summary'
            : mask === 2
              ? 'coarse'
              : mask === 4
                ? 'full'
                : 'mixed';
      view.targets = targets.finish(previous?.targets);
      return view;
    },
  };
}
