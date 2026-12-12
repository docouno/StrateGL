import type { InteractionController } from '../interaction/controller.js';
import { getControllerTargetIndex, type TargetView } from '../interaction/target-index.js';
import type { ViewportCamera } from '../viewport/camera.js';
import type { SceneBinding } from './scene.js';

export const NO_REGIONS: Uint8Array = /* @__PURE__ */ new Uint8Array();

type Overview = NonNullable<SceneBinding['overview']>;

export interface RegionView extends Overview {
  readonly targets: TargetView;
  readonly expanded: Uint8Array;
}

const OPEN = 69;
const CLOSE = 58.65;

/** Only a successful draw may supply the previous state for hysteresis. */
export function chooseRegions(
  overview: Overview | undefined,
  controller: InteractionController,
  camera: Pick<ViewportCamera, 'cellPitchCss'>,
  previous?: RegionView,
): RegionView | undefined {
  if (!overview) {
    return undefined;
  }
  const { regions, regionByFragment } = overview.model;
  let expanded: Uint8Array | undefined;
  for (let i = 0; i < regions.length; i++) {
    const region = regions[i]!;
    const wasOpen = previous?.expanded[i];
    const open = Number(camera.cellPitchCss(region.extent) >= (wasOpen ? CLOSE : OPEN));
    if (
      open !== wasOpen ||
      (!open && previous?.targets.peak(region.id) !== (region.peak?.id ?? null))
    ) {
      expanded ??= previous?.expanded.slice() ?? new Uint8Array(regions.length);
      expanded[i] = open;
    }
  }
  if (!expanded) {
    return previous && previous.model !== overview.model ? { ...previous, ...overview } : previous;
  }

  const targets = targetView(
    controller,
    expanded,
    regionByFragment,
    regions.map((r) => r.id),
    regions.map((r) => r.peak?.id ?? null),
  );
  return { ...overview, expanded, targets };
}

function targetView(
  controller: InteractionController,
  expanded: Uint8Array,
  regionByFragment: Int32Array,
  ids: string[],
  peaks: (string | null)[],
): TargetView {
  // Capture identity separately from mutable heights. An unpresented patch
  // must not change the keyboard tree or resurrect a previously hidden ID.
  const index = getControllerTargetIndex(controller)!;
  function regionOf(id: string): number {
    const slot = index.slots.get(id);
    if (slot === undefined) {
      return -1;
    }
    const offset = slot - index.containerCount;
    if (offset < 0) {
      return regionByFragment[index.primaryFragments[slot]!]!;
    }
    const chunk = index.snapshot.chunks[index.entityChunks[offset]!]!;
    const columns = offset < index.nodeCount ? chunk.nodes : chunk.landmarks;
    return regionByFragment[columns.fragmentIndex[index.entityRows[offset]!]!]!;
  }
  return {
    visible(id) {
      const i = regionOf(id);
      return i < 0 ? index.slots.has(id) : !!expanded[i] || ids[i] === id || peaks[i] === id;
    },
    peak(id) {
      const i = regionOf(id);
      return i >= 0 && !expanded[i] && ids[i] === id ? peaks[i] : undefined;
    },
    collapsedAncestor(id) {
      const i = regionOf(id);
      return i >= 0 && !expanded[i] && ids[i] !== id ? ids[i] : undefined;
    },
  };
}
