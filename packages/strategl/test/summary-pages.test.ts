import { expect, it } from 'vitest';
import { layoutGraph, packScene } from '../src/layout.js';
import { buildSummaries } from '../src/layout/summary.js';
import { summaryTemplates } from '../src/runtime/summary-pages.js';
import { compileWorldPack } from '../src/world/compile.js';
import { unitBoxTemplate } from '../src/world/geometry.js';
import { Prisms } from '../src/world/prisms.js';
import { blockPages } from './block-pages.js';

it('preserves per-box winding, normals and material UVs in every repeated mesh', () => {
  const box = unitBoxTemplate();
  const flat = compileWorldPack(Prisms).templates.get('rectangle')!;
  const templates = summaryTemplates();
  expect(templates.size).toBe(6);
  for (const [id, { vertices, indices }] of templates) {
    const source = id.includes('plan') ? flat : box;
    const copies = vertices.length / source.vertices.length;
    expect(copies).toBe(Number(id.at(-1)));
    expect(indices.length).toBe(copies * source.indices.length);
    for (let i = 0; i < copies; i++) {
      const expected = source.vertices.slice();
      for (let j = 0; j < expected.length; j += 8) {
        expected[j] = expected[j]! + i * 2;
      }
      const start = i * expected.length;
      expect(vertices.subarray(start, start + expected.length)).toEqual(expected);
      const first = i * source.indices.length;
      expect(indices.subarray(first, first + source.indices.length)).toEqual(
        source.indices.map((index) => index + start / 8),
      );
    }
  }
});

it('matches every block to its source footprint after partial changes of height and winner', () => {
  const origin = { u: 2 ** 50 + 3, v: -(2 ** 50) + 2 };
  const { scene } = layoutGraph(
    {
      containers: [{ id: 'R', parentId: null }],
      nodes: Array.from({ length: 271 }, (_, i) => ({
        id: 'n' + i,
        containerId: 'R',
        heightEnvelope: 5,
        footprint: i === 270 ? [3, 2] : [1, 1],
      })),
      edges: [],
      landmarks: [],
    },
    { origin },
  );
  const snapshot = packScene(scene);
  const model = buildSummaries(snapshot, () => 0);
  const { scan, patch } = blockPages(model);
  const heights = new Float64Array(scene.nodes.length);
  const placements = new Map(scene.placements.map((p) => [p.entityId, p]));
  const source = scene.nodes.map(({ id, footprint }, i) => {
    const [w, h] = footprint!;
    const { u, v } = placements.get(id)!;
    const cell = [
      Math.floor((u - origin.u + w / 2) / 8),
      Math.floor((v - origin.v + h / 2) / 8),
    ].join(',');
    return { id, i, cell, key: [u, v, w, h].join(',') };
  });

  function verify() {
    for (const [i, region] of model.regions.entries()) {
      const members = source.filter(({ i: rank }) => {
        const owner = model.regionByRank[rank]!;
        return owner >= i && owner < region.end;
      });
      const peak = members.reduce((best, row) => {
        const delta = heights[row.i]! - heights[best.i]!;
        return delta > 0 || (delta === 0 && row.id < best.id) ? row : best;
      });
      for (const mode of ['plan', 'isometric'] as const) {
        if (region.cells[0]?.far) {
          // A far cell may bridge gaps. Every covered slot must still receive
          // one block at its independently averaged, nonpeak height.
          const seen = new Set<number>();
          const step = Math.max(
            8,
            Math.ceil(Math.max(region.fragment.spanU, region.fragment.spanV) / 16),
          );
          scan(i, mode, (u, v, w, h, height) => {
            const column = Math.floor((u - origin.u) / step);
            const line = Math.floor((v - origin.v) / step);
            const residual = members.filter((row) => {
              const p = placements.get(row.id)!;
              const [du, dv] = scene.nodes[row.i]!.footprint!;
              if (p.u < u + w && p.u + du > u && p.v < v + h && p.v + dv > v) {
                expect(row).not.toBe(peak);
                seen.add(row.i);
              }
              return (
                row !== peak &&
                Math.floor((p.u - origin.u + du / 2) / step) === column &&
                Math.floor((p.v - origin.v + dv / 2) / step) === line
              );
            });
            expect(height).toBe(
              mode === 'plan'
                ? 0
                : residual.reduce((sum, row) => sum + heights[row.i]!, 0) / residual.length,
            );
          });
          expect(seen.size).toBe(members.length - 1);
          continue;
        }
        const expected = new Map<string, number>();
        for (const row of members) {
          const rest = members.filter((other) => other !== peak && other.cell === row.cell);
          if (!rest.length || (mode === 'isometric' && row === peak)) {
            continue;
          }
          const sum = rest.reduce((total, other) => total + heights[other.i]!, 0);
          expected.set(row.key, mode === 'plan' ? 0 : sum / rest.length);
        }
        const actual = new Map<string, number>();
        scan(i, mode, (u, v, w, h, height) => {
          const key = [u, v, w, h].join(',');
          if (actual.has(key)) {
            throw new Error('Duplicate support at ' + key);
          }
          actual.set(key, height);
        });
        expect(actual).toEqual(expected);
      }
    }
  }

  verify();
  for (const [rank, height] of [
    [270, 2],
    [1, 3.25],
    [2, 4],
    [20, 1.5],
    [170, 5],
    [170, 0],
    [2, 0],
    [1, 0],
    [270, 0],
  ] as const) {
    heights[rank] = height;
    patch('n' + rank, height);
    verify();
  }
});

