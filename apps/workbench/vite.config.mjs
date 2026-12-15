import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { devkitWorkspaceSource } from '@docouno/env/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { lodPresets } from './src/lod-presets.ts';
import { overviewFile, overviewLimits } from './src/precomputed.ts';

// Keep just the last emission (the root). No descendant is served to this preset.
function overview() {
  let root;
  let bytes;
  let dev;
  function build({ buildLayoutPyramid }) {
    const graph = lodPresets['spatial-summaries'].graph();
    const version = { source: 'workbench', view: 'prisms', data: '1', access: 'all', layout: '1' };
    let last;
    const nextRoot = buildLayoutPyramid(graph, { limits: overviewLimits, version }, (_, buffer) => {
      last = new Uint8Array(buffer);
    });
    root = nextRoot;
    bytes = last;
  }
  return {
    name: 'precomputed-map',
    configureServer(server) {
      dev = server;
      server.middlewares.use('/' + overviewFile, async (_, response, next) => {
        try {
          if (!bytes) {
            build(await dev.ssrLoadModule('strategl/layout'));
          }
          response.setHeader('Content-Type', 'application/octet-stream');
          response.end(bytes);
        } catch (error) {
          next(error);
        }
      });
    },
    buildStart() {
      if (!dev) {
        // Resolve dist only for production. A fresh dev checkout runs the workspace source.
        build(createRequire(import.meta.url)('strategl/layout'));
        this.emitFile({ type: 'asset', fileName: overviewFile, source: bytes });
      }
    },
    async transformIndexHtml() {
      if (dev) {
        build(await dev.ssrLoadModule('strategl/layout'));
      }
      return [
        {
          tag: 'script',
          attrs: { id: 'precomputed-root', type: 'application/json' },
          children: JSON.stringify(root),
        },
      ];
    },
  };
}

export default defineConfig({
  plugins: [
    devkitWorkspaceSource(),
    react(),
    overview(),
    {
      name: 'map-font-license',
      apply: 'build',
      buildStart() {
        this.emitFile({
          type: 'asset',
          fileName: 'OFL.txt',
          source: readFileSync(new URL('OFL.txt', import.meta.resolve('strategl'))),
        });
      },
    },
  ],
  cacheDir: 'node_modules/.cache/devkit-vite',
  resolve: { dedupe: ['react', 'react-dom'] },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/react/') || id.includes('/node_modules/react-dom/')) {
            return 'react-vendor';
          }
          if (id.includes('/packages/strategl/dist/index.mjs')) {
            return 'strategl';
          }
        },
      },
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
  },
});
