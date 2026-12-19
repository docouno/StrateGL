// @vitest-environment node
import { expect, it } from 'vitest';
import { matchesOpening, openingReference } from '../benchmark/open-coverage.js';
import { measurePresentation } from '../benchmark/open-trace.js';
import { matchesTransport } from '../benchmark/open-transport.js';

function event(name: string, ts: number, ph = 'I', args = {}, dur = 0) {
  return { name, ts: ts * 1000, pid: 3, tid: 4, ph, args, dur: dur * 1000 };
}

function frame(id: number, active: number, displayed: number, callbackStart = active - 1) {
  const begin = { sequence_number: id, source_id: 17 };
  const main_frame_id = '98357181919001014' + id;
  return [
    event('open/frame/' + id, active),
    event('AnimationFrame', callbackStart, 'b', {
      id: 'a' + id,
      animation_frame_timing_info: { begin_frame_id: begin },
    }),
    event(
      'ProxyMain::BeginMainFrame',
      callbackStart,
      'X',
      { begin_frame_id: id, main_frame_pipeline: { main_frame_id } },
      active - callbackStart + 2,
    ),
    event(
      'FireAnimationFrame',
      callbackStart,
      'X',
      { data: { frame: 'page' } },
      active - callbackStart + 1,
    ),
    event('DrawingBuffer::prepareMailbox', active + 1, 'X'),
    event(
      'MainFrame.Draw',
      active + 1,
      'X',
      { main_frame_pipeline: { main_frame_id, last_begin_frame_id_during_first_draw: begin } },
      2,
    ),
    event('DrawFrame', active + 2, 'I', { frameSeqId: id, layerTreeId: 12 }),
    event('PipelineReporter', active - 2, 'b', {
      frame_reporter: {
        frame_source: 17,
        frame_sequence: id,
        layer_tree_host_id: 12,
        state: 'STATE_PRESENTED_ALL',
        has_missing_content: false,
      },
    }),
    event('AnimationFrame::Presentation', displayed, 'n', { id: 'a' + id, begin_frame_id: begin }),
    event('Display::FrameDisplayed', displayed),
  ];
}

const frames = [
  { frameId: 1, selectable: true },
  { frameId: 2, selectable: true },
];

const fixture = {
  shape: 'flat',
  n: 50000,
  sha256: '3e3a8583daa07fc14fa97df40252c725afe0618c38e2efebef6911f034b4864c',
};

function ground(id: string) {
  return { hit: { kind: 'container', id, fragmentId: 'p:' + id } };
}

const address = { chunk: 0, kind: 'nodes', row: 5 } as const;
const tower = { hit: { kind: 'node', address } };

it('requires the complete visible opening for the exact graph and projection', () => {
  const expected = openingReference(fixture, 'plan');
  const sample = {
    stage: 'overview',
    surface: { visible: true },
    probed: true,
    ground: ground('c0'),
    tower: { hit: { kind: 'node', address: null } },
    root: { minU: 0, minV: 0, minZ: 0, maxU: 467, maxV: 492, maxHeightZ: 0 },
    target: {
      bounds: { minU: 401, minV: 19, minZ: 0, maxU: 404, maxV: 21, maxHeightZ: 32 },
      address: null,
    },
    stats: { detail: 'summary' as const, visibleInstances: 1, submittedInstances: 341 },
  };
  expect(matchesOpening(sample, expected)).toBe(true);
  expect(() => openingReference({ ...fixture, sha256: 'different' }, 'plan')).toThrow();
  for (const change of [
    { stats: { ...sample.stats, submittedInstances: 2 } },
    { stats: { ...sample.stats, submittedInstances: 342 } },
    { stats: { ...sample.stats, visibleInstances: 2 } },
    { root: { ...sample.root, maxU: 100 } },
    { ground: { hit: null } },
    { ground: { hit: { ...sample.ground.hit, kind: 'node' } } },
    { ground: { hit: { ...sample.ground.hit, fragmentId: 'p:c1' } } },
    { surface: { visible: false } },
    { probed: false },
    { stage: 'ready' },
  ]) {
    expect(matchesOpening({ ...sample, ...change }, expected)).toBe(false);
  }
  const ready = { ...sample, stage: 'ready', tower, target: { ...sample.target, address } };
  expect(matchesOpening(ready, expected)).toBe(true);
  const landmarkAddress = { ...address, kind: 'landmarks' as const };
  const wrongTower = { hit: { ...tower.hit, address: landmarkAddress } };
  expect(matchesOpening({ ...ready, tower: wrongTower }, expected)).toBe(false);
  for (const invalid of [{}, { ...address, chunk: 1 }, { ...address, row: 6 }, landmarkAddress]) {
    expect(
      matchesOpening({ ...ready, target: { ...sample.target, address: invalid } }, expected),
    ).toBe(false);
  }
  for (const invalid of [{ ...address, chunk: -1 }, { ...address, row: 0.5 }, landmarkAddress]) {
    const target = { ...sample.target, address: invalid };
    const tower = { hit: { kind: 'node', address: invalid } };
    expect(matchesOpening({ ...ready, target, tower }, expected)).toBe(false);
  }
  expect(matchesOpening({ ...ready, ground: ground('c1') }, expected)).toBe(false);
  expect(matchesOpening(ready, { ...expected, readyRows: 342 })).toBe(false);
});

