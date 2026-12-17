import { expect, type Page } from '@playwright/test';
import type {
  FocusChangeEvent,
  PyramidScene,
  PyramidState,
  SelectionChangeEvent,
  ViewMode,
} from 'strategl';
import {
  buildLayoutPyramid,
  type LayoutGraph,
  type LayoutOptions,
  type PyramidEdgeQuery,
  type PyramidEdgeReply,
  type PyramidLimits,
  type PyramidLocation,
  type PyramidOptions,
  type PyramidRef,
} from 'strategl/layout';
import { runtimePage } from './runtime-fixture.js';
import { summaryGraph } from './summary-graph.js';

export const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
export const version = { source: 'a', view: 'v', data: '1', access: 'a', layout: 'l' };

// Include the independent root descriptor in both limits.
export function descriptor({ source, view, data, access, layout }: PyramidRef['version']) {
  return {
    maxBytes: [source, view, data, access, layout].reduce(
      (total, key) => total + key.length * 2,
      32,
    ),
    maxRecords: 6,
  };
}

export function fullDelivery(
  graph: LayoutGraph = summaryGraph(),
  revision = version,
  layout: LayoutOptions = {},
  labelFor?: PyramidOptions['labelFor'],
) {
  const parts: { ref: PyramidRef; bytes: number[] }[] = [];
  const locations: PyramidLocation[] = [];
  const root = buildLayoutPyramid(
    graph,
    {
      limits,
      version: revision,
      layout,
      ...(labelFor && { labelFor }),
      onLocation(id, terminal) {
        locations.push({ id, terminal, version: revision });
      },
    },
    (ref, buffer) => {
      parts.push({ ref, bytes: Array.from(new Uint8Array(buffer)) });
    },
  );
  const bytes = parts.find(({ ref }) => ref.partId === root.partId)!.bytes;
  const cache = descriptor(revision);
  const rootCache = {
    maxBytes: cache.maxBytes + root.byteLength,
    maxRecords: cache.maxRecords + root.recordCount,
  };
  for (const { ref } of parts) {
    cache.maxBytes += ref.byteLength;
    cache.maxRecords += ref.recordCount;
  }
  const terminals = new Map(locations.map(({ id, terminal }) => [id, terminal]));
  const edges = graph.edges.map(({ id, directed, source, target }) => ({
    id,
    directed,
    source: { ...source, terminal: terminals.get(source.entityId)! },
    target: { ...target, terminal: terminals.get(target.entityId)! },
  }));
  return { root, bytes, cache, rootCache, parts, locations, edges };
}

type Delivery = ReturnType<typeof fullDelivery>;

/** Isolate opening by constraining the cache, even when every part is available. */
export function delivery(...args: Parameters<typeof fullDelivery>): Delivery {
  const data = fullDelivery(...args);
  return { ...data, cache: data.rootCache };
}

interface PyramidLab {
  readonly scene: PyramidScene;
  readonly calls: { ref: PyramidRef; signal: AbortSignal; presented: boolean }[];
  readonly edgeReads: { query: PyramidEdgeQuery; signal: AbortSignal }[];
  readonly locates: { id: string; signal: AbortSignal }[];
  readonly selections: SelectionChangeEvent[];
  readonly focus: FocusChangeEvent[];
  readonly states: PyramidState['state'][];
  prepare(this: void, payload: Delivery, cache?: PyramidLimits): PyramidScene;
  release(this: void, partId: number): void;
  onEdges?: (reply: PyramidEdgeReply, signal: AbortSignal) => Promise<PyramidEdgeReply>;
  onFrame?: () => void;
  onFailure?: () => void;
  onState?: (state: PyramidState['state']) => void;
  onDescribe?: () => void;
}

declare global {
  interface Window {
    pyramidLab: PyramidLab;
  }
}

interface Settings {
  accent?: boolean;
  labelsVisible?: boolean;
  motion?: boolean;
  controlled?: boolean;
  maxInstances?: number;
  initial?: Delivery;
  cache?: PyramidLimits;
  hold?: readonly number[];
  mode?: ViewMode;
}

