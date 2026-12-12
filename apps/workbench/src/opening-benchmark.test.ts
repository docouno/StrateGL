// @vitest-environment node
import { expect, it } from 'vitest';
import { measurePresentation } from '../benchmark/open-trace.js';

function event(name: string, ts: number, ph = 'I', args = {}, dur = 0) {
  return { name, ts: ts * 1000, pid: 3, tid: 4, ph, args, dur: dur * 1000 };
}

function frame(id: number, active: number, displayed: number) {
  const begin = { sequence_number: id, source_id: 17 };
  const main_frame_id = '98357181919001014' + id;
  return [
    event('open/frame/' + id, active),
    event('AnimationFrame', active - 1, 'b', {
      id: 'a' + id,
      animation_frame_timing_info: { begin_frame_id: begin },
    }),
    event(
      'ProxyMain::BeginMainFrame',
      active - 1,
      'X',
      { begin_frame_id: id, main_frame_pipeline: { main_frame_id } },
      3,
    ),
    event('FireAnimationFrame', active - 1, 'X', { data: { frame: 'page' } }, 2),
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
