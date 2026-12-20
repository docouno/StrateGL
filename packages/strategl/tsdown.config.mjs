import { defineConfig } from 'tsdown';

export default defineConfig([
  {
    entry: ['src/index.ts', 'src/layout.ts', 'src/worker.ts', 'src/start.ts'],
    format: ['esm'],
    minify: true,
    // Let browsers parse the embedded font and the runtime in parallel.
    outputOptions: {
      codeSplitting: {
        groups: [{ name: 'font', test: /[\\/]labels[\\/]font-data\.ts$/ }],
      },
    },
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