export async function pyramidPage(page: Page, options: Settings = {}) {
  await runtimePage(page, { manual: true });
  await page.evaluate(
    ({
      mode = 'plan',
      maxInstances = 32_000,
      labelsVisible = true,
      accent,
      motion,
      controlled,
      initial,
      limits,
      cache,
      hold,
    }) => {
      const calls: PyramidLab['calls'] = [];
      const edgeReads: PyramidLab['edgeReads'] = [];
      const locates: PyramidLab['locates'] = [];
      const selections: SelectionChangeEvent[] = [];
      const focus: FocusChangeEvent[] = [];
      const states: PyramidLab['states'] = [];
      const held = new Map(hold?.map((id) => [id, new Set<() => void>()] as const));
      function release(partId: number) {
        const waiting = held.get(partId);
        held.delete(partId);
        waiting?.forEach((resume) => resume());
      }
      function prepare(payload: Delivery, cache = payload.cache): PyramidScene {
        const { root } = payload;
        const locations = new Map(
          payload.locations.map((location) => [location.id, location] as const),
        );
        const parts = new Map(payload.parts.map(({ ref, bytes }) => [ref.partId, bytes] as const));
        parts.set(root.partId, payload.bytes);
        return {
          limits,
          cache,
          source: {
            root,
            loadEntityEdges(query, signal) {
              edgeReads.push({ query, signal });
              if (!payload.edges.length) {
                return Promise.reject(new Error('Unexpected edge request'));
              }
              const version = root.version;
              let reply: PyramidEdgeReply;
              if (query.kind === 'edge') {
                const { kind, edgeId } = query;
                const edge = payload.edges.find((e) => e.id === edgeId);
                reply = edge
                  ? { kind, edgeId, version, status: 'found', edge }
                  : { kind, edgeId, version, status: 'missing' };
              } else {
                const { kind, entityId, cursor } = query;
                const rows = payload.edges.filter(
                  (e) => e.source.entityId === entityId || e.target.entityId === entityId,
                );
                const start = Number(cursor);
                const edges = rows.slice(start, start + 1);
                const header = { kind, entityId, cursor, version, status: 'page', edges } as const;
                reply =
                  start + 1 < rows.length
                    ? { ...header, complete: false, nextCursor: String(start + 1) }
                    : { ...header, complete: true, nextCursor: null };
              }
              return window.pyramidLab.onEdges?.(reply, signal) ?? Promise.resolve(reply);
            },
            locate(id, signal) {
              locates.push({ id, signal });
              signal.throwIfAborted();
              return Promise.resolve(locations.get(id) ?? null);
            },
            loadPart(ref, signal) {
              calls.push({ ref, signal, presented: !!window.runtimeLab.engine?.pyramid });
              const bytes = parts.get(ref.partId);
              if (!(signal instanceof AbortSignal) || signal.aborted || !bytes) {
                throw new Error('Invalid read');
              }
              const waiting = held.get(ref.partId);
              if (!waiting) {
                return Promise.resolve(Uint8Array.from(bytes).buffer);
              }
              return new Promise<ArrayBuffer>((resolve, reject) => {
                const abort = () => {
                  waiting.delete(resume);
                  reject(new DOMException('Read cancelled', 'AbortError'));
                };
                const resume = () => {
                  signal.removeEventListener('abort', abort);
                  resolve(Uint8Array.from(bytes).buffer);
                };
                waiting.add(resume);
                signal.addEventListener('abort', abort, { once: true });
              });
            },
          },
        };
      }
      const scene = prepare(initial, cache);
      window.pyramidLab = {
        scene,
        calls,
        edgeReads,
        locates,
        selections,
        focus,
        states,
        prepare,
        release,
      };
      const base = window.runtimeLab.api.Prisms;
      window.runtimeLab.mount({
        ...(accent && {
          worldPack: {
            ...base,
            palettes: {
              ...base.palettes,
              dark: { ...base.palettes.dark, accent: [1, 0, 1, 1] as const },
            },
            field: { ...base.field, hairline: { ...base.field.hairline, modes: [] } },
          },
        }),
        scene,
        viewMode: mode,
        labelsVisible,
        reducedMotion: !motion,
        lod: { maxInstances },
        onStateChange(state) {
          if (state === 'failed') {
            window.pyramidLab.onFailure?.();
          }
        },
        onPyramidStateChange(status) {
          states.push(status.state);
          window.pyramidLab.onState?.(status.state);
        },
        onFrame() {
          window.pyramidLab.onFrame?.();
        },
        interaction: {
          ...(controlled && { selection: [], hover: null }),
          onFocusChange(event) {
            focus.push(event);
          },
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
