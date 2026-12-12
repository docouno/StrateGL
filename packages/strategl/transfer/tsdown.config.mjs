import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['../test/transfer/producer.ts', '../test/transfer/receiver.ts'],
  outDir: '/probe/bundle',
  platform: 'browser',
  target: 'es2023',
  dts: false,
  clean: true,
  plugins: [
    {
      // Count all tree builds, including an accidental rebuild inside a receiver dependency.
      name: 'count-tree-builds',
      transform(code, id) {
        if (id.endsWith('/layout/packed-tree.ts')) {
          return code.replace(
            'export function packTree(',
            'export function packTree(...args) { globalThis.treeBuilds = (globalThis.treeBuilds ?? 0) + 1; return build(...args); } function build(',
          );
        }
      },
    },
  ],
});
