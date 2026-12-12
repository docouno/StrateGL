// @vitest-environment node
import { expect, it } from 'vitest';
import { presentation } from '../benchmark/pyramid-trace.js';

const thread = { pid: 3, tid: 4, ph: 'I' };
const animation = { ...thread, id2: { local: '0x1' }, args: { id: 'measured' } };
const shown = {
  ...animation,
  name: 'AnimationFrame::Presentation',
  ts: 100001,
  args: { ...animation.args, begin_frame_id: { source_id: 3, sequence_number: 14 } },
};
const drawn = [
  { ...thread, name: 'initial:start', ts: 1 },
  { ...animation, name: 'AnimationFrame', ph: 'b', ts: 40 },
  { ...thread, name: 'FireAnimationFrame', ts: 42, dur: 7 },
  { ...thread, name: 'initial:draw:5', ts: 45 },
  { ...animation, name: 'AnimationFrame', ph: 'e', ts: 50 },
];
const report = {
  frame_source: 3,
  frame_sequence: 14,
  state: 'STATE_PRESENTED_ALL',
  has_missing_content: false,
  checkerboarded_needs_raster: false,
  checkerboarded_needs_record: false,
};
function compositor(change = {}) {
  return {
    ...thread,
    name: 'PipelineReporter',
    tid: 7,
    ts: 37,
    args: { frame_reporter: { ...report, ...change } },
  };
}

it('links the submitted frame to its complete presentation in microseconds', () => {
  const earlier = { ...shown, ts: 51, args: { ...shown.args, id: 'unrelated' } };
  const events = [...drawn, earlier, shown, compositor(), compositor({ state: 'STATE_DROPPED' })];
  expect(presentation(events, 'initial', 5)).toMatchObject({ elapsedMs: 100, presentedUs: 100001 });
  expect(presentation(events, 'initial', 6)).toBeNull();
  expect(presentation([...events, shown], 'initial', 5)).toBeNull();
  expect(presentation([...drawn, earlier, compositor()], 'initial', 5)).toBeNull();
  expect(presentation([...drawn, { ...shown, pid: 1 }, compositor()], 'initial', 5)).toBeNull();
});

it('declines unlinked and incomplete compositor frames', () => {
  for (const change of [
    { has_missing_content: true },
    { checkerboarded_needs_raster: true },
    { checkerboarded_needs_record: true },
    { frame_sequence: 15 },
    { frame_source: 5 },
    { state: 'STATE_DROPPED' },
  ]) {
    expect(presentation([...drawn, shown, compositor(change)], 'initial', 5)).toBeNull();
  }
});
