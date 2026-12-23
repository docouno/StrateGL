import { check } from '../guards.js';
import { createBatches, emitGlyphs } from '../labels/batches.js';
import { writeGlyphs, type BaseMetrics, type Glyph } from '../labels/font.js';
import {
  arrowLength,
  arrowRadius,
  diagramReadingZoom,
  diagramEm,
  textSize,
} from '../layout/diagram-geometry.js';
import type { CheckedDiagram } from '../layout/diagram.js';
import type { PlanDiagram } from '../layout/diagram-model.js';
import { boundary, cellAt } from '../layout/grid.js';
import { packScene } from '../layout/pack.js';
import type { Chunk, SceneSnapshot } from '../layout/snapshot.js';
import type { RenderChunk, RenderView, PolylineBatch } from '../render/backend.js';
import { LABEL_STRIDE, lightLabelInk, type LabelBatches } from '../render/label-batch.js';
import type { CameraView } from '../viewport/camera.js';
import type { DirectPages } from './scene.js';
import { appendPaths } from './ground.js';
import { createRouteOverlay, type RouteBackend } from './routing.js';
import { addPolyline } from './lines.js';

export function isDiagram(scene: unknown): scene is PlanDiagram {
  if (typeof scene !== 'object' || scene === null) {
    return false;
  }
  const kind = Object.getOwnPropertyDescriptor(scene, 'kind');
  if (!kind || !Object.hasOwn(kind, 'value') || kind.value !== 'diagram') {
    return false;
  }
  check(!('schemaVersion' in scene || 'source' in scene), 'Mixed diagram source');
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
  readonly originU: number;
  readonly originV: number;
  visited: number;
  readonly u: number;
  readonly v: number;
  readonly metrics: BaseMetrics;
  readonly glyphs: readonly Glyph[];
}

