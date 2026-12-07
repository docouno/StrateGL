import { cleanup, render, screen } from '@testing-library/react';
import { version } from 'strategl';
import { afterEach, expect, it } from 'vitest';
import { Workbench } from './Workbench.js';

afterEach(cleanup);

it('renders the workspace package version', () => {
  render(<Workbench />);

  expect(screen.getByRole('heading', { name: 'StrateGL Workbench' })).toBeDefined();
  expect(screen.getByText(`strategl ${version}`)).toBeDefined();
});