it('keeps off-pitch rows separate and omits the base under an isolated peak', () => {
  const { scene } = layoutGraph({
    containers: [{ id: 'R', parentId: null }],
    nodes: Array.from({ length: 7 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'R',
      heightEnvelope: 2,
    })),
    edges: [],
    landmarks: [],
  });
  const snapshot = packScene({
    ...scene,
    fragments: [{ ...scene.fragments[0]!, spanU: 12 }],
    placements: scene.placements.map((row, i) => ({ ...row, u: i === 6 ? 9 : i + 1, v: 1 })),
  });
  const model = buildSummaries(snapshot, ({ chunk, row }) =>
    snapshot.chunks[chunk]!.nodes.entityIndex[row] === 6 ? 1 : 0,
  );
  const { scan, patch } = blockPages(model);
  function positions(mode: 'plan' | 'isometric') {
    const result: number[] = [];
    const { instances } = scan(0, mode, (u) => result.push(u));
    expect(instances).toBe(result.length);
    return result;
  }

  expect(positions('plan')).toEqual([1, 2, 3, 4, 5, 6]);
  expect(positions('isometric')).toEqual([1, 2, 3, 4, 5, 6]);
  patch('n2', 2);
  expect(positions('plan')).toEqual([1, 2, 3, 4, 5, 6, 9]);
  expect(positions('isometric')).toEqual([1, 2, 4, 5, 6, 9]);
});

it('reserves both end cuts when a new winner splits all sixteen far cells', () => {
  const { scene } = layoutGraph({
    containers: [{ id: 'R', parentId: null }],
    nodes: Array.from({ length: 33 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'R',
      heightEnvelope: 5,
      footprint: i === 32 ? [152, 2] : [1, 1],
    })),
    edges: [],
    landmarks: [],
  });
  const snapshot = packScene({
    ...scene,
    fragments: [{ ...scene.fragments[0]!, spanU: 160, spanV: 10 }],
    placements: scene.placements.map((row, i) => ({
      ...row,
      u: i === 32 ? 4 : Math.floor(i / 2) * 10 + (i % 2 ? 8 : 1),
      v: i === 32 ? 4 : i % 2 ? 8 : 1,
    })),
  });
  const model = buildSummaries(snapshot, () => 1);
  const { scan, patch } = blockPages(model);
  for (const height of [5, 0, 5]) {
    patch('n32', height);
    for (const mode of ['plan', 'isometric'] as const) {
      let area = 0;
      const stats = scan(0, mode, (u, v, w, h) => {
        if (height === 5) {
          expect(v + h <= 4 || v >= 6 || u + w <= 4 || u >= 156).toBe(true);
        }
        area += w * h;
      });
      if (height === 5) {
        expect(stats.instances).toBe(34);
        expect(area).toBe(16 * 8 * 8 - (16 * 8 - 6) * 2);
      } else {
        expect(area).toBeGreaterThan(16 * 8 * 8 - 16 * 8 * 2);
      }
    }
  }
});

it('shares immutable far blocks across projections without sharing editable rows', () => {
  const { scene } = layoutGraph({
    containers: [{ id: 'R', parentId: null }],
    nodes: Array.from({ length: 33 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'R',
      heightEnvelope: 5,
      footprint: i === 32 ? [152, 2] : [1, 1],
    })),
    edges: [],
    landmarks: [],
  });
  const model = buildSummaries(packScene(scene), () => 3);
  const root = model.root;
  expect(model.regions[root]!.cells[0]!.far).toBe(true);
  for (const mutable of [false, true]) {
    const { pages, chunks, scan } = blockPages(model, mutable);
    expect(pages[root]!.length).toBeGreaterThan(0);
    for (const { plan, isometric } of pages[root]!) {
      expect(plan).not.toBe(isometric);
      const flat = chunks.get(plan)!.volumes!;
      const boxes = chunks.get(isometric)!.volumes!;
      expect(flat.length).toBe(boxes.length);
      for (const [i, row] of flat.entries()) {
        const box = boxes[i]!;
        expect(row.template).not.toBe(box.template);
        expect(row.geometry === box.geometry).toBe(!mutable);
        expect(row.attributes === box.attributes).toBe(!mutable);
        expect(typeof row.material).toBe('string');
      }
    }
    const heights = (mode: 'plan' | 'isometric') => {
      const values = new Set<number>();
      scan(root, mode, (_u, _v, _w, _h, z) => values.add(z));
      return [...values];
    };
    expect(heights('plan')).toEqual([0]);
    expect(heights('isometric')).toEqual([3]);
  }
});

it('keeps a near peak in the immutable plan and omits it from isometric blocks', () => {
  const { scene } = layoutGraph({
    containers: [{ id: 'R', parentId: null }],
    nodes: Array.from({ length: 4 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'R',
      heightEnvelope: 4,
    })),
    edges: [],
    landmarks: [],
  });
  const model = buildSummaries(packScene(scene), () => 2);
  const { scan } = blockPages(model, false);
  const footprints = (mode: 'plan' | 'isometric') => {
    const values: number[][] = [];
    scan(model.root, mode, (u, v) => values.push([u, v]));
    return values;
  };
  const top = model.regions[model.root]!.peak!;
  const plan = footprints('plan');
  const iso = footprints('isometric');
  expect(plan).toHaveLength(4);
  expect(iso).toHaveLength(3);
  expect(plan).toContainEqual([top.u, top.v]);
  expect(iso).not.toContainEqual([top.u, top.v]);
});
