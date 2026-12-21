import { check } from '../guards.js';
import { createBatches, emitGlyphs } from '../labels/batches.js';
import { writeGlyphs, type BaseMetrics, type Glyph } from '../labels/font.js';
import {
  arrowLength,
  arrowRadius,
  diagramReadingZoom,
  diagramEm,
} from '../layout/diagram-geometry.js';
import type { CheckedDiagram } from '../layout/diagram.js';
import type { PlanDiagram } from '../layout/diagram-model.js';
import { cellAt } from '../layout/grid.js';
import { packScene } from '../layout/pack.js';
import type { Chunk, SceneSnapshot } from '../layout/snapshot.js';
import type { RenderChunk, RenderView, PolylineBatch } from '../render/backend.js';
import { LABEL_STRIDE, lightLabelInk, type LabelBatches } from '../render/label-batch.js';
import type { DirectPages } from './scene.js';
import { appendPaths } from './ground.js';
import { addPolyline, stepPath } from './lines.js';

export function isDiagram(scene: unknown): scene is PlanDiagram {
  if (typeof scene !== 'object' || !scene || !('kind' in scene)) {
    return false;
  }
  const kind = Object.getOwnPropertyDescriptor(scene, 'kind');
  check(
    kind !== undefined &&
      Object.hasOwn(kind, 'value') &&
      kind.value === 'diagram' &&
      !('schemaVersion' in scene || 'source' in scene),
    'Invalid or mixed diagram source',
  );
  return true;
}

/** One primary fragment and one corridor per physical stroke. The snapshot
 * remains private. The host can replace or clone its diagram independently. */
export function packDiagram({ diagram, origin, spanU, spanV }: CheckedDiagram): SceneSnapshot {
  const { containerId, steps, segments, connections, geometryRevision } = diagram;
  return packScene(
    {
      origin,
      containers: [{ id: containerId, parentId: null }],
      fragments: [
        {
          fragmentId: containerId,
          logicalContainerId: containerId,
          spatialHostId: containerId,
          role: 'primary',
          ...origin,
          spanU,
          spanV,
        },
      ],
      nodes: steps.map(({ id, footprint, ports }) => ({ id, containerId, footprint, ports })),
      placements: steps.map(({ id, u, v }) => ({
        entityId: id,
        fragmentId: containerId,
        u,
        v,
        baseZ: 0,
        heightEnvelope: 0,
      })),
      edges: connections.map(({ id, source, target, directed }) => ({
        id,
        source,
        target,
        directed,
      })),
      corridors: segments.map(({ id, from, to }) => ({ id, points: [from, to] })),
      landmarks: [],
      routes: [],
    },
    { geometryRevision },
  );
}

interface Run {
  readonly u: number;
  readonly v: number;
  readonly metrics: BaseMetrics;
  readonly glyphs: Glyph[];
}

function run(u: number, v: number, metrics: BaseMetrics): Run {
  const glyphs: Glyph[] = [];
  writeGlyphs(metrics, glyphs);
  return { u, v, metrics, glyphs };
}

function stroke(rows: number[]): PolylineBatch {
  return { segments: new Float64Array(rows), color: 'outline', width: 1.5, widthUnit: 'css' };
}

function arrowsForChunk(drawing: CheckedDiagram, chunk: Chunk): number[] {
  const rows: number[] = [];
  const { pathIndex, t1 } = chunk.corridors;
  for (let row = 0; row < pathIndex.length; row++) {
    const index = pathIndex[row]!;
    if (t1[row] !== 1 || !drawing.arrows.has(index)) {
      continue;
    }
    const { from, to } = drawing.diagram.segments[index]!;
    const x = to.u - chunk.origin[0]!,
      y = to.v - chunk.origin[1]!;
    const du = Math.sign(to.u - from.u),
      dv = Math.sign(to.v - from.v);
    const u = x - du * arrowLength,
      v = y - dv * arrowLength;
    addPolyline(rows, [
      [u - dv * arrowRadius, v + du * arrowRadius, 0],
      [x, y, 0],
      [u + dv * arrowRadius, v - du * arrowRadius, 0],
    ]);
  }
  return rows;
}

export interface DiagramPages {
  marginCss(zoom: number): number;
  prepareText(view: RenderView, chunks: readonly number[]): LabelBatches | undefined;
}

