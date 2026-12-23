import { finite } from '../finite.js';
import { check, hasPlainObject, isArrayObject } from '../guards.js';
import { measureLabel, type BaseMetrics } from '../labels/font.js';
import {
  diagramShapes,
  type DiagramEnd,
  type DiagramLayout,
  type DiagramStep,
  type LayoutStrategy,
  type PlanDiagram,
} from './diagram-model.js';
import {
  checkDiagramGeometry,
  diagramReadingZoom,
  diagramRowLimit,
  textSize,
  type DiagramGeometry,
} from './diagram-geometry.js';
import { connectDiagram } from './diagram-paths.js';
import type { Footprint, Point, Port } from './model.js';
import { checkId, checkPort, readFootprint } from './validation.js';

export { diagramReadingZoom };

// Read only own data fields, including array entries. Validation and rendering
// must see the same numbers even when the caller edits the source afterwards.
function field<T extends object, K extends keyof T>(row: T, key: K, context: string): T[K] {
  const descriptor = row && Object.getOwnPropertyDescriptor(row, key);
  check(
    descriptor !== undefined && Object.hasOwn(descriptor, 'value'),
    `Expected data property ${context}.${String(key)}`,
  );
  return descriptor.value as T[K];
}

function rows<T, R>(
  input: readonly T[],
  name: string,
  copy: (item: T, where: string) => R,
  limit?: number,
): R[] {
  check(isArrayObject(input), `Expected array for ${name}`);
  const count = input.length;
  check(limit === undefined || count <= limit, `Diagram budget exceeded by ${name}`);
  const result: R[] = [];
  for (let i = 0; i < count; i++) {
    result.push(copy(field(input, i, name), `${name}[${i}]`));
  }
  return result;
}

function readId(id: string, where: string): string {
  checkId(id, where);
  return id;
}

function point(p: Point, where: string): Point {
  check(hasPlainObject(p), `Invalid point at ${where}`);
  return {
    u: finite(field(p, 'u', where), where + '.u'),
    v: finite(field(p, 'v', where), where + '.v'),
  };
}

function end(ref: DiagramEnd, where: string): DiagramEnd {
  check(hasPlainObject(ref), `Invalid end at ${where}`);
  return {
    entityId: readId(field(ref, 'entityId', where), where + '.entityId'),
    portId: readId(field(ref, 'portId', where), where + '.portId'),
  };
}

function label(text: string, where: string, remaining = diagramRowLimit): BaseMetrics {
  const metrics = typeof text === 'string' ? measureLabel(text, remaining) : undefined;
  check(metrics !== undefined, `Empty or unsupported diagram text at ${where}`);
  return metrics;
}

function measure(text: string): Footprint {
  return textSize(label(text, 'measure'));
}

function step(row: DiagramStep, where: string): DiagramStep {
  check(hasPlainObject(row), `Invalid step at ${where}`);
  const id = readId(field(row, 'id', where), where);
  const shape = field(row, 'shape', id);
  check(typeof shape === 'string' && Object.hasOwn(diagramShapes, shape), `Invalid shape of ${id}`);
  const size = field(row, 'footprint', id);
  check(isArrayObject(size) && size.length === 2, `Invalid footprint of ${id}`);
  const footprint: Footprint = [field(size, 0, id), field(size, 1, id)];
  readFootprint(footprint, id, { spanU: 0, spanV: 0 });
  const [w, h] = footprint;
  check(
    shape === 'rectangle' || shape === 'diamond' || w >= 1.5 * h,
    `Invalid aspect ratio of ${id}`,
  );
  const ids = new Set<string>();
  const ports = rows(field(row, 'ports', id), id + '.ports', (port, at): Port => {
    check(hasPlainObject(port), `Invalid port at ${at}`);
    const name = readId(field(port, 'id', at), at);
    check(!ids.has(name), `Duplicate port ${id}/${name}`);
    ids.add(name);
    const p = checkPort(
      { ...point(port, at), id: name, side: field(port, 'side', at), z: field(port, 'z', at) },
      w,
      h,
      id,
      0,
    );
    if (shape !== 'rectangle') {
      check(
        p.side === 'uMin' || p.side === 'uMax' ? p.v === h / 2 : p.u === w / 2,
        `Expected a side midpoint (diamond vertex) for port ${id}/${name}`,
      );
    }
    return p;
  });
  return { id, shape, ...point(row, id), footprint, ports, text: field(row, 'text', id) };
}

