import assert from 'node:assert/strict';
import { createViewportCamera } from 'strategl';
import { openPyramidPart } from 'strategl/layout';
import { viewport } from './navigation-page.mjs';

function box({ u, v, spanU, spanV, height }) {
  return [u, v, spanU, spanV, height ?? 0];
}

// Reopen only issued packets in the provider after the measurements. The
// host audit already checked the supports against the independent layout.
// No private runtime tree or renderer selection enters this reference.
export function coverageTree(store, limits, requests) {
  const sent = new Set(requests.filter((r) => r.status === 'sent').map((r) => r.partId));
  function visit(entry) {
    const ref = entry?.ref ?? store.result.root;
    const part = sent.has(ref.partId)
      ? openPyramidPart(
          store.read(ref),
          entry ? { kind: 'child', entry } : { kind: 'root', ref },
          limits,
        )
      : null;
    const { fragment, peak, bounds, cells, kind } = (entry ?? part).summary;
    const runs = [];
    for (const cell of cells) {
      if (!cell.blockCount) {
        continue;
      }
      let first = 0;
      for (let i = 0; i < cell.runs.length; i += 6) {
        const [u, v, w, h, step, n] = cell.runs.slice(i, i + 6);
        runs.push([
          fragment.u + u,
          fragment.v + v,
          w,
          h,
          cell.blockHeight,
          step,
          n,
          cell.peakOffset - first,
        ]);
        first += n;
      }
    }
    return {
      bounds,
      ground: kind === 'primary' ? box(fragment) : null,
      peak: peak && box(peak),
      runs,
      children: part?.childCount ? part.children.map(visit) : null,
      objects: part && !part.childCount ? part.objects.map(box) : null,
    };
  }
  return sent.has(store.result.root.partId) ? visit() : null;
}

// Keys combine world footprint and category. Round off only sub-pixel
// differences from reconstructing the camera and split high/low uniforms.
function key(kind, u, v, width, height, z) {
  return kind + [u, v, width, height, z].map((x) => Math.round(x * 1e5)).join(',');
}

// A close isometric view can show only the roof. Identify each field
// at its first draw, while the origin uniform is still observable.
export function identifyFields({ pose, views }, geometry) {
  for (const { buffers, draws } of views) {
    for (const [i, id] of buffers.entries()) {
      const field = geometry.get(id);
      if (field?.handle.kind !== 'ground' || field.key) {
        continue;
      }
      const [x, y, w, h] = field.anchors;
      field.key = key(
        'ground',
        pose.centerU + draws[4 * i] + x,
        pose.centerV + draws[4 * i + 1] + y,
        w,
        h,
        0,
      );
    }
  }
}

export function checkCoverage(frame, side, geometry, root, pin) {
  const { mode, pose } = frame;
  const flat = mode === 'plan';
  const camera = createViewportCamera({
    ...pose,
    mode,
    widthCss: viewport.width - 0.01,
    heightCss: viewport.height - 0.01,
  });
  const visible = (u, v, width, height, z) =>
    camera.intersectsBounds({
      minU: u,
      minV: v,
      minZ: 0,
      maxU: u + width,
      maxV: v + height,
      maxHeightZ: z,
    });
  const seen = new Map();
  const fields = new Map();
  let total = 0;
  assert.equal(side.draws.length, 4 * side.buffers.length);
  for (const [index, id] of side.buffers.entries()) {
    const i = index * 4;
    const u = pose.centerU + side.draws[i];
    const v = pose.centerV + side.draws[i + 1];
    const count = side.draws[i + 2];
    total += count;
    const op = geometry.get(id);
    if (!op) {
      continue;
    }
    const { handle, anchors } = op;
    if (handle.kind === 'perimeter') {
      assert.equal(count, 4);
      assert.ok(fields.has(handle.field), 'Perimeter without its field');
      fields.set(handle.field, id);
      continue;
    }
    const ground = handle.kind === 'ground';
    if (ground) {
      fields.set(id, null);
    }
    const kind = ground ? 'ground' : handle.object ? 'object' : 'block';
    const stride = ground ? 4 : 5;
    assert.equal(anchors.length, stride * count, 'Partially submitted page');
    // Each run template draws one to four unit footprints two units apart.
    const copies = ground ? 1 : side.draws[i + 3] / (flat ? 6 : 36);
    assert.ok(Number.isInteger(copies) && copies >= 1 && copies <= 4);
    for (let j = 0; j < anchors.length; j += stride) {
      for (let k = 0; k < copies; k++) {
        const x = u + anchors[j] + 2 * k;
        const y = v + anchors[j + 1];
        const w = anchors[j + 2];
        const h = anchors[j + 3];
        const z = ground || flat ? 0 : anchors[j + 4];
        if (!visible(x, y, w, h, z)) {
          continue;
        }
        const anchor = key(kind, x, y, w, h, z);
        assert.ok(!seen.has(anchor), 'Duplicate support ' + anchor + ' at ' + frame.frameId);
        seen.set(anchor, id);
      }
    }
  }
  assert.equal(total, side.instances);
  assert.ok([...fields.values()].every(Boolean), 'Missing field perimeter');

  // A region admits either its complete summary or a complete child cut
  // (all exact rows for a terminal). In both cases the primary stays visible.
  // Max handles coincident supports on different levels. Matching the entire
  // observed count also excludes an extra drawn subset of the other level.
  function requireBox(kind, u, v, w, h, z) {
    if (!visible(u, v, w, h, z)) {
      return 0;
    }
    return seen.has(key(kind, u, v, w, h, flat ? 0 : z)) ? 1 : -Infinity;
  }
  function cover(region) {
    if (!camera.intersectsBounds(region.bounds)) {
      return 0;
    }
    const field = region.ground ? requireBox('ground', ...region.ground) : 0;
    if (field < 0) {
      return field;
    }
    let summary = region.peak ? requireBox('object', ...region.peak) : 0;
    for (const [x, y, w, h, z, step, n, peak] of region.runs) {
      if (summary < 0) {
        break;
      }
      for (let i = 0; i < n; i++) {
        if (flat || i !== peak) {
          summary += requireBox('block', x + i * step, y, w, h, z);
        }
      }
    }
    let expanded = -Infinity;
    if (region.children) {
      expanded = region.children.reduce((sum, c) => sum + cover(c), 0);
    }
    if (region.objects) {
      expanded = region.objects.reduce((sum, row) => sum + requireBox('object', ...row), 0);
    }
    return field + Math.max(summary, expanded);
  }
  assert.equal(
    cover(root),
    seen.size,
    'Incomplete or overlapping coverage at frame ' + frame.frameId,
  );
  if (!pin) {
    return;
  }
  const object = box(pin.object);
  if (flat) {
    object[4] = 0;
  }
  const terminal = seen.get(key('object', ...object));
  assert.ok(terminal, 'Pinned object is not on screen');
  const ids = [terminal];
  const path = new Set(
    pin.steps
      .filter(({ summary }) => summary.kind === 'primary')
      .map(({ summary }) => key('ground', ...box(summary.fragment))),
  );
  for (const { handle } of geometry.values()) {
    if (handle.kind === 'perimeter' && path.has(geometry.get(handle.field)?.key)) {
      ids.push(handle.field, handle.id);
    }
  }
  return ids;
}
