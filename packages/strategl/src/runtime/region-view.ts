import type { PickOverview } from '../interaction/pick.js';
import type { TargetIndex, TargetView } from '../interaction/target-index.js';
import { COARSE, FULL, SUMMARY } from '../layout/detail.js';
import type { CameraView } from '../viewport/camera.js';
import type { AssemblyDetail } from '../world/types.js';
import type { Selection } from './selector.js';
import type { Overview } from './summary-pages.js';
import { contains, visibleRank } from './visibility.js';

export type FrameDetail = AssemblyDetail | 'empty' | 'summary' | 'mixed';

export interface RegionView extends PickOverview {
  readonly targets: TargetView;
  readonly visibleInstances: number;
  readonly detail: FrameDetail;
  readonly detailChanged: boolean;
}

function targetBuffer(index: TargetIndex) {
  const slots: number[] = [];
  const parents = new Int32Array(index.slots.size).fill(-2);
  return {
    slots,
    unsupported: false,
    visible(id: string) {
      const slot = index.slots.get(id);
      return slot !== undefined && parents[slot] !== -2;
    },
    parent(slot: number) {
      return parents[slot]!;
    },
    reset(unsupported: boolean) {
      for (const slot of slots) {
        parents[slot] = -2;
      }
      slots.length = 0;
      this.unsupported = unsupported;
    },
    add(slot: number, parent: number) {
      slots.push(slot);
      parents[slot] = parent;
    },
    matches(other: TargetView) {
      if (other.unsupported !== this.unsupported || slots.length !== other.slots.length) {
        return false;
      }
      for (const slot of slots) {
        if (other.parent(slot) !== parents[slot]) {
          return false;
        }
      }
      return true;
    },
  };
}

/** Targets and geometry have separate lifetimes. A change of detail can keep
 * every keyboard address and parent, even when the hit silhouettes change. */
export function createRegionView(index: TargetIndex, overview: Overview) {
  const { regions } = overview.model;
  const { containerCount, snapshot } = index;
  const first = targetBuffer(index);
  const second = targetBuffer(index);
  function buffer() {
    const owners = new Int32Array(index.entityRows.length).fill(-1);
    const ranks: number[] = [];
    const detailChunks = new Uint8Array(snapshot.chunks.length);
    return {
      ...overview,
      level: new Uint8Array() as Uint8Array,
      targets: first as TargetView,
      visibleInstances: 0,
      detail: 'empty' as FrameDetail,
      detailChanged: false as boolean,
      detailChunks,
      ownerAt(rank: number) {
        return owners[rank]!;
      },
      detailAt(rank: number) {
        const part = owners[rank]!;
        return part < 0 ? undefined : this.level[part] === FULL ? 'full' : 'coarse';
      },
      clear() {
        for (const rank of ranks) {
          owners[rank] = -1;
          detailChunks[index.entityChunks[rank]!] = 0;
        }
        ranks.length = 0;
      },
      add(rank: number, part: number) {
        owners[rank] = part;
        ranks.push(rank);
        if (this.level[part] !== SUMMARY) {
          detailChunks[index.entityChunks[rank]!] = 1;
        }
      },
    } satisfies RegionView & { clear(): void; add(rank: number, part: number): void };
  }
  const front = buffer();
  const back = buffer();
  return {
    prepare(
      camera: CameraView,
      selection: Pick<Selection, 'level' | 'active' | 'requiredInstances'>,
      previous?: RegionView,
    ): RegionView {
      const view = previous === front ? back : front;
      const targets = previous?.targets === first ? second : first;
      targets.reset(selection.requiredInstances !== null);
      view.clear();
      view.level = selection.level;
      let count = 0;
      let mask = 0;
      view.detailChanged = false;
      for (const part of selection.active) {
        const region = regions[part]!;
        view.detailChanged ||= previous?.level[part] !== selection.level[part];
        const owner = index.slots.get(region.id)!;
        if (region.kind === 'primary') {
          const parentId = snapshot.containers[owner]!.parentId;
          targets.add(owner, parentId === null ? -1 : index.slots.get(parentId)!);
        }
        const level = view.level[part]!;
        if (level === SUMMARY) {
          mask |= 1;
          const rank = region.peak?.rank;
          if (rank !== undefined && visibleRank(index, camera, rank)) {
            targets.add(containerCount + rank, owner);
            view.add(rank, part);
            count++;
          }
        } else if (level === COARSE || level === FULL) {
          mask |= level === COARSE ? 2 : 4;
          const whole = contains(camera, region.bounds);
          for (const rank of region.rows) {
            if (whole || visibleRank(index, camera, rank)) {
              targets.add(containerCount + rank, owner);
              view.add(rank, part);
              count++;
            }
          }
        }
      }
      view.visibleInstances = count;
      view.detail =
        mask === 0
          ? 'empty'
          : mask === 1
            ? 'summary'
            : mask === 2
              ? 'coarse'
              : mask === 4
                ? 'full'
                : 'mixed';
      view.targets = previous && targets.matches(previous.targets) ? previous.targets : targets;
      return view;
    },
  };
}
