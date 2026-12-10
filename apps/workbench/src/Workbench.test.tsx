import { cleanup, render, screen } from '@testing-library/react';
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
