import * as runtime from 'strategl';
import { layoutGraph, packScene } from 'strategl/layout';
import { expect, it, vi } from 'vitest';
import { PerfMonitor } from './perf-monitor';
import { specimenTargets } from './scenes';
import { openSession } from './session';
import { defaultSettings, parseSettings, serializeSettings } from './settings';

vi.mock(import('strategl/layout'), async (original) => {
  const layout = await original();
  return { ...layout, layoutGraph: vi.fn(layout.layoutGraph), packScene: vi.fn(layout.packScene) };
});

const engine = vi.hoisted(() => ({
  getStats: () => ({ state: 'ready' }),
  interaction: { clearSelection: vi.fn(), setFocus: vi.fn(), setHover: vi.fn() },
  fitBounds: vi.fn(),
  setViewMode: vi.fn(),
  setScene: vi.fn(),
  dispose: vi.fn(),
}));

vi.mock('strategl', async (original) => ({
  ...(await original<typeof runtime>()),
  mount: vi.fn(() => engine),
}));

it('prepares the nested preset once and reuses the same scene on projection changes', () => {
  const host = document.createElement('div');
  host.append(document.createElement('canvas'));
  const settings = parseSettings('?scene=nested-graph');
  expect(serializeSettings(settings)).toBe('?scene=nested-graph');
  const session = openSession(host, settings, new PerfMonitor(), vi.fn(), vi.fn());
  const result = vi.mocked(layoutGraph).mock.results[0]!.value as ReturnType<typeof layoutGraph>;
  const scene = session.scene!;
  expect(scene).toBe(result.scene);
  expect(scene.placements.map((p) => p.entityId)).toEqual(['direct', 'inside', 'peer', 'marker']);
  expect([...specimenTargets(scene).values()]).toEqual(['direct', 'inside', 'marker']);
  expect(result.leaves[0]).toMatchObject({ id: 'b:root', spanU: 5, spanV: 6 });
  const snapshot = vi.mocked(runtime.mount).mock.calls[0]![1].scene;
  expect(snapshot).toBe(vi.mocked(packScene).mock.results[0]!.value);
  if ('source' in snapshot) {
    throw new Error('Expected local snapshot');
  }
  expect(snapshot.edges).toEqual(scene.edges);
  expect(snapshot.nodes[0]).toMatchObject({ id: 'direct', containerId: 'root' });
  const before = structuredClone(scene.placements);
  session.apply({ ...settings, mode: 'plan' });
  session.apply(settings);
  expect(session.scene).toBe(scene);
  expect(session.scene!.placements).toEqual(before);
  expect(engine.setViewMode.mock.calls).toEqual([['plan'], ['isometric']]);
  expect(engine.setScene).not.toHaveBeenCalled();
  expect(engine.interaction.clearSelection).not.toHaveBeenCalled();
  expect(engine.interaction.setFocus).not.toHaveBeenCalled();
  expect(engine.interaction.setHover).not.toHaveBeenCalled();
  expect(layoutGraph).toHaveBeenCalledTimes(1);
  expect(packScene).toHaveBeenCalledTimes(1);
  expect(runtime.mount).toHaveBeenCalledTimes(1);
  session.apply({ ...defaultSettings, scene: 'prisms-100' });
  session.apply(settings);
  expect(engine.setScene).toHaveBeenCalledTimes(2);
  expect(engine.interaction.clearSelection).toHaveBeenCalledTimes(2);
  expect(engine.interaction.setFocus.mock.calls).toEqual([[null], [null]]);
  expect(engine.interaction.setHover.mock.calls).toEqual([[null], [null]]);
  expect(layoutGraph).toHaveBeenCalledTimes(2);
  expect(session.scene).toEqual(scene);
  session.dispose();
});