function capture(layout: DiagramLayout, geometryRevision: number): PlanDiagram {
  check(
    Number.isSafeInteger(geometryRevision) && geometryRevision >= 0,
    'Invalid geometryRevision',
  );
  check(hasPlainObject(layout), 'Expected a diagram layout');
  const containerId = readId(field(layout, 'containerId', 'diagram'), 'containerId');
  const steps = rows(field(layout, 'steps', containerId), 'steps', step, diagramRowLimit / 8);
  check(steps.length > 0, 'Expected at least one diagram step');
  const segments = rows(
    field(layout, 'segments', containerId),
    'segments',
    (row, where) => {
      check(hasPlainObject(row), `Invalid segment at ${where}`);
      const id = readId(field(row, 'id', where), where);
      return {
        id,
        from: point(field(row, 'from', id), id + '.from'),
        to: point(field(row, 'to', id), id + '.to'),
      };
    },
    diagramRowLimit / 2,
  );
  let remaining = diagramRowLimit;
  const connections = rows(
    field(layout, 'connections', containerId),
    'connections',
    (row, where) => {
      check(hasPlainObject(row), `Invalid connection at ${where}`);
      const id = readId(field(row, 'id', where), where);
      const directed = field(row, 'directed', id);
      check(typeof directed === 'boolean', `Invalid directed flag of ${id}`);
      const path = rows(field(row, 'segments', id), id + '.segments', readId, remaining);
      check(path.length > 0, `Empty path of ${id}`);
      remaining -= path.length;
      const connection = {
        id,
        directed,
        source: end(field(row, 'source', id), id + '.source'),
        target: end(field(row, 'target', id), id + '.target'),
        segments: path,
      };
      if (!('exit' in row)) {
        return connection;
      }
      const exit = field(row, 'exit', id);
      check(exit !== undefined, `Invalid exit of ${id}`);
      return {
        ...connection,
        exit: { ...point(exit, id + '.exit'), text: field(exit, 'text', id) },
      };
    },
    remaining,
  );
  return { kind: 'diagram', geometryRevision, containerId, steps, segments, connections };
}

export interface CheckedDiagram extends DiagramGeometry {
  readonly diagram: PlanDiagram;
  readonly paths: ReadonlyMap<string, readonly number[]>;
  readonly arrows: ReadonlySet<number>;
  readonly labels: readonly BaseMetrics[];
}

function validate(layout: DiagramLayout, geometryRevision: number): CheckedDiagram {
  const diagram = capture(layout, geometryRevision);
  const topology = connectDiagram(diagram);
  // Reserve one cell and its rim, unsplit lines with highlights, shared
  // arrowheads, all outlines and one required glyph per label. Geometry
  // checks the actual cell grid and the cost of splitting the lines.
  let extra = diagramRowLimit - 5 - 2 * diagram.segments.length - 4 * topology.arrows.size;
  for (const { shape } of diagram.steps) {
    extra -= diagramShapes[shape] + 1;
  }
  for (const { exit } of diagram.connections) {
    if (exit) {
      extra--;
    }
  }
  check(extra >= 0, 'Diagram exceeds row budget before text measurement');
  // Repeated labels can contain long runs of spaces. Measure each string
  // once per validation, but charge its glyphs at every occurrence.
  const measured = new Map<string, BaseMetrics>();
  function takeLabel(text: string, where: string) {
    let metrics = measured.get(text);
    if (!metrics) {
      metrics = label(text, where, extra + 1);
      measured.set(text, metrics);
    }
    extra -= metrics.count - 1;
    check(extra >= 0, 'Label exceeds glyph budget');
    return metrics;
  }
  const labels = diagram.steps.map((s) => takeLabel(s.text, s.id));
  for (const { exit, id } of diagram.connections) {
    if (exit) {
      labels.push(takeLabel(exit.text, id + '.exit'));
    }
  }
  const geometry = checkDiagramGeometry(diagram, topology, labels);
  return { diagram, ...geometry, paths: topology.paths, arrows: topology.arrows, labels };
}

export function checkDiagram(diagram: PlanDiagram): CheckedDiagram {
  check(field(diagram, 'kind', 'diagram') === 'diagram', 'Invalid diagram kind');
  return validate(diagram, field(diagram, 'geometryRevision', 'diagram'));
}

/** Run the host strategy once and return a self-contained, validated drawing. */
export function layoutDiagram<T>(
  input: T,
  strategy: LayoutStrategy<T>,
  options: { readonly geometryRevision?: number } = {},
): PlanDiagram {
  check(typeof strategy === 'function', 'Expected a diagram strategy');
  check(hasPlainObject(options), 'Invalid diagram options');
  const { geometryRevision = 0 } = options;
  return validate(strategy(input, { measure }), geometryRevision).diagram;
}
