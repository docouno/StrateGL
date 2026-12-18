import { check } from '../guards.js';
import { copyLabelValue } from './label-value.js';
import type { InternalPyramidPart } from './pyramid-format.js';
import type { PyramidLabel, PyramidOptions, PyramidPart } from './pyramid.js';

type Owners = Pick<
  InternalPyramidPart | PyramidPart,
  'parentPartId' | 'summary' | 'children' | 'objects'
>;

export const NO_LABELS: readonly PyramidLabel[] = Object.freeze([]);

/** Entry addresses precede exact rows. Promoted copies never get an address. */
export function visitLabelOwners(
  part: Owners,
  visit: (id: string, kind: PyramidLabel['kind'], address: number) => void,
): void {
  const { summary, children, objects } = part;
  if (part.parentPartId === null && summary.kind === 'primary') {
    visit(summary.id, 'container', 0);
  }
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!.summary;
    if (child.kind === 'primary') {
      visit(child.id, 'container', 1 + i);
    }
  }
  for (let i = 0; i < objects.length; i++) {
    const row = objects[i]!;
    visit(row.id, row.landmarkKind === undefined ? 'node' : 'landmark', 1 + children.length + i);
  }
}

export function buildPyramidLabels(
  part: Owners,
  labelFor: PyramidOptions['labelFor'],
): readonly PyramidLabel[] {
  if (!labelFor) {
    return NO_LABELS;
  }
  const labels: PyramidLabel[] = [];
  visitLabelOwners(part, (id, kind) => {
    const value = labelFor(id, kind);
    if (value !== undefined) {
      labels.push({ id, kind, ...copyLabelValue(value) });
    }
  });
  return labels;
}

/** Match sparse labels to the same ordered rows without a second ID index. */
export function visitPyramidLabels(
  part: Owners & Pick<PyramidPart, 'labels'>,
  visit: (label: PyramidLabel, address: number) => void,
): void {
  if (!part.labels.length) {
    return;
  }
  let next = 0;
  visitLabelOwners(part, (id, kind, address) => {
    const label = part.labels[next];
    if (label?.id === id && label.kind === kind) {
      visit(label, address);
      next++;
    }
  });
  check(next === part.labels.length, 'Invalid pyramid label owner or order');
}
