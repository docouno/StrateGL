import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  mount,
  type Engine,
  type PlanDiagram,
  type RenderBackendState,
  type SceneOptions,
  type SceneSnapshot,
} from 'strategl';
import { refundExample as a } from './mermaid-source.js';
import { PerfMonitor } from './perf-monitor.js';
import { openSession, type SourceState } from './session.js';
import { parseSettings } from './settings.js';
import { Workbench } from './Workbench.js';

vi.mock(import('strategl'), async (original) => ({
  ...(await original()),
  mount: vi.fn<typeof mount>(),
}));

const original = location.href;
const query = '?scene=mermaid-flowchart&drawer=controls';
const renamed = a.replace('No|', 'Check|').replace('Issue refund', 'Confirm refund');
const inserted = a.replace('C[Issue refund]', 'X[Check order]\n  X --> C[Issue refund]');

afterEach(() => {
  cleanup();
  vi.mocked(mount).mockReset();
  delete window.__observeWorkbench;
  history.replaceState(null, '', original);
});

function renderer() {
  let options: Parameters<typeof mount>[1];
  let frameId = 0;
  let state: RenderBackendState = 'ready';
  const targets = new Map<
    string,
    | { kind: 'container'; storage?: 'snapshot'; geometryRevision?: number; fragmentIds?: string[] }
    | { kind: 'node'; containerId: string }
  >();
  const scenes: Array<string | number | undefined> = [];
  const highlight = vi.fn();
  const setPreviews = vi.fn();
  const flyTo = vi.fn();
  const setTheme = vi.fn();
  const interaction = {
    subscribe: () => () => {},
    selection: ['A'],
    select: vi.fn<(id: string) => void>(),
    focusedId: 'A' as string | null,
    hoveredId: 'A' as string | null,
    clearSelection() {
      this.selection = [];
    },
    setFocus(id: string | null) {
      this.focusedId = id;
    },
    setHover(id: string | null) {
      this.hoveredId = id;
    },
    getTarget: vi.fn((id: string) =>
      targets.has(id)
        ? {
            ...targets.get(id),
            storage: 'snapshot',
            bounds: { minU: 0, minV: 0, maxU: 3, maxV: 1 },
          }
        : null,
    ),
  };
  interaction.select.mockImplementation((id) => {
    interaction.selection = [id];
  });
  let placement: object | null = null;
  function install(
    scene: PlanDiagram | SceneSnapshot | null,
    settings?: SceneOptions,
  ): object | void {
    placement = settings?.placement ? {} : null;
    targets.clear();
    if (!scene) {
      interaction.selection = [];
      interaction.focusedId = null;
      interaction.hoveredId = null;
      return;
    }
    if ('steps' in scene) {
      targets.set(scene.containerId, { kind: 'container' });
      for (const { id } of scene.steps) {
        targets.set(id, { kind: 'node', containerId: scene.containerId });
      }
    } else {
      for (const { id } of scene.containers) {
        const fragmentIds = scene.fragments
          .filter((fragment) => fragment.logicalContainerId === id)
          .map((fragment) => fragment.fragmentId);
        targets.set(id, {
          kind: 'container',
          storage: 'snapshot',
          geometryRevision: scene.geometryRevision,
          fragmentIds,
        });
      }
    }
    if (placement) {
      settings?.placement?.onInstall?.(placement as never);
      return placement;
    }
  }
  const setScene = vi.fn(install);
  window.__observeWorkbench = (event) => {
    if (event.type === 'scene') {
      scenes.push(event.revision);
    }
  };
  vi.mocked(mount).mockImplementation((host, initial) => {
    host.append(document.createElement('canvas'));
    options = initial;
    install(initial.scene as PlanDiagram, initial);
    return {
      getStats: () => ({ state, frameId, frameAtMs: null, idle: true }),
      project: (u: number) => ({ x: u * 48, y: 0 }),
      interaction,
      get placement() {
        return placement;
      },
      flyTo,
      setScene,
      setDiagramHighlight: highlight,
      setPreviews,
      fitBounds() {},
      setViewMode() {},
      setLabelsVisible() {},
      setTheme,
      setReducedMotion() {},
      dispose() {},
    } as unknown as Engine;
  });
  return {
    scenes,
    setScene,
    install,
    interaction,
    targets,
    highlight,
    setPreviews,
    flyTo,
    setTheme,
    state(next: RenderBackendState) {
      state = next;
      options.onStateChange!(next);
    },
    frame(id = frameId + 1) {
      frameId = id;
      options.onFrame!(id);
    },
  };
}