it('requires the root in overview and its coincident child in ready for both Zipf layouts', () => {
  for (const [n, sha256] of [
    [50000, '8e7306c2a2a45d38d0c96ed9c4c1400c3cf8e0f743afd6dcbf1cd83eb23c36ac'],
    [100000, 'f0b71ae2ef264e380a0635d7abab1573623c4a0c1b7de61bf797082df2c26541'],
  ] as const) {
    for (const mode of ['plan', 'isometric'] as const) {
      const expected = openingReference({ shape: 'zipf', n, sha256 }, mode);
      const otherMode = openingReference(
        { shape: 'zipf', n, sha256 },
        mode === 'plan' ? 'isometric' : 'plan',
      );
      const [maxU, maxV] = expected.root;
      const [minU, minV, w, h, maxHeightZ] = expected.peak;
      const bounds = { minU, minV, minZ: 0, maxU: minU + w, maxV: minV + h, maxHeightZ };
      for (const stage of ['overview', 'ready']) {
        const ready = stage === 'ready';
        const sample = {
          stage,
          surface: { visible: true },
          probed: true,
          root: { minU: 0, minV: 0, minZ: 0, maxU, maxV, maxHeightZ: 0 },
          target: { bounds, address: ready ? address : null },
          tower: ready ? tower : { hit: { kind: 'node', address: null } },
          stats: {
            detail: 'summary' as const,
            visibleInstances: ready ? expected.readyVisible : 1,
            submittedInstances: ready ? expected.readyRows : expected.overviewRows,
          },
        };
        expect(matchesOpening({ ...sample, ground: ground('c0') }, expected)).toBe(!ready);
        expect(matchesOpening({ ...sample, ground: ground('c1') }, expected)).toBe(ready);
        if (ready) {
          expect(matchesOpening({ ...sample, ground: ground('c1') }, otherMode)).toBe(false);
        }
        expect(matchesOpening({ ...sample, ground: ground('c2') }, expected)).toBe(false);
        expect(matchesOpening(sample, expected)).toBe(false);
      }
    }
  }
});

const worker = { stage: 'loading', installation: 1, execution: 'worker', at: 10.1 };
const main = { ...worker, execution: 'main', reason: 'Layout worker unavailable' };
const timeout = { ...main, reason: 'Layout worker startup timed out', at: 1005 };
const overview = { ...worker, stage: 'overview', execution: 'main', at: 1200 };
const ready = { ...overview, stage: 'ready', at: 1300 };

