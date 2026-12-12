import type { CompleteDelivery, OverviewDelivery, WorkerRun } from 'strategl/worker';

// Compile this file alone. Other imports can make otherwise hidden types nameable.
export function overviewParts(value: OverviewDelivery) {
  return [value.root, value.peak, value.root.peak, value.root.cells, value.overviewIndex] as const;
}

export function peakGeometry(value: OverviewDelivery) {
  return [
    value.root.bounds,
    value.root.fragment,
    value.root.peak?.address,
    value.peak?.ports,
  ] as const;
}

export function completeParts(value: CompleteDelivery) {
  return [
    value.model,
    value.snapshot,
    value.snapshot.chunks[0],
    value.index,
    value.overviewIndex,
  ] as const;
}

export function runOptions(run: WorkerRun) {
  return [run.input, run.version, run.layout, run.worldPack] as const;
}
