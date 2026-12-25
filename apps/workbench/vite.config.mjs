import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { devkitWorkspaceSource } from '@docouno/env/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { precomputedGraph } from './src/precomputed-graph.ts';
import { buildOverlayRegionsDataset, OVERLAY_BASE } from './src/overlay-regions/dataset.ts';

// Serve the same small, immutable map in dev and production. Only the root
// descriptor belongs in HTML. Parts, locations and edges are requested individually.
function precomputedMap() {
  const base = '/assets/precomputed';
  let dev;
  let map;
  function build({ buildLayoutPyramid, pyramidEdgeReplyCost }) {
    const files = new Map();
    const graph = precomputedGraph();
    const locations = new Map();
    const version = { source: 'workbench', view: 'prisms', data: '3', access: 'all', layout: '2' };
    const names = new Map([
      ['R', { text: 'Haven', priority: 1 }],
      ['A', { text: 'South', priority: 1 }],
      ['A1', { text: 'Jetty', priority: 1 }],
      ['A2', { text: 'Dock', priority: 1 }],
      ['B', { text: 'Север', priority: 1 }],
      ['n0', { text: 'Mast', priority: 2 }],
      ['n12', { text: 'Spire', priority: 2 }],
      ['n13', { text: 'Маяк', priority: 3 }],
      ['n14', { text: 'باب A14', priority: 4 }],
    ]);
    const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
    const cache = { maxBytes: 33_554_432, maxRecords: 1_048_576 };
    const root = buildLayoutPyramid(
      graph,
      {
        limits,
        version,
        labelFor: (id) => names.get(id),
        onLocation(id, terminal) {
          locations.set(id, terminal);
          files.set(
            '/location/' + encodeURIComponent(id) + '.json',
            JSON.stringify({ version, id, terminal }),
          );
        },
      },
      (ref, buffer) => files.set('/' + ref.partId + '.bin', new Uint8Array(buffer)),
    );
    function key(id) {
      if (!/^\w+$/.test(id)) {
        throw new Error('Invalid example asset name');
      }
      return encodeURIComponent(id);
    }
    function write(path, reply) {
      const json = JSON.stringify(reply);
      const { bytes, records } = pyramidEdgeReplyCost(reply);
      if (
        Math.max(bytes, Buffer.byteLength(json)) > limits.maxBytes ||
        records > limits.maxRecords
      ) {
        throw new Error('Example edge response exceeds limits');
      }
      files.set('/edges/' + path + '.json', json);
    }
    const adjacent = new Map(Array.from(locations.keys(), (id) => [id, []]));
    const address = (end) => ({ ...end, terminal: locations.get(end.entityId) });
    for (const { id, directed, source, target } of graph.edges) {
      const edge = { id, directed, source: address(source), target: address(target) };
      write('by-id/' + key(id), { kind: 'edge', version, edgeId: id, status: 'found', edge });
      adjacent.get(source.entityId).push(edge);
      if (source.entityId !== target.entityId) {
        adjacent.get(target.entityId).push(edge);
      }
    }
    for (const [entityId, rows] of adjacent) {
      for (let i = 0; i < Math.max(1, rows.length); i++) {
        const complete = i + 1 >= rows.length;
        const path = 'adjacent/e_' + key(entityId) + '/' + (i ? 'c_' + key(String(i)) : 'first');
        write(path, {
          kind: 'adjacent',
          version,
          entityId,
          cursor: i ? String(i) : null,
          status: 'page',
          edges: rows.slice(i, i + 1),
          complete,
          nextCursor: complete ? null : String(i + 1),
        });
      }
    }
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

function overlayRegionsMaps() {
  const base = OVERLAY_BASE;
  let dev;
  let dataset;
  function build({ buildLayoutPyramid }) {
    return buildOverlayRegionsDataset(buildLayoutPyramid);
  }
  return {
    name: 'overlay-regions-maps',
    configureServer(server) {
      dev = server;
      server.middlewares.use(base, async (request, response, next) => {
        try {
          dataset ??= build(await dev.ssrLoadModule('strategl/layout'));
          const file = dataset.files.get(request.url);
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
        dataset = build(createRequire(import.meta.url)('strategl/layout'));
        for (const [path, source] of dataset.files) {
          this.emitFile({ type: 'asset', fileName: base.slice(1) + path, source });
        }
      }
    },
    async transformIndexHtml() {
      if (dev) {
        dataset = build(await dev.ssrLoadModule('strategl/layout'));
      }
      return [
        {
          tag: 'script',
          attrs: { id: 'overlay-regions-root', type: 'application/json' },
          children: JSON.stringify(dataset.descriptor),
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
    overlayRegionsMaps(),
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
