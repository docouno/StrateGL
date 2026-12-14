export function check(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new RangeError(message);
  }
}

/** Inspecting a host exception must not mask the failure if it is unreadable. */
export function errorMessage(error: unknown, fallback: string): string {
  try {
    if (error instanceof Error) {
      const message: unknown = error.message;
      if (typeof message === 'string' && message.length > 0) {
        return message;
      }
    }
  } catch {
    // The failure still needs a diagnostic if the original error is unreadable.
  }
  return fallback;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return (
    proto === Object.prototype ||
    proto === null ||
    Object.prototype.toString.call(value) === '[object Object]'
  );
}

/** Runtime plain-object check without widening already-typed values. */
export function hasPlainObject(value: unknown): boolean {
  return isPlainObject(value);
}

/** Runtime array check without narrowing `readonly T[]` into `any[]`. */
export function isArrayObject(value: unknown): boolean {
  return Array.isArray(value);
}

export function own<T extends object, K extends keyof T>(input: T, key: K): T[K] | undefined;
export function own(input: object, key: string): unknown;
export function own(input: object, key: string): unknown {
  return Object.hasOwn(input, key) ? (input as Record<string, unknown>)[key] : undefined;
}

export function forEachDense(
  value: unknown,
  context: string,
  visit: (item: unknown, index: number) => void,
): void {
  if (!Array.isArray(value)) {
    throw new RangeError(`Expected an array for ${context}`);
  }
  const items: readonly unknown[] = value;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === undefined && !Object.hasOwn(items, i)) {
      throw new RangeError(`Sparse entry at index ${i} in ${context}`);
    }
    visit(item, i);
  }
}

function intrinsicGetter<T, R>(proto: object, property: PropertyKey): ((this: T) => R) | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(proto, property);
  if (descriptor === undefined) {
    return undefined;
  }
  const getter: unknown = Reflect.get(descriptor, 'get');
  return typeof getter === 'function' ? (getter as (this: T) => R) : undefined;
}

const typedArrayProto = /* @__PURE__ */ (() =>
  Object.getPrototypeOf(Uint8Array.prototype) as object)();

const typedArrayTag = /* @__PURE__ */ (() =>
  intrinsicGetter<unknown, string | undefined>(typedArrayProto, Symbol.toStringTag)!)();

const typedArrayBufferGetter = /* @__PURE__ */ (() =>
  intrinsicGetter<ArrayBufferView, ArrayBuffer>(typedArrayProto, 'buffer')!)();

const typedArrayLengthGetter = /* @__PURE__ */ (() =>
  intrinsicGetter<ArrayBufferView, number>(typedArrayProto, 'length')!)();

const typedArrayByteOffsetGetter = /* @__PURE__ */ (() =>
  intrinsicGetter<ArrayBufferView, number>(typedArrayProto, 'byteOffset')!)();

const typedArrayByteLengthGetter = /* @__PURE__ */ (() =>
  intrinsicGetter<ArrayBufferView, number>(typedArrayProto, 'byteLength')!)();

const NativeDataView = DataView;

const dataViewBufferGetter = /* @__PURE__ */ (() =>
  intrinsicGetter<DataView, ArrayBuffer>(DataView.prototype, 'buffer')!)();

const dataViewByteOffsetGetter = /* @__PURE__ */ (() =>
  intrinsicGetter<DataView, number>(DataView.prototype, 'byteOffset')!)();

const dataViewByteLengthGetter = /* @__PURE__ */ (() =>
  intrinsicGetter<DataView, number>(DataView.prototype, 'byteLength')!)();

const arrayBufferByteLengthGetter = /* @__PURE__ */ (() =>
  intrinsicGetter<ArrayBuffer, number>(ArrayBuffer.prototype, 'byteLength')!)();

const arrayBufferResizableGetter = /* @__PURE__ */ (() =>
  intrinsicGetter<ArrayBuffer, boolean>(ArrayBuffer.prototype, 'resizable'))();

const arrayBufferDetachedGetter = /* @__PURE__ */ (() =>
  intrinsicGetter<ArrayBuffer, boolean>(ArrayBuffer.prototype, 'detached'))();

