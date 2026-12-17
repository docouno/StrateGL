import { setImmediate as settle } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import {
  buildLayoutPyramid,
  openPyramidPart,
  type LayoutGraph,
  type PyramidLimits,
  type PyramidLocation,
  type PyramidPart,
  type PyramidRef,
  type PyramidSource,
} from '../src/layout.js';
import { encodePyramidPart } from '../src/layout/pyramid-codec.js';
import { decodePyramidPart } from '../src/layout/pyramid-read.js';
import type { LodHistory } from '../src/runtime/lod-pages.js';
import { createPyramidCache } from '../src/runtime/pyramid-cache.js';
import { PyramidResidency } from '../src/runtime/pyramid-residency.js';
import { captureSource } from '../src/runtime/pyramid-source.js';
import { preparePyramidScene } from '../src/runtime/scene.js';
import type { ProbeConditions } from '../src/runtime/selector.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { drawPrepared } from './lod-draws.js';
import { summaryGraph } from './summary-fixture.js';

const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const version = { source: 's', view: 'v', data: '1', layout: 'l', access: 'a' };

function cut(
  demandKey: number,
  demand: readonly number[] = [],
  used: readonly number[] = [],
  probes: Partial<ProbeConditions> = {},
) {
  return {
    demandKey,
    demand,
    used,
    coverage: { missed: [], waiting: [], deferred: [], sole: null, cheaper: false, ...probes },
  };
}

function leaves(counts = [2, 2, 2, 2, 2]): LayoutGraph {
  const branches = counts.map((_, i) => String.fromCodePoint(65 + i));
  return {
    containers: [{ id: 'R', parentId: null }, ...branches.map((id) => ({ id, parentId: 'R' }))],
    nodes: branches.flatMap((id, i) =>
      Array.from({ length: counts[i]! }, (_, j) => ({
        id: id + j,
        containerId: id,
        heightEnvelope: j === 0 ? 3 : 1,
      })),
    ),
    landmarks: [],
    edges: [],
  };
}

function opening(ref: PyramidRef) {
  return {
    maxBytes: ref.byteLength + 32 + 2 * Object.values(ref.version).join('').length,
    maxRecords: ref.recordCount + 6,
  };
}

function capacity(root: PyramidRef, refs: readonly PyramidRef[], count: number) {
  const budget = opening(root);
  return {
    maxBytes: budget.maxBytes + count * Math.max(...refs.map((ref) => ref.byteLength)),
    maxRecords: budget.maxRecords + count * Math.max(...refs.map((ref) => ref.recordCount)),
  };
}

interface Read {
  id: number;
  signal: AbortSignal;
  succeed(buffer?: ArrayBuffer): ArrayBuffer;
  fail(error?: Error): void;
}

function prepare(
  graph = leaves(),
  budget: number | ((root: PyramidRef, children: PyramidRef[]) => PyramidLimits) = 8,
  overrides: Partial<PyramidSource> = {},
  packetLimits: (root: PyramidRef) => PyramidLimits = () => limits,
) {
  const packets = new Map<number, ArrayBuffer>();
  const locations = new Map<string, PyramidLocation>();
  const root = buildLayoutPyramid(
    graph,
    {
      version,
      limits,
      onLocation(id, terminal) {
        locations.set(id, { id, version, terminal });
      },
    },
    ({ partId }, buffer) => packets.set(partId, buffer),
  );
  const opened = openPyramidPart(packets.get(0)!.slice(0), { kind: 'root', ref: root }, limits);
  const children = opened.children.map(({ ref }) => ref);
  const cache =
    typeof budget === 'number' ? capacity(root, children, budget) : budget(root, children);
  return openCache(opened, packets, cache, locations, overrides, packetLimits(root));
}

function openCache(
  opened: PyramidPart,
  packets: Map<number, ArrayBuffer>,
  cache: PyramidLimits,
  locations = new Map<string, PyramidLocation>(),
  overrides: Partial<PyramidSource> = {},
  packetLimits: PyramidLimits = limits,
) {
  const root = opened.ref;
  const children = opened.children.map(({ ref }) => ref);
  const reads: Read[] = [];
  const locate = vi.fn((id: string) => Promise.resolve(locations.get(id) ?? null));
  const source: PyramidSource = {
    root,
    loadEntityEdges: vi.fn(),
    locate,
    loadPart({ partId: id }, signal) {
      return new Promise<ArrayBuffer>((resolve, reject) => {
        reads.push({
          id,
          signal,
          succeed(buffer = packets.get(id)!.slice(0)) {
            resolve(buffer);
            return buffer;
          },
          fail: (error = new Error('Part failed')) => reject(error),
        });
      });
    },
    ...overrides,
  };
  const hooks = { changed: vi.fn(), error: vi.fn(), evict: vi.fn() };
  const runtime = createPyramidCache(
    captureSource({ source, limits: packetLimits, cache }),
    opened,
    hooks,
  );
  const ids = children.map(({ partId }) => partId);
  const reveal = (id: string, location = locations.get(id)) => {
    const control = new AbortController();
    const result = runtime.resolve(id, location, control.signal);
    return { result, cancel: () => control.abort() };
  };
  return {
    runtime,
    packets,
    reads,
    locate,
    reveal,
    hooks,
    children,
    opened,
    locations,
    ids,
    cache,
    root,
  };
}

it.each(['maxBytes', 'maxRecords'] as const)(
  'reserves and releases exactly up to %s',
  async (axis) => {
    function exact(root: PyramidRef, children: PyramidRef[]) {
      return capacity(root, [children[0]!], 1);
    }
    const { runtime, cache, reads, children, root } = prepare(leaves(), exact);
    const { partId, byteLength, recordCount } = children[0]!;
    runtime.commit(cut(1, [partId]));
    expect(runtime.detail()).toMatchObject({
      residentBytes: opening(root).maxBytes,
      residentRecords: opening(root).maxRecords,
      reservedBytes: byteLength,
      reservedRecords: recordCount,
      pending: 1,
    });
    reads[0]!.succeed();
    await settle();
    expect(runtime.detail()).toMatchObject({
      residentBytes: cache.maxBytes,
      residentRecords: cache.maxRecords,
      reservedBytes: 0,
      reservedRecords: 0,
      pending: 0,
    });

    const tight = prepare(leaves(), (root, children) => {
      const budget = exact(root, children);
      budget[axis]--;
      return budget;
    });
    tight.runtime.commit(cut(1, [partId]));
    expect(tight.runtime.detail()).toMatchObject({ budgetBlocked: 1, pending: 0, failed: 0 });
    expect(await tight.reveal('A1').result).toBe('budget');
    expect(tight.reads).toHaveLength(0);
  },
);

it('deduplicates path and visible reads until their last consumer goes away', async () => {
  const { runtime, reads, ids, reveal } = prepare();
  runtime.commit(cut(1, [ids[0]!]));
  const one = reveal('A1');
  expect(reads).toHaveLength(1);
  one.cancel();
  expect(await one.result).toBe('cancelled');
  expect(reads[0]!.signal.aborted).toBe(false);
  const two = reveal('A1');
  runtime.commit(cut(2));
  expect(reads[0]!.signal.aborted).toBe(false);
  reads[0]!.succeed();
  expect(await two.result).toMatchObject({ object: { id: 'A1' } });
  expect(reads).toHaveLength(1);
  two.cancel();

  const three = reveal('B1');
  runtime.commit(cut(3, [ids[1]!]));
  runtime.commit(cut(4));
  expect(reads).toHaveLength(2);
  expect(reads[1]!.signal.aborted).toBe(false);
  three.cancel();
  expect(reads[1]!.signal.aborted).toBe(true);
  expect(runtime.detail()).toMatchObject({ reservedBytes: 0, reservedRecords: 0, pending: 0 });
  expect(await three.result).toBe('cancelled');
});

it('reserves a fourth slot for navigation, including a target absent from visible demand', async () => {
  const { runtime, reads, ids, reveal } = prepare();
  runtime.commit(cut(1, ids.slice(0, 4)));
  expect(reads.map(({ id }) => id)).toEqual(ids.slice(0, 3));
  const target = reveal('E1');
  expect(reads.map(({ id }) => id)).toEqual([...ids.slice(0, 3), ids[4]]);
  expect(runtime.detail().pending).toBe(4);
  reads[3]!.succeed();
  expect(await target.result).toMatchObject({ object: { id: 'E1' } });
  expect(runtime.detail().pending).toBe(3);
  expect(reads.some(({ signal }) => signal.aborted)).toBe(false);
  target.cancel();
});

it('preempts the lowest visibility reservation once, then resumes after route release', async () => {
  const { runtime, reads, ids, reveal } = prepare(leaves(), 3);
  runtime.commit(cut(1, ids.slice(0, 3)));
  const target = reveal('D1');
  expect(reads.map(({ signal }) => signal.aborted)).toEqual([false, false, true, false]);
  for (let i = 0; i < 10; i++) {
    runtime.commit(cut(1, ids.slice(0, 3)));
  }
  expect(reads).toHaveLength(4);
  reads[3]!.succeed();
  expect(await target.result).toMatchObject({ object: { id: 'D1' } });
  runtime.commit(cut(1, ids.slice(0, 3)));
  expect(runtime.detail().budgetBlocked).toBe(1);
  target.cancel();
  runtime.commit(cut(1, ids.slice(0, 3)));
  expect(reads).toHaveLength(5);
  expect(reads[4]!.id).toBe(ids[2]);
});

it.each(['reply', 'failure'] as const)(
  'ignores a late %s after newer success at the same address',
  async (outcome) => {
    const { runtime, reads, ids, hooks } = prepare();
    const id = ids[0]!;
    runtime.commit(cut(1, [id]));
    runtime.commit(cut(2));
    expect(reads[0]!.signal.aborted).toBe(true);
    runtime.commit(cut(3, [id]));
    reads[1]!.succeed();
    await settle();
    const accepted = runtime.parts.get(id);
    expect(accepted).toBeDefined();
    const before = runtime.detail();
    hooks.changed.mockClear();
    if (outcome === 'reply') {
      const late = reads[0]!.succeed();
      await settle();
      expect(late.byteLength).toBeGreaterThan(0);
    } else {
      reads[0]!.fail();
      await settle();
    }
    expect(runtime.parts.get(id)).toBe(accepted);
    expect(runtime.detail()).toEqual(before);
    expect(hooks.changed).not.toHaveBeenCalled();
    expect(hooks.error).not.toHaveBeenCalled();
  },
);

