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
      partId: ref.partId,
      bounds,
      ground: kind === 'primary' ? box(fragment) : null,
      peak: peak && { id: peak.id, box: box(peak) },
      runs,
      children: part?.childCount ? part.children.map(visit) : null,
      objects: part && !part.childCount ? part.objects.map(box) : null,
    };
  }
  return sent.has(store.result.root.partId) ? visit() : null;
}

// Replay in submission order. A reread after eviction invalidates the
// previous delivery immediately. A failed or interrupted read has no delivery.
export function packetAvailability(windows) {
  const requests = windows.flatMap((w) => w.requests);
  const deliveries = new Map(windows.flatMap((w) => w.deliveries.map((d) => [d.id, d.order])));
  const readyAt = new Map();
  let installation;
  let next = 0;
  return (frame) => {
    if (installation !== frame.installation) {
      installation = frame.installation;
      readyAt.clear();
    }
    while (next < requests.length && requests[next].id <= frame.throughRead) {
      const request = requests[next++];
      if (request.installation === installation && request.partId !== null) {
        readyAt.set(request.partId, deliveries.get(request.id));
      }
    }
    return (partId) => (readyAt.get(partId) ?? Infinity) <= frame.throughRead;
  };
}

// Keys combine world footprint and category. Round off only sub-pixel
// differences from reconstructing the camera and split high/low uniforms.
function key(kind, u, v, width, height, z) {
  return kind + [u, v, width, height, z].map((x) => Math.round(x * 1e5)).join(',');
}

function blocks(region, flat, visit) {
  let total = 0;
  for (const [x, y, w, h, z, step, n, peak] of region.runs) {
    for (let i = 0; i < n; i++) {
      if (flat || i !== peak) {
        total += visit('block', x + i * step, y, w, h, z);
        if (total < 0) {
          return total;
        }
      }
    }
  }
  return total;
}

// A packet owns its children's fields and summaries, or its own terminal.
// The root also owns its summary. Match the entire uploaded page, including
// offscreen rows, once its first draw supplies the world-space origin.
export function residentPages(root, mode, target, geometry) {
  const flat = mode === 'plan';
  const pinned = new Set(target?.steps.map(({ ref }) => ref.partId));
  const supports = new Map();
  function index(packet) {
    const owner = { packet, buffers: new Map() };
    return (kind, u, v, w, h, z) => {
      const anchor = key(kind, u, v, w, h, flat ? 0 : z);
      const owners = supports.get(anchor);
      if (owners) {
        owners.push(owner);
      } else {
        supports.set(anchor, [owner]);
      }
      return 1;
    };
  }
  function visit(region, parent) {
    const add = index(parent ?? region);
    if (region.ground) {
      add('ground', ...region.ground);
    }
    // Consecutive summaries promoting the same object draw one retained page.
    if (region.peak && region.peak.id !== parent?.peak?.id) {
      add('peak', ...region.peak.box);
    }
    blocks(region, flat, add);
    if (region.objects) {
      const exact = index(region);
      for (const row of region.objects) {
        exact('object', ...row);
      }
    }
    for (const child of region.children ?? []) {
      visit(child, region);
    }
  }
  visit(root);

  // Levels can share individual supports or even entire pages. In both
  // cases the number of live buffers cannot exceed the delivered owners.
  return (anchors, kind, available, id) => {
    const candidates = anchors.map((anchor) =>
      (supports.get(anchor) ?? []).filter(({ packet }) => available(packet.partId)),
    );
    const matches = candidates[0].filter((owner) =>
      candidates.every((owners) => owners.includes(owner)),
    );
    assert.ok(matches.length, 'No delivered packet for ' + kind + ' buffer ' + id);
    function claim(identity, owners) {
      const owner = owners.find(({ buffers }) => !geometry.has(buffers.get(identity)));
      assert.ok(owner, 'Reuploaded a resident ' + kind + ' page in buffer ' + id);
      owner.buffers.set(identity, id);
      return owner.packet;
    }
    const packet = claim(anchors.toSorted().join(';'), matches);
    if (anchors.length > 1) {
      anchors.forEach((anchor, i) => claim(anchor, candidates[i]));
    }
    // Only the root and selected path are protected against eviction.
    const permanent = packet === root;
    return permanent || pinned.has(packet.partId) ? { permanent } : null;
  };
}

