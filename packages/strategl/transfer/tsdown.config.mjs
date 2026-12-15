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
          // Small trees finish inline in both paths. Larger trees always use the iterator.
          const count = 'globalThis.treeBuilds = (globalThis.treeBuilds ?? 0) + 1;';
          const small = code.replace(/function packSmallTree\([^)]*\)[^{]*\{/, '$& ' + count);
          const counted = small.replace(
            /export function\* packTreeSteps\([^)]*\)[^{]*\{/,
            '$& if (leafCount > SPATIAL_NODE_SIZE) ' + count,
          );
          if (small === code || counted === small) {
            throw new Error('Transfer probe cannot find the tree builder');
          }
          return counted;
        }
      },
    },
  ],
});