it('requires a one-second Worker startup timeout before switching to main', () => {
  const options = { execution: 'main', failure: 'timeout' } as const;
  // The timer can run while the Worker registers listeners before reporting loading.
  // Chromium may expose 999.9 ms since handoff with a fractional rounding error.
  const t0 = 5.100000381469727;
  const page = { t0, states: [worker, timeout, overview, ready] };
  expect(matchesTransport(page, options)).toBe(true);
  expect(matchesTransport({ ...page, t0: NaN }, options)).toBe(false);
  expect(
    matchesTransport({ t0: 0, states: [worker, { ...timeout, at: 1020 }, ready] }, options),
  ).toBe(true);
  for (const states of [
    [main, overview, ready],
    [worker, { ...timeout, reason: main.reason }, ready],
    [worker, { ...timeout, at: 1004.9 }, ready],
    [worker, { ...timeout, at: NaN }, ready],
    [worker, { ...timeout, installation: 2 }, ready],
    [timeout, worker, ready],
    [worker, overview, timeout, ready],
    [worker, timeout, { ...ready, at: 900 }],
    [worker, timeout, timeout, ready],
  ]) {
    expect(matchesTransport({ t0, states }, options)).toBe(false);
  }
});

it('keeps ordinary Worker, startup fallback and retry paths distinct', () => {
  const fallback = { t0: 0, states: [main, overview, ready] };
  const delayed = { t0: 0, states: [worker, timeout, ready] };
  for (const options of [
    { execution: 'main' },
    { execution: 'main', failure: 'factory' },
  ] as const) {
    expect(matchesTransport(fallback, options)).toBe(true);
    expect(matchesTransport(delayed, options)).toBe(false);
  }
  const workerReady = { ...ready, execution: 'worker' };
  const direct = { t0: 0, states: [worker, workerReady] };
  expect(matchesTransport(direct, { execution: 'worker' })).toBe(true);
  expect(matchesTransport(fallback, { execution: 'worker' })).toBe(false);
  const recovery = { execution: 'worker', failure: 'recovery' } as const;
  const lost = { ...worker, stage: 'failed', reason: 'Layout worker lost after transfer', at: 50 };
  const retry = { ...worker, installation: 2, at: 60 };
  const done = { ...workerReady, installation: 2 };
  expect(matchesTransport({ t0: 0, states: [worker, lost, retry, done] }, recovery)).toBe(true);
  for (const states of [
    direct.states,
    [worker, { ...lost, reason: main.reason }, retry, done],
    [worker, lost, worker, workerReady],
    [worker, lost, retry, workerReady],
    [worker, lost, retry, done, done],
  ]) {
    expect(matchesTransport({ t0: 0, states }, recovery)).toBe(false);
  }
});

function trace(t2: number, first = 240) {
  return [
    event('open/start', 0),
    ...frame(1, 220, first),
    ...frame(2, 235, t2),
    event('open/end', 300),
  ];
}

it('skips the visible frame whose targets have already changed', () => {
  expect(measurePresentation(trace(257), frames, false)).toMatchObject({
    durationMs: 257,
    frameId: 2,
    status: 'fail',
  });
  expect(measurePresentation(trace(257, 235), frames, false)).toMatchObject({ durationMs: 257 });
  expect(measurePresentation(trace(257, 233), frames, false)).toMatchObject({
    durationMs: 233,
    frameId: 1,
    status: 'pass',
  });
});

it('treats a display during the next draw as ambiguous until its target mark', () => {
  const delayed = (first: number) =>
    measurePresentation(
      [
        event('open/start', 0),
        ...frame(1, 220, first),
        ...frame(2, 242, 257, 235),
        event('open/end', 300),
      ],
      frames,
      false,
    );
  expect(delayed(240)).toMatchObject({
    status: 'unverified',
    intervals: [{ activeUntil: 235000, display: 240000 }, { active: 242000 }],
  });
  expect(delayed(235).status).toBe('unverified');
  expect(delayed(234)).toMatchObject({
    durationMs: 234,
    intervals: [
      { activeUntil: 235000, visibleUntil: 257000 },
      { callbackStart: 235000, active: 242000 },
    ],
    status: 'pass',
  });
  expect(delayed(242)).toMatchObject({ durationMs: 257, status: 'fail' });
});