export function prepareDiagramPages(
  drawing: CheckedDiagram,
  snapshot: SceneSnapshot,
  namespace: string,
  register: (id: string, chunk: RenderChunk) => void,
): DirectPages & { diagram: DiagramPages } {
  const { diagram, labels, gap } = drawing;
  const batches = createBatches();
  batches.msdf = true;
  batches.screen = new Float32Array(labels.reduce((count, m) => count + m.count, 0) * LABEL_STRIDE);
  let overhang = 0;
  const cells = new Map<string, number>();
  const pages = snapshot.chunks.map((chunk, index) => {
    const { ground, nodes, origin, geometryRevision } = chunk;
    const originU = origin[0]!,
      originV = origin[1]!;
    const head = { originU, originV, geometryRevision };
    const prefix = namespace + ':' + index;
    const runs: Run[] = [];
    const outlines: number[] = [];
    for (let i = 0; i < nodes.u.length; i++) {
      const u = nodes.u[i]!,
        v = nodes.v[i]!,
        w = nodes.spanU[i]!,
        h = nodes.spanV[i]!;
      const rank = nodes.entityIndex[i]!;
      addPolyline(outlines, stepPath(u, v, w, h, diagram.steps[rank]!.shape === 'diamond'), true);
      runs.push(run(u + w / 2, v + h / 2, labels[rank]!));
    }
    const x = ground.minU[0]!,
      y = ground.minV[0]!;
    const rectangles = new Float32Array([x, y, ground.maxU[0]! - x, ground.maxV[0]! - y]);
    register(prefix, {
      ...head,
      ground: [{ rectangles, color: 'field' }],
      polylines: outlines.length ? [stroke(outlines)] : [],
    });
    const lines: number[] = [];
    appendPaths(lines, originU, originV, chunk.corridors, snapshot.corridorSpans);
    const arrows = arrowsForChunk(drawing, chunk);
    const lineId = lines.length ? prefix + ':lines' : undefined;
    const arrowId = arrows.length ? prefix + ':arrows' : undefined;
    if (lineId) {
      register(lineId, { ...head, polylines: [stroke(lines)] });
    }
    if (arrowId) {
      register(arrowId, { ...head, polylines: [stroke(arrows)] });
    }
    cells.set(chunk.cellU + ',' + chunk.cellV, index);
    return { prefix, originU, originV, runs, lineId, arrowId };
  });
  let next = diagram.steps.length;
  for (const { exit } of diagram.connections) {
    if (!exit) {
      continue;
    }
    const key = cellAt(exit.u, snapshot.origin.u) + ',' + cellAt(exit.v, snapshot.origin.v);
    const page = pages[cells.get(key)!]!;
    const metrics = labels[next++]!;
    overhang = Math.max(overhang, metrics.right, metrics.bottom);
    page.runs.push(run(exit.u - page.originU, exit.v - page.originV, metrics));
  }

  const diagramPages: DiagramPages = {
    marginCss(scale) {
      return 6 + Math.max(arrowLength * scale, overhang * diagramEm);
    },
    prepareText(view, chunks) {
      const { camera } = view;
      if (camera.zoom < diagramReadingZoom / 2) {
        return undefined;
      }
      const em = diagramEm * Math.min(1, camera.zoom / diagramReadingZoom);
      const { widthCss, heightCss } = camera;
      let count = 0;
      for (const index of chunks) {
        const { originU, originV, runs } = pages[index]!;
        for (const { u, v, glyphs, metrics } of runs) {
          const x = widthCss / 2 + (originU - camera.centerU + u) * camera.zoom;
          const y = heightCss / 2 + (originV - camera.centerV + v) * camera.zoom;
          if (
            x + metrics.right * em < 0 ||
            y + metrics.bottom * em < 0 ||
            x + metrics.left * em > widthCss ||
            y + metrics.top * em > heightCss
          ) {
            continue;
          }
          emitGlyphs(batches.screen, count, glyphs, metrics.count, 0, x, y, em, 0, 0, em);
          count += metrics.count;
        }
      }
      batches.lightInk = lightLabelInk(view.palette?.field ?? view.background);
      batches.screenCount = count;
      return count ? batches : undefined;
    },
  };
  return {
    diagram: diagramPages,
    countVisible(camera, chunks) {
      const { zoom } = camera;
      const dx = camera.widthCss / 2 / zoom,
        dy = camera.heightCss / 2 / zoom;
      let count = 0;
      for (const index of chunks) {
        const { origin, nodes } = snapshot.chunks[index]!;
        for (let i = 0; i < nodes.u.length; i++) {
          const x = origin[0]! - camera.centerU + nodes.u[i]!,
            y = origin[1]! - camera.centerV + nodes.v[i]!;
          if (x <= dx && x + nodes.spanU[i]! >= -dx && y <= dy && y + nodes.spanV[i]! >= -dy) {
            count++;
          }
        }
      }
      return count;
    },
    append(chunks, { zoom }, _detail, out) {
      let count = 0;
      for (const index of chunks) {
        const page = pages[index]!;
        out[count++] = page.prefix;
        if (page.lineId && gap * zoom >= 4) {
          out[count++] = page.lineId;
        }
        if (page.arrowId && zoom >= diagramReadingZoom / 2) {
          out[count++] = page.arrowId;
        }
      }
      return count;
    },
  };
}
