import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { devkitWorkspaceSource } from '@docouno/env/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { lodPresets } from './src/lod-presets.ts';

// Serve the same small, immutable map in dev and production. Only the root
// descriptor belongs in HTML. Parts and locations are requested individually.
function precomputedMap() {
  const base = '/assets/precomputed';
  let dev;
  let map;
  function build({ buildLayoutPyramid }) {
    const files = new Map();
    const graph = lodPresets['spatial-summaries'].graph();
    const version = { source: 'workbench', view: 'prisms', data: '1', access: 'all', layout: '1' };
    const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
    const cache = { maxBytes: 33_554_432, maxRecords: 1_048_576 };
    const root = buildLayoutPyramid(
      graph,
      {
        limits,
        version,
        onLocation(id, terminal) {
          files.set(
            '/location/' + encodeURIComponent(id) + '.json',
            JSON.stringify({ version, id, terminal }),
          );
        },
      },
      (ref, buffer) => files.set('/' + ref.partId + '.bin', new Uint8Array(buffer)),
    );
    const descriptor = {
      root,
      rootId: 'R',
      peakId: 'n0',
      limits,
      cache,
      maxInstances: 32_000,
      base,
    };
    return { descriptor, files };
  }
  return {
    name: 'precomputed-map',
    configureServer(server) {
      dev = server;
      server.middlewares.use(base, async (request, response, next) => {
        try {
          map ??= build(await dev.ssrLoadModule('strategl/layout'));
          const file = map.files.get(request.url);
          if (!file) {
            response.writeHead(404).end();
            return;
          }
          response.setHeader(
            'Content-Type',
            typeof file === 'string' ? 'application/json' : 'application/octet-stream',
          );
          response.end(file);
        } catch (error) {
          next(error);
        }
      });
    },
    buildStart() {
      if (!dev) {
        // Resolve dist only for production. A fresh dev checkout runs the workspace source.
        map = build(createRequire(import.meta.url)('strategl/layout'));
        for (const [path, source] of map.files) {
          this.emitFile({ type: 'asset', fileName: base.slice(1) + path, source });
        }
      }
    },
    async transformIndexHtml() {
      if (dev) {
        map = build(await dev.ssrLoadModule('strategl/layout'));
      }
      return [
        {
          tag: 'script',
          attrs: { id: 'precomputed-root', type: 'application/json' },
          children: JSON.stringify(map.descriptor),
        },
      ];
    },
  };
}

export default defineConfig({
  plugins: [
    devkitWorkspaceSource(),
    react(),
    precomputedMap(),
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