// Both horizontal edges advance monotonically in the base font, including
// kerning. Look up the visible slice without scanning a long offscreen tail.
function glyphBound(glyphs: readonly Glyph[], edge: 'left' | 'right', position: number): number {
  let lo = 0;
  let hi = glyphs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (glyphs[mid]![edge] < position) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function stroke(rows: number[]): PolylineBatch {
  return { segments: new Float64Array(rows), color: 'outline', width: 1.5, widthUnit: 'css' };
}

function arrowsForChunk(
  drawing: CheckedDiagram,
  chunk: Chunk,
  selected?: ReadonlySet<number>,
): number[] {
  const rows: number[] = [];
  const { pathIndex, t1 } = chunk.corridors;
  for (let row = 0; row < pathIndex.length; row++) {
    const index = pathIndex[row]!;
    if (t1[row] !== 1 || !drawing.arrows.has(index) || (selected && !selected.has(index))) {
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
  prepareCells(camera: CameraView, chunks: number[]): readonly number[];
  prepareText(view: RenderView, chunks: readonly number[]): LabelBatches | undefined;
}

export function prepareDiagramPages(
  drawing: CheckedDiagram,
  snapshot: SceneSnapshot,
  namespace: string,
  register: (id: string, chunk: RenderChunk) => void,
): DirectPages & { diagram: DiagramPages } {
  const { diagram, labels, gap, contours } = drawing;
  // Equal captions share metrics and glyph offsets. Positions and visibility
  // belong to each occurrence, even when two steps occupy the same cell.
  const captions = new Map<BaseMetrics, Glyph[]>();
  function run(originU: number, originV: number, u: number, v: number, metrics: BaseMetrics): Run {
    let glyphs = captions.get(metrics);
    if (!glyphs) {
      glyphs = [];
      writeGlyphs(metrics, glyphs);
      captions.set(metrics, glyphs);
    }
    return { originU, originV, u, v, metrics, glyphs, visited: 0 };
  }

  const batches = createBatches();
  batches.msdf = true;
  batches.screen = new Float32Array(labels.reduce((count, m) => count + m.count, 0) * LABEL_STRIDE);
  let pass = 0;
  const cells = new Map<string, number>();
  const pages = snapshot.chunks.map((chunk, index) => {
    const { ground, nodes, origin, geometryRevision } = chunk;
    const originU = origin[0]!,
      originV = origin[1]!;
    const head = { originU, originV, geometryRevision };
    const prefix = namespace + ':' + index;
    const runs: Run[] = [];
    const outlines: number[] = [];
    const bars: number[] = [];
    for (let i = 0; i < nodes.u.length; i++) {
      const u = nodes.u[i]!,
        v = nodes.v[i]!,
        w = nodes.spanU[i]!,
        h = nodes.spanV[i]!;
      const rank = nodes.entityIndex[i]!;
      const { vertices, bar } = contours[rank]!;
      addPolyline(outlines, vertices, true);
      if (bar) {
        addPolyline(bars, bar);
      }
      runs.push(run(originU, originV, u + w / 2, v + h / 2, labels[rank]!));
    }
    const x = ground.minU[0]!,
      y = ground.minV[0]!;
    const rectangles = new Float32Array([x, y, ground.maxU[0]! - x, ground.maxV[0]! - y]);
    const polylines = outlines.length ? [stroke(outlines)] : [];
    if (bars.length) {
      polylines.push({ ...stroke(bars), width: 2.5 });
    }
    register(prefix, {
      ...head,
      ground: [{ rectangles, color: 'field' }],
      polylines,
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
    return { prefix, runs, lineId, arrowId };
  });
  let next = diagram.steps.length;
  for (const { exit } of diagram.connections) {
    if (!exit) {
      continue;
    }
    // The reading box is the largest world extent of this label at any
    // zoom. Share its run across touched cells so a visible tail doesn't
    // enlarge the frustum for unrelated strokes, highlights or ground.
    const metrics = labels[next++]!;
    const label = run(exit.u, exit.v, 0, 0, metrics);
    const [width, height] = textSize(metrics);
    const { u, v } = snapshot.origin;
    const left = firstLabelCell(exit.u, width / 2, u);
    const top = firstLabelCell(exit.v, height / 2, v);
    const right = cellAt(exit.u + width / 2, u);
    const bottom = cellAt(exit.v + height / 2, v);
    for (let y = top; y <= bottom; y++) {
      for (let x = left; x <= right; x++) {
        const cell = cells.get(x + ',' + y);
        if (cell !== undefined) {
          pages[cell]!.runs.push(label);
        }
      }
    }
  }

  const visibleCells: number[] = [];
  const diagramPages: DiagramPages = {
    marginCss,
    prepareCells(camera, chunks) {
      // The spatial index includes steps that extend beyond their cell.
      // Keep those owners for text and contours, but use only the cells
      // themselves for the perimeter and paths throughout this frame.
      let owners = 0,
        cellCount = 0;
      for (const index of chunks) {
        const chunk = snapshot.chunks[index]!;
        if (strokeCellVisible(chunk, camera)) {
          visibleCells[cellCount++] = index;
        } else if (!visibleSteps(chunk, camera, marginCss(camera.zoom))) {
          continue;
        }
        chunks[owners++] = index;
      }
      chunks.length = owners;
      visibleCells.length = cellCount;
      return visibleCells;
    },
    prepareText(view, chunks) {
      const { camera } = view;
      if (!tipsVisible(camera.zoom)) {
        return undefined;
      }
      const em = diagramEm * Math.min(1, camera.zoom / diagramReadingZoom);
      const { widthCss, heightCss } = camera;
      let count = 0;
      pass++;
      for (const index of chunks) {
        for (const label of pages[index]!.runs) {
          if (label.visited === pass) {
            continue;
          }
          label.visited = pass;
          const { originU, originV, u, v, glyphs, metrics } = label;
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
          const first = x + metrics.left * em < 0 ? glyphBound(glyphs, 'right', -x / em) : 0;
          const end =
            x + metrics.right * em > widthCss
              ? glyphBound(glyphs, 'left', (widthCss - x) / em)
              : metrics.count;
          emitGlyphs(batches.screen, count, glyphs, first, end, 0, x, y, em, 0, 0, em);
          count += end - first;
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
      let count = 0;
      for (const index of chunks) {
        count += visibleSteps(snapshot.chunks[index]!, camera, 0);
      }
      return count;
    },
    append(chunks, camera, _detail, out) {
      const { zoom } = camera;
      let count = 0;
      for (const index of chunks) {
        const page = pages[index]!;
        out[count++] = page.prefix;
        if (
          !page.lineId ||
          !linksVisible(gap, zoom) ||
          !strokeCellVisible(snapshot.chunks[index]!, camera)
        ) {
          continue;
        }
        out[count++] = page.lineId;
        if (page.arrowId && tipsVisible(zoom)) {
          out[count++] = page.arrowId;
        }
      }
      return count;
    },
  };
}

// At a large origin the lower edge can round up to a cell boundary.
// Check the reach in local coordinates before skipping the preceding cell.
function firstLabelCell(center: number, radius: number, origin: number): number {
  const cell = cellAt(center - radius, origin);
  return center - boundary(origin, cell) < radius ? cell - 1 : cell;
}

function marginCss(zoom: number): number {
  return 6 + (tipsVisible(zoom) ? arrowLength * zoom : 0);
}

// A step can extend far beyond its owner cell and enlarge the chunk's
// bounds. Only the cell itself carries strokes, plus the tips and ink.
function strokeCellVisible({ origin, ground }: Chunk, camera: CameraView): boolean {
  const { zoom } = camera;
  const margin = marginCss(zoom);
  const x = origin[0]! - camera.centerU,
    y = origin[1]! - camera.centerV;
  const dx = (camera.widthCss / 2 + margin) / zoom,
    dy = (camera.heightCss / 2 + margin) / zoom;
  return (
    x + ground.minU[0]! <= dx &&
    x + ground.maxU[0]! >= -dx &&
    y + ground.minV[0]! <= dy &&
    y + ground.maxV[0]! >= -dy
  );
}

function visibleSteps({ origin, nodes }: Chunk, camera: CameraView, margin: number): number {
  const { zoom } = camera;
  let count = 0;
  const x = origin[0]! - camera.centerU,
    y = origin[1]! - camera.centerV;
  const dx = (camera.widthCss / 2 + margin) / zoom,
    dy = (camera.heightCss / 2 + margin) / zoom;
  for (let i = 0; i < nodes.u.length; i++) {
    const u = x + nodes.u[i]!,
      v = y + nodes.v[i]!;
    if (u <= dx && u + nodes.spanU[i]! >= -dx && v <= dy && v + nodes.spanV[i]! >= -dy) {
      count++;
    }
  }
  return count;
}

function linksVisible(gap: number, zoom: number): boolean {
  return gap * zoom >= 4;
}

function tipsVisible(zoom: number): boolean {
  return zoom >= diagramReadingZoom / 2;
}

export interface DiagramHighlight {
  install(
    backend: RouteBackend,
    isCurrent: () => boolean,
    chunks: readonly number[],
    zoom: number,
  ): void;
  release(backend: RouteBackend): void;
  readonly ids: ReadonlySet<string>;
  appendVisible(chunks: readonly number[], zoom: number, out: string[]): void;
}

export function prepareDiagramHighlight(
  drawing: CheckedDiagram,
  snapshot: SceneSnapshot,
  input: readonly string[],
  previous?: DiagramHighlight,
): DiagramHighlight | undefined {
  check(Array.isArray(input), 'Expected an array of diagram connection IDs');
  const ids = new Set<string>();
  let same = previous !== undefined;
  for (let i = 0; i < input.length; i++) {
    const field = Object.getOwnPropertyDescriptor(input, i);
    const id: unknown = field?.value;
    check(typeof id === 'string' && drawing.paths.has(id), `Invalid diagram connection at [${i}]`);
    ids.add(id);
    if (same && !previous?.ids.has(id)) {
      same = false;
    }
  }
  if (!ids.size) {
    return undefined;
  }
  if (same && ids.size === previous?.ids.size) {
    return previous;
  }
  const selected = new Set<number>();
  for (const id of ids) {
    for (const segment of drawing.paths.get(id)!) {
      selected.add(segment);
    }
  }

  // Retain a selected section from its first visible frame until the next
  // request. The snapshot already holds the full span and each cell's cuts.
  const { gap } = drawing;
  const overlay = createRouteOverlay();
  // A null page has no selected geometry. Leave tips unexamined below
  // the reading threshold so they can be filled on a later zoom.
  const locations = new Map<number, { line: string; tip?: string | null } | null>();
  return {
    ids,
    install(backend, isCurrent, chunks, zoom) {
      if (!linksVisible(gap, zoom)) {
        return;
      }
      const tips = tipsVisible(zoom);
      for (const index of chunks) {
        const chunk = snapshot.chunks[index]!;
        let location = locations.get(index);
        if (!chunk.corridors.pathIndex.length || location === null) {
          continue;
        }
        const originU = chunk.origin[0]!,
          originV = chunk.origin[1]!;
        if (!location) {
          const rows: number[] = [];
          appendPaths(rows, originU, originV, chunk.corridors, snapshot.corridorSpans, selected);
          if (!rows.length) {
            locations.set(index, null);
            continue;
          }
          const line = overlay.add(backend, isCurrent, 'lines:' + index, {
            originU,
            originV,
            rows,
          });
          if (!isCurrent()) {
            return;
          }
          location = { line };
          locations.set(index, location);
        }
        if (tips && location.tip === undefined) {
          const rows = arrowsForChunk(drawing, chunk, selected);
          location.tip = rows.length
            ? overlay.add(backend, isCurrent, 'arrows:' + index, { originU, originV, rows })
            : null;
          if (!isCurrent()) {
            return;
          }
        }
      }
    },
    release: overlay.release,
    appendVisible(chunks, zoom, out) {
      if (!linksVisible(gap, zoom)) {
        return;
      }
      for (const index of chunks) {
        const location = locations.get(index);
        if (location) {
          out.push(location.line);
          if (location.tip && tipsVisible(zoom)) {
            out.push(location.tip);
          }
        }
      }
    },
  };
}
