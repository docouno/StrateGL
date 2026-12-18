import { check, isPlainObject } from '../guards.js';
import type { PyramidLabel } from './pyramid.js';

type LabelValue = Pick<PyramidLabel, 'text' | 'priority'>;

export function checkLabelText(text: string): void {
  check(typeof text === 'string' && text.trim().length > 0, 'Invalid label text');
}

/** Snapshot host getters exactly once. Ownership is supplied separately. */
export function copyLabelValue(raw: LabelValue): LabelValue {
  check(isPlainObject(raw), 'Invalid map label');
  const { text, priority } = raw;
  checkLabelText(text);
  check(Number.isFinite(priority), 'Invalid label priority');
  return { text, priority };
}