it('keeps a failed child closed, permits explicit retry and drops failures on exit', async () => {
  const { runtime, reads, ids, hooks } = prepare();
  const [a, b] = ids;
  runtime.commit(cut(1, [a!, b!]));
  reads[0]!.fail();
  reads[1]!.succeed(new ArrayBuffer(16));
  await settle();
  expect(runtime.detail()).toMatchObject({
    failed: 2,
    reservedBytes: 0,
    pending: 0,
    lastError: { operation: 'part', partId: b! },
  });
  expect(runtime.parts.size).toBe(1);
  for (let i = 0; i < 10; i++) {
    runtime.commit(cut(1, [a!, b!]));
  }
  expect(hooks.error).toHaveBeenCalledTimes(2);
  expect(reads).toHaveLength(2);
  runtime.commit(cut(2, [b!]));
  expect(runtime.detail().failed).toBe(1);
  runtime.retry();
  expect(hooks.error).toHaveBeenCalledTimes(4);
  expect(runtime.detail()).toMatchObject({ failed: 0, pending: 1, lastError: null });
  expect(reads.map(({ id }) => id)).toEqual([a, b, b]);
  reads[2]!.succeed();
  await settle();
  runtime.commit(cut(3, [a!], [b!]));
  expect(reads).toHaveLength(4);
  reads[3]!.fail();
  await settle();
  runtime.commit(cut(4, [], [b!]));
  expect(runtime.detail()).toMatchObject({ failed: 0, lastError: null });
  expect(runtime.parts.has(b!)).toBe(true);
});

it('starts a new route read on explicit reveal without retrying other visible failures', async () => {
  const { runtime, reads, reveal, ids } = prepare();
  runtime.commit(cut(1, ids.slice(0, 2)));
  const target = reveal('B1');
  reads[0]!.fail();
  reads[1]!.fail();
  expect(await target.result).toBe('error');
  expect(runtime.detail().failed).toBe(2);
  const retry = reveal('B1');
  expect(reads).toHaveLength(3);
  expect(runtime.detail().failed).toBe(1);
  reads[2]!.succeed();
  expect(await retry.result).toMatchObject({ object: { id: 'B1' } });
  retry.cancel();
});

it('detaches all attempts, the route and the index before notifying the first abort listener', async () => {
  const { runtime, reads, ids, reveal, hooks } = prepare();
  runtime.commit(cut(1, ids.slice(0, 3)));
  const target = reveal('E1');
  const observations: unknown[] = [];
  for (const { signal } of reads) {
    signal.addEventListener('abort', () => {
      observations.push([runtime.parts.size, runtime.detail()]);
      runtime.retry();
      runtime.commit(cut(2, ids));
    });
  }
  runtime.dispose();
  expect(observations).toHaveLength(4);
  for (const row of observations) {
    expect(row).toMatchObject([0, { pending: 0, residentBytes: 0, reservedBytes: 0, failed: 0 }]);
  }
  expect(await target.result).toBe('cancelled');
  expect(await reveal('A1').result).toBe('cancelled');
  const late = reads.map((read) => read.succeed());
  await settle();
  expect(late.every((buffer) => buffer.byteLength)).toBe(true);
  expect(reads).toHaveLength(4);
  expect(hooks.changed).not.toHaveBeenCalled();
});

it('uses committed access order instead of arrival order and releases old branches', async () => {
  const { runtime, ids, reads, hooks, cache } = prepare(leaves(), 2);
  const a = ids[0]!;
  const b = ids[1]!;
  const c = ids[2]!;
  runtime.commit(cut(1, [a]));
  reads[0]!.succeed();
  await settle();
  runtime.commit(cut(2, [b], [a]));
  reads[1]!.succeed();
  await settle();
  runtime.commit(cut(3, [], [b]));
  runtime.commit(cut(4, [], [a]));
  runtime.commit(cut(5));
  runtime.commit(cut(6, [c]));
  expect(hooks.evict).toHaveBeenCalledExactlyOnceWith([b]);
  expect(runtime.parts.has(a)).toBe(true);
  expect(runtime.parts.has(b)).toBe(false);
  reads[2]!.succeed();
  await settle();
  runtime.commit(cut(7, [], [c]));
  for (let turn = 0; turn < 30; turn++) {
    const next = [b, a, c][turn % 3]!;
    runtime.commit(cut(turn + 8, [next]));
    expect(reads).toHaveLength(turn + 4);
    expect(reads.at(-1)!.id).toBe(next);
    const { residentBytes, reservedBytes, residentRecords, reservedRecords } = runtime.detail();
    expect(residentBytes + reservedBytes).toBeLessThanOrEqual(cache.maxBytes);
    expect(residentRecords + reservedRecords).toBeLessThanOrEqual(cache.maxRecords);
    reads.at(-1)!.succeed();
    await settle();
    runtime.commit(cut(turn + 8, [], [next]));
    expect(runtime.parts.size).toBe(3);
  }
  expect(runtime.detail().evictions).toBe(31);
});

it.each([
  { reason: 'cache capacity', capacity: 1, pending: 0, budgetBlocked: 4 },
  { reason: 'read slots', capacity: 5, pending: 3, budgetBlocked: 0 },
])(
  'reuses selection costs across frames waiting for $reason',
  async ({ capacity, pending, budgetBlocked }) => {
    const { runtime, ids, reads } = prepare(leaves(), capacity);
    const [a, ...others] = ids;
    runtime.commit(cut(0, [a!]));
    reads[0]!.succeed();
    await settle();
    const selected = new Set(['A0', 'A1']);
    const scans = vi.spyOn(selected, Symbol.iterator);
    runtime.select(selected);
    runtime.commit(cut(1, others));
    scans.mockClear();
    for (let turn = 2; turn < 6; turn++) {
      runtime.commit(cut(turn, others));
      expect(runtime.detail()).toMatchObject({ pending, budgetBlocked, evictions: 0 });
    }
    expect(reads).toHaveLength(pending + 1);
    expect(scans).not.toHaveBeenCalled();
    runtime.dispose();
  },
);

it('keeps a promoted peak pinned while its neighbors replace one another', async () => {
  const { runtime, ids, reads } = prepare(leaves(), 2);
  const a = ids[0]!;
  const b = ids[1]!;
  const c = ids[2]!;
  const selected = new Set(['A0']);
  const scans = vi.spyOn(selected, Symbol.iterator);
  runtime.select(selected);
  runtime.commit(cut(0, [a, b, c]));
  expect(reads.map((read) => read.id)).toEqual([a, b]);
  scans.mockClear();
  for (const read of reads) {
    read.succeed();
  }
  await settle();
  for (const next of [c, b, c]) {
    runtime.commit(cut(reads.length, [next]));
    expect(reads.at(-1)!.id).toBe(next);
    reads.at(-1)!.succeed();
    await settle();
    expect(runtime.parts.has(a)).toBe(true);
  }
  expect(runtime.detail().evictions).toBe(3);
  expect(scans).not.toHaveBeenCalled();
  // A toggle can publish the same set after removing the peak.
  selected.clear();
  selected.add('C0');
  runtime.select(selected);
  runtime.commit(cut(5, [b]));
  expect(runtime.parts.has(a)).toBe(false);
  expect(runtime.parts.has(c)).toBe(true);
  runtime.dispose();
});

it.each(['A1', 'A0'])(
  'pins %s to its deepest available carrier, but never pins a primary’s children',
  async (selected) => {
    const { runtime, ids, reads, hooks, reveal } = prepare(leaves(), 1);
    const a = ids[0]!;
    const b = ids[1]!;
    if (selected === 'A0') {
      runtime.select(new Set([selected]));
    }
    runtime.commit(cut(1, [a]));
    reads[0]!.succeed();
    await settle();
    runtime.select(new Set([selected]));
    runtime.commit(cut(2, [b]));
    expect(reads).toHaveLength(1);
    expect(runtime.detail().budgetBlocked).toBe(1);
    expect(await reveal('B1').result).toBe('budget');
    runtime.select(new Set(['A']));
    const target = reveal('B1');
    expect(hooks.evict).toHaveBeenCalledExactlyOnceWith([a]);
    reads[1]!.succeed();
    expect(await target.result).toMatchObject({ object: { id: 'B1' } });
    target.cancel();
  },
);

it('bounds rejected probes by a stable frontier, yet allows another region to refine', async () => {
  const { runtime, ids, reads } = prepare(leaves(), 1);
  const a = ids[0]!;
  const b = ids[1]!;
  runtime.commit(cut(1, [a, b]));
  expect(reads.map(({ id }) => id)).toEqual([a]);
  reads[0]!.succeed();
  await settle();
  runtime.commit(cut(1, [b], [], { missed: [a] }));
  expect(reads.map(({ id }) => id)).toEqual([a, b]);
  reads[1]!.succeed();
  await settle();
  for (let turn = 0; turn < 10; turn++) {
    runtime.commit(cut(1, [a]));
    expect(runtime.detail().pending).toBe(0);
  }
  expect(reads).toHaveLength(2);
  runtime.commit(cut(2, [a], [b]));
  expect(runtime.detail().budgetBlocked).toBe(1);
  runtime.commit(cut(2, [a]));
  expect(reads.map(({ id }) => id)).toEqual([a, b, a]);
});

it('keeps an arriving probe until its first frame despite a visibility retry', async () => {
  const { runtime, ids, reads } = prepare(leaves(), 1);
  const a = ids[0]!;
  const b = ids[1]!;
  runtime.commit(cut(1, [a, b]));
  reads[0]!.fail();
  await settle();
  runtime.commit(cut(1, [a, b]));
  reads[1]!.succeed();
  await settle();
  runtime.retry();
  expect(reads.map(({ id }) => id)).toEqual([a, b]);
  expect(runtime.parts.has(b)).toBe(true);
  expect(runtime.detail()).toMatchObject({ failed: 0, budgetBlocked: 1 });
  runtime.commit(cut(1, [a], [], { missed: [b] }));
  expect(reads.map(({ id }) => id)).toEqual([a, b, a]);
});

it('walks only the missing half-open intervals, including a peak whose terminal is cold', async () => {
  const { runtime, reads, locate, reveal, opened } = prepare(summaryGraph());
  const a = opened.children.find(({ summary }) => summary.id === 'A')!;
  expect(a.summary.peak?.id).toBe('n0');
  const target = reveal('n0');
  expect(reads.map(({ id }) => id)).toEqual([a.ref.partId]);
  reads[0]!.succeed();
  await settle();
  const a1 = runtime.parts.get(a.ref.partId)!.children.find(({ summary }) => summary.id === 'A1')!;
  expect(reads.map(({ id }) => id)).toEqual([a.ref.partId, a1.ref.partId]);
  reads[1]!.succeed();
  expect(await target.result).toMatchObject({ object: { id: 'n0' } });
  target.cancel();

  const control = new AbortController();
  expect(await runtime.resolve('n1', undefined, control.signal)).toMatchObject({
    object: { id: 'n1' },
  });
  control.abort();
  const sibling = reveal('A2');
  expect(await sibling.result).toMatchObject({ entry: { summary: { id: 'A2' } } });
  sibling.cancel();
  expect(locate).not.toHaveBeenCalled();
  expect(reads).toHaveLength(2);
});

