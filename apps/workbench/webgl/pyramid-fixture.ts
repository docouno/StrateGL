import { expect, type Page } from '@playwright/test';
import type { PyramidScene, PyramidState, SelectionChangeEvent, ViewMode } from 'strategl';
import {
  buildLayoutPyramid,
  type LayoutGraph,
  type LayoutOptions,
  type PyramidRef,
} from 'strategl/layout';
import { runtimePage } from './runtime-fixture.js';
import { summaryGraph } from './summary-graph.js';

export const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
export const version = { source: 'a', view: 'v', data: '1', access: 'a', layout: 'l' };

export function delivery(
  graph: LayoutGraph = summaryGraph(),
  revision = version,
  layout: LayoutOptions = {},
) {
  let bytes!: number[];
  const root = buildLayoutPyramid(graph, { limits, version: revision, layout }, (_, buffer) => {
    bytes = Array.from(new Uint8Array(buffer));
  });
  return { root, bytes };
}

type Delivery = ReturnType<typeof delivery>;

interface PyramidLab {
  readonly scene: PyramidScene;
  readonly calls: { ref: PyramidRef; signal: AbortSignal }[];
  readonly selections: SelectionChangeEvent[];
  readonly states: PyramidState['state'][];
  prepare(this: void, payload: Delivery): PyramidScene;
  onFrame?: () => void;
  onState?: (state: PyramidState['state']) => void;
  onDescribe?: () => void;
}

declare global {
  interface Window {
    pyramidLab: PyramidLab;
  }
}

interface Settings {
  motion?: boolean;
  controlled?: boolean;
  maxInstances?: number;
  initial?: Delivery;
  mode?: ViewMode;
}

export async function pyramidPage(page: Page, options: Settings = {}) {
  await runtimePage(page, { manual: true });
  await page.evaluate(
    ({ mode = 'plan', maxInstances = 32_000, motion, controlled, initial, limits }) => {
      const calls: PyramidLab['calls'] = [];
      const selections: SelectionChangeEvent[] = [];
      const states: PyramidLab['states'] = [];
      function prepare({ root, bytes }: Delivery): PyramidScene {
        return {
          limits,
          source: {
            root,
            loadChildren(ref, signal) {
              calls.push({ ref, signal });
              if (
                !(signal instanceof AbortSignal) ||
                signal.aborted ||
                ref.partId !== root.partId
              ) {
                throw new Error('Invalid read');
              }
              return Promise.resolve(Uint8Array.from(bytes).buffer);
            },
          },
        };
      }
      const scene = prepare(initial);
      window.pyramidLab = { scene, calls, selections, states, prepare };
      window.runtimeLab.mount({
        scene,
        viewMode: mode,
        reducedMotion: !motion,
        lod: { maxInstances },
        onPyramidStateChange(status) {
          states.push(status.state);
          window.pyramidLab.onState?.(status.state);
        },
        onFrame() {
          window.pyramidLab.onFrame?.();
        },
        interaction: {
          ...(controlled && { selection: [], hover: null }),
          onSelectionChange(event) {
            selections.push(event);
          },
        },
        accessibility: {
          describeTarget(target) {
            window.pyramidLab.onDescribe?.();
            return target.kind === 'container'
              ? target.id
              : target.id + ' in ' + target.containerId;
          },
        },
      });
    },
    { ...options, initial: options.initial ?? delivery(), limits },
  );
}

export async function ready(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { state, pyramid, error } = window.runtimeLab.step();
        if (state === 'failed' || pyramid?.state === 'error') {
          throw pyramid?.error ?? error ?? new Error('Missing error');
        }
        return pyramid?.state;
      }),
    )
    .toBe('ready');
}

// Check synchronously before another animation frame can hide a revoked target.
export function readState() {
  const { host, engine, canvas } = window.runtimeLab;
  const { focusedId, selection, hoveredId, getTarget } = engine.interaction;
  const active = host
    .querySelector('[aria-activedescendant]')
    ?.getAttribute('aria-activedescendant');
  const stats = engine.getStats();
  return {
    focusedId,
    selection,
    hoveredId,
    active: active ? document.getElementById(active)?.getAttribute('aria-label') : null,
    items: host.querySelectorAll('[role="treeitem"][aria-label]').length,
    live: Array.from(host.querySelectorAll('[role="status"]'), (el) => el.textContent).join(''),
    root: getTarget('R')?.id ?? null,
    visible: canvas.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
    status: stats.pyramid?.state ?? null,
    detail: stats.detail,
    transition: stats.detailTransition,
    instances: stats.submittedInstances,
  };
}

export const cleared = {
  focusedId: null,
  selection: [],
  hoveredId: null,
  active: null,
  items: 0,
  live: '',
  root: null,
  visible: false,
  detail: 'empty',
  transition: null,
  instances: 0,
};
