import { type CompleteDelivery, type OverviewDelivery, type WorkerRun } from 'strategl/worker';

// @ts-expect-error Compiled/GPU WorldPack types must not be exported from strategl/worker.
import type { CompiledWorldPack, createWorkerTransport } from 'strategl/worker';
export type RejectedCompiled = CompiledWorldPack;

declare const run: WorkerRun;
// @ts-expect-error Editing is local to the installed resident snapshot.
void run.placement;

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

export function runOptions(run: WorkerRun, factory?: Parameters<typeof createWorkerTransport>[0]) {
  return [
    run.input,
    run.version,
    run.layout,
    run.signal,
    run.worldPack,
    run.worldPack?.palettes.dark.background,
    run.worldPack?.field.hairline.modes,
    factory,
  ] as const;
}
