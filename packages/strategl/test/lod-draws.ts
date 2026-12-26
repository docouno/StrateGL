import { expect } from 'vitest';
import {
  buildHighlights,
  buildPyramidTargetIndex,
  buildTargetIndex,
} from '../src/interaction/target-index.js';
import type { Bounds, SceneSnapshot } from '../src/layout.js';
import type { RenderChunk, RenderFrame, RenderOverlay } from '../src/render/backend.js';
import type { OwnedWebGL2Backend } from '../src/render/webgl2.js';
import { worldPalette } from '../src/runtime/appearance.js';
import { strokeMarginCss } from '../src/runtime/ground.js';
import { createHighlights } from '../src/runtime/highlights.js';
import { createLodFrame, type LodHistory } from '../src/runtime/lod-pages.js';
import type { RequestedEdge } from '../src/runtime/routing.js';
import type { RegionView } from '../src/runtime/region-view.js';
import {
  prepareScene,
  type ExplicitSceneBinding,
  type PyramidBinding,
} from '../src/runtime/scene.js';
import type { Selection } from '../src/runtime/selector.js';
import { summaryTemplates } from '../src/runtime/summary-pages.js';
import type { ViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';

const templates = summaryTemplates();

// Small dense fixture grids allow a complete coverage audit without
// thousands of temporary keyed records for each intermediate camera.
export class DrawnSupport {
  private readonly width: number;
  private readonly blocks: Uint8Array;
  private readonly objects: Uint8Array;

  constructor(private readonly bounds: Bounds) {
    this.width = bounds.maxU - bounds.minU;
    this.blocks = new Uint8Array(this.width * (bounds.maxV - bounds.minV));
    this.objects = new Uint8Array(this.blocks.length);
  }

  private at(u: number, v: number) {
    return (v - this.bounds.minV) * this.width + (u - this.bounds.minU);
  }

  add(field: 'blocks' | 'objects', u: number, v: number, w: number, h: number) {
    const data = this[field];
    for (let y = 0; y < h; y++) {
      const first = this.at(u, v + y);
      for (let x = 0; x < w; x++) {
        const i = first + x;
        data[i] = data[i]! + 1;
      }
    }
  }

  get(u: number, v: number) {
    const index = this.at(u, v);
    return { blocks: this.blocks[index]!, objects: this.objects[index]! };
  }
}

export function drawProbe(snapshot: SceneSnapshot) {
  const world = compileWorldPack(Prisms);
  const binding = prepareScene(snapshot, world, 'flat', { lod: { maxInstances: 32_000 } });
  return drawPrepared(binding);
}

// Decode only pages actually admitted to the main view. The flat fixture uses
// unit footprints, with larger far supports covering multiple placements.
export function drawPrepared<T extends ExplicitSceneBinding | PyramidBinding>(binding: T) {
  const { snapshot, world } = binding;
  const index =
    binding.storage === 'pyramid'
      ? buildPyramidTargetIndex(binding.snapshot)
      : buildTargetIndex(binding.snapshot, binding.placement ? binding.targets : undefined);
  const pages = new Map<string, RenderChunk>();
  const overlays = new Map<string, RenderOverlay>();
  const backend: Pick<OwnedWebGL2Backend, 'installSceneChunk' | 'setChunk' | 'setOverlay'> = {
    installSceneChunk(id, chunk, overlay) {
      pages.set(id, chunk.source);
      if (overlay) {
        overlays.set(id, overlay);
      }
    },
    setChunk(id, chunk) {
      if (chunk) {
        pages.set(id, chunk);
      } else {
        pages.delete(id);
        overlays.delete(id);
      }
    },
    setOverlay(id, overlay) {
      if (overlay) {
        overlays.set(id, overlay);
      } else {
        overlays.delete(id);
      }
    },
  };
  binding.install(backend);
  const highlights = createHighlights(backend, snapshot, world, 'probe', {
    lod: true,
    editable: binding.kind === 'explicit' && !!binding.placement,
    docked: binding.kind === 'explicit' ? binding.docked : undefined,
  });
  function instanceCount(id: string, frame: RenderFrame) {
    const chunk = pages.get(id)!;
    let count = 0;
    for (const batch of chunk.ground ?? []) {
      count += batch.rectangles.length / 4;
    }
    for (const batch of [...(chunk.polylines ?? []), ...(overlays.get(id)?.polylines ?? [])]) {
      const color = typeof batch.color === 'string' ? frame.palette![batch.color] : batch.color;
      if (color?.[3]) {
        count += batch.segments.length / 15;
      }
    }
    for (const { geometry } of chunk.volumes ?? []) {
      for (let i = 3; i < geometry.length; i += 6) {
        count += Number(geometry[i]! > 0);
      }
    }
    return count;
  }

  function replay(
    camera: ViewportCamera,
    dpr: number,
    budget = 32_000,
    options: {
      history?: LodHistory;
      awaitingCoverage?: Parameters<typeof createLodFrame>[10];
      interaction?: Parameters<typeof createLodFrame>[6];
    } = {},
  ) {
    const ids: string[] = [];
    const paint = worldPalette(world, camera.mode, 'dark', false, camera.cellPitchCss(1));
    const lod = createLodFrame(
      { ...binding.lod!, budget },
      index,
      { instanceCount, state: 'ready', contextLost: false },
      {
        camera,
        widthPx: camera.widthCss * dpr,
        heightPx: camera.heightCss * dpr,
        background: paint.background,
        palette: paint.palette,
        chunks: ids,
      },
      camera,
      highlights,
      options.interaction ?? {
        intent: { id: null, revision: 0 },
        focusOrigin: null,
        focusAncestors: [],
        reveal: null,
        selectionRevision: 0,
        selected: new Set<string>(),
      },
      false,
      undefined,
      options.history,
      options.awaitingCoverage,
    );
    let last: Selection | undefined;
    let shown: RegionView | undefined;
    return function draw(now?: number, accepted = true, edge?: RequestedEdge) {
      const margin = strokeMarginCss(paint.style, camera);
      const view = lod.prepare(margin, now ?? 0, now === undefined, last, shown);
      if (options.interaction) {
        highlights.sync(
          buildHighlights(index, [...options.interaction.selected], null, lod.focusId, view.targets)
            .targets,
        );
      }
      const count = lod.append(view, ids, undefined, edge);
      const { blend, expectedB } = lod;
      expect(count! - expectedB).toBeLessThanOrEqual(budget);
      expect(expectedB).toBeLessThanOrEqual(budget);
      if (blend) {
        expect(new Set(blend.chunksB).size).toBe(blend.chunksB.length);
      }
      expect(new Set(ids).size).toBe(ids.length);
      const previous = last;
      if (accepted) {
        last = lod.selection;
        shown = view;
        lod.commit();
      }
      return { choice: lod.selection, view, previous, ids, count, blend, lod };
    };
  }
  function decode(
    camera: ViewportCamera,
    { choice, ids }: { choice: Pick<Selection, 'active'>; ids: readonly string[] },
  ) {
    const blocks = new Set<string>();
    for (const i of choice.active) {
      for (const page of binding.lod!.summary.blocks[i]!) {
        blocks.add(page[camera.mode]);
      }
    }
    const drawn = new DrawnSupport(binding.overview!.model.regions[0]!.bounds);
    for (const id of ids) {
      const { originU, originV, volumes } = pages.get(id)!;
      const field = blocks.has(id) ? 'blocks' : 'objects';
      for (const { geometry, template } of volumes ?? []) {
        const copies =
          (templates.get(template)?.indices.length ?? 0) / (camera.mode === 'plan' ? 6 : 36) || 1;
        for (let offset = 0; offset < geometry.length; offset += 6) {
          if (geometry[offset + 3]! > 0) {
            for (let j = 0; j < copies; j++) {
              const u = originU + geometry[offset]! + 2 * j;
              const v = originV + geometry[offset + 1]!;
              drawn.add(field, u, v, geometry[offset + 3]!, geometry[offset + 4]!);
            }
          }
        }
      }
    }
    return drawn;
  }

  // Test the submitted rectangles themselves. A visible address alone
  // cannot establish coverage of an empty field or its open ancestors.
  function groundAt(ids: readonly string[], u: number, v: number) {
    const submitted = new Set(ids);
    const owners = new Set<string>();
    const { ground, summary } = binding.lod!;
    for (const [part, fields] of ground.entries()) {
      for (const { id } of fields ?? []) {
        if (!submitted.has(id)) {
          continue;
        }
        const { originU, originV, ground: batches } = pages.get(id)!;
        for (const { rectangles } of batches ?? []) {
          for (let i = 0; i < rectangles.length; i += 4) {
            const x = originU + rectangles[i]!;
            const y = originV + rectangles[i + 1]!;
            if (x <= u && u <= x + rectangles[i + 2]! && y <= v && v <= y + rectangles[i + 3]!) {
              owners.add(summary.overview.model.regions[part]!.id);
            }
          }
        }
      }
    }
    return owners;
  }
  return { binding, index, replay, decode, groundAt, pages, backend, overlays };
}
