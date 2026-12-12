import RunnableTestsReporter from '@docouno/env/vitest-reporter';
import { defineConfig } from 'vitest/config';

const timed = ['test/pick.test.ts', 'test/interaction.test.ts'];

export default defineConfig({
  cacheDir: 'node_modules/.cache/devkit-vitest',
  test: {
    environment: 'node',
    // Measure the wall-clock budgets sequentially, after the layout jobs.
    projects: [
      {
        extends: true,
        test: { name: 'unit', include: ['src/**/*.test.ts', 'test/**/*.test.ts'], exclude: timed },
      },
      ...timed.map((file, i) => ({
        extends: true,
        test: { name: file, include: [file], sequence: { groupOrder: i + 1 } },
      })),
    ],
    globals: false,
    passWithNoTests: false,
    reporters: ['default', new RunnableTestsReporter()],
    restoreMocks: true,
    clearMocks: true,
  },
});
