import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import type { Engine, EngineStats } from 'strategl';
import { afterEach, expect, it } from 'vitest';
import { Controls } from './Controls.js';
import { PerfMonitor } from './perf-monitor.js';
import { preparePreset } from './scenes.js';
import type { WorkbenchSession } from './session.js';
import { defaultSettings, type Settings } from './settings.js';

afterEach(cleanup);

function makeFixture(routing: boolean) {
  const host = document.createElement('div');
  const monitor = new PerfMonitor();
  const preset = preparePreset(routing ? 'shared-corridors' : 'prisms-100');
  let highlighted: string | null = null;
  let stats: EngineStats = {
    backend: 'webgl2',
    pyramid: null,
    state: 'ready',
    error: null,
    gpuRenderer: null,
    viewMode: 'isometric',
    detail: 'full',
    visibleInstances: 4,
    submittedInstances: 10,
    detailTransition: null,
    edgeHighlight: null,
    requiredInstances: null,
    deferredExpansions: 0,
    dpr: 1,
    frameId: 0,
    frameAtMs: null,
    frameTimeMs: null,
    cpuFramePrepMs: null,
    chunkUploads: 0,
    previewChunkUploads: 0,
    attributeUploadBytes: 0,
    idle: true,
  };
  const calls: (string | null)[] = [];
  const engine = {
    get highlightedEdgeId() {
      return highlighted;
    },
    setEdgeHighlight(edgeId: string | null) {
      calls.push(edgeId);
      highlighted = edgeId;
    },
    getStats: () => stats,
  } as unknown as Engine;
  monitor.attach(engine, host);
  const maxInstances = preset.options.lod?.maxInstances ?? null;
  let sceneFrameId = 0;
  const session = {
    engine,
    setEdgeHighlight(edgeId: string | null) {
      engine.setEdgeHighlight(edgeId);
      return true;
    },
    get sceneFrameId() {
      return sceneFrameId;
    },
  } as unknown as WorkbenchSession;
  function markSceneReplaced() {
    highlighted = null;
    sceneFrameId = stats.frameId;
  }
  const settings: Settings = {
    ...defaultSettings,
    scene: routing ? 'shared-corridors' : 'prisms-100',
    drawer: 'controls',
  };
  async function present(edgeHighlight: EngineStats['edgeHighlight']) {
    stats = {
      ...stats,
      frameId: stats.frameId + 1,
      frameAtMs: (stats.frameId + 1) * 16,
      edgeHighlight,
    };
    await act(async () => {
      monitor.frame(maxInstances);
      await Promise.resolve();
    });
  }
  const source = { kind: 'placed', routes: routing ? preset.snapshot.edges : null } as const;
  return { monitor, session, source, settings, calls, present, markSceneReplaced };
}

it('hides edge controls when the active session has no routing enabled', () => {
  const { monitor, session, source, settings } = makeFixture(false);
  render(
    <Controls
      settings={settings}
      session={session}
      monitor={monitor}
      onChange={() => {}}
      onRun={() => {}}
      download={null}
      status={null}
      runButton={createRef()}
      backend="ready"
      source={source}
      onRevoke={() => {}}
      onReopen={() => {}}
    />,
  );
  expect(screen.queryByRole('group', { name: 'Highlight edge' })).toBeNull();
  expect(screen.queryByRole('checkbox', { name: 'Labels' })).toBeNull();
});

it('updates pressed state synchronously, announces waiting while lost, and disables controls on failure or disposal', async () => {
  const { monitor, session, source, settings, calls, present } = makeFixture(true);
  render(
    <Controls
      settings={settings}
      session={session}
      monitor={monitor}
      onChange={() => {}}
      onRun={() => {}}
      download={null}
      status={null}
      runButton={createRef()}
      backend="ready"
      source={source}
      onRevoke={() => {}}
      onReopen={() => {}}
    />,
  );
  const group = screen.getByRole('group', { name: 'Highlight edge' });
  const off = screen.getByRole('button', { name: 'Off' });
  const edgeA = screen.getByRole('button', { name: 'A' });
  const status = group.querySelector('[role="status"]')!;

  expect(off.getAttribute('type')).toBe('button');
  expect(edgeA.getAttribute('type')).toBe('button');
  expect(off.getAttribute('aria-pressed')).toBe('true');
  expect(status.textContent).toBe('Waiting for a frame.');

  // Clicking before a frame arrives updates aria-pressed immediately via highlightedEdgeId.
  fireEvent.click(edgeA);
  expect(calls).toEqual(['A']);
  expect(edgeA.getAttribute('aria-pressed')).toBe('true');
  expect(off.getAttribute('aria-pressed')).toBe('false');
  expect(status.textContent).toBe('Waiting for a frame.');

  await present({ edgeId: 'A', status: 'shown' });
  expect(status.textContent).toBe('A · tower.west → hall.west · shown');

  act(() => monitor.state('lost'));
  expect(edgeA.getAttribute('aria-pressed')).toBe('true');
  expect(off.getAttribute('aria-pressed')).toBe('false');
  expect(status.textContent).toBe('Waiting for a frame.');
  expect((edgeA as HTMLButtonElement).disabled).toBe(false);

  act(() => monitor.state('failed'));
  expect((off as HTMLButtonElement).disabled).toBe(true);
  expect((edgeA as HTMLButtonElement).disabled).toBe(true);
  expect(status.textContent).toBe('Renderer unavailable.');

  act(() => monitor.detach());
  expect((off as HTMLButtonElement).disabled).toBe(true);
  expect((edgeA as HTMLButtonElement).disabled).toBe(true);
  expect(status.textContent).toBe('Renderer unavailable.');
});

it('ignores stale frame edgeHighlight from a previous scene installation until the next frame arrives', async () => {
  const { monitor, session, source, settings, present, markSceneReplaced } = makeFixture(true);
  const view = render(
    <Controls
      settings={settings}
      session={session}
      monitor={monitor}
      onChange={() => {}}
      onRun={() => {}}
      download={null}
      status={null}
      runButton={createRef()}
      backend="ready"
      source={source}
      onRevoke={() => {}}
      onReopen={() => {}}
    />,
  );
  const group = screen.getByRole('group', { name: 'Highlight edge' });
  const off = screen.getByRole('button', { name: 'Off' });
  const edgeA = screen.getByRole('button', { name: 'A' });
  const status = group.querySelector('[role="status"]')!;

  fireEvent.click(edgeA);
  await present({ edgeId: 'A', status: 'shown' });
  expect(status.textContent).toBe('A · tower.west → hall.west · shown');

  // Simulate setScene() / benchmark restore before the new scene's first frame arrives.
  markSceneReplaced();
  view.rerender(
    <Controls
      settings={settings}
      session={session}
      monitor={monitor}
      onChange={() => {}}
      onRun={() => {}}
      download={null}
      status={null}
      runButton={createRef()}
      backend="ready"
      source={source}
      onRevoke={() => {}}
      onReopen={() => {}}
    />,
  );
  expect(off.getAttribute('aria-pressed')).toBe('true');
  expect(edgeA.getAttribute('aria-pressed')).toBe('false');
  expect(status.textContent).toBe('Waiting for a frame.');

  await present(null);
  expect(status.textContent).toBe('Choose an edge to trace its route.');
});
