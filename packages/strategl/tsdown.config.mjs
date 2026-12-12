import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts', 'src/layout.ts', 'src/worker.ts', 'src/layout-worker.mts'],
  format: ['esm'],
  dts: { isolatedDeclarations: true },
  clean: true,
  deps: {
    neverBundle: [/^[^./]/],
  },
});