function button(name: string) {
  return screen.getByRole<HTMLButtonElement>('button', { name });
}

async function editor() {
  const mock = renderer();
  history.replaceState(null, '', query);
  render(<Workbench />);
  const field = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Mermaid source' });
  Object.defineProperty(field, 'scrollIntoView', { value: vi.fn() });
  const drawerBounds = vi
    .spyOn(screen.getByRole('complementary'), 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(1000, 0, 350, 720));
  return {
    ...mock,
    drawerBounds,
    field,
    input(text: string) {
      fireEvent.change(field, { target: { value: text } });
    },
    apply() {
      fireEvent.click(button('Apply'));
    },
    notice() {
      return document.querySelector('.plan-notice')?.textContent;
    },
  };
}

it('keeps the previous sheet and commands on a rejected edit, even with identical step IDs', async () => {
  const app = await editor();
  expect(button('Apply').disabled).toBe(true);
  expect(app.notice()).toMatch(/Installed revision 1.*Waiting/);
  act(() => app.frame());
  expect(app.notice()).toBeUndefined();
  fireEvent.click(button('No → C'));
  app.input(renamed);
  expect(app.setScene).not.toHaveBeenCalled();
  expect(app.notice()).toBe('Unapplied draft. Showing revision 1.');
  app.setScene.mockImplementationOnce(() => {
    throw new RangeError('Rejected geometry');
  });
  app.apply();
  expect(app.scenes).toEqual([1]);
  expect(app.flyTo).toHaveBeenCalledOnce();
  expect(app.notice()).toBe('Draft rejected. Showing revision 1.');
  expect(screen.getByRole('alert').textContent).toContain('Rejected geometry');
  expect(document.activeElement).toBe(app.field);
  expect(button('No → C').getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(button('Yes → D'));
  expect(app.highlight).toHaveBeenLastCalledWith(['A:B', 'B:D', 'D:E']);
  app.apply();
  expect(app.scenes).toEqual([1, 3]);
  expect(app.notice()).toMatch(/Installed revision 3/);
  expect(button('Clear').getAttribute('aria-pressed')).toBe('true');
  expect(button('Apply').disabled).toBe(true);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('keeps new input received while the current sheet accepts a path', async () => {
  const app = await editor();
  app.highlight.mockImplementationOnce(() => app.input(inserted));
  fireEvent.click(button('Yes → D'));
  expect(app.field.value).toBe(inserted);
  expect(button('Apply').disabled).toBe(false);
  expect(button('Yes → D').getAttribute('aria-pressed')).toBe('true');
  app.apply();
  expect(app.scenes).toEqual([1, 2]);
});

it.each(['theme', 'history'] as const)(
  'keeps the active draft editable while applying a %s change',
  async (change) => {
    const app = await editor();
    app.input(renamed);
    app.setTheme.mockImplementationOnce(() => app.input(inserted));
    if (change === 'theme') {
      fireEvent.click(button('Light'));
    } else {
      history.replaceState(null, '', query + '&night=0');
      fireEvent.popState(window);
    }
    expect(app.field.value).toBe(inserted);
    app.apply();
    expect(button('Check order · X')).toBeTruthy();
  },
);

it('retains the draft but retires commands if a theme change revokes the sheet', async () => {
  const app = await editor();
  app.input(inserted);
  app.setTheme.mockImplementationOnce(() => app.install(null));
  fireEvent.click(button('Light'));
  expect(screen.queryByRole('group', { name: 'Trace path' })).toBeNull();
  expect(button('Run benchmark').disabled).toBe(true);
  const copy = screen.getByRole<HTMLTextAreaElement>('textbox');
  expect(copy.readOnly).toBe(true);
  expect(copy.value).toBe(inserted);
});

it.each(['accepted', 'rejected', 'withdrawn'] as const)(
  'keeps newer input when the pending edit is %s',
  async (outcome) => {
    const app = await editor();
    app.input(renamed);
    app.setScene.mockImplementationOnce((next) => {
      app.input(outcome === 'withdrawn' ? a : inserted);
      if (outcome === 'rejected') {
        throw new Error('Rejected geometry');
      }
      app.install(outcome === 'withdrawn' ? null : next);
    });
    app.apply();
    if (outcome === 'withdrawn') {
      const copy = screen.getByRole<HTMLTextAreaElement>('textbox');
      expect(copy.readOnly).toBe(true);
      expect(copy.value).toBe(a);
      return;
    }
    expect(app.scenes).toEqual(outcome === 'accepted' ? [1, 2] : [1]);
    expect(app.field.value).toBe(inserted);
    expect(app.field.getAttribute('aria-invalid')).toBe('false');
    expect(button('Apply').disabled).toBe(false);
    app.apply();
    expect(button('Check order · X')).toBeTruthy();
    expect(button('Apply').disabled).toBe(true);
  },
);

it('keeps input from the mounted field when Apply returns focus to the surface', async () => {
  const app = await editor();
  const surface = document.querySelector('canvas')!.parentElement!;
  surface.tabIndex = -1;
  app.input(renamed);
  surface.addEventListener('focus', () => app.input(inserted), { once: true });
  app.apply();
  expect(app.scenes).toEqual([1, 2]);
  expect(button('Confirm refund · C')).toBeTruthy();
  expect(app.field.value).toBe(inserted);
  expect(button('Apply').disabled).toBe(false);
  app.apply();
  expect(button('Check order · X')).toBeTruthy();
});

it('withdraws an applied sheet revoked as the surface receives focus', async () => {
  const app = await editor();
  const surface = document.querySelector('canvas')!.parentElement!;
  surface.tabIndex = -1;
  app.input(renamed);
  surface.addEventListener('focus', () => app.install(null), { once: true });
  app.apply();
  expect(app.notice()).toBe('Diagram unavailable.');
  expect(button('Run benchmark').disabled).toBe(true);
  const copy = screen.getByRole<HTMLTextAreaElement>('textbox');
  expect(copy.readOnly).toBe(true);
  expect(copy.value).toBe(renamed);
});

it.each(['theme', 'navigation'])(
  'keeps a %s change from blur on the incoming visit',
  async (action) => {
    const app = await editor();
    function navigate(scene: string) {
      history.replaceState(null, '', '?scene=' + scene + '&drawer=controls');
      fireEvent.popState(window);
    }
    app.field.focus();
    app.field.addEventListener(
      'blur',
      () => {
        if (action === 'theme') {
          fireEvent.click(button('Light'));
        } else {
          navigate('routed-plan');
        }
      },
      { once: true },
    );
    navigate('drakon');
    const { scene, night } = parseSettings(location.search);
    expect(scene).toBe(action === 'theme' ? 'drakon' : 'routed-plan');
    expect(app.scenes).toEqual([1, action === 'theme' ? 'Before' : 'A']);
    expect(night).toBe(action !== 'theme');
    expect(button('Light').getAttribute('aria-pressed')).toBe(String(!night));
  },
);

it('keeps the incoming map actions when a withdrawn editor navigates on blur', async () => {
  const app = await editor();
  app.field.focus();
  app.field.addEventListener(
    'blur',
    () => {
      fireEvent.change(screen.getByLabelText('Scene preset'), {
        target: { value: 'shared-corridors' },
      });
    },
    { once: true },
  );
  app.interaction.select.mockImplementationOnce(() => app.install(null));
  fireEvent.click(button('Issue refund · C'));
  expect(app.targets.has('upper')).toBe(true);
  expect(button('Run benchmark').disabled).toBe(false);
  expect(screen.getByRole('group', { name: 'Highlight edge' })).toBeTruthy();
});

it('applies a draft on the current document during a display change', async () => {
  const app = await editor();
  app.input(renamed);
  app.setTheme.mockImplementationOnce(() => app.apply());
  fireEvent.click(button('Light'));
  expect(app.scenes).toEqual([1, 2]);
  expect(button('Confirm refund · C')).toBeTruthy();
  expect(button('Apply').disabled).toBe(true);
});

it('adopts a published candidate after a notification throws and ignores nested Apply', async () => {
  const app = await editor();
  fireEvent.click(button('Yes → D'));
  app.input(renamed);
  app.setScene.mockImplementationOnce((next) => {
    app.install(next);
    app.apply();
    throw new Error('test listener');
  });
  app.apply();
  expect(app.setScene).toHaveBeenCalledOnce();
  expect(app.scenes).toEqual([1, 2]);
  expect(screen.getByRole('alert').textContent).toMatch(/Notification failed.*test listener/);
  expect(app.field.getAttribute('aria-invalid')).toBe('false');
  act(() => app.frame());
  expect(app.notice()).toBe('Notification failed. Showing revision 2.');
  expect(button('Clear').getAttribute('aria-pressed')).toBe('true');
  expect(button('Confirm refund · C')).toBeTruthy();
  fireEvent.click(button('Check → C'));
  expect(app.highlight).toHaveBeenLastCalledWith(['A:B', 'B:C', 'C:E']);
  fireEvent.click(button('Close panel'));
  expect(app.notice()).toBe('Notification failed. Showing revision 2.');
});

it('checks publication even when the thrown value has no readable message', async () => {
  const app = await editor();
  app.input(renamed);
  app.setScene.mockImplementationOnce((next) => {
    app.install(next);
    throw Object.defineProperty(new Error(), 'message', {
      get() {
        throw new Error('Unreadable message');
      },
    });
  });
  app.apply();
  expect(app.scenes).toEqual([1, 2]);
  expect(screen.getByRole('alert').textContent).toBe('Notification failed. No details available.');
  expect(button('Check → C')).toBeTruthy();
  expect(button('Apply').disabled).toBe(true);
});

it('keeps a rejected draft distinct from a pending frame across loss and restoration', async () => {
  const app = await editor();
  act(() => app.frame());
  app.input(inserted);
  app.apply();
  fireEvent.click(button('No → X'));
  expect(app.highlight).toHaveBeenLastCalledWith(['A:B', 'B:X', 'X:C', 'C:E']);
  app.input(inserted + '\n%% unsupported');
  app.interaction.getTarget.mockClear();
  app.apply();
  expect(app.interaction.getTarget).not.toHaveBeenCalled();
  expect(app.scenes).toEqual([1, 2]);
  expect(app.setScene).toHaveBeenCalledOnce();
  const alert = screen.getByRole('alert');
  expect(alert.textContent).toContain('Line 8.');
  expect(app.field.getAttribute('aria-invalid')).toBe('true');
  expect(app.field.getAttribute('aria-describedby')).toBe(alert.id);
  expect(app.notice()).toMatch(/Draft rejected.*Installed revision 2.*Waiting/);
  for (const state of ['lost', 'pending'] as const) {
    act(() => app.state(state));
    expect(button('Apply').matches(':disabled')).toBe(true);
    expect(app.notice()).toMatch(/Draft rejected.*Image unavailable/);
  }
  act(() => app.state('ready'));
  act(() => app.frame(1));
  expect(app.notice()).toMatch(/Installed revision 2.*Waiting/);
  act(() => app.frame(2));
  expect(app.notice()).toBe('Draft rejected. Showing revision 2.');
  expect(button('No → X').getAttribute('aria-pressed')).toBe('true');
  act(() => app.state('lost'));
  act(() => app.state('ready'));
  expect(app.notice()).toMatch(/Waiting/);
  app.input(inserted);
  expect(button('Apply').disabled).toBe(true);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(app.field.getAttribute('aria-invalid')).toBe('false');
  expect(app.field.hasAttribute('aria-describedby')).toBe(false);
  act(() => app.state('failed'));
  expect(app.notice()).toBe('Diagram unavailable.');
  expect(screen.queryByRole('group', { name: 'Trace path' })).toBeNull();
});

it.each(['neither', 'both', 'node', 'failed'] as const)(
  'withdraws commands and keeps the text when installation returns %s',
  async (outcome) => {
    const app = await editor();
    app.input(renamed);
    app.setScene.mockImplementationOnce((next) => {
      app.install(next);
      if (outcome === 'failed') {
        app.state('failed');
      }
      if (outcome === 'both') {
        app.targets.set('mermaid:1', { kind: 'container' });
      }
      if (outcome === 'node') {
        app.targets.set('mermaid:2', { kind: 'node', containerId: 'other' });
      }
      if (outcome === 'neither') {
        app.targets.delete('mermaid:2');
      }
    });
    app.apply();
    expect(app.scenes).toEqual([1]);
    expect(app.notice()).toBe('Diagram unavailable.');
    expect(button('Run benchmark').disabled).toBe(true);
    expect(screen.queryByRole('group', { name: 'Trace path' })).toBeNull();
    const field = screen.getByRole<HTMLTextAreaElement>('textbox');
    expect(field.readOnly).toBe(true);
    expect(field.value).toBe(renamed);
    if (outcome !== 'failed') {
      expect(app.targets.has('A')).toBe(true);
      fireEvent.change(screen.getByLabelText('Scene preset'), {
        target: { value: 'spatial-summaries' },
      });
      expect(app.targets.has('A')).toBe(true);
      expect(app.interaction).toMatchObject({ selection: [], focusedId: null, hoveredId: null });
    }
  },
);

it.each(['installed', 'revoked'])(
  'leaves the %s sheet without notifying its interaction listeners',
  async (state) => {
    const app = await editor();
    if (state === 'revoked') {
      app.input(renamed);
      app.setScene.mockImplementationOnce(() => app.install(null));
      app.apply();
    }
    const clear = vi.spyOn(app.interaction, 'clearSelection');
    const focus = vi.spyOn(app.interaction, 'setFocus');
    const hover = vi.spyOn(app.interaction, 'setHover');
    fireEvent.change(screen.getByLabelText('Scene preset'), {
      target: { value: 'spatial-summaries' },
    });
    expect(app.targets.has('A')).toBe(true);
    expect(app.targets.has('mermaid:1')).toBe(false);
    expect(clear).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
    expect(hover).not.toHaveBeenCalled();
    expect(app.interaction).toMatchObject({ selection: [], focusedId: null, hoveredId: null });
  },
);

it.each(['selection', 'focus'])(
  'stops a step command when %s opens a map with the same ID',
  async (event) => {
    const app = await editor();
    const navigate = () => {
      history.replaceState(null, '', '?scene=spatial-summaries&drawer=controls');
      fireEvent.popState(window);
    };
    if (event === 'selection') {
      app.interaction.select.mockImplementationOnce(navigate);
    } else {
      vi.spyOn(app.interaction, 'setFocus').mockImplementationOnce(navigate);
    }
    fireEvent.click(button('Request refund · A'));
    expect(screen.getByLabelText<HTMLSelectElement>('Scene preset').value).toBe(
      'spatial-summaries',
    );
    expect(app.targets.has('A')).toBe(true);
    expect(app.interaction.focusedId).toBeNull();
    expect(app.flyTo).toHaveBeenCalledOnce();
  },
);

it.each(['selection', 'focus'])(
  'withdraws commands and keeps the text when %s revokes the sheet',
  async (event) => {
    const app = await editor();
    app.input(renamed);
    const revoke = () => app.install(null);
    if (event === 'selection') {
      app.interaction.select.mockImplementationOnce(revoke);
    } else {
      vi.spyOn(app.interaction, 'setFocus').mockImplementationOnce(revoke);
    }
    fireEvent.click(button('Issue refund · C'));
    expect(app.flyTo).toHaveBeenCalledOnce();
    expect(app.notice()).toBe('Diagram unavailable.');
    expect(screen.queryByRole('group', { name: 'Trace path' })).toBeNull();
    expect(button('Run benchmark').disabled).toBe(true);
    const field = screen.getByRole<HTMLTextAreaElement>('textbox');
    expect(field.readOnly).toBe(true);
    expect(field.value).toBe(renamed);
  },
);

it.each(['selection', 'focus'])(
  'finishes a step change when a listener throws after %s',
  async (event) => {
    const app = await editor();
    act(() => app.frame());
    app.input(renamed);
    if (event === 'selection') {
      app.interaction.select.mockImplementationOnce((id) => {
        app.interaction.selection = [id];
        throw new Error('test selection');
      });
    } else {
      vi.spyOn(app.interaction, 'setFocus').mockImplementationOnce((id) => {
        app.interaction.focusedId = id;
        throw new Error('test focus');
      });
    }
    fireEvent.click(button('Issue refund · C'));
    expect(app.interaction).toMatchObject({ selection: ['C'], focusedId: 'C' });
    expect(app.flyTo).toHaveBeenCalledTimes(2);
    expect(app.notice()).toBe('Notification failed. Unapplied draft. Showing revision 1.');
    expect(screen.getByRole('alert').textContent).toContain('test ' + event);
    expect(app.field.getAttribute('aria-invalid')).toBe('false');
  },
);

it('applies history settings during publication without fitting the outgoing sheet', async () => {
  const app = await editor();
  app.drawerBounds.mockReturnValue(new DOMRect(0, 0, 350, 720));
  app.input(renamed);
  app.setScene.mockImplementationOnce((next) => {
    app.install(next);
    history.replaceState(null, '', query + '&night=0');
    fireEvent.popState(window);
  });
  app.apply();
  expect(app.scenes).toEqual([1, 2]);
  expect(app.flyTo).toHaveBeenCalledTimes(2);
  expect(new URLSearchParams(location.search).get('drawer')).toBe('controls');
  fireEvent.click(button('Dark'));
  expect(app.setTheme.mock.calls).toEqual([
    ['light', false],
    ['dark', false],
  ]);
});

it('lets navigation inside setScene supersede an edit', async () => {
  const app = await editor();
  app.input(renamed);
  app.setScene.mockImplementationOnce((next) => {
    app.install(next);
    history.replaceState(null, '', '?scene=routed-plan&drawer=controls');
    fireEvent.popState(window);
    throw new Error('old notification');
  });
  app.apply();
  expect(app.scenes).toEqual([1, 'A']);
  expect(button('Switch to B')).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

function directSession() {
  const app = renderer();
  const settings = parseSettings(query);
  const changes: SourceState[] = [];
  const session = openSession(
    document.createElement('div'),
    settings,
    new PerfMonitor(),
    () => {},
    (next) => changes.push(next),
    vi.fn(),
  );
  // Retain the last issued commands even when the session withdraws them.
  function plan() {
    const current = changes.findLast((s) => s?.kind === 'diagram');
    if (!current || !('branch' in current)) {
      throw new Error('Expected a flowchart');
    }
    return current.plan;
  }
  return { app, session, settings, changes, plan };
}

it('withdraws grid commands if reopening the same map fails after leaving a sheet', () => {
  const { app, session, changes } = directSession();
  try {
    const grid = parseSettings('?scene=placement');
    session.apply(grid, 'navigate');
    expect(changes.at(-1)).toMatchObject({ kind: 'placed', placement: { blocked: false } });
    app.setScene.mockImplementation((next) => {
      if (next) {
        throw new Error('Rejected grid');
      }
      app.install(null);
    });
    session.apply(grid, 'reopen');
    expect(changes.at(-1)).toMatchObject({
      kind: 'unavailable',
      error: 'Scene unavailable. Rejected grid',
    });
    expect(app.targets.size).toBe(0);
  } finally {
    session.dispose();
  }
});

it('keeps new specimen windows when the old drawer finishes closing', async () => {
  const { app, session } = directSession();
  const view = {
    key: 'first',
    specimenId: 'node',
    mode: 'plan' as const,
    rectCss: { x: 640, y: 0, width: 80, height: 80 },
  };
  try {
    session.setPreviews([view]);
    session.setPreviews([]);
    session.setPreviews([{ ...view, key: 'second' }]);
    await Promise.resolve();
    expect(app.setPreviews).toHaveBeenCalledTimes(2);
    expect(session.previewEdge(1)).toBe(640);
    session.setPreviews([]);
    await Promise.resolve();
    expect(app.setPreviews).toHaveBeenLastCalledWith([]);
    expect(session.previewEdge(1)).toBe(Infinity);
  } finally {
    session.dispose();
  }
});

it('preserves the unsaved flowchart draft as unavailable when the engine is disposed', () => {
  const { app, session, changes } = directSession();
  try {
    session.updateDraft(inserted);
    app.state('disposed');
    expect(changes.at(-1)).toEqual({ kind: 'unavailable', text: inserted });
  } finally {
    session.dispose();
  }
});

it.each(['scene', 'frame', 'state', 'previews'] as const)(
  'withdraws the document when the %s observer revokes the edited sheet',
  (phase) => {
    const { app, session, changes, plan } = directSession();
    try {
      session.updateDraft(inserted);
      window.__observeWorkbench = (event) => {
        if (event.type === phase) {
          app.install(null);
        }
      };
      session.editPlan(plan());
      if (phase === 'frame') {
        app.frame();
      } else if (phase === 'state') {
        app.state('lost');
        app.state('ready');
      } else if (phase === 'previews') {
        session.setPreviews([]);
      }
      expect(changes.at(-1)).toEqual({ kind: 'unavailable', text: inserted });
      app.setPreviews.mockClear();
      session.setPreviews([]);
      expect(app.setPreviews).not.toHaveBeenCalled();
      expect(changes).not.toContainEqual(expect.objectContaining({ shown: true }));
      session.tracePlan(plan(), 0);
      expect(app.highlight).not.toHaveBeenCalled();
    } finally {
      session.dispose();
    }
  },
);

it('preserves the draft through loading and failure of a map outside the preset', async () => {
  const { app, session, changes } = directSession();
  try {
    const notify = vi.mocked(mount).mock.calls[0]![1].onPyramidStateChange!;
    session.updateDraft(inserted);
    app.install(null);
    notify({ state: 'loading', error: null });
    await Promise.resolve();
    expect(changes.at(-1)).toEqual({ kind: 'unavailable', text: inserted });
    notify({ state: 'error', error: new Error('Map failed') });
    expect(changes.at(-1)).toEqual({ kind: 'unavailable', text: inserted });
    expect(changes.map((source) => source?.kind)).not.toContain('precomputed');
  } finally {
    session.dispose();
  }
});

it('checks the live sheet before a trace can run inside an interaction callback', () => {
  const { app, session, changes, plan } = directSession();
  try {
    app.frame();
    session.updateDraft(renamed);
    app.install(null);
    session.tracePlan(plan(), 0);
    expect(app.highlight).not.toHaveBeenCalled();
    expect(changes.at(-1)).toEqual({ kind: 'unavailable', text: renamed });
  } finally {
    session.dispose();
  }
});

it('does not poll targets on ordinary frames after confirming the sheet', () => {
  const { app, session, changes } = directSession();
  try {
    app.frame();
    expect(changes.at(-1)).toMatchObject({ shown: true });
    app.interaction.getTarget.mockClear();
    app.frame();
    app.frame();
    expect(app.interaction.getTarget).not.toHaveBeenCalled();
  } finally {
    session.dispose();
  }
});

it('never confirms a different document or a benchmark frame, including between samples', () => {
  const { app, session, settings, changes, plan } = directSession();
  try {
    session.updateDraft(inserted);
    session.editPlan(plan());
    session.updateDraft(renamed);
    window.__observeWorkbench = (event) => {
      if (event.type === 'frame') {
        session.editPlan(plan());
      }
    };
    app.frame();
    expect(changes.at(-1)).toMatchObject({ shown: false, plan: { revision: 3 } });
    delete window.__observeWorkbench;
    const stop = session.subscribeState(() => {});
    const end = session.subscribeFrame(() => {});
    app.frame();
    end();
    app.frame();
    expect(changes.at(-1)).toMatchObject({ shown: false });
    stop();
    session.apply(settings, 'restore');
    expect(changes.at(-1)).toMatchObject({ shown: false, plan: { revision: 3 } });
    app.frame();
    expect(changes.at(-1)).toMatchObject({ shown: true });
  } finally {
    session.dispose();
  }
});

it.each(['refused', 'failed', 'failed after refusal'] as const)(
  'keeps the draft readable when restoring the sheet is %s',
  (outcome) => {
    const { app, session, settings, changes, plan } = directSession();
    try {
      session.updateDraft(inserted);
      app.targets.clear();
      app.setScene.mockImplementationOnce(() => {
        if (outcome === 'failed') {
          app.state('failed');
        }
        throw new Error('test restore');
      });
      if (outcome === 'failed') {
        session.apply(settings, 'restore');
        expect(changes.at(-1)).toEqual({ kind: 'unavailable', text: inserted });
      } else {
        expect(() => session.apply(settings, 'restore')).toThrow('test restore');
        expect(changes.at(-1)).toMatchObject({
          kind: 'restore-failed',
          saved: { draft: inserted },
        });
        expect(app.setScene).toHaveBeenLastCalledWith(null);
      }
      session.tracePlan(plan(), 0);
      expect(app.highlight).not.toHaveBeenCalled();
      expect(app.scenes).toEqual([1]);
      if (outcome === 'refused') {
        app.setScene.mockImplementationOnce(() => {
          throw new Error('test retry');
        });
        expect(() => session.apply(settings, 'reopen')).toThrow('test retry');
        session.apply(settings, 'reopen');
        expect(changes.at(-1)).toMatchObject({
          kind: 'diagram',
          draft: inserted,
          plan: { revision: 1 },
        });
      } else {
        if (outcome === 'failed after refusal') {
          app.state('failed');
        }
        expect(changes.at(-1)).toEqual({ kind: 'unavailable', text: inserted });
      }
    } finally {
      session.dispose();
    }
  },
);

it.each([false, true])(
  'preserves the draft when a restore listener throws (rejected = %s)',
  (rejected) => {
    const { app, session, settings, changes, plan } = directSession();
    try {
      const draft = rejected ? a + '\nBAD' : renamed;
      session.updateDraft(draft);
      if (rejected) {
        session.editPlan(plan());
      }
      app.setScene.mockImplementationOnce((next) => {
        app.install(next);
        throw new Error('test listener');
      });
      session.apply(settings, 'restore');
      app.frame();
      expect(changes.at(-1)).toMatchObject({
        kind: 'diagram',
        draft,
        editError: rejected
          ? 'Edit rejected. Line 7. Expected one arrow per line using A --> B or A -->|label| B.'
          : null,
        error: 'Notification failed. test listener',
        shown: true,
      });
    } finally {
      session.dispose();
    }
  },
);

it('keeps the unsaved draft when rolling back to Mermaid fails after a rejected preset switch', () => {
  const { app, session, settings, changes } = directSession();
  try {
    session.updateDraft(inserted);
    app.setScene.mockImplementation((next) => {
      if (next !== null) {
        throw new Error('rejected switch and rollback');
      }
      app.install(null);
    });
    expect(() => session.apply({ ...settings, scene: 'prisms-100' }, 'change')).toThrow(
      'rejected switch and rollback',
    );
    expect(changes.at(-1)).toEqual({ kind: 'unavailable', text: inserted });
  } finally {
    session.dispose();
  }
});

it('clears a non-text unavailable error when navigating back to Mermaid after a fatal failure', () => {
  const { app, session, settings, changes } = directSession();
  try {
    const shared = { ...settings, scene: 'shared-corridors' as const };
    session.apply(shared, 'change');
    app.targets.clear();
    session.ownsActiveScene();
    expect(changes.at(-1)).toEqual({
      kind: 'unavailable',
      error: 'Scene unavailable. Choose another scene preset.',
    });
    app.state('failed');
    session.apply(settings, 'navigate');
    expect(changes.at(-1)).toBeNull();
  } finally {
    session.dispose();
  }
});

it('keeps the unsaved draft when a fatal backend failure occurs during resumeSheet rollback', () => {
  const { app, session, settings, changes } = directSession();
  try {
    session.updateDraft(inserted);
    let calls = 0;
    app.setScene.mockImplementation((next) => {
      if (next === null) {
        app.install(null);
        return;
      }
      calls++;
      if (calls === 1) {
        throw new Error('rejected switch');
      }
      app.state('failed');
    });
    expect(() => session.apply({ ...settings, scene: 'prisms-100' }, 'change')).toThrow(
      'rejected switch',
    );
    expect(changes.at(-1)).toEqual({ kind: 'unavailable', text: inserted });
  } finally {
    session.dispose();
  }
});

it('clears stale preset controls when navigating to another preset after a fatal failure', () => {
  const { app, session, settings, changes } = directSession();
  try {
    const shared = { ...settings, scene: 'shared-corridors' as const };
    session.apply(shared, 'change');
    app.state('failed');
    expect(changes.at(-1)).toMatchObject({ kind: 'placed' });
    session.apply({ ...shared, drawer: 'closed' }, 'change');
    expect(changes.at(-1)).toMatchObject({ kind: 'placed' });
    session.apply({ ...settings, scene: 'prisms-100' }, 'navigate');
    expect(changes.at(-1)).toBeNull();
  } finally {
    session.dispose();
  }
});

it('revokes stale UI in ownsActiveScene for non-question placed scenes and stays silent during benchmark ownership', () => {
  const { app, session, settings, changes } = directSession();
  try {
    session.apply({ ...settings, scene: 'prisms-100' }, 'change');
    expect(session.ownsActiveScene()).toBe(true);
    const stop = session.subscribeState(() => {});
    try {
      app.targets.clear();
      expect(session.ownsActiveScene()).toBe(false);
      expect(changes.at(-1)).toMatchObject({ kind: 'placed' });
    } finally {
      stop();
    }
    expect(session.ownsActiveScene()).toBe(false);
    expect(changes.at(-1)).toEqual({
      kind: 'unavailable',
      error: 'Scene unavailable. Choose another scene preset.',
    });
  } finally {
    session.dispose();
  }
});
