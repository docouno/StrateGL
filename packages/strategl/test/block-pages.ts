import { expect } from 'vitest';
import type { PlacedScene } from '../src/layout.js';
import type { SummaryModel } from '../src/layout/summary.js';
import type { RenderChunk } from '../src/render/backend.js';
import {
  prepareAtlas,
  prepareTemplate,
  validateChunk,
  validateInstancePatches,
} from '../src/render/descriptors.js';
import { publishInstanceEdits, SCENE_BOX, type InstanceEdit } from '../src/runtime/instances.js';
import { prepareBlocks, summaryTemplates } from '../src/runtime/summary-blocks.js';
import type { ViewMode } from '../src/viewport/geometry.js';
import { compileWorldPack } from '../src/world/compile.js';
import { unitBoxTemplate } from '../src/world/geometry.js';
import { Prisms } from '../src/world/prisms.js';

const world = compileWorldPack(Prisms);
const atlas = prepareAtlas(world.atlas);
const templates = new Map(
  [...world.templates, ...summaryTemplates()].map(([id, source]) => [id, prepareTemplate(source)]),
);
templates.set(SCENE_BOX, prepareTemplate(unitBoxTemplate()));

export function blockPages(model: SummaryModel, mutable = true) {
  const chunks = new Map<string, RenderChunk>();
  const blocks = prepareBlocks(
    model.regions,
    world.atlas.materials[0]!.id,
    0,
    'test',
    (id, chunk) => {
      validateChunk(chunk, templates, atlas);
      chunks.set(id, chunk);
    },
    mutable,
  );

  const { pages } = blocks;

  function patch(id: string, height: number) {
    const updates: InstanceEdit[] = [];
    const change = model.preparePatch(id, height)!;
    const commit = blocks.prepareEdit(change.changes, updates);
    for (const { page, update } of updates) {
      validateInstancePatches(chunks.get(page.id)!, [update], templates, atlas);
    }
    change.commit();
    commit();
    publishInstanceEdits({ patchInstances() {} }, updates);
    return updates;
  }

  // Decode each top quad from the registered meshes. This checks positions and
  // gaps independently of the reduction, run lengths and instance counters.
  function scan(
    region: number,
    mode: ViewMode,
    visit: (u: number, v: number, w: number, h: number, height: number) => void,
  ) {
    let instances = 0;
    let triangles = 0;
    let calls = 0;
    const ids = pages[region]!.map((page) => page[mode]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      const { originU, originV, volumes } = chunks.get(id)!;
      for (const { geometry, template } of volumes!) {
        const { vertices, indices } = templates.get(template)!.source;
        const before = instances;
        for (let i = 0; i < geometry.length; i += 6) {
          const su = geometry[i + 3]!;
          const sv = geometry[i + 4]!;
          if (su === 0) {
            continue;
          }
          instances++;
          triangles += indices.length / 3;
          for (let j = 0; j < vertices.length; j += mode === 'plan' ? 32 : 192) {
            visit(
              originU + geometry[i]! + vertices[j]! * su,
              originV + geometry[i + 1]! + vertices[j + 1]! * sv,
              (vertices[j + 24]! - vertices[j]!) * su,
              (vertices[j + 25]! - vertices[j + 1]!) * sv,
              vertices[j + 2]! * geometry[i + 5]!,
            );
          }
        }
        calls += Number(before !== instances);
      }
    }
    return { instances, triangles, calls };
  }

  return { scan, patch, chunks, pages };
}

export function checkFlatBlocks(scene: PlacedScene, model: SummaryModel) {
  const { scan, patch, chunks, pages } = blockPages(model);
  const tiles = pages[model.root]!.length;
  expect(tiles).toBeLessThanOrEqual(4);
  const bytes = Array.from(chunks.values()).reduce(
    (size, chunk) =>
      size +
      chunk.volumes!.reduce(
        (sum, batch) => sum + batch.geometry.byteLength + batch.attributes.byteLength,
        0,
      ),
    0,
  );
  // Even including the dynamic slots for re-election, all levels should cost
  // less than one uncompressed pass per projection.
  expect(bytes).toBeLessThan(2 * scene.nodes.length * (6 * 8 + 4 * 4));
  const width = scene.fragments[0]!.spanU;
  const occupied = new Uint8Array(width * scene.fragments[0]!.spanV);
  for (const { u, v } of scene.placements) {
    occupied[v * width + u] = 1;
  }
  function verify(mode: ViewMode, peak: number) {
    const { u, v } = scene.placements[peak]!;
    const expected = occupied.slice();
    expected[v * width + u] = 0;
    const result = scan(model.root, mode, (x, y, w, h) => {
      for (let j = y; j < y + h; j++) {
        for (let i = x; i < x + w; i++) {
          const index = j * width + i;
          if ((i === u && j === v) || expected[index] === 2) {
            throw new Error('Overlapping support at ' + [i, j].join(','));
          }
          expected[index] = 2;
        }
      }
    });
    expect(expected.includes(1)).toBe(false);
    expect(result.instances).toBeLessThanOrEqual(16 * 16 + 3);
    expect(result.triangles).toBe(result.instances * (mode === 'plan' ? 2 : 12));
    expect(result.calls).toBe(tiles);
  }
  verify('plan', 0);
  verify('isometric', 0);
  // Only the changed cells and old/new peak paths may rewrite a page.
  const path = new Set<number>();
  for (let part = model.regionByRank[50000]!; part >= 0; part = model.regions[part]!.parent) {
    path.add(part);
  }
  expect(patch('n50000', 1).length).toBeLessThanOrEqual(4 * path.size);
  expect(patch('n0', 0.5).length).toBeLessThanOrEqual(4 * path.size);
  verify('isometric', 50_000);
  verify('plan', 50_000);
  patch('n0', Math.fround(0.995) * 4);
  patch('n50000', Math.fround(0.36));
  verify('isometric', 0);
}