it('remembers a missing port even when its packet is evicted before the next frame', async () => {
  const { runtime, reads, reveal, opened, locations } = prepare(leaves([2, 2, 2]), 1);
  const { trace } = runtime;
  const row = {
    id: 'edge',
    directed: true,
    source: { entityId: 'A1', terminal: locations.get('A1')!.terminal },
    target: { entityId: 'B1', terminal: locations.get('B1')!.terminal, portId: 'absent' },
  };
  const camera = createViewportCamera({ mode: 'plan', widthCss: 640, heightCss: 420 });
  camera.fitBounds(opened.summary.bounds, { durationMs: 0 });
  const world = compileWorldPack(Prisms);
  function frame() {
    const scene = preparePyramidScene(opened, world, 'test', { maxInstances: 32_000 });
    const binding = scene.stage(runtime.parts);
    const { view } = drawPrepared(binding).replay(camera, 1)();
    return trace.resolve(binding.snapshot, view, camera);
  }
  trace.select(row);
  expect(frame()).toBe('portal');
  for (const id of ['B1', 'C1']) {
    const target = reveal(id);
    reads.at(-1)!.succeed();
    expect(await target.result).toMatchObject({ object: { id } });
    target.cancel();
  }
  expect(runtime.detail().evictions).toBe(1);
  expect(runtime.parts.has(reads[0]!.id)).toBe(false);
  trace.select({ ...row });
  expect(frame()).toBe('portal');
  trace.select(row);
  expect(frame()).toBe('blocked');
});

it('discards a foreign hint and asks for a current location exactly once', async () => {
  const { ids, locate, reads, reveal } = prepare();
  const target = reveal('B1', { id: 'B1', terminal: 0, version: { ...version, layout: 'old' } });
  await settle();
  expect(locate).toHaveBeenCalledTimes(1);
  expect(reads.map(({ id }) => id)).toEqual([ids[1]]);
  reads[0]!.succeed();
  expect(await target.result).toMatchObject({ object: { id: 'B1' } });
  target.cancel();
});

it('does not follow a mismatched location or search adjacent branches for an absent ID', async () => {
  const { runtime, reads, opened, reveal, locate } = prepare();
  for (const terminal of [-1, 0.5, opened.endTerminal, 2 ** 32]) {
    expect(await reveal('A1', { id: 'A1', version, terminal }).result).toBe('error');
  }
  expect(await reveal('A1', { id: 'B1', version, terminal: 1 }).result).toBe('error');
  expect(reads).toHaveLength(0);
  expect(locate).not.toHaveBeenCalled();
  const target = reveal('A1', { id: 'A1', version, terminal: 1 });
  reads[0]!.succeed();
  expect(await target.result).toBe('error');
  expect(runtime.detail().lastError).toMatchObject({ operation: 'locate', partId: null });
  expect(reads).toHaveLength(1);
  expect(await reveal('missing').result).toBe('missing');
  expect(runtime.detail().lastError).toBeNull();
  expect(locate).toHaveBeenCalledTimes(1);
});

it.each([0, 1])(
  'rules out other IDs in empty and singleton terminals before admission (capacity %i)',
  async (budget) => {
    const { runtime, reads, locations, locate } = prepare(leaves([2, 1, 0]), budget);
    for (const branch of ['B', 'C']) {
      const wrong = { ...locations.get(branch)!, id: 'A1' };
      locate.mockResolvedValueOnce(wrong);
      for (const hint of [wrong, undefined]) {
        const target = runtime.resolve('A1', hint, new AbortController().signal);
        await settle();
        expect(reads).toHaveLength(0);
        expect(await target).toBe('error');
        expect(runtime.detail().lastError?.operation).toBe('locate');
      }
    }
    expect(locate).toHaveBeenCalledTimes(2);
  },
);

it('restores a hidden peak owner’s interval after evicting its primary', async () => {
  const { runtime, opened, reads, reveal } = prepare(
    leaves(Array.from({ length: 12 }, () => 1)),
    1,
  );
  const group = opened.children[0]!;
  const sibling = opened.children[1]!;
  expect(group.summary.kind).toBe('group');
  const id = group.summary.peak!.containerId;
  const valid = reveal(id);
  reads[0]!.succeed();
  expect(await valid.result).toMatchObject({ entry: { summary: { id, kind: 'primary' } } });
  valid.cancel();

  runtime.commit(cut(1, [sibling.ref.partId]));
  expect(runtime.parts.has(group.ref.partId)).toBe(false);
  const wrong = reveal(id, { id, version, terminal: sibling.firstTerminal });
  expect(runtime.detail().lastError?.operation).toBe('locate');
  expect(await wrong.result).toBe('error');
  expect(reads[1]!.signal.aborted).toBe(false);
});

it('rejects a cold hint as soon as the parent reveals a different primary address', async () => {
  const { runtime, reads, locations, reveal } = prepare(summaryGraph());
  const target = reveal('A1', { ...locations.get('A2')!, id: 'A1' });
  reads[0]!.succeed();
  await settle();
  expect(reads).toHaveLength(1);
  expect(await target.result).toBe('error');
  expect(runtime.detail().lastError?.operation).toBe('locate');
});

it.each([true, false])(
  'rejects a location when a narrower peak interval excludes it (hint %s)',
  async (hint) => {
    const { runtime, reads, locations, locate, reveal } = prepare(summaryGraph());
    const wrong = { ...locations.get('A2')!, id: 'n0' };
    locate.mockResolvedValueOnce(wrong);
    const result = runtime.resolve('n0', hint ? wrong : undefined, new AbortController().signal);
    await settle();
    expect(locate).toHaveBeenCalledTimes(hint ? 0 : 1);
    reads[0]!.succeed();
    await settle();
    expect(reads).toHaveLength(1);
    expect(await result).toBe('error');
    expect(runtime.detail().lastError?.operation).toBe('locate');

    const valid = reveal('n0');
    reads[1]!.succeed();
    expect(await valid.result).toMatchObject({ object: { id: 'n0' } });
    valid.cancel();
  },
);

it.each(['n9', 'H'])(
  'checks a pending route to %s against a newly visible peak and owner',
  async (id) => {
    const graph = summaryGraph();
    const { runtime, reads, locations, opened, reveal } = prepare({
      ...graph,
      containers: [...graph.containers, { id: 'H', parentId: 'A2' }],
      nodes: graph.nodes.map((row) =>
        row.containerId === 'A2' ? { ...row, containerId: 'H' } : row,
      ),
    });
    const target = reveal(id, { ...locations.get('B')!, id });
    const a = opened.children.find(({ summary }) => summary.id === 'A')!;
    runtime.commit(cut(1, [a.ref.partId]));
    reads[1]!.succeed();
    await settle();
    expect(reads[0]!.signal.aborted).toBe(true);
    expect(await target.result).toBe('error');
    expect(runtime.detail().lastError?.operation).toBe('locate');
  },
);

it('checks a lookup against an exact row that arrived while it was pending', async () => {
  const { runtime, reads, ids, locations, locate } = prepare();
  let answer!: (location: PyramidLocation) => void;
  locate.mockReturnValueOnce(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  const target = runtime.resolve('A1', undefined, new AbortController().signal);
  runtime.commit(cut(1, [ids[0]!]));
  reads[0]!.succeed();
  await settle();
  answer({ ...locations.get('B1')!, id: 'A1' });
  await settle();
  expect(reads).toHaveLength(1);
  expect(await target).toBe('error');
  expect(runtime.detail().lastError?.operation).toBe('locate');
});

it.each([true, false])(
  'ends a conflicting route while its packet is pending (shared %s)',
  async (shared) => {
    const { runtime, reads, ids, locations, reveal } = prepare();
    const target = reveal('A1', { ...locations.get('B1')!, id: 'A1' });
    runtime.commit(cut(1, ids.slice(0, shared ? 2 : 1)));
    reads[1]!.succeed();
    await settle();
    expect(runtime.detail().lastError?.operation).toBe('locate');
    expect(await target.result).toBe('error');
    expect(reads[0]!.signal.aborted).toBe(!shared);
    reads[0]!.succeed();
    await settle();
    expect(runtime.parts.has(ids[1]!)).toBe(shared);
    expect(runtime.detail().pending).toBe(0);
  },
);

it('limits the lookup request before sending, then bounds and validates its response separately', async () => {
  const locate = vi.fn((id: string) => Promise.resolve({ id, terminal: 0, version }));
  const { runtime, reads } = prepare(leaves(), 8, { locate });
  const control = new AbortController();
  const id = 'x'.repeat((limits.maxBytes - 4) / 2);
  expect(await runtime.resolve(id + 'z', undefined, control.signal)).toBe('budget');
  expect(locate).not.toHaveBeenCalled();
  expect(await runtime.resolve(id, undefined, control.signal)).toBe('error');
  expect(locate).toHaveBeenCalledTimes(1);
  locate.mockResolvedValueOnce({ id: 'A1', version: { ...version, data: 'old' }, terminal: 0 });
  expect(await runtime.resolve('A1', undefined, control.signal)).toBe('error');
  expect(runtime.detail().lastError?.operation).toBe('locate');
  expect(reads).toHaveLength(0);
});

it('prevents a fourth visible operation from crowding out the next command', async () => {
  const { runtime, reads, ids, reveal } = prepare();
  runtime.commit(cut(1, ids.slice(0, 4)));
  const old = reveal('D1');
  expect(runtime.detail().pending).toBe(4);
  old.cancel();
  expect(await old.result).toBe('cancelled');
  expect(runtime.detail().pending).toBe(3);
  const next = reveal('E1');
  expect(runtime.detail().pending).toBe(4);
  expect(reads.filter(({ signal }) => !signal.aborted)).toHaveLength(4);
  reads.at(-1)!.succeed();
  expect(await next.result).toMatchObject({ object: { id: 'E1' } });
  next.cancel();
});

it('accepts a version with inherited properties from the address provider', async () => {
  const { runtime, reads, locations, locate } = prepare();
  const location = locations.get('B1')!;
  locate.mockResolvedValueOnce({ ...location, version: Object.create(version) as typeof version });
  const control = new AbortController();
  const target = runtime.resolve('B1', undefined, control.signal);
  await settle();
  reads[0]!.succeed();
  expect(await target).toMatchObject({ object: { id: 'B1' } });
  control.abort();
});

it.each([true, false])('keeps observer errors outside a retry (hint %s)', async (hint) => {
  const { runtime, reads, hooks, locations, ids } = prepare();
  runtime.commit(cut(1, [ids[0]!]));
  reads[0]!.fail();
  await settle();
  expect(runtime.detail().failed).toBe(1);

  const error = new Error('Observer failed');
  hooks.error.mockImplementation(() => {
    throw error;
  });
  const report = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation(() => {});
  const control = new AbortController();
  try {
    const target = runtime.resolve('A1', hint ? locations.get('A1') : undefined, control.signal);
    await settle();
    expect(reads[1]!.signal.aborted).toBe(false);
    reads[1]!.succeed();
    expect(await target).toMatchObject({ object: { id: 'A1' } });
    expect(runtime.detail()).toMatchObject({ failed: 0, lastError: null });
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]![0]).toThrow(error);
  } finally {
    report.mockRestore();
    control.abort();
  }
});

