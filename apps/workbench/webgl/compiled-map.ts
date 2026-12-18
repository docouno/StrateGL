import { readFile } from 'node:fs/promises';
import {
  openPyramidPart,
  type PyramidEntry,
  type PyramidLimits,
  type PyramidRef,
} from 'strategl/layout';
import { descriptor, limits } from './pyramid-fixture.js';

export const base = '/assets/precomputed';

export function partPath({ partId }: PyramidRef) {
  return base + '/' + partId + '.bin';
}

export async function childPart(entry: PyramidEntry) {
  const bytes = await readFile('dist' + partPath(entry.ref));
  return openPyramidPart(Uint8Array.from(bytes).buffer, { kind: 'child', entry }, limits);
}

export async function mapFixture() {
  const html = await readFile('dist/index.html', 'utf8');
  const json = html.match(/<script [^>]*id="precomputed-root"[^>]*>([^<]+)<\/script>/)![1]!;
  const settings = JSON.parse(json) as { root: PyramidRef };
  const { root } = settings;
  const path = partPath(root);
  const data = await readFile('dist' + path);
  const part = openPyramidPart(Uint8Array.from(data).buffer, { kind: 'root', ref: root }, limits);
  const entry = part.children.find((child) => child.summary.id === 'A')!;
  const child = partPath(entry.ref);
  const branch = await childPart(entry);
  const target = part.children.find((child) => child.summary.id === 'B')!;
  const leaf = branch.children.find((child) => child.summary.id === 'A1')!.ref;
  const overhead = descriptor(root.version);
  const cache = {
    maxBytes: root.byteLength + overhead.maxBytes,
    maxRecords: root.recordCount + overhead.maxRecords,
  };
  const restrict = (budget: PyramidLimits) =>
    html.replace(json, JSON.stringify({ ...settings, cache: budget }));
  return {
    html,
    part,
    branch,
    target,
    cache,
    restrict,
    path,
    child,
    leaf: partPath(leaf),
    limited: restrict(cache),
  };
}
