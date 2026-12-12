import { expect, it } from 'vitest';
import { layoutGraph, packScene, type LayoutGraph } from '../src/layout.js';
import { COARSE, FULL, HIDDEN, OPEN, SUMMARY } from '../src/layout/detail.js';
import { createDetailTransition, type Cut } from '../src/runtime/detail-transition.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { drawProbe } from './lod-draws.js';
import { summaryGraph } from './summary-fixture.js';

function setup(graph: LayoutGraph = summaryGraph()) {
  const { scene } = layoutGraph(graph);
  const { binding, index } = drawProbe(packScene(scene));
  const camera = createViewportCamera({ mode: 'plan', widthCss: 640, heightCss: 420, zoom: 2 });
  const model = binding.overview!.model;
  const motion = createDetailTransition(index, model);
  function show(goal: Cut, now: number) {
    const step = motion.prepare(camera, goal, now, false);
    motion.commit(goal, step);
    return step;
  }
  return { camera, motion, show };
}

function cut(...levels: number[]): Cut {
  const level = Uint8Array.from(levels);
  return { level, active: levels.flatMap((v, i) => (v ? [i] : [])), requiredInstances: null };
}

// Layout preorder is R, B, A, then the two leaves of A.
const a = cut(SUMMARY, 0, 0, 0, 0);
const b = cut(OPEN, SUMMARY, SUMMARY, 0, 0);
const c = cut(OPEN, COARSE, OPEN, COARSE, COARSE);
const d = cut(OPEN, FULL, OPEN, FULL, FULL);

it.each([45, 90, 135])(
  'reverses the displayed blend after %i ms, even after missed frames',
  (ms) => {
    const { show } = setup();
    expect(show(a, -1)).toBeUndefined();
    expect(show(b, 0)?.weightB).toBe(0);
    const expected = { weightB: ms / 180, active: ms > 90 ? 'b' : 'a' };
    expect(show(b, ms)).toMatchObject(expected);
    expect(show(a, 500)).toMatchObject(expected);
    const next = { weightB: Math.fround((ms - 18) / 180), active: expected.active };
    expect(show(a, 518)).toMatchObject(next);
    expect(show(b, 600)).toMatchObject(next);
    expect(show(b, 801)).toBeUndefined();
  },
);

it('discards failed attempts without overwriting the displayed cut or its timestamp', () => {
  const { camera, motion, show } = setup();
  show(a, -1);
  show(b, 0);
  const shown = show(b, 135)!;
  for (const goal of [c, a, d, b]) {
    motion.prepare(camera, goal, 150, false);
  }
  expect(shown.a.level).toEqual(a.level);
  expect(shown.b.level).toEqual(b.level);
  expect(show(a, 200)).toMatchObject({ weightB: 0.75, active: 'b' });
  expect(show(a, 245)).toMatchObject({ weightB: 0.5, active: 'b' });
  expect(show(a, 246)?.active).toBe('a');
  expect(show(a, 335)).toBeUndefined();
});

it('replaces a pending third cut without restarting and carries time across the join', () => {
  const { show } = setup();
  show(a, -1);
  show(b, 0);
  show(b, 90);
  expect(show(c, 100)).toMatchObject({ weightB: 0.5, active: 'a' });
  expect(show(d, 130)?.elapsed).toBe(60);
  expect(show(d, 190)).toMatchObject({ weightB: 0, a, b: d });
  expect(show(d, 280)).toMatchObject({ weightB: 0.5, active: 'a', a, b: d });
  expect(show(d, 370)).toBeUndefined();

  show(b, 400);
  show(b, 535);
  expect(show(c, 548)?.elapsed).toBe(148);
  expect(show(c, 670)).toMatchObject({ weightB: 0.5, active: 'a', a: b, b: c });
  expect(show(c, 760)).toBeUndefined();
  show(a, 800);
  show(a, 845);
  show(d, 850);
  expect(show(d, 1200)).toBeUndefined();
});

it('drops an unused destination and finishes at a weight rounded to one', () => {
  const { show } = setup();
  show(a, 0);
  show(b, 10);
  expect(show(c, 40)).toMatchObject({ weightB: 0, a, b: c });
  expect(show(c, 219.999999)).toBeUndefined();
});

it('normalizes an open field when only the parent remains visible', () => {
  const { camera, show } = setup({
    containers: [
      { id: 'P', parentId: null },
      { id: 'L', parentId: 'P' },
      { id: 'R', parentId: 'P' },
    ],
    nodes: [],
    edges: [],
    landmarks: [],
  });
  const left = cut(OPEN, SUMMARY, HIDDEN);
  const field = cut(SUMMARY, HIDDEN, HIDDEN);
  camera.resize(64, 64);
  camera.flyTo({ centerU: 3.5, centerV: 3.5, zoom: 128 }, 0);
  show(left, 0);
  camera.flyTo({ centerU: 0.5, centerV: 0.5, zoom: 128 }, 0);
  expect(show(field, 1)).toBeUndefined();
  camera.flyTo({ centerU: 3.5, centerV: 3.5, zoom: 128 }, 0);
  expect(show(left, 2)?.elapsed).toBe(0);
  expect(show(left, 47)?.weightB).toBe(0.25);
  camera.flyTo({ centerU: 0.5, centerV: 0.5, zoom: 128 }, 0);
  expect(show(field, 48)).toBeUndefined();
});

it('fills incoming children on an open side even when the goal closes their parent', () => {
  const { show } = setup();
  const partial = cut(OPEN, HIDDEN, SUMMARY, HIDDEN, HIDDEN);
  show(partial, 0);
  // R is closed in A. The incoming B branch needs its own summary on the
  // open side. On reversal its new contents remain part of that side.
  const closing = show(a, 1)!;
  expect(closing.a.level).toEqual(b.level);
  expect(show(a, 46)?.weightB).toBe(0.25);
  expect(show(b, 47)).toMatchObject({ weightB: 0.25, active: 'a', a: b });
  expect(show(b, 92)).toBeUndefined();
  // A new child can also enter already expanded in the destination.
  const entering = setup();
  entering.show(partial, 100);
  const expanded = cut(OPEN, FULL, SUMMARY, HIDDEN, HIDDEN);
  expect(entering.show(expanded, 101)).toBeUndefined();
});

it('commits hysteresis with the goal and isolates rejected presentations', () => {
  const { scene } = layoutGraph(summaryGraph());
  const probe = drawProbe(packScene(scene));
  const camera = createViewportCamera({ mode: 'plan', widthCss: 640, heightCss: 420 });
  const pose = (zoom: number) => camera.flyTo({ centerU: 6, centerV: 6, zoom }, 0);
  const draw = probe.replay(camera, 1);
  pose(2.4);
  draw(0);
  pose(5);
  const start = draw(1);
  const published = start.view.level.slice();
  expect(start.view.detail).toBe('summary');
  expect(start.choice.level).toEqual(c.level);
  pose(0.01);
  draw(2, false);
  pose(12);
  draw(3, false);
  expect(start.view.level).toEqual(published);
  pose(2.75);
  const halfway = draw(91);
  expect(halfway.choice.level).toEqual(c.level);
  expect(halfway.view.level).toEqual(published);
  expect(halfway.blend?.weightB).toBe(0.5);
  expect(draw(181).view.detail).toBe('coarse');
});
