import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { layoutGraph, openPyramidPart } from 'strategl/layout';
import { fixture } from './pyramid-host-fixture.mjs';
import { reference } from './pyramid-host-reference.mjs';
import { measureBuild, sampleInterval, writePyramid } from './pyramid-store.mjs';

function navigationGraph({ shape, size, seed }) {
  if (shape !== 'deep') {
    return fixture(shape, size, seed);
  }
  const graph = fixture('balanced', size, seed);
  const owner = graph.nodes[0].containerId;
  const leaves = [];
  for (const id of ['child0', 'child1']) {
    graph.containers.push({ id, parentId: owner });
    for (const suffix of ['0', '1']) {
      const leaf = id + suffix;
      leaves.push(leaf);
      graph.containers.push({ id: leaf, parentId: id });
    }
  }
  let next = 0;
  for (const node of graph.nodes) {
    if (node.containerId === owner) {
      node.containerId = leaves[next++ % leaves.length];
    }
  }
  return graph;
}

// Keep compact host-side evidence for requests outside the target paths.
// Neither the graph nor decoded packet buffers are needed during navigation.
function requestIndex(count, locations) {
  const box = new Float64Array(6 * count);
  const parents = new Int32Array(count);
  const kinds = new Array(count);
  const ids = new Array(count);
  const peaks = new Array(count);
  return {
    add({ ref: { partId }, summary, parentPartId, objects, firstTerminal }) {
      const { id, kind, peak, bounds, extent } = summary;
      const { minU, minV, maxU, maxV, maxHeightZ } = bounds;
      box.set([minU, minV, maxU, maxV, maxHeightZ, extent], 6 * partId);
      parents[partId] = parentPartId ?? -1;
      kinds[partId] = kind;
      ids[partId] = id;
      peaks[partId] = peak.id;
      if (kind === 'primary') {
        assert.equal(locations.get(id), firstTerminal);
      }
      for (const row of objects) {
        assert.equal(locations.get(row.id), firstTerminal);
      }
    },
    describe(partId) {
      const i = 6 * partId;
      return {
        parentPartId: parents[partId] === -1 ? null : parents[partId],
        summaryId: ids[partId],
        peakId: peaks[partId],
        kind: kinds[partId],
        extent: box[i + 5],
        bounds: {
          minU: box[i],
          minV: box[i + 1],
          minZ: 0,
          maxU: box[i + 2],
          maxV: box[i + 3],
          maxHeightZ: box[i + 4],
        },
      };
    },
  };
}

function compact({ ref, parentPartId, firstTerminal, endTerminal, summary }) {
  const { id, kind, fragment, count, extent, bounds, peak } = summary;
  return {
    ref,
    parentPartId,
    firstTerminal,
    endTerminal,
    summary: { id, kind, fragment, count, extent, bounds, peak },
  };
}

// Isometric ray through a roof centre. Bounds from the independent placement
// include the full envelope, so even taller-than-visible occluders are excluded.
function clearRoof(object, { nodes, placements }) {
  const u = object.u + object.spanU / 2;
  const v = object.v + object.spanV / 2;
  for (let i = 0; i < placements.length; i++) {
    const p = placements[i];
    if (i === object.rank || p.heightEnvelope <= object.height) {
      continue;
    }
    const footprint = nodes[i].footprint;
    const enter = Math.max(0, p.u - u, p.v - v);
    const exit = Math.min(
      (p.heightEnvelope - object.height) * Math.sqrt(1.5),
      p.u + (footprint?.[0] ?? 1) - u,
      p.v + (footprint?.[1] ?? 1) - v,
    );
    if (exit >= enter) {
      return false;
    }
  }
  return true;
}

