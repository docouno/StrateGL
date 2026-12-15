import { check } from '../guards.js';
import {
  openPyramidPart,
  snapshotPyramidLimits,
  snapshotPyramidRef,
} from '../layout/pyramid-codec.js';
import type { PyramidLimits, PyramidPart, PyramidRef, PyramidSource } from '../layout/pyramid.js';
import type { SceneSnapshot } from '../layout/snapshot.js';

export interface PyramidScene {
  readonly source: PyramidSource;
  readonly limits: PyramidLimits;
}

export type PyramidState =
  | { readonly state: 'loading' | 'ready'; readonly error: null }
  | { readonly state: 'error'; readonly error: Error };

export function isSource(scene: SceneSnapshot | PyramidScene): scene is PyramidScene {
  check(typeof scene === 'object' && scene !== null, 'Expected a scene or map source');
  return !('schemaVersion' in scene) && 'source' in scene;
}

interface Receiver {
  install(part: PyramidPart): void;
  fail(error: unknown): void;
}

interface RootRequest {
  readonly ref: PyramidRef;
  readonly limits: PyramidLimits;
  readonly read: PyramidSource['loadPart'];
}

/** Take a value snapshot before notifying the outgoing or incoming host. */
export function captureSource(input: PyramidScene): RootRequest {
  const limits = snapshotPyramidLimits(input.limits);
  const source = input.source;
  const ref = snapshotPyramidRef(source.root, limits, true);
  const read: unknown = Reflect.get(source, 'loadPart');
  check(typeof read === 'function', 'Missing pyramid supplier');
  return { limits, ref, read: (read as PyramidSource['loadPart']).bind(source) };
}

/** One operation per installation, even on an A → B → A switch. Detach
 * the receiver on abort so a stalled supplier cannot retain the engine. */
export function requestRoot(
  { limits, ref, read }: RootRequest,
  signal: AbortSignal,
  receiver: Receiver | undefined,
): void {
  if (signal.aborted) {
    return;
  }
  signal.addEventListener(
    'abort',
    () => {
      receiver = undefined;
    },
    { once: true },
  );
  try {
    const result = read(ref, signal);
    void Promise.resolve(result)
      .then((buffer) => {
        if (!receiver) {
          return;
        }
        const part = openPyramidPart(buffer, { kind: 'root', ref }, limits);
        receiver?.install(part);
      })
      .catch((error) => receiver?.fail(error));
  } catch (error) {
    receiver?.fail(error);
  }
}