it.each(['then', 'constructor'])(
  'releases a reservation when reading a supplier promise %s throws',
  async (key) => {
    const { runtime, ids, packets, reveal } = prepare(leaves(), 8, {
      loadPart({ partId }) {
        return Object.defineProperty(Promise.resolve(packets.get(partId)!.slice(0)), key, {
          get() {
            throw new Error('Cannot adopt the reply');
          },
        });
      },
    });
    runtime.commit(cut(1, [ids[0]!]));
    expect(await reveal('A1').result).toBe('error');
    expect(runtime.detail()).toMatchObject({
      failed: 1,
      pending: 0,
      reservedBytes: 0,
      reservedRecords: 0,
      lastError: {
        operation: 'part',
        partId: ids[0],
        error: { message: 'Cannot adopt the reply' },
      },
    });
  },
);

it('treats a synchronous supplier throw as a failed operation without stranding a route', async () => {
  const { runtime, ids, reveal } = prepare(leaves(), 8, {
    loadPart() {
      throw new Error('Part unavailable');
    },
    locate() {
      throw new Error('Address unavailable');
    },
  });
  runtime.commit(cut(1, [ids[0]!]));
  expect(await reveal('A1').result).toBe('error');
  expect(runtime.detail()).toMatchObject({
    failed: 1,
    pending: 0,
    lastError: { operation: 'part' },
  });
  const control = new AbortController();
  expect(await runtime.resolve('C1', undefined, control.signal)).toBe('error');
  expect(runtime.detail().lastError).toMatchObject({ operation: 'locate', partId: null });
});

it('detaches an ignored locate when the next command starts and rejects the late result', async () => {
  let signal!: AbortSignal;
  let answer!: (location: PyramidLocation) => void;
  const { runtime, reveal, reads, locations } = prepare(leaves(), 8, {
    locate(_, owned) {
      signal = owned;
      return new Promise((resolve) => {
        answer = resolve;
      });
    },
  });
  const first = runtime.resolve('A1', undefined, new AbortController().signal);
  const second = reveal('B1');
  expect(await first).toBe('cancelled');
  expect(signal.aborted).toBe(true);
  answer(locations.get('A1')!);
  await settle();
  expect(reads).toHaveLength(1);
  reads[0]!.succeed();
  expect(await second.result).toMatchObject({ object: { id: 'B1' } });
  second.cancel();
});

it.each(['maxBytes', 'maxRecords'] as const)(
  'checks a child against limits.%s even with enough cache',
  async (axis) => {
    const graph = leaves([80, 2, 2, 2]);
    const { runtime, reads, children, ids, root, reveal } = prepare(graph, 4, {}, (ref) => ({
      ...limits,
      [axis]: opening(ref)[axis],
    }));
    const child = children[0]!;
    expect(axis === 'maxBytes' ? child.byteLength : child.recordCount).toBeGreaterThan(
      opening(root)[axis],
    );
    runtime.commit(cut(1, [child.partId]));
    expect(runtime.detail().budgetBlocked).toBe(1);
    expect(await reveal('A7').result).toBe('budget');
    expect(reads).toHaveLength(0);

    // The packet refusal still counts when all visibility slots are busy.
    for (let turn = 0; turn < 3; turn++) {
      runtime.commit(cut(2, ids));
      expect(runtime.detail()).toMatchObject({ pending: 3, budgetBlocked: 1 });
    }
    expect(reads.map((read) => read.id)).not.toContain(child.partId);
    runtime.commit(cut(3, ids.slice(1)));
    expect(runtime.detail().budgetBlocked).toBe(0);
  },
);

it.each(['maxBytes', 'maxRecords'] as const)(
  'keeps a path over cache.%s blocked while visibility slots are full',
  (axis) => {
    const { runtime, reads, ids } = prepare(leaves([80, 2, 2, 2, 2]), (root, children) => ({
      ...limits,
      [axis]: capacity(root, [children[0]!], 1)[axis] - 1,
    }));
    // A misses by one even without reservations. E only needs a free slot.
    for (let turn = 0; turn < 3; turn++) {
      runtime.commit(cut(1, ids));
      expect(runtime.detail()).toMatchObject({ pending: 3, budgetBlocked: 1 });
    }
    expect(reads.map((read) => read.id)).toEqual(ids.slice(1, 4));
    runtime.commit(cut(1, ids.slice(1)));
    expect(runtime.detail().budgetBlocked).toBe(0);
  },
);

it('retains the path under an active request and evicts a child before its parent', async () => {
  const graph: LayoutGraph = {
    containers: [
      { id: 'R', parentId: null },
      { id: 'A', parentId: 'R' },
      { id: 'A1', parentId: 'A' },
      { id: 'B', parentId: 'R' },
      { id: 'B1', parentId: 'B' },
    ],
    nodes: [
      { id: 'one', containerId: 'A1', heightEnvelope: 3 },
      { id: 'two', containerId: 'B1', heightEnvelope: 3 },
    ],
    landmarks: [],
    edges: [],
  };
  const { runtime, ids, reads, hooks, reveal } = prepare(graph, 2);
  const a = ids[0]!;
  const b = ids[1]!;
  const first = reveal('one');
  reads[0]!.succeed();
  await settle();
  const a1 = reads[1]!.id;
  runtime.commit(cut(1, [b]));
  expect(reads).toHaveLength(2);
  expect(reads[1]!.signal.aborted).toBe(false);
  reads[1]!.succeed();
  expect(await first.result).toMatchObject({ object: { id: 'one' } });
  first.cancel();

  runtime.select(new Set(['one']));
  runtime.commit(cut(2, [b]));
  expect(runtime.detail().budgetBlocked).toBe(1);
  runtime.select(new Set());
  const second = reveal('two');
  expect(hooks.evict).toHaveBeenCalledExactlyOnceWith([a1]);
  reads[2]!.succeed();
  await settle();
  expect(hooks.evict).toHaveBeenCalledTimes(2);
  expect(hooks.evict).toHaveBeenLastCalledWith([a]);
  reads[3]!.succeed();
  expect(await second.result).toMatchObject({ object: { id: 'two' } });
  second.cancel();
});

it('revocation inside the supplier prevents a stale transfer and further demand', async () => {
  let late!: ArrayBuffer;
  const loadPart = vi.fn((ref: PyramidRef) => {
    late = new ArrayBuffer(ref.byteLength);
    map.runtime.dispose();
    return Promise.resolve(late);
  });
  const map = prepare(leaves(), 8, { loadPart });
  map.runtime.commit(cut(1, map.ids));
  await settle();
  expect(loadPart).toHaveBeenCalledTimes(1);
  expect(late.byteLength).toBeGreaterThan(0);
  expect(map.runtime.parts.size).toBe(0);
  expect(map.runtime.detail()).toMatchObject({ pending: 0, reservedBytes: 0, failed: 0 });
});

it.each(['id', 'rank'] as const)(
  'rejects a locally valid %s collision between sibling terminals before indexing it',
  async (field) => {
    const { runtime, ids, reads, packets, opened } = prepare();
    const entry = opened.children[1]!;
    const part = structuredClone(decodePyramidPart(packets.get(entry.ref.partId)!, entry.ref));
    const nonPeak = part.objects.find(({ id }) => id === 'B1')!;
    expect(part.summary.peak?.id).not.toBe(nonPeak.id);
    Object.assign(nonPeak, { [field]: field === 'id' ? 'A1' : 1 });
    const { buffer } = encodePyramidPart(part, version, entry.ref.partId, limits);
    expect(() => openPyramidPart(buffer.slice(0), { kind: 'child', entry }, limits)).not.toThrow();
    runtime.commit(cut(1, ids.slice(0, 2)));
    reads[0]!.succeed();
    reads[1]!.succeed(buffer);
    await settle();
    expect(runtime.detail().lastError?.error.message).toMatch(/conflicting pyramid object/i);
    expect(runtime.parts.has(ids[0]!)).toBe(true);
    expect(runtime.parts.has(ids[1]!)).toBe(false);
    runtime.retry();
    reads[2]!.succeed();
    await settle();
    expect(runtime.detail()).toMatchObject({ failed: 0, lastError: null });
    expect(runtime.parts.size).toBe(3);
  },
);

it.each([2, 80])(
  'keeps one reservation across synchronous retry when preempting a %i-row sibling',
  async (count) => {
    const { runtime, reads, opened, reveal } = prepare(leaves([2, count]), 1);
    const a = opened.children.find((child) => child.summary.id === 'A')!.ref;
    const b = opened.children.find((child) => child.summary.id === 'B')!.ref;
    runtime.commit(cut(1, [a.partId]));
    reads[0]!.fail();
    await settle();
    runtime.commit(cut(2, [a.partId, b.partId]));
    reads[1]!.signal.addEventListener('abort', () => runtime.retry());
    const target = reveal('A1');
    expect(reads.map(({ id }) => id)).toEqual([a.partId, b.partId, a.partId]);
    expect(typeof reads[1]!.signal.reason).toBe('string');
    expect(runtime.detail()).toMatchObject({
      reservedBytes: a.byteLength,
      reservedRecords: a.recordCount,
      pending: 1,
    });
    reads[2]!.succeed();
    expect(await target.result).toMatchObject({ object: { id: 'A1' } });
    target.cancel();
    runtime.commit(cut(3, [], [a.partId]));
    expect(runtime.detail()).toMatchObject({ pending: 0, reservedBytes: 0, reservedRecords: 0 });
  },
);

it('does not preempt another sibling for a route already being reserved during retry', async () => {
  const { runtime, reads, opened, reveal } = prepare(leaves([21, 13, 13, 2]), (root, children) =>
    capacity(root, [children[1]!], 2),
  );
  const ids = ['A', 'B', 'C', 'D'].map(
    (name) => opened.children.find(({ summary }) => summary.id === name)!.ref.partId,
  );
  runtime.commit(cut(1, ids));
  reads[0]!.fail();
  await settle();
  runtime.commit(cut(1, ids));
  reads[2]!.signal.addEventListener('abort', () => runtime.retry());
  const target = reveal('D1');
  expect(reads.map(({ id }) => id)).toEqual(ids);
  expect(reads.map(({ signal }) => signal.aborted)).toEqual([false, false, true, false]);
  for (const read of reads) {
    read.succeed();
  }
  expect(await target.result).toMatchObject({ object: { id: 'D1' } });
  target.cancel();
  runtime.commit(cut(2));
  expect(runtime.detail()).toMatchObject({ pending: 0, reservedBytes: 0, reservedRecords: 0 });
});

it('resumes preempted visibility when a failed sibling frees enough space beside a stalled route', async () => {
  const { runtime, ids, reads, reveal } = prepare(leaves([12, 12, 12, 2]), 2);
  const visible = ids.slice(1, 3);
  runtime.commit(cut(1, visible));
  const target = reveal('D1');
  expect(reads[1]!.signal.aborted).toBe(true);
  reads[0]!.fail();
  await settle();
  for (let i = 0; i < 5; i++) {
    runtime.commit(cut(1, visible));
  }
  expect(reads.map(({ id }) => id)).toEqual([...visible, ids[3], visible[1]]);
  expect(runtime.detail()).toMatchObject({ pending: 2, budgetBlocked: 0, failed: 1 });
  expect(reads[2]!.signal.aborted).toBe(false);
  reads[3]!.succeed();
  await settle();
  expect(runtime.parts.has(visible[1]!)).toBe(true);
  target.cancel();
  expect(await target.result).toBe('cancelled');
});