function waypoints(host, root, child, locations, scene) {
  const { shape, size, initial } = host;
  const version = root.ref.version;
  function route(terminal) {
    const steps = [];
    let part = root;
    for (;;) {
      steps.push({ ...compact(part), children: part.children.map(compact) });
      if (!part.children.length) {
        assert.equal(part.firstTerminal, terminal);
        steps.at(-1).summary.cells = part.summary.cells;
        return { steps, objects: part.objects };
      }
      const entry = part.children.find(
        (x) => x.firstTerminal <= terminal && terminal < x.endTerminal,
      );
      assert(entry, 'Target outside published tree');
      part = child(entry);
    }
  }

  const targets = {};
  // The deep pair shares a physical parent. The other routes start
  // in separated parts of the terminal order, independent of packet IDs.
  const neighbors = shape === 'deep' ? { A: 'child00', B: 'child01' } : {};
  for (const [name, fraction] of Object.entries({ A: 0.14, B: 0.87, C: 0.38, D: 0.65 })) {
    const previous = initial?.targets[name];
    const anchor = previous?.id ?? neighbors[name];
    const terminal = anchor ? locations.get(anchor) : Math.floor(root.endTerminal * fraction);
    const { steps, objects } = route(terminal);
    const candidates = [...objects].sort((a, b) => b.height - a.height || b.u + b.v - a.u - a.v);
    const object = candidates.find(
      (row) =>
        (!previous || row.id === previous.id) &&
        (shape === 'wide' || steps.every((step) => step.summary.peak.id !== row.id)) &&
        clearRoof(row, scene),
    );
    assert(object, 'Expected an unobstructed target in ' + name);
    const { id } = object;
    assert.equal(locations.get(id), terminal);
    const primary = steps.findLast((step) => step.summary.kind === 'primary');
    assert.equal(primary.summary.id, object.containerId);
    targets[name] = {
      id,
      terminal,
      location: { version, id, terminal },
      row: objects.indexOf(object),
      object,
      steps,
    };
  }
  const { A, B, C, D } = targets;
  assert.equal(new Set([A.terminal, B.terminal, C.terminal, D.terminal]).size, 4);
  if (shape === 'deep') {
    assert.equal(A.object.containerId, 'child00');
    assert.equal(B.object.containerId, 'child01');
    assert(
      A.steps.every((step) => step.summary.kind === 'primary' && step.summary.peak.id === 'n0'),
    );
    if (size === 1_000_000) {
      assert.equal(A.steps.length, 7);
    }
  }
  if (initial) {
    const old = initial.targets.A;
    assert.notEqual(A.terminal, old.terminal);
    const oldRoute = route(old.terminal);
    assert(oldRoute.objects.every((row) => row.id !== A.id));
    A.staleTerminalObject = oldRoute.objects[0].id;
    assert.notDeepEqual(
      A.steps.map((s) => s.ref.partId),
      old.steps.map((s) => s.ref.partId),
    );
  }
  return targets;
}

function publish(directory, host, edition, sample) {
  const { shape, size, limits, cache, maxInstances } = host;
  const graph = navigationGraph(host);
  if (edition === 'regrouped') {
    // Reassign ordinary nodes to the same grid in reversed source order.
    // The footprint of the large first peak remains unchanged.
    graph.nodes = [graph.nodes[0], ...graph.nodes.slice(1).reverse()];
  }
  const version = {
    source: shape + '-' + size,
    view: 'prisms',
    access: 'all',
    layout: edition,
    data: '1',
  };
  const path = join(directory, 'spool');
  const file = openSync(path, 'wx+');
  unlinkSync(path);
  const locations = new Map();
  function onLocation(id, terminal) {
    assert(!locations.has(id));
    locations.set(id, terminal);
  }
  sample(edition + 'Input');
  const store = writePyramid(file, graph, { version, limits, onLocation }, sample);
  const { root, parts } = store.result;
  assert.equal(locations.size, graph.containers.length + graph.nodes.length);
  sample(edition + 'Build');
  globalThis.gc();
  const placementStart = performance.now();
  const local = layoutGraph(graph);
  const localPlacementMs = performance.now() - placementStart;
  const index = requestIndex(parts.count, locations);
  const audit = reference(local);
  sample(edition + 'Placement');
  globalThis.gc();
  const auditStart = performance.now();
  let reads = 0;
  const opened = openPyramidPart(store.read(root), { kind: 'root', ref: root }, limits);
  function child(entry) {
    if (++reads % sampleInterval === 0) {
      sample();
    }
    return openPyramidPart(store.read(entry.ref), { kind: 'child', entry }, limits);
  }
  const { verified } = audit(opened, child, graph.nodes, parts.count, false, index.add);
  const targets = waypoints(host, opened, child, locations, local.scene);
  const profile = {
    root,
    rootId: opened.summary.id,
    peakId: opened.summary.peak.id,
    limits,
    cache,
    maxInstances,
    base: '/maps/' + edition,
  };
  const manifestBytes = Buffer.byteLength(JSON.stringify(profile));
  host[edition] = {
    ...store.result,
    targets,
    verified: { ...verified, locations: locations.size },
    localPlacementMs,
    auditMs: performance.now() - auditStart,
    profile,
    manifestBytes,
  };
  sample(edition + 'Audit');
  return { locations, store, describe: index.describe, close: () => closeSync(file) };
}

export function prepareMaps(directory, shape, size) {
  assert(['deep', 'wide', 'flat'].includes(shape));
  const host = {
    shape,
    size,
    seed: 9,
    node: process.version,
    limits: { maxBytes: 2_097_152, maxRecords: 32_768 },
    cache: { maxBytes: 32 * 1024 * 1024, maxRecords: 1_048_576 },
    maxInstances: 32_000,
  };
  const sample = measureBuild(host);
  mkdirSync(directory, { recursive: true });
  const save = () =>
    writeFileSync(join(directory, 'host.json'), JSON.stringify(host, null, 2) + '\n');
  sample('start');
  save();
  const maps = {};
  for (const edition of shape === 'flat' ? ['initial', 'regrouped'] : ['initial']) {
    maps[edition] = publish(directory, host, edition, sample);
    globalThis.gc();
    sample(edition + 'Ready');
    save();
  }
  return { host, maps };
}
