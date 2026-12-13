import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Workbench } from './Workbench.js';

vi.mock('./session.js', () => ({
  openSession() {
    throw new Error('WebGL 2 is unavailable');
  },
}));
afterEach(cleanup);

it('keeps startup failures visible and the performance pill out of idle', async () => {
  render(<Workbench />);
  expect((await screen.findByRole('alert')).textContent).toContain('WebGL 2 is unavailable');
  expect(screen.getByRole('button', { name: 'Performance and state' }).textContent).toContain(
    'FAILED',
  );
});

it('opens Controls on the first D when startup failure hides the requested Assets panel', async () => {
  const original = location.href;
  try {
    history.replaceState(null, '', '?drawer=assets');
    render(<Workbench />);
    await screen.findByRole('alert');
    const controls = screen.getByRole('button', { name: 'Controls' });
    expect(controls.getAttribute('aria-expanded')).toBe('false');

    fireEvent.keyDown(document.body, { key: 'd' });
    expect(controls.getAttribute('aria-expanded')).toBe('true');
    expect(location.search).toBe('?drawer=controls');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(controls.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(controls);

    history.replaceState(null, '', '?drawer=assets');
    fireEvent.popState(window);
    expect(fireEvent.keyDown(controls, { key: 'Escape' })).toBe(true);
  } finally {
    history.replaceState(null, '', original);
  }
});
