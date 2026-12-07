import type { Footprint, Port } from '../layout/model.js';
import type { VolumeTemplate } from '../render/backend.js';
import { addId, check } from './atlas.js';
import type { AssemblyBox, AssemblyPoint } from './types.js';

export const ASSEMBLY_ORIGIN: AssemblyPoint = Object.freeze([0, 0, 0]);
const AXES = [0, 1, 2] as const;
const BOX_FACES = [
  [2, 1, 0, 1],
  [1, -1, 0, 2],
  [0, -1, 1, 2],
  [1, 1, 0, 2],
  [0, 1, 1, 2],
  [2, -1, 0, 1],
] as const;

export function copyFootprint(footprint: Footprint, context: string): Footprint {
  check(
    Array.isArray(footprint) &&
      footprint.length === 2 &&
      [footprint[0], footprint[1]].every(
        (span) => Number.isInteger(span) && span > 0 && span <= 0xffffffff,
      ),
    `Invalid footprint in ${context}`,
  );
  return [footprint[0], footprint[1]];
}

export function copyPorts(
  ports: readonly Port[],
  [u, v]: Footprint,
  context: string,
  maxHeight = Infinity,
): readonly Port[] {
  check(Array.isArray(ports), `Expected physical ports in ${context}`);
  const ids = new Set<string>();
  return ports.map((port: Port) => {
    addId(ids, port.id, context);
    const onSide =
      (port.side === 'uMin' && port.u === 0) ||
      (port.side === 'uMax' && port.u === u) ||
      (port.side === 'vMin' && port.v === 0) ||
      (port.side === 'vMax' && port.v === v);
    check(
      onSide &&
        Number.isFinite(port.u) &&
        Number.isFinite(port.v) &&
        port.u >= 0 &&
        port.u <= u &&
        port.v >= 0 &&
        port.v <= v &&
        Number.isFinite(port.z) &&
        port.z >= 0 &&
        port.z <= maxHeight,
      `Invalid port "${port.id}" in ${context}`,
    );
    return { id: port.id, side: port.side, u: port.u, v: port.v, z: port.z };
  });
}

export function normalizedBox({ min, max, material }: AssemblyBox, context: string): AssemblyBox {
  check(
    Array.isArray(min) &&
      min.length === 3 &&
      Array.isArray(max) &&
      max.length === 3 &&
      AXES.every(
        (i) =>
          [min[i], max[i]].every(Number.isFinite) && min[i] >= 0 && min[i] < max[i] && max[i] <= 1,
      ),
    `Invalid normalized box in ${context}`,
  );
  const low: AssemblyPoint = [Math.fround(min[0]), Math.fround(min[1]), Math.fround(min[2])];
  const high: AssemblyPoint = [Math.fround(max[0]), Math.fround(max[1]), Math.fround(max[2])];
  check(
    AXES.every((i) => low[i] < high[i]),
    `Box collapses in Float32 in ${context}`,
  );
  return { min: low, max: high, material };
}

export function enclosingBox(boxes: readonly AssemblyBox[], material: string): AssemblyBox {
  const min: [number, number, number] = [1, 1, 1];
  const max: [number, number, number] = [0, 0, 0];
  for (const box of boxes) {
    for (const i of AXES) {
      min[i] = Math.min(min[i], box.min[i]);
      max[i] = Math.max(max[i], box.max[i]);
    }
  }
  return { min, max, material };
}

export function boxTemplate(boxes: readonly AssemblyBox[], flat = false): VolumeTemplate {
  const faces = flat ? BOX_FACES.slice(0, 1) : BOX_FACES;
  const faceCount = boxes.length * faces.length;
  const vertices = new Float32Array(faceCount * 32);
  const indices =
    faceCount * 4 <= 0xffff ? new Uint16Array(faceCount * 6) : new Uint32Array(faceCount * 6);
  let face = 0;
  for (const { min, max } of boxes) {
    for (const [axis, sign, sAxis, tAxis] of faces) {
      for (let corner = 0; corner < 4; corner++) {
        const s = corner & 1;
        const t = corner >> 1;
        const offset = face * 32 + corner * 8;
        vertices[offset + axis] = sign > 0 ? max[axis] : min[axis];
        vertices[offset + sAxis] = s ? max[sAxis] : min[sAxis];
        vertices[offset + tAxis] = t ? max[tAxis] : min[tAxis];
        vertices[offset + axis + 3] = sign;
        vertices[offset + 6] = s;
        vertices[offset + 7] = t;
      }
      const vertex = face * 4;
      const forward = (axis === 1 ? -1 : 1) === sign;
      indices.set(
        forward
          ? [vertex, vertex + 1, vertex + 2, vertex + 2, vertex + 1, vertex + 3]
          : [vertex, vertex + 2, vertex + 1, vertex + 2, vertex + 3, vertex + 1],
        face * 6,
      );
      face++;
    }
  }
  return { vertices, indices };
}

export function scalePoint([u, v, z]: AssemblyPoint, scale: AssemblyPoint): AssemblyPoint {
  return [u * scale[0], v * scale[1], z * scale[2]];
}
