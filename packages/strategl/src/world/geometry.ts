import type { Footprint, Port } from '../layout/model.js';
import { indexPorts } from '../layout/validation.js';
import type { VolumeTemplate } from '../render/backend.js';
import type { AssemblyBox, AssemblyPoint, AssemblyScale } from './types.js';
import { check, checkObject, forEachDense, normZero, own } from './validate.js';

export const ASSEMBLY_ORIGIN: AssemblyPoint = /* @__PURE__ */ Object.freeze([0, 0, 0]);
const AXES = [0, 1, 2] as const;

// Emit front-visible dimetric faces (+Z, +V, +U) before back faces (-V, -U, -Z)
// for Early-Z rejection and deterministic depth tie-breaking on thin boxes.
const BOX_FACES = [
  [2, 1, 0, 1],
  [1, 1, 0, 2],
  [0, 1, 1, 2],
  [1, -1, 0, 2],
  [0, -1, 1, 2],
  [2, -1, 0, 1],
] as const;

export function copyFootprint(footprint: unknown, context: string): Footprint {
  if (
    !Array.isArray(footprint) ||
    footprint.length !== 2 ||
    !Object.hasOwn(footprint, 0) ||
    !Object.hasOwn(footprint, 1)
  ) {
    throw new RangeError(`Invalid footprint in ${context}`);
  }
  const u: unknown = footprint[0];
  const v: unknown = footprint[1];
  if (
    typeof u !== 'number' ||
    typeof v !== 'number' ||
    !Number.isInteger(u) ||
    u <= 0 ||
    u > 0xffffffff ||
    !Number.isInteger(v) ||
    v <= 0 ||
    v > 0xffffffff
  ) {
    throw new RangeError(`Invalid footprint in ${context}`);
  }
  return [u, v];
}

export function copyPorts(
  ports: unknown,
  [u, v]: Footprint,
  context: string,
  maxHeight: number = Infinity,
): readonly Port[] {
  check(Array.isArray(ports), `Expected physical ports in ${context}`);
  if (ports.length === 0) {
    return Object.freeze([]);
  }
  const ownPorts: Port[] = [];
  forEachDense(ports, `ports of ${context}`, (raw, index) => {
    const port = checkObject(raw, `port ${index} of ${context}`);
    const id = own(port, 'id');
    const side = own(port, 'side');
    const pu = own(port, 'u');
    const pv = own(port, 'v');
    const pz = own(port, 'z');
    check(typeof id === 'string' && id.length > 0, `Invalid port.id of ${context}`);
    check(
      (side === 'uMin' || side === 'uMax' || side === 'vMin' || side === 'vMax') &&
        typeof pu === 'number' &&
        typeof pv === 'number' &&
        typeof pz === 'number',
      `Invalid coordinates or side of port ${context}/${id}`,
    );
    ownPorts.push({ id, side, u: pu, v: pv, z: pz });
  });
  let indexed: Map<string, Port>;
  try {
    indexed = indexPorts(ownPorts, u, v, context);
  } catch (error) {
    throw error instanceof RangeError
      ? error
      : new RangeError(error instanceof Error ? error.message : String(error));
  }
  const result: Port[] = [];
  for (const { id, side, u: pu, v: pv, z } of indexed.values()) {
    check(z <= maxHeight, `Invalid height of port "${id}" in ${context}`);
    result.push(Object.freeze({ id, side, u: normZero(pu), v: normZero(pv), z: normZero(z) }));
  }
  return Object.freeze(result);
}

export function normalizedBox(raw: unknown, context: string): AssemblyBox {
  const box = checkObject(raw, context);
  const min = own(box, 'min');
  const max = own(box, 'max');
  const material = own(box, 'material');
  check(
    Array.isArray(min) &&
      min.length === 3 &&
      Array.isArray(max) &&
      max.length === 3 &&
      typeof material === 'string',
    `Invalid normalized box in ${context}`,
  );
  const low: [number, number, number] = [0, 0, 0];
  const high: [number, number, number] = [0, 0, 0];
  const maxValues: readonly unknown[] = max;
  forEachDense(min, `${context}.min`, (value, i) => {
    const upper = maxValues[i];
    check(
      Object.hasOwn(maxValues, i) &&
        typeof value === 'number' &&
        typeof upper === 'number' &&
        Number.isFinite(value) &&
        Number.isFinite(upper) &&
        value >= 0 &&
        value < upper &&
        upper <= 1,
      `Invalid normalized box in ${context}`,
    );
    const lo = normZero(Math.fround(value));
    const hi = normZero(Math.fround(upper));
    check(lo < hi, `Box collapses in Float32 in ${context}`);
    low[i] = lo;
    high[i] = hi;
  });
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
  return Object.freeze({ vertices, indices });
}

export function unitBoxTemplate(): VolumeTemplate {
  return boxTemplate([{ min: ASSEMBLY_ORIGIN, max: [1, 1, 1], material: '' }]);
}

export function scalePoint(point: AssemblyPoint, scale: AssemblyScale): AssemblyPoint {
  return [point[0] * scale[0], point[1] * scale[1], point[2] * scale[2]];
}