interface TypedArrayTagMap {
  Int32Array: Int32Array;
  Uint8Array: Uint8Array;
  Uint16Array: Uint16Array;
  Uint32Array: Uint32Array;
  Float32Array: Float32Array;
  Float64Array: Float64Array;
}

export function isTypedArray<Tag extends keyof TypedArrayTagMap>(
  value: unknown,
  tag: Tag,
): value is TypedArrayTagMap[Tag] {
  return typedArrayTag.call(value) === tag;
}

export function typedArrayBuffer(value: ArrayBufferView): ArrayBuffer {
  return typedArrayBufferGetter.call(value);
}

export function typedArrayLength(value: ArrayBufferView): number {
  return typedArrayLengthGetter.call(value);
}

export function typedArrayByteOffset(value: ArrayBufferView): number {
  return typedArrayByteOffsetGetter.call(value);
}

export function typedArrayByteLength(value: ArrayBufferView): number {
  return typedArrayByteLengthGetter.call(value);
}

export function isDataView(value: unknown): value is DataView {
  try {
    dataViewByteLengthGetter.call(value as DataView);
    return true;
  } catch {
    return false;
  }
}

export function dataViewBuffer(value: DataView): ArrayBuffer {
  return dataViewBufferGetter.call(value);
}

export function dataViewByteOffset(value: DataView): number {
  return dataViewByteOffsetGetter.call(value);
}

export function dataViewByteLength(value: DataView): number {
  return dataViewByteLengthGetter.call(value);
}

export function isTypedArrayWithLength<Tag extends keyof TypedArrayTagMap>(
  value: unknown,
  tag: Tag,
  length: number,
): value is TypedArrayTagMap[Tag] {
  return (
    typedArrayTag.call(value) === tag &&
    typedArrayLengthGetter.call(value as ArrayBufferView) === length
  );
}

export function arrayBufferByteLength(buffer: unknown, message: string): number {
  try {
    return arrayBufferByteLengthGetter.call(buffer as ArrayBuffer);
  } catch {
    throw new RangeError(message);
  }
}

export function isResizableArrayBuffer(buffer: ArrayBuffer): boolean {
  return arrayBufferResizableGetter?.call(buffer) === true;
}

export const canCheckDetachedArrayBuffer: boolean = arrayBufferDetachedGetter !== undefined;

export function isDetachedArrayBuffer(buffer: ArrayBuffer): boolean {
  return arrayBufferDetachedGetter!.call(buffer);
}

export function isAttachedArrayBuffer(buffer: unknown): buffer is ArrayBuffer {
  try {
    if (arrayBufferResizableGetter !== undefined && arrayBufferDetachedGetter !== undefined) {
      return (
        !arrayBufferResizableGetter.call(buffer as ArrayBuffer) &&
        !arrayBufferDetachedGetter.call(buffer as ArrayBuffer)
      );
    }
    const byteLength = arrayBufferByteLengthGetter.call(buffer as ArrayBuffer);
    if (arrayBufferDetachedGetter === undefined && byteLength === 0) {
      void new NativeDataView(buffer as ArrayBuffer, 0, 0);
    }
  } catch {
    return false;
  }
  const buf = buffer as ArrayBuffer;
  return (
    arrayBufferResizableGetter?.call(buf) !== true && arrayBufferDetachedGetter?.call(buf) !== true
  );
}

export function readAttachedArrayBuffer(buffer: unknown): ArrayBuffer {
  check(isAttachedArrayBuffer(buffer), 'Invalid, detached, or resizable snapshot buffer');
  return buffer;
}

export function assertBuffersAttached(
  buffers: readonly (ArrayBuffer | null)[],
  message: string,
): void {
  for (let i = 0; i < buffers.length; i++) {
    const buf = buffers[i]!;
    if (buf !== null) {
      check(
        canCheckDetachedArrayBuffer ? !isDetachedArrayBuffer(buf) : isAttachedArrayBuffer(buf),
        message,
      );
    }
  }
}