it('clears a route-only error when that same part is read for visibility', async () => {
  const { runtime, ids, reads, hooks, reveal } = prepare();
  const target = reveal('A1');
  reads[0]!.fail();
  expect(await target.result).toBe('error');
  expect(runtime.detail()).toMatchObject({ failed: 0, lastError: { partId: ids[0] } });
  expect(runtime.detail().lastError?.error.stack).toBe('Error: Part failed');
  runtime.commit(cut(1, [ids[0]!]));
  expect(runtime.detail().lastError).toBeNull();
  expect(hooks.error).toHaveBeenCalledTimes(2);
  reads[1]!.succeed();
  await settle();
  runtime.commit(cut(1, [], [ids[0]!]));
  expect(runtime.detail().lastError).toBeNull();
});

function roofMap(
  paths = ['AB', 'C', 'D', 'EF'],
  budget = paths[0]!,
  {
    short,
    onlyLimit,
    heights = [28, 23, 29],
    wide = [],
    maxInstances = 32_000,
    textSizes = {},
  }: {
    short?: keyof PyramidLimits;
    onlyLimit?: keyof PyramidLimits;
    heights?: number[] | Record<string, number[]>;
    wide?: string[];
    maxInstances?: number;
    textSizes?: Record<string, number>;
  } = {},
) {
  const parents = new Map<string, string>();
  for (const path of paths) {
    [...path].forEach((id, i) => parents.set(id, path[i - 1] ?? 'R'));
  }
  const graph: LayoutGraph = {
    containers: [
      { id: 'R', parentId: null },
      ...Array.from(parents, ([id, parentId]) => ({ id, parentId })),
    ],
    nodes: paths.flatMap((path) => {
      const containerId = path.at(-1)!;
      const size = textSizes[containerId] ?? 0;
      const values = Array.isArray(heights) ? heights : heights[containerId]!;
      return values.map((heightEnvelope, i) => ({
        id: containerId + i,
        containerId,
        heightEnvelope,
        footprint: [wide.includes(containerId + i) ? 2 : 1, 1] as const,
        attributes: { metric: 0, ...(i === 0 && size ? { text: 'x'.repeat(size) } : {}) },
      }));
    }),
    landmarks: [],
    edges: [],
  };
  const packets = new Map<number, ArrayBuffer>();
  const root = buildLayoutPyramid(
    graph,
    { limits, version, layout: { minFreeSlots: 0, reserveRatio: 0 } },
    ({ partId }, buffer) => packets.set(partId, buffer),
  );
  const copy = ({ partId }: PyramidRef) => packets.get(partId)!.slice(0);
  const opened = openPyramidPart(copy(root), { kind: 'root', ref: root }, limits);
  const parts = new Map<string, PyramidPart>();
  const names = new Map<number, string>();
  function visit(part: PyramidPart) {
    parts.set(part.summary.id, part);
    names.set(part.ref.partId, part.summary.id);
    for (const entry of part.children) {
      visit(openPyramidPart(copy(entry.ref), { kind: 'child', entry }, limits));
    }
  }
  visit(opened);
  const cache = opening(root);
  for (const name of budget) {
    const { ref } = parts.get(name)!;
    cache.maxBytes += ref.byteLength;
    cache.maxRecords += ref.recordCount;
  }
  if (short) {
    cache[short]--;
  }
  if (onlyLimit) {
    const other = onlyLimit === 'maxBytes' ? 'maxRecords' : 'maxBytes';
    cache[other] = limits[other];
  }
  const { runtime, reads, reveal, hooks } = openCache(opened, packets, cache);
  const world = compileWorldPack(Prisms);
  const leaf = parts.get(paths[0]!.at(-1)!)!;
  const row = leaf.objects[0]!;
  const revealRow = () => reveal(row.id, { id: row.id, version, terminal: leaf.firstTerminal });
  const camera = createViewportCamera({ mode: 'isometric', widthCss: 640, heightCss: 420 });
  let history: LodHistory | undefined;
  function frame(dpr = 1) {
    const scene = preparePyramidScene(opened, world, 'test', { maxInstances });
    const draw = drawPrepared(scene.stage(runtime.parts));
    const result = draw.replay(camera, dpr, maxInstances, {
      ...(history && { history }),
      awaitingCoverage: runtime.awaitingCoverage,
    })();
    const { lod } = result;
    history = lod.history;
    runtime.commit(lod);
    return result;
  }
  function open() {
    camera.fitBounds(
      { ...opened.summary.bounds, maxHeightZ: opened.summary.peak!.height },
      { paddingCss: 8, durationMs: 0 },
    );
    expect(frame().count).toBeGreaterThan(0);
  }
  function focus() {
    // Only the roof of the exact non-peak intersects this tiny frustum.
    const offset = 0.2 - Math.sqrt(1.5) * row.height;
    camera.flyTo({ centerU: row.u + offset, centerV: row.v + offset, zoom: 8192 }, 0);
  }
  const id = (name: string) => parts.get(name)!.ref.partId;
  const requests = () => reads.map((read) => names.get(read.id)).join('');
  const done = new Set<Read>();
  const pending = () => reads.filter((read) => !done.has(read) && !read.signal.aborted);
  async function reply(name: string, fail = false) {
    const read = pending().find((item) => item.id === id(name));
    if (!read) {
      throw new Error(`Missing request for ${name} in ${requests()}`);
    }
    done.add(read);
    if (fail) {
      read.fail();
    } else {
      read.succeed();
    }
    await settle();
  }
  async function finish(dpr = 1, stalled = '') {
    for (let turn = 0; turn < 16; turn++) {
      const shown = frame(dpr);
      const next = pending().find((read) => !stalled.includes(names.get(read.id)!));
      if (!next) {
        return shown;
      }
      await reply(names.get(next.id)!);
    }
    throw new Error(`Reads did not settle (${requests()})`);
  }
  return {
    runtime,
    reads,
    requests,
    camera,
    row,
    focus,
    frame,
    id,
    open,
    reply,
    finish,
    pending,
    revealRow,
    reveal,
    hooks,
    cache,
  };
}

function routeAndProbe(axis: keyof PyramidLimits, visible = false) {
  // The cache fits P and either A or B. Only A's summary reaches the edge view.
  const map = roofMap(['PB', 'A'], 'PB', {
    onlyLimit: axis,
    heights: { A: [4, 5, 6], B: [4, 5, 6, 4, 5] },
  });
  map.camera.setViewMode('plan');
  map.camera.flyTo({ centerU: visible ? 14 : 12, centerV: visible ? 3 : 0.5, zoom: 128 }, 0);
  map.frame();
  expect(map.requests()).toBe('A');
  return map;
}

it.each([
  { axis: 'maxBytes', probe: 'arrived' },
  { axis: 'maxRecords', probe: 'arrived' },
  { axis: 'maxBytes', probe: 'pending' },
  { axis: 'maxRecords', probe: 'pending' },
  { axis: 'maxBytes', probe: 'missed' },
] as const)('reserves the route through P with probe A $probe ($axis)', async ({ axis, probe }) => {
  const { runtime, frame, reply, requests, reads, id, revealRow } = routeAndProbe(axis);
  const target = revealRow();
  expect(requests()).toBe('AP');
  if (probe !== 'pending') {
    await reply('A');
    expect(runtime.parts.has(id('A'))).toBe(true);
  }
  if (probe === 'missed') {
    expect(frame().lod.coverage.missed).toEqual([id('A')]);
  }
  await reply('P');
  if (probe === 'pending') {
    expect(reads[0]!.signal.aborted).toBe(true);
    reads[0]!.succeed();
  }
  expect(requests()).toBe('APB');
  await reply('B');
  expect(await target.result).toMatchObject({ object: { id: 'B0' } });
  expect(runtime.parts.has(id('A'))).toBe(false);
  expect(runtime.detail()).toMatchObject({ pending: 0, evictions: probe === 'pending' ? 0 : 1 });
  target.cancel();
});

it.each(['selected', 'presented'])(
  'protects a %s probe from the next route step',
  async (owner) => {
    const map = routeAndProbe('maxBytes', owner === 'presented');
    if (owner === 'selected') {
      map.runtime.select(new Set(['A2'])); // Pin the peak before its exact row arrives.
    }
    const target = map.revealRow();
    await map.reply('A');
    if (owner === 'presented') {
      expect(map.frame().lod.used).toContain(map.id('A'));
    }
    await map.reply('P');
    expect(map.requests()).toBe('AP');
    expect(await target.result).toBe('budget');
    expect(map.runtime.parts.has(map.id('A'))).toBe(true);
  },
);

function planEdge(axis: keyof PyramidLimits, maxInstances: number, parent = '') {
  const heights = Array<number>(8).fill(4);
  const map = roofMap(['A', parent + 'C', 'B'], 'A' + parent + 'B', {
    onlyLimit: axis,
    heights: { A: heights.slice(0, 4), B: heights, C: heights },
    wide: ['A0', 'A1', 'A2', 'A3', 'B5', 'B6', 'B7', 'C0'],
    maxInstances,
  });
  map.camera.setViewMode('plan');
  map.camera.resize(640, 440);
  return map;
}

it.each([
  { axis: 'maxBytes', centerU: 37.1, maxInstances: 37, retry: true },
  { axis: 'maxRecords', centerU: 37.1, maxInstances: 37, retry: true },
  { axis: 'maxBytes', centerU: 37.9, maxInstances: 36, retry: false },
] as const)(
  'revisits an evicted step only when its reserve falls ($axis, retry $retry)',
  async ({ axis, centerU, maxInstances, retry }) => {
    const { camera, frame, reply, requests, finish, runtime } = planEdge(axis, maxInstances);
    camera.flyTo({ centerU, centerV: 24, zoom: 10 }, 0);
    // C evicts B while A is pending. Neither rejected step changes the price.
    for (const name of 'BCA') {
      expect(frame().count).toBe(33);
      await reply(name);
    }
    expect(requests()).toBe('BAC');
    // Opening A still costs 33. At the left edge its reserve drops from
    // two to one, allowing B to fit at 36 + 1. Outside the band it stays zero.
    const opened = frame();
    expect(opened.count).toBe(33);
    expect(opened.view.targets.visible('A1')).toBe(true);
    const shown = await finish();
    expect(shown.view.targets.visible('B1')).toBe(retry);
    expect(shown.view.visibleInstances).toBe(retry ? 7 : 2);
    expect(requests()).toBe(retry ? 'BACB' : 'BAC');
    expect(runtime.detail()).toMatchObject({ pending: 0, failed: 0, evictions: retry ? 2 : 1 });
  },
);

