import { check } from '../guards.js';
import { packedLineCoordinate } from '../segment.js';
import type { DiagramStep } from './diagram-model.js';

type Vertex = readonly [u: number, v: number, z: 0];

/** Clockwise in plan view. Every consumer uses the same chunk-local vertices. */
export interface StepContour {
  readonly vertices: readonly Vertex[];
  readonly bar?: readonly [Vertex, Vertex];
}

export function fitsStepText(
  { shape, footprint: [w, h] }: DiagramStep,
  width: number,
  height: number,
): boolean {
  switch (shape) {
    case 'rectangle':
      return width <= w && height <= h;
    case 'diamond':
      return width / w + height / h <= 1;
    case 'hexagon':
      return width + h / 2 <= w && height <= h;
    case 'capsule':
      return width + h <= w && height <= h;
    default:
      return width <= w && 2 * height <= h;
  }
}

// Eight chords per half-circle. Pin the four tangencies and the two
// horizontal ports exactly, without evaluating trig at the axes.
function capsule(w: number, h: number): Vertex[] {
  const r = h / 2;
  const vertices: Vertex[] = [];
  for (const sign of [1, -1]) {
    const center = sign === 1 ? w - r : r;
    vertices.push([center, sign === 1 ? 0 : h, 0]);
    for (let i = -3; i <= 3; i++) {
      const t = (i * Math.PI) / 8;
      vertices.push(
        i === 0
          ? [sign === 1 ? w : 0, r, 0]
          : [center + sign * r * Math.cos(t), r + sign * r * Math.sin(t), 0],
      );
    }
    vertices.push([center, sign === 1 ? h : 0, 0]);
  }
  return vertices;
}

function outline({ shape, footprint: [w, h] }: DiagramStep): Vertex[] {
  const x = w / 2,
    y = h / 2,
    cut = h / 4;
  switch (shape) {
    case 'rectangle':
      return [
        [0, 0, 0],
        [w, 0, 0],
        [w, h, 0],
        [0, h, 0],
      ];
    case 'diamond':
      return [
        [x, 0, 0],
        [w, y, 0],
        [x, h, 0],
        [0, y, 0],
      ];
    case 'hexagon':
      return [
        [cut, 0, 0],
        [w - cut, 0, 0],
        [w, y, 0],
        [w - cut, h, 0],
        [cut, h, 0],
        [0, y, 0],
      ];
    case 'pentagon-up':
    case 'pentagon-up-marked':
      return [
        [0, cut, 0],
        [x, 0, 0],
        [w, cut, 0],
        [w, h, 0],
        [0, h, 0],
      ];
    case 'pentagon-down':
    case 'pentagon-down-marked':
      return [
        [w, h - cut, 0],
        [x, h, 0],
        [0, h - cut, 0],
        [0, 0, 0],
        [w, 0, 0],
      ];
    case 'capsule':
      return capsule(w, h);
  }
}

export function stepContour(step: DiagramStep, u: number, v: number): StepContour {
  const [w, h] = step.footprint;
  // Keep the Float64 contour for CPU hits and the line encoder. Rounding
  // an exact side port twice can put it just outside its own polygon.
  const vertices = outline(step).map(([x, y]): Vertex => [u + x, v + y, 0]);
  const maxU = packedLineCoordinate(u + w);
  const maxV = packedLineCoordinate(v + h);
  const packed = vertices.map(([x, y]) => {
    const a = packedLineCoordinate(x),
      b = packedLineCoordinate(y);
    check(a >= u && a <= maxU && b >= v && b <= maxV, 'Invalid packed contour of ' + step.id);
    return [a, b] as const;
  });
  // Every corner must survive packing and still turn in the same direction.
  for (let i = 0; i < packed.length; i++) {
    const a = packed[i]!,
      b = packed[(i + 1) % packed.length]!,
      c = packed[(i + 2) % packed.length]!;
    check(
      (b[0] - a[0]) * (c[1] - b[1]) > (b[1] - a[1]) * (c[0] - b[0]),
      'Collapsed contour of ' + step.id,
    );
  }
  return step.shape === 'pentagon-up-marked' || step.shape === 'pentagon-down-marked'
    ? { vertices, bar: [vertices[0]!, vertices[2]!] }
    : { vertices };
}
