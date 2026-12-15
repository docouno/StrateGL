import { defineConfig } from 'tsdown';

export default defineConfig([
  {
    entry: ['src/index.ts', 'src/layout.ts', 'src/worker.ts'],
    format: ['esm'],
    dts: { isolatedDeclarations: true },
    clean: true,
    copy: ['src/labels/OFL.txt'],
    deps: {
      neverBundle: [/^[^./]/],
    },
  },
  {
    entry: ['src/layout-worker.mts'],
    format: ['esm'],
    dts: false,
    clean: false,
    deps: {
      neverBundle: [/^[^./]/],
    },
  },
]);
