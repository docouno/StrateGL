export function check(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new RangeError(message);
  }
}

/** A getter on borrowed data may cancel the operation synchronously. */
export interface ReadSignal {
  throwIfAborted(): void;
}

/** A getter can revoke the graph before the next field is touched. */
export function afterRead<T>(value: T, signal?: ReadSignal): T {
  signal?.throwIfAborted();
  return value;
}

/** Inspecting a host exception can itself throw or cancel the operation. */
export function errorMessage(error: unknown, fallback: string, signal?: ReadSignal): string {
  try {
    signal?.throwIfAborted();
    if (error instanceof Error) {
      // The prototype lookup can run host code before we read the message.
      signal?.throwIfAborted();
      const message: unknown = error.message;
      if (typeof message === 'string') {
        return message;
      }
    }
  } catch {
    // The failure still needs a diagnostic if the original error is unreadable.
  }
  return fallback;
}

export function isPlainObject(
  value: unknown,
  signal?: ReadSignal,
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto: unknown = afterRead(Object.getPrototypeOf(value), signal);
  return (
    proto === Object.prototype ||
    proto === null ||
    afterRead(Object.prototype.toString.call(value), signal) === '[object Object]'
  );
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

const NativeDataView = DataView;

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