export function releasePage(geometry, id, installation, pinned) {
  const page = geometry.get(id);
  assert.ok(page, 'Released an unregistered page');
  assert.equal(page.handle.installation, installation, 'Retained geometry across installations');
  // The first draw determines the owner. An unprotected page has a null owner.
  assert.notEqual(page.owner, undefined, 'Never submitted geometry buffer ' + id);
  assert.ok(!pinned || !page.owner, 'Deleted a page of the selected branch');
  geometry.delete(id);
  return page.owner;
}

export function checkCoverage(frame, side, geometry, root, owner, target, available) {
  const { mode, pose } = frame;
  assert.ok(available(root.partId), 'Missing root delivery at frame ' + frame.frameId);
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
    assert.equal(
      handle.installation,
      frame.installation,
      'Drew geometry from another installation',
    );
    if (handle.kind === 'perimeter') {
      assert.equal(count, 4);
      assert.ok(fields.has(handle.field), 'Perimeter without its field');
      const field = geometry.get(handle.field);
      field.perimeter ??= id;
      assert.equal(field.perimeter, id, 'Replaced a resident perimeter');
      op.owner = field.owner;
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
    // Promoted peaks have a dedicated page at the object's lower corner.
    const peak = handle.object && count === 1 && anchors[0] === 0 && anchors[1] === 0;
    const pageKind = peak ? 'peak' : kind;
    const page = op.owner === undefined ? [] : null;
    op.originU ??= u;
    op.originV ??= v;
    assert.ok(
      Math.abs(op.originU - u) < 1e-5 && Math.abs(op.originV - v) < 1e-5,
      'Moved a resident ' + pageKind + ' page',
    );
    for (let j = 0; j < anchors.length; j += stride) {
      for (let k = 0; k < copies; k++) {
        const x = u + anchors[j] + 2 * k;
        const y = v + anchors[j + 1];
        const w = anchors[j + 2];
        const h = anchors[j + 3];
        const z = ground || flat ? 0 : anchors[j + 4];
        page?.push(key(pageKind, x, y, w, h, z));
        if (!visible(x, y, w, h, z)) {
          continue;
        }
        const anchor = key(kind, x, y, w, h, z);
        assert.ok(!seen.has(anchor), 'Duplicate support ' + anchor + ' at ' + frame.frameId);
        // A promoted peak covers the same footprint but cannot confirm
        // an exact terminal row for a command.
        seen.set(anchor, peak ? null : id);
      }
    }
    if (page) {
      op.owner = owner(page, pageKind, available, id);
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
    // An exact row can coincide with a promoted peak, especially on wide maps.
    const peak = kind === 'peak';
    const value = seen.get(key(peak ? 'object' : kind, u, v, w, h, flat ? 0 : z));
    return value !== undefined && (value === null) === peak ? 1 : -Infinity;
  }
  function cover(region) {
    if (!camera.intersectsBounds(region.bounds)) {
      return 0;
    }
    const field = region.ground ? requireBox('ground', ...region.ground) : 0;
    if (field < 0) {
      return field;
    }
    let summary = region.peak ? requireBox('peak', ...region.peak.box) : 0;
    if (summary >= 0) {
      summary += blocks(region, flat, requireBox);
    }
    // The parent supplies this field and summary. Only a completed read
    // of the region itself can supply its children or exact rows.
    if (!available(region.partId)) {
      return field + summary;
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
  if (!target) {
    return;
  }
  const object = box(target.object);
  if (flat) {
    object[4] = 0;
  }
  if (visible(...object)) {
    const anchor = key('object', ...object);
    assert.ok(seen.has(anchor), 'Missing focused object at frame ' + frame.frameId);
    return seen.get(anchor);
  }
}
