// @vitest-environment node
import { expect, it } from 'vitest';
import { matchesOpening, openingReference } from '../benchmark/open-coverage.js';
import { measurePresentation } from '../benchmark/open-trace.js';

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

it('requires the complete visible opening for the exact graph and projection', () => {
  const expected = openingReference(fixture, 'plan');
  const sample = {
    stage: 'overview',
    surface: { visible: true },
    probed: true,
    root: { minU: 0, minV: 0, minZ: 0, maxU: 467, maxV: 492, maxHeightZ: 0 },
    target: {
      bounds: { minU: 401, minV: 19, minZ: 0, maxU: 404, maxV: 21, maxHeightZ: 32 },
      address: null,
    },
    stats: { detail: 'summary' as const, visibleInstances: 1, submittedInstances: 13505 },
  };
  expect(matchesOpening(sample, expected)).toBe(true);
  expect(matchesOpening(sample, openingReference(fixture, 'isometric'))).toBe(false);
  expect(() => openingReference({ ...fixture, sha256: 'different' }, 'plan')).toThrow();
  for (const change of [
    { stats: { ...sample.stats, submittedInstances: 2 } },
    { stats: { ...sample.stats, submittedInstances: 13506 } },
    { stats: { ...sample.stats, visibleInstances: 2 } },
    { root: { ...sample.root, maxU: 100 } },
    { surface: { visible: false } },
    { probed: false },
    { stage: 'ready' },
  ]) {
    expect(matchesOpening({ ...sample, ...change }, expected)).toBe(false);
  }
  const ready = { ...sample, stage: 'ready', target: { ...sample.target, address: { row: 5 } } };
  expect(matchesOpening(ready, expected)).toBe(true);
  expect(matchesOpening(ready, { ...expected, readyRows: 13506 })).toBe(false);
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
