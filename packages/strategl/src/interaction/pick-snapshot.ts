import type { SceneSnapshot } from '../layout/snapshot.js';
import type { PickResult } from './pick.js';

// Hits can outlive a scene. Store a token so retaining a hit does not retain
// the whole scene or its buffers, and keep the public result a plain object.
const sceneTokens = new WeakMap<SceneSnapshot, object>();
const hitTokens = new WeakMap<object, object>();

export function recordPickSnapshot(snapshot: SceneSnapshot, hit: PickResult): PickResult {
  let token = sceneTokens.get(snapshot);
  if (token === undefined) {
    token = {};
    sceneTokens.set(snapshot, token);
  }
  hitTokens.set(hit, token);
  return hit;
}

export function assertPickSnapshot(snapshot: SceneSnapshot, hit: object): void {
  const token = hitTokens.get(hit);
  if (token !== undefined && token !== sceneTokens.get(snapshot)) {
    throw new RangeError('Pick result belongs to another scene snapshot');
  }
}
