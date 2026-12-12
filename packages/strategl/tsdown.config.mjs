import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts', 'src/layout.ts', 'src/worker.ts', 'src/layout-worker.mts'],
  format: ['esm'],
  dts: { isolatedDeclarations: true },
  // Let worker-only consumers name nested return types through the public root declarations.
  banner: ({ fileName }) =>
    fileName === 'worker.d.mts' ? "import type {} from './index.mjs';" : undefined,
  clean: true,
  deps: {
    neverBundle: [/^[^./]/],
  },
});