it('requires a selectable frame strictly before 250 ms', () => {
  expect(measurePresentation(trace(250), frames, false).status).toBe('fail');
  expect(measurePresentation(trace(249), frames, false).status).toBe('pass');
  expect(
    measurePresentation(
      trace(249),
      frames.map((f) => ({ ...f, selectable: false })),
      false,
    ).status,
  ).toBe('unverified');
});

it('requires complete, unambiguous trace evidence for this surface and frame', () => {
  expect(measurePresentation(trace(243), frames, true).status).toBe('unverified');
  for (const name of [
    'AnimationFrame::Presentation',
    'PipelineReporter',
    'DrawFrame',
    'FireAnimationFrame',
    'Display::FrameDisplayed',
    'DrawingBuffer::prepareMailbox',
  ]) {
    const events = trace(243);
    const i = events.findIndex((e) => e.name === name);
    events.splice(i, 1);
    expect(measurePresentation(events, frames, false).status).toBe('unverified');
  }
  const events = trace(243);
  events.find((e) => e.name === 'AnimationFrame::Presentation')!.pid = 6;
  expect(measurePresentation(events, frames, false).status).toBe('unverified');
});

it('tracks the first real draw across missed display intervals by exact main frame ID', () => {
  const events = trace(257).map((e) => {
    if (e.name !== 'ProxyMain::BeginMainFrame' && e.name !== 'AnimationFrame') {
      return e;
    }
    if (e.ts !== 234000) {
      return e;
    }
    if (e.name === 'AnimationFrame') {
      return {
        ...e,
        args: {
          id: 'a2',
          animation_frame_timing_info: { begin_frame_id: { sequence_number: 0, source_id: 17 } },
        },
      };
    }
    return { ...e, args: { ...e.args, begin_frame_id: 0 } };
  });
  events.push(
    event('PipelineReporter', 230, 'b', {
      frame_reporter: {
        frame_source: 17,
        frame_sequence: 0,
        layer_tree_host_id: 12,
        state: 'STATE_PRESENTED_ALL',
        has_missing_content: false,
      },
    }),
  );
  expect(measurePresentation(events, frames, false)).toMatchObject({ durationMs: 257 });
  events.splice(
    events.findIndex((e) => e.name === 'MainFrame.Draw'),
    1,
  );
  expect(measurePresentation(events, frames, false).status).toBe('unverified');
});

it('accepts Viz presentation while MainFrame.Draw is still logging DrawFrame, but rejects pre-submission display', () => {
  const concurrent = [
    event('open/start', 0),
    ...frame(1, 220, 221.5),
    ...frame(2, 235, 236.5),
    event('open/end', 300),
  ];
  expect(measurePresentation(concurrent, frames, false)).toMatchObject({
    frameId: 1,
    durationMs: 221.5,
    status: 'pass',
  });
  const tooEarly = [
    event('open/start', 0),
    ...frame(1, 220, 220.5),
    ...frame(2, 235, 240),
    event('open/end', 300),
  ];
  expect(measurePresentation(tooEarly, frames, false)).toMatchObject({
    status: 'unverified',
    reason: 'Error: Incomplete presentation interval.',
  });
  const preActiveSub = trace(243).map((e) =>
    e.name === 'MainFrame.Draw' && e.ts === 221000 ? { ...e, ts: 219500, dur: 4000 } : e,
  );
  expect(measurePresentation(preActiveSub, frames, false)).toMatchObject({
    status: 'unverified',
    reason: 'Error: Incomplete presentation interval.',
  });
});

it.each([150, 300])('uses a strict %i ms limit for displayed 10k starts', (limit) => {
  function measure(display: number) {
    return measurePresentation(
      [event('open/start', 0), ...frame(1, 100, display), event('open/end', 400)],
      [frames[0]!],
      false,
      limit,
    );
  }
  expect(measure(limit).status).toBe('fail');
  expect(measure(limit - 0.001).status).toBe('pass');
});
