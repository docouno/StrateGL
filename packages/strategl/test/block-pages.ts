import { expect } from 'vitest';
import type { PlacedScene } from '../src/layout.js';
import type { SummaryModel } from '../src/layout/summary.js';
import { drain } from '../src/layout/steps.js';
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

export function blockPages(model: SummaryModel) {
  const chunks = new Map<string, RenderChunk>();
  const blocks = drain(
    prepareBlocks(
      model.regions,
      world.atlas.materials[0]!.id,
      0,
      'test',
      (id, chunk) => {
        validateChunk(chunk, templates, atlas);
        chunks.set(id, chunk);
      },
      true,
    ),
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
  expect(tiles).toBe(1596);
  // A plan and at most two isometric variants per tile across *all* levels.
  expect(chunks.size).toBeLessThanOrEqual(3 * tiles);
  const bytes = Array.from(chunks.values()).reduce(
    (size, chunk) =>
      size +
      chunk.volumes!.reduce(
        (sum, batch) => sum + batch.geometry.byteLength + batch.attributes.byteLength,
        0,
      ),
    0,
  );
  // Both projections and all part levels fit in less space than a single
  // uncompressed pass with six Float64 and four Float32 words per object.
  expect(bytes).toBeLessThan(scene.nodes.length * (6 * 8 + 4 * 4));
  const width = scene.fragments[0]!.spanU;
  const occupied = new Uint8Array(width * scene.fragments[0]!.spanV);
  for (const { u, v } of scene.placements) {
    occupied[v * width + u] = 1;
  }
  function verify(mode: ViewMode, peak: number) {
    const expected = occupied.slice();
    if (mode === 'isometric') {
      const { u, v } = scene.placements[peak]!;
      expected[v * width + u] = 0;
    }
    const result = scan(model.root, mode, (u, v, w, h) => {
      const i = v * width + u;
      if (w !== 1 || h !== 1 || expected[i] !== 1) {
        throw new Error('Unexpected support at ' + [u, v].join(','));
      }
      expected[i] = 0;
    });
    expect(expected.includes(1)).toBe(false);
    expect(result).toEqual(
      mode === 'plan'
        ? { instances: 25_000, triangles: 200_000, calls: tiles }
        : { instances: 25_002, triangles: 99_999 * 12, calls: tiles + 1 },
    );
  }
  verify('plan', 0);
  verify('isometric', 0);
  // Move the winner between shared pages, then restore both heights.
  expect(patch('n50000', 1).length).toBeLessThan(12);
  expect(patch('n0', 0.5).length).toBeLessThan(12);
  verify('isometric', 50_000);
  verify('plan', 50_000);
  patch('n0', Math.fround(0.995) * 4);
  patch('n50000', Math.fround(0.36));
  verify('isometric', 0);
}
