import type { CompleteDelivery, OverviewDelivery } from 'strategl/worker';

// A consumer that only uses the worker subpath can publish inferred return types.
export function overviewParts(value: OverviewDelivery) {
  return [value.root, value.peak, value.root.peak, value.root.cells, value.overviewIndex] as const;
}

export function completeParts(value: CompleteDelivery) {
  return [value.model, value.snapshot, value.index, value.overviewIndex] as const;
}