it.each([
  { axis: 'maxBytes', order: 'AC', retry: false },
  { axis: 'maxRecords', order: 'AC', retry: true },
  { axis: 'maxBytes', order: 'CA', retry: true },
  { axis: 'maxRecords', order: 'CA', retry: false },
] as const)(
  'probes an evicted child once its parent fits without rereading a clipped neighbor ($axis, $order)',
  async ({ axis, order, retry }) => {
    const { camera, frame, reply, requests, finish, runtime, id } = roofMap(
      ['A', 'C', 'PB'],
      'APB',
      {
        onlyLimit: axis,
        heights: { A: [10, 4, 4, 4], B: [10, 4, 4, 4], C: [10, 4, 4] },
        wide: ['A0', 'A1', 'A2', 'A3', 'B0', 'B1', 'B2', 'B3', 'C0'],
        maxInstances: 37,
      },
    );
    camera.setViewMode('plan');
    camera.resize(640, 440);
    camera.flyTo({ centerU: 5, centerV: 13, zoom: 90 }, 0);
    expect((await finish()).view.targets.visible('B1')).toBe(true);
    camera.flyTo({ centerU: 60, centerV: 60, zoom: 90 }, 0);
    expect(frame().count).toBe(0);

    // P is too expensive to reach B. Reserving A and C evicts B before its first probe here.
    camera.flyTo({ centerU: 23, centerV: 4.5, zoom: 14 }, 0);
    expect(frame().lod.coverage.deferred).toEqual([id('P')]);
    expect(runtime.parts.has(id('B'))).toBe(false);
    for (const name of order) {
      await reply(name);
      frame();
    }
    // Opening A lets P fit. Only C has actually failed the visibility test.
    expect(requests()).toBe('PBACB');
    if (retry) {
      await reply('B', true);
      // C now fits in the cache again, but its rows are still outside the view.
      expect(frame().count).toBe(36);
      expect(runtime.detail()).toMatchObject({ pending: 0, failed: 1, budgetBlocked: 0 });
      runtime.retry();
    }
    const shown = await finish();
    expect(shown.count).toBe(35);
    expect(shown.view.visibleInstances).toBe(8);
    expect(shown.view.targets.visible('A1')).toBe(true);
    expect(shown.view.targets.visible('B1')).toBe(true);
    expect(requests()).toBe(retry ? 'PBACBB' : 'PBACB');
    expect(runtime.detail()).toMatchObject({
      pending: 0,
      failed: 0,
      budgetBlocked: 0,
      evictions: 2,
    });
  },
);

it.each([
  { centerU: 37.1, centerV: 31.5, maxInstances: 39, before: 38, after: 38 },
  { centerU: 32, centerV: 32.5, maxInstances: 40, before: 36, after: 35 },
])(
  'keeps a clipped child ruled out when a neighbor gets cheaper at $maxInstances',
  async ({ centerU, centerV, maxInstances, before, after }) => {
    const { camera, frame, reply, requests, finish, runtime, id } = planEdge(
      'maxBytes',
      maxInstances,
      'P',
    );
    camera.flyTo({ centerU, centerV, zoom: 10 }, 0);
    frame();
    await reply('P');
    frame();
    await reply('C');
    // C has no visible rows. B evicts it, then fails on price alone.
    expect(frame().choice.deferredExpansions).toBe(0);
    expect(runtime.parts.has(id('C'))).toBe(false);
    await reply('B');
    const rejected = frame();
    expect(rejected.count).toBe(before);
    expect(rejected.choice.deferredExpansions).toBe(1);
    const reads = requests();
    await reply('A');
    const shown = await finish();
    expect(shown.count).toBe(after);
    expect(shown.view.targets.visible('A1')).toBe(true);
    expect(requests()).toBe(reads);
    expect(runtime.detail()).toMatchObject({ pending: 0, failed: 0, evictions: 1 });
  },
);

it.each([false, true])(
  'finishes the only visible roof before a competing probe can evict its parent (opening %s)',
  async (openingFrame) => {
    const { runtime, open, focus, row, reads, requests, frame } = roofMap();
    if (openingFrame) {
      open();
    }
    focus();
    frame();
    reads[0]!.succeed();
    await settle();
    frame();
    reads[1]!.succeed();
    await settle();
    const shown = frame();
    expect(requests()).toBe('AB');
    expect(shown.count).toBe(5);
    expect(shown.view.targets.visible(row.id)).toBe(true);
    expect(runtime.detail()).toMatchObject({ pending: 0, evictions: 0, budgetBlocked: 1 });
  },
);

it.each(['maxBytes', 'maxRecords'] as const)(
  'reaches a visible roof when three competing prefixes fill %s out of order',
  async (onlyLimit) => {
    const { camera, frame, reply, pending, finish, open, runtime, reads } = roofMap(
      ['ACDE', 'FGH', 'IJ'],
      'ACDFGH',
      {
        onlyLimit,
        heights: { E: [100, 10, 10, 101, 10, 10, 10], H: [100, 100], J: [100, 100] },
      },
    );
    open();
    camera.flyTo({ centerU: -82, centerV: -82, zoom: 10 }, 0);
    // Each reply opens a deeper branch. Without forward progress D, G and I
    // evict one another before any terminal can supply its roof.
    for (const name of 'ACFI') {
      frame();
      await reply(name);
    }
    const shown = await finish();
    expect(shown.view.targets.visible('E0')).toBe(true);
    expect(pending()).toHaveLength(0);
    const settled = reads.length;
    expect(frame().count).toBe(shown.count);
    expect(reads).toHaveLength(settled);
    expect(runtime.detail().pending).toBe(0);
  },
);

it('restores a temporarily unaffordable probe when a competing reservation is released', async () => {
  const { runtime, camera, row, frame, reads, requests, id } = roofMap(undefined, 'AE');
  const offset = 0.2 - Math.sqrt(1.5) * row.height - 6.8;
  camera.flyTo({ centerU: row.u + offset, centerV: row.v + offset, zoom: 60 }, 0);
  frame();
  expect(requests()).toBe('AE');
  for (const index of [0, 2, 3]) {
    reads[index]!.succeed();
    await settle();
    frame();
  }
  expect(runtime.parts.has(id('A'))).toBe(false);
  for (let i = 0; i < 5; i++) {
    frame();
  }
  expect(requests()).toBe('AECD');
  expect(runtime.detail()).toMatchObject({ pending: 1, failed: 0 });
  reads[1]!.succeed();
  await settle();
  for (let i = 4; i < 7; i++) {
    frame();
    reads[i]!.succeed();
    await settle();
  }
  const shown = frame();
  expect(shown.count).toBe(9);
  expect(shown.view.targets.visible(row.id)).toBe(true);
  expect(runtime.detail().pending).toBe(0);
});

it('allows a ready terminal to become visible while another branch is stalled', async () => {
  const { runtime, camera, frame, reads, requests } = roofMap(undefined, 'AE');
  camera.flyTo({ centerU: -4, centerV: -18, zoom: 60 }, 0);
  frame();
  expect(requests()).toBe('AE');
  reads[0]!.succeed();
  await settle();
  frame();
  expect(requests()).toBe('AEC');
  reads[2]!.succeed();
  await settle();
  const shown = frame();
  expect(shown.view.targets.visible('C0')).toBe(true);
  expect(reads[1]!.signal.aborted).toBe(false);
  expect(runtime.detail().pending).toBe(1);
});

it.each(['retry', 'leave'])(
  'keeps a failed roof actionable across parent eviction until %s',
  async (action) => {
    const { runtime, focus, frame, row, reads, requests, id } = roofMap();
    focus();
    frame();
    reads[0]!.succeed();
    await settle();
    frame();
    reads[1]!.fail();
    await settle();
    for (let i = 2; i < 4; i++) {
      frame();
      reads[i]!.succeed();
      await settle();
    }
    for (let i = 0; i < 5; i++) {
      frame();
    }
    expect(requests()).toBe('ABEF');
    expect(runtime.parts.has(id('A'))).toBe(false);
    expect(runtime.detail()).toMatchObject({
      pending: 0,
      failed: 1,
      lastError: { operation: 'part', partId: id('B') },
    });
    if (action === 'retry') {
      runtime.retry();
    } else {
      runtime.commit(cut(2));
      expect(runtime.detail()).toMatchObject({ pending: 0, failed: 0, lastError: null });
      frame();
    }
    expect(requests()).toBe('ABEFA');
    expect(runtime.detail()).toMatchObject({ pending: 1, failed: 0, lastError: null });
    reads[4]!.succeed();
    await settle();
    frame();
    reads[5]!.succeed();
    await settle();
    expect(frame().view.targets.visible(row.id)).toBe(true);
  },
);

it.each(['maxBytes', 'maxRecords'] as const)(
  'parks both unaffordable prefixes at one unit below %s without polling',
  async (axis) => {
    const { runtime, focus, frame, reads, requests } = roofMap(undefined, 'AB', { short: axis });
    focus();
    for (let i = 0; i < 2; i++) {
      frame();
      reads[i]!.succeed();
      await settle();
    }
    for (let i = 0; i < 8; i++) {
      expect(frame().count).toBe(0);
      expect(runtime.detail()).toMatchObject({ pending: 0, budgetBlocked: 2, failed: 0 });
    }
    expect(requests()).toBe('AE');
  },
);

function roofEdge(maxInstances: number, overlap: number) {
  const map = roofMap(undefined, 'AB', {
    maxInstances,
    heights: [28, ...Array<number>(13).fill(23), 29],
  });
  const { row, camera } = map;
  const zoom = 8192;
  const offset = (overlap * 2 - camera.heightCss) / zoom - Math.sqrt(1.5) * row.height;
  camera.flyTo({ centerU: row.u + offset, centerV: row.v + offset, zoom }, 0);
  return map;
}

it('restores background input once the last visible candidate is ruled out', async () => {
  const { frame, finish, runtime } = roofEdge(20, -10);
  expect(frame().view.targets.unsupported).toBe(true);
  const sky = await finish();
  expect(sky.count).toBe(0);
  expect(sky.view.targets.unsupported).toBe(false);
  expect(sky.lod.demand.length).toBeGreaterThan(0);
  expect(runtime.detail()).toMatchObject({ pending: 0, failed: 0, budgetBlocked: 0 });
});

it.each([12, 20])(
  'rechecks the roof edge after a backing resize at a limit of %i',
  async (maxInstances) => {
    // Less than half a backing pixel at DPR 1, but visible at DPR 2.
    const { row, finish, requests, frame } = roofEdge(maxInstances, 0.47);
    const narrow = await finish();
    expect(narrow.count).toBe(0);
    expect(narrow.view.targets.unsupported).toBe(false);
    const before = requests();
    const wide = await finish(2);
    expect(requests().length).toBeGreaterThan(before.length);
    expect(wide.choice.requiredInstances).toBe(maxInstances === 12 ? 20 : null);
    expect(wide.view.targets.unsupported).toBe(maxInstances === 12);
    expect(wide.view.targets.visible(row.id)).toBe(maxInstances === 20);
    expect(wide.count).toBe(maxInstances === 20 ? 20 : 0);
    const after = requests();
    frame(2);
    expect(requests()).toBe(after);
  },
);

