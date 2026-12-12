import RunnableTestsReporter from '@docouno/env/vitest-reporter';
import { defineConfig } from 'vitest/config';

const pick = 'test/pick.test.ts';

export default defineConfig({
  cacheDir: 'node_modules/.cache/devkit-vitest',
  test: {
    environment: 'node',
    // Measure the wall-clock picking budget without competing layout jobs.
    projects: [
      {
        extends: true,
        test: { name: 'unit', include: ['src/**/*.test.ts', 'test/**/*.test.ts'], exclude: [pick] },
      },
      { extends: true, test: { name: 'pick', include: [pick], sequence: { groupOrder: 1 } } },
    ],
    globals: false,
    passWithNoTests: false,
    reporters: ['default', new RunnableTestsReporter()],
    restoreMocks: true,
    clearMocks: true,
  },
});
