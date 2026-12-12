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
  flyTo: vi.fn(),
  setViewMode: vi.fn(),
  setScene: vi.fn(),
  setLabels: vi.fn(),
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
  const session = openSession(host, settings, new PerfMonitor(), vi.fn());
  const result = vi.mocked(layoutGraph).mock.results[0]!.value as ReturnType<typeof layoutGraph>;
  const scene = session.scene;
  expect(scene).toBe(result.scene);
  expect(scene.placements.map((p) => p.entityId)).toEqual(['direct', 'inside', 'peer', 'marker']);
  expect([...specimenTargets(scene).values()]).toEqual(['direct', 'inside', 'marker']);
  expect(result.leaves[0]).toMatchObject({ id: 'b:root', spanU: 5, spanV: 6 });
  const snapshot = vi.mocked(runtime.mount).mock.calls[0]![1].scene;
  expect(snapshot).toBe(vi.mocked(packScene).mock.results[0]!.value);
  expect(snapshot.edges).toEqual(scene.edges);
  expect(snapshot.nodes[0]).toMatchObject({ id: 'direct', containerId: 'root' });
  const before = structuredClone(scene.placements);
  session.apply({ ...settings, mode: 'plan' });
  session.apply(settings);
  expect(session.scene).toBe(scene);
  expect(session.scene.placements).toEqual(before);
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

it('toggles names in place and respects the hidden state across scene changes', () => {
  const host = document.createElement('div');
  host.append(document.createElement('canvas'));
  const settings = parseSettings('?scene=labels-regions&labels=0&mode=plan');
  const session = openSession(host, settings, new PerfMonitor(), vi.fn());
  expect(vi.mocked(runtime.mount).mock.calls[0]![1]).toMatchObject({
    labels: [],
    lod: { maxInstances: 2048 },
  });
  session.apply({ ...settings, labels: true });
  session.apply(settings);
  expect(engine.setLabels.mock.calls).toEqual([
    [expect.arrayContaining([expect.objectContaining({ id: 'L', text: 'Bay' })])],
    [[]],
  ]);
  expect(engine.setScene).not.toHaveBeenCalled();
  expect(engine.interaction.clearSelection).not.toHaveBeenCalled();
  expect(engine.flyTo).toHaveBeenCalledTimes(1);
  expect(packScene).toHaveBeenCalledTimes(1);
  session.apply({ ...settings, scene: 'labels-sparse' });
  expect(engine.setScene.mock.calls[0]![1]).toEqual({ labels: [] });
  expect(engine.flyTo).toHaveBeenLastCalledWith({ centerU: 16, centerV: 8, zoom: 24 }, 0);
  session.dispose();
});