it.each([
  { first: 'A', retry: false, reads: 'BA' },
  { first: 'B', retry: false, reads: 'BACDB' },
  { first: 'B', retry: true, reads: 'BACDABB' },
])(
  'shows both terminals when $first arrives first (retry $retry)',
  async ({ first, retry, reads }) => {
    const { open, camera, runtime, frame, reply, requests, pending, id } = roofMap(
      ['A', 'B', 'C', 'D'],
      'AB',
      {
        heights: {
          A: [293, 230, 294],
          B: [282, 279, 279, 279, 265, 265, 265, 265, 265, 279, 279, 279, 265],
          C: Array<number>(12).fill(100),
          D: [108],
        },
      },
    );
    open();
    camera.flyTo({ centerU: -137.1, centerV: -115.9, zoom: 32 }, 0);
    expect(frame().count).toBe(13);
    expect(requests()).toBe('BA');
    if (first === 'B') {
      // Only B's summary has a visible roof. C evicts B, then D evicts C.
      for (const name of 'BCD') {
        await reply(name);
        expect(frame().count).toBe(13);
      }
    }
    if (retry) {
      await reply('A', true);
      expect(frame().count).toBe(13);
      runtime.retry();
    }
    await reply('A');
    const covered = frame();
    expect(covered.count).toBe(14);
    expect(covered.view.targets.visible('A0')).toBe(true);
    expect(covered.view.targets.visible('B5')).toBe(false);
    expect(pending().map((read) => read.id)).toEqual([id('B')]);
    if (retry) {
      // Even with space available, the rejected C and D must stay rejected.
      await reply('B', true);
      expect(frame().count).toBe(14);
      expect(runtime.detail()).toMatchObject({ pending: 0, failed: 1 });
      runtime.retry();
    }
    await reply('B');
    const shown = frame();
    expect(shown.count).toBe(21);
    expect(shown.view.targets.visible('A0')).toBe(true);
    expect(shown.view.targets.visible('B5')).toBe(true);
    expect(runtime.detail()).toMatchObject({
      pending: 0,
      failed: 0,
      budgetBlocked: first === 'B' ? 0 : 2,
    });
    expect(requests()).toBe(reads);
  },
);

it('keeps an invisible child ruled out when a new roof restores its evicted parent', async () => {
  const { camera, runtime, frame, reply, requests, id } = roofMap(['A', 'PB', 'PC', 'D'], 'APBC', {
    heights: {
      A: [303.5, 230, 304.5],
      B: [282, 279, 279, 265, 279, 265, 265, 279, 265, 265],
      C: Array<number>(5).fill(100.5),
      D: Array<number>(12).fill(104.2),
    },
    textSizes: { D: 2100 },
  });
  camera.flyTo({ centerU: -138.85, centerV: -117.35, zoom: 32 }, 0);
  // P and B need another roof. C misses the view. D evicts all three.
  for (const name of 'PBCD') {
    expect(frame().count).toBe(15);
    await reply(name);
  }
  expect(frame().count).toBe(15);
  expect(runtime.parts.has(id('P'))).toBe(false);
  await reply('A');
  expect(frame().count).toBe(16);
  await reply('P');
  expect(frame().count).toBe(16);
  await reply('B');
  expect(frame().count).toBe(21);
  expect(requests()).toBe('PABCDPB');
  expect(runtime.detail()).toMatchObject({ pending: 0, failed: 0, budgetBlocked: 0 });
});

async function competingRoofs(centerU: number, failC = false) {
  // C fits beside A and D. The larger B must wait until D can be evicted.
  const map = roofMap(['AB', 'AC', 'DE', 'DF'], 'ADC', {
    heights: [100, 90, 101],
    textSizes: { B: 300, E: 20, F: 20 },
  });
  map.open();
  map.camera.flyTo({ centerU, centerV: centerU - 55, zoom: 10 }, 0);
  map.frame();
  await map.reply('A');
  map.frame();
  expect(map.runtime.detail().budgetBlocked).toBeGreaterThan(0);
  await map.reply('C', failC);
  map.frame();
  await map.reply('D');
  map.frame();
  const readsFor = (name: string) => map.reads.filter((read) => read.id === map.id(name));
  return { ...map, readsFor };
}

it('finishes a reachable roof while a stalled read keeps another prefix unaffordable', async () => {
  const { open, camera, frame, reply, pending, id, finish, requests } = roofMap(
    ['AB', 'AC', 'DE', 'DF', 'G', 'H'],
    'HAB',
    { heights: [100, 90, 101], textSizes: { B: 300, E: 400, F: 400 } },
  );
  open();
  camera.flyTo({ centerU: -54, centerV: -109, zoom: 10 }, 0);
  frame();
  await reply('A');
  frame();
  const stalled = pending().find((read) => read.id === id('H'))!;
  await reply('D');
  // Neither E nor F fits beside H and D. Releasing D makes room for A and B.
  expect((await finish(1, 'H')).view.targets.visible('B0')).toBe(true);
  expect(pending()).toEqual([stalled]);
  const settled = requests();
  frame();
  expect(requests()).toBe(settled);
});

it('retains a visible sibling while its larger neighbor is over budget', async () => {
  const { finish, runtime, readsFor } = await competingRoofs(-52);
  expect((await finish()).view.targets.visible('C0')).toBe(true);
  expect(readsFor('C')).toHaveLength(1);
  expect(readsFor('B')).toHaveLength(0);
  expect(runtime.detail()).toMatchObject({ pending: 0, failed: 0 });
});

it('finishes an untested sibling without repeating a rejected roof probe', async () => {
  const { finish, runtime, readsFor } = await competingRoofs(-56);
  expect((await finish()).count).toBe(0);
  expect(readsFor('B')).toHaveLength(1);
  expect(readsFor('C')).toHaveLength(1);
  expect(runtime.detail()).toMatchObject({ pending: 0, failed: 0, budgetBlocked: 0 });
});

it('finishes an untested sibling while preserving a failed roof for explicit retry', async () => {
  const { camera, finish, runtime, readsFor, id } = await competingRoofs(-54, true);
  const shown = await finish();
  expect(shown.view.targets.visible('B0')).toBe(true);
  expect(shown.view.targets.visible('C0')).toBe(false);
  camera.flyTo({ centerU: -53, centerV: -108, zoom: 10 }, 0);
  expect((await finish()).view.targets.visible('B0')).toBe(true);
  expect(runtime.detail()).toMatchObject({
    pending: 0,
    failed: 1,
    lastError: { operation: 'part', partId: id('C') },
  });
  expect(readsFor('C')).toHaveLength(1);
  runtime.retry();
  const retried = await finish();
  expect(retried.view.targets.visible('B0')).toBe(true);
  expect(retried.view.targets.visible('C0')).toBe(true);
  expect(readsFor('B')).toHaveLength(1);
  expect(readsFor('C')).toHaveLength(2);
  expect(runtime.detail()).toMatchObject({ pending: 0, failed: 0, lastError: null });
});

it.each([
  { path: 'A', failParent: true },
  { path: 'XA', failParent: false },
])(
  'retries only the failed roof after evicting $path (parent failure $failParent)',
  async ({ path, failParent }) => {
    const { runtime, camera, finish, requests, reply, id } = roofMap(
      [path + 'B', path + 'C', 'DE', 'DF'],
      path + 'B',
      { heights: [100, 90, 101] },
    );
    camera.flyTo({ centerU: -111, centerV: -51, zoom: 10 }, 0);
    // The view rules out C before B fails. Probing D then evicts their ancestors.
    await finish(1, 'B');
    expect(requests()).toContain('ACB');
    await reply('B', true);
    await finish();
    expect(runtime.parts.has(id(path[0]!))).toBe(false);
    expect(runtime.detail()).toMatchObject({ pending: 0, failed: 1 });
    if (failParent) {
      runtime.retry();
      await reply('A', true);
      await finish();
      expect(runtime.detail()).toMatchObject({
        pending: 0,
        failed: 1,
        lastError: { partId: id('A') },
      });
    }

    const before = requests();
    runtime.retry();
    // Leave any second read of C stalled. Its reservation would block B.
    const shown = await finish(1, 'C');
    expect(requests()).toBe(before + path + 'B');
    expect(shown.view.targets.visible('B0')).toBe(true);
    expect(runtime.detail()).toMatchObject({ pending: 0, failed: 0, lastError: null });
  },
);

it('drops an offscreen failure when switching to a plan view of its sibling', async () => {
  const { camera, finish, runtime, frame, reads } = await competingRoofs(-54, true);
  camera.setViewMode('plan');
  camera.flyTo({ centerU: 4.5, centerV: 4.5, zoom: 256 }, 0);
  expect((await finish()).view.targets.visible('B0')).toBe(true);
  expect(runtime.detail()).toMatchObject({ pending: 0, failed: 0, lastError: null });
  const count = reads.length;
  runtime.retry();
  frame();
  expect(reads).toHaveLength(count);
});

it.each([false, true])(
  'admits a new parent while three siblings stall after a pan (shared command %s)',
  async (command) => {
    const { camera, open, frame, reply, pending, id, revealRow, finish, runtime, reads } = roofMap(
      ['AB', 'AC', 'AG', 'DE', 'DF'],
      'ABCDEFG',
    );
    camera.setViewMode('plan');
    open();
    camera.flyTo({ centerU: 5.5, centerV: 12.5, zoom: 20 }, 0);
    frame();
    await reply('A');
    frame();
    const stalled = pending();
    expect(new Set(stalled.map((read) => read.id))).toEqual(new Set(['B', 'C', 'G'].map(id)));
    const target = command ? revealRow() : undefined;
    camera.flyTo({ centerU: 5.5, centerV: 17, zoom: 10 }, 0);
    frame();
    expect(pending().map((read) => read.id)).toContain(id('D'));
    expect(runtime.detail().pending).toBeLessThanOrEqual(command ? 4 : 3);
    const count = reads.length;
    for (let turn = 0; turn < 4; turn++) {
      frame();
    }
    expect(reads).toHaveLength(count);
    const shown = await finish(1, 'BCG');
    expect(shown.view.targets.visible('E0')).toBe(true);
    if (target) {
      expect(stalled.find((read) => read.id === id('B'))!.signal.aborted).toBe(false);
      await reply('B');
      expect(await target.result).toMatchObject({ object: { id: 'B0' } });
      target.cancel();
    }
  },
);

it.each([
  // Only C can pay for D alone. B and G are short on just one axis.
  ['unequal byte costs', ['AB', 'AC', 'AG', 'D'], 'CBG', { B: 1, C: 2000, G: 1, D: 2000 }],
  ['unequal record costs', ['AB', 'ACX', 'ACY', 'AG', 'DE', 'DF'], 'CBG', { B: 800, G: 800 }],
  ['two required cancellations', ['AB', 'AC', 'AG', 'DE', 'DF'], 'CBG', {}],
  ['a free slot but no spare capacity', ['AB', 'AC', 'D'], 'CB', {}],
] as const)('admits a neighboring region with %s', async (_, paths, siblings, textSizes) => {
  const { runtime, id, pending, reads, reply, cache } = roofMap([...paths], 'A' + siblings, {
    textSizes,
  });
  runtime.commit(cut(1, [id('A')]));
  await reply('A');
  const stalled = [...siblings].map(id);
  runtime.commit(cut(1, stalled, [id('A')]));
  expect(pending()).toHaveLength(siblings.length);

  const demand = [id('D'), ...stalled];
  const commit = () => runtime.commit(cut(2, demand, [id('A')]));
  commit();
  const active = pending();
  expect(active.map((read) => read.id)).toContain(id('D'));
  expect(active.length).toBeGreaterThan(1);
  const { residentBytes, reservedBytes, residentRecords, reservedRecords } = runtime.detail();
  expect(residentBytes + reservedBytes).toBeLessThanOrEqual(cache.maxBytes);
  expect(residentRecords + reservedRecords).toBeLessThanOrEqual(cache.maxRecords);
  const count = reads.length;
  for (let turn = 0; turn < 4; turn++) {
    commit();
  }
  expect(reads).toHaveLength(count);
  expect(pending()).toEqual(active);
  await reply('D');
  for (let turn = 0; turn < 4; turn++) {
    runtime.commit(cut(2, stalled, [id('A'), id('D')]));
  }
  expect(runtime.parts.has(id('D'))).toBe(true);
  expect(reads).toHaveLength(count);
});

it('counts a shared route as service without giving away its reservation', async () => {
  const { runtime, id, pending, reply, revealRow } = roofMap(
    ['AB', 'AC', 'AG', 'AH', 'D'],
    'ABCGH',
    { textSizes: { D: 1400 } },
  );
  runtime.commit(cut(1, [id('A')]));
  await reply('A');
  const route = revealRow();
  const siblings = [...'BCGH'].map(id);
  runtime.commit(cut(2, siblings, [id('A')]));
  expect(pending()).toHaveLength(4);
  const shared = pending().find((read) => read.id === id('B'))!;

  runtime.commit(cut(3, [id('D'), ...siblings], [id('A')]));
  expect(pending().map((read) => read.id)).toEqual([id('B'), id('D')]);
  expect(shared.signal.aborted).toBe(false);
  await reply('D');
  await reply('B');
  expect(await route.result).toMatchObject({ object: { id: 'B0' } });
  route.cancel();
});

it.each([false, true])(
  'shows the neighbor after route cancellation (reentrant %s)',
  async (reentrant) => {
    const { runtime, id, reply, pending, revealRow, reveal, hooks, camera, frame } = roofMap(
      ['AB', 'AC', 'AG', 'D'],
      'ABCGD',
    );
    runtime.commit(cut(1, [id('A')]));
    await reply('A');
    runtime.commit(cut(1, ['C', 'B', 'G'].map(id), [id('A')]));
    // B shares a stalled read. D0 has no hint and still needs a lookup.
    const target = reentrant ? reveal('D0') : revealRow();
    if (reentrant) {
      for (const { signal } of pending()) {
        signal.addEventListener('abort', target.cancel, { once: true });
      }
    }
    camera.setViewMode('plan');
    camera.flyTo({ centerU: 5.5, centerV: 9, zoom: 10 }, 0);
    hooks.changed.mockClear();
    frame();
    if (!reentrant) {
      expect(runtime.detail().pending).toBe(4);
      target.cancel();
    }
    expect(await target.result).toBe('cancelled');
    // A static view only gets another frame if the cache requests one.
    if (hooks.changed.mock.calls.length) {
      frame();
    }
    expect(runtime.detail().pending).toBe(3);
    await reply('D');
    expect(frame().view.targets.visible('D0')).toBe(true);
  },
);

it('uses the fourth slot when a route joins a stalled visible read', async () => {
  const { camera, frame, requests, hooks, revealRow, reply } = roofMap(
    ['A', 'B', 'C', 'D'],
    'ABCD',
  );
  camera.setViewMode('plan');
  camera.flyTo({ centerU: 3, centerV: 3, zoom: 10 }, 0);
  frame();
  expect(requests()).toBe('ABC');
  hooks.changed.mockClear();
  const target = revealRow();
  await settle();
  if (hooks.changed.mock.calls.length) {
    frame();
  }
  expect(requests()).toBe('ABCD');
  await reply('D');
  expect(frame().view.targets.visible('D0')).toBe(true);
  target.cancel();
  expect(await target.result).toBe('cancelled');
});

it.each([
  { budget: 'DE', textSizes: { C: 300 }, initial: 'C', centerV: 26.5, zoom: 32, next: 'D' },
  { budget: 'ABDE', textSizes: { C: 300 }, initial: 'ABC', centerV: 4.5, zoom: 8, next: 'D' },
  {
    budget: 'ABC',
    textSizes: { B: 300, E: 300 },
    initial: 'ABC',
    centerV: 4.5,
    zoom: 8,
    next: 'C',
  },
] as const)(
  'shows a neighbor while a route stalls after preemption with room for $budget',
  async ({ budget, textSizes, initial, centerV, zoom, next }) => {
    const { camera, frame, requests, reads, hooks, reveal, reply } = roofMap([...'ABCDE'], budget, {
      textSizes,
    });
    camera.setViewMode('plan');
    camera.flyTo({ centerU: 3, centerV, zoom }, 0);
    frame();
    expect(requests()).toBe(initial);
    const firstC = reads.at(-1)!;
    hooks.changed.mockClear();
    const target = reveal('E0', { id: 'E0', version, terminal: 4 });
    await settle();
    expect(firstC.signal.aborted).toBe(true);
    if (hooks.changed.mock.calls.length) {
      frame();
    }
    // E displaces a large C, or both C and B. Use any spare space immediately.
    expect(requests()).toBe(initial + 'E' + next);
    await reply(next);
    expect(frame().view.targets.visible(next + '0')).toBe(true);
    target.cancel();
    expect(await target.result).toBe('cancelled');
  },
);

it('reconsiders a queued neighbor after an offscreen route releases its reservation', async () => {
  const { camera, frame, pending, id, hooks, revealRow, reply } = roofMap(
    ['H', 'AB', 'AC', 'AG', 'D'],
    'ABCGH',
    { textSizes: { D: 1400 } },
  );
  camera.setViewMode('plan');
  camera.flyTo({ centerU: -10, centerV: 12.5, zoom: 20 }, 0);
  frame();
  await reply('A');
  frame();
  camera.flyTo({ centerU: 39.5, centerV: 17, zoom: 10 }, 0);
  const target = revealRow();
  expect(new Set(frame().lod.demand)).toEqual(new Set([...'BCGD'].map(id)));
  expect(new Set(pending().map((read) => read.id))).toEqual(new Set([...'BCGH'].map(id)));
  hooks.changed.mockClear();
  target.cancel();
  expect(await target.result).toBe('cancelled');
  if (hooks.changed.mock.calls.length) {
    frame();
  }
  await reply('D');
  expect(frame().view.targets.visible('D0')).toBe(true);
});

it('shares the protection calculation across refusals, then refreshes it on the next commit', () => {
  const { runtime, ids } = prepare(leaves(), 0);
  const protect = vi.spyOn(PyramidResidency.prototype, 'protect');
  try {
    runtime.commit(cut(1, ids));
    expect(runtime.detail().budgetBlocked).toBe(ids.length);
    expect(protect).toHaveBeenCalledTimes(1);
    runtime.select(new Set(['A0']));
    runtime.commit(cut(2, ids));
    expect(protect).toHaveBeenCalledTimes(2);
  } finally {
    protect.mockRestore();
  }
});

it.each(['oldest', 'newest', 'together'])(
  'settles competing deep prefixes offered shallowest first with %s replies',
  async (order) => {
    const paths = ['AJKLM', 'BNOP', 'CQSTUV', 'DWXYZ'];
    const { runtime, id, reads } = roofMap(paths, 'AJKLMBU');
    const branches = paths.map((path) => [...path].map(id));
    const done = new Set<Read>();
    for (let turn = 0; turn < 50; turn++) {
      const wanted = branches
        .map((branch) => ({ branch, depth: branch.findIndex((part) => !runtime.parts.has(part)) }))
        .filter(({ depth }) => depth >= 0)
        .sort((a, b) => a.depth - b.depth)
        .map(({ branch, depth }) => branch[depth]!);
      const used = runtime.parts.has(id('M')) ? branches[0]! : [];
      // All resident prefixes were tested. Only the branch ending at M
      // supplies a visible roof once its last packet arrives.
      const waiting = [...runtime.parts.keys()].filter((part) => !used.includes(part));
      runtime.commit(cut(1, wanted, used, { waiting }));
      const pending = reads.filter((read) => !done.has(read));
      if (!pending.length) {
        break;
      }
      const replies = order === 'together' ? pending : [pending.at(order === 'oldest' ? 0 : -1)!];
      for (const reply of replies) {
        done.add(reply);
        reply.succeed();
      }
      await settle();
    }
    expect(runtime.detail().pending).toBe(0);
    expect(runtime.parts.has(id('M'))).toBe(true);
    expect(reads.length).toBeLessThan(50);
  },
);

it('keeps the selector order for a shallower neighbor when the full frontier fits', async () => {
  const { runtime, id, requests, reads } = roofMap(undefined, 'ABEF');
  runtime.commit(cut(1, [id('A')]));
  reads[0]!.succeed();
  await settle();
  runtime.commit(cut(1, [id('E'), id('B')]));
  expect(requests()).toBe('AEB');
});

it.each(['B', 'C', 'both'])('prices suspended paths when %s cannot fit', async (large) => {
  // D sets the remaining budget after reopening A. In the split case
  // B exceeds only its bytes and C only its records.
  const split = large === 'both';
  const sizes: Record<string, number> = split ? { B1: 800, D1: 400 } : { [large + '1']: 5 };
  const base = leaves(split ? [0, 3, 5, 4, 4] : [0, 3, 3, 3, 3]);
  const graph: LayoutGraph = {
    ...base,
    containers: base.containers.map((item) =>
      item.id === 'B' || item.id === 'C' ? { ...item, parentId: 'A' } : item,
    ),
    nodes: base.nodes.map((item) => {
      const size = sizes[item.id];
      return size ? { ...item, attributes: { label: 'x'.repeat(size) } } : item;
    }),
  };
  const { runtime, reads, opened } = prepare(graph, (root, children) => {
    const budget = opening(root);
    for (const ref of children.slice(0, 2)) {
      budget.maxBytes += ref.byteLength;
      budget.maxRecords += ref.recordCount;
    }
    return budget;
  });
  const [a, d, e] = opened.children.map((entry) => entry.ref.partId);
  runtime.commit(cut(1, [a!, e!]));
  reads[0]!.succeed();
  await settle();
  const children = runtime.parts.get(a!)!.children.map((entry) => entry.ref.partId);
  runtime.commit(cut(1, [...children, e!, d!]));
  expect(runtime.parts.has(a!)).toBe(false);
  reads[1]!.succeed();
  reads[2]!.succeed();
  await settle();
  runtime.commit(cut(1, [a!]));
  if (split) {
    expect(reads.map((read) => read.id)).toEqual([a, e, d]);
    expect(runtime.detail()).toMatchObject({ pending: 0, budgetBlocked: 1 });
    return;
  }
  expect(reads.map((read) => read.id)).toEqual([a, e, d, a]);
  reads[3]!.succeed();
  await settle();
  runtime.commit(cut(1, children));
  expect(runtime.detail()).toMatchObject({ pending: 1, budgetBlocked: 1 });
  expect(reads[4]!.id).toBe(children[large === 'B' ? 1 : 0]);
});
