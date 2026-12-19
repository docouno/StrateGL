import { mount } from './index.mjs';
import { createProbe, hash, primaryGeometry } from './probe.mjs';

function box({ minU, minV, minZ, maxU, maxV, maxHeightZ }) {
  return [minU, minV, minZ, maxU, maxV, maxHeightZ];
}

function unpack(cell) {
  const approx = (value) => (cell.far && value ? Number(value.toPrecision(12)) : value);
  const slots = [];
  const { runs } = cell;
  for (let i = 0; i < runs.length; i += 6) {
    for (let j = 0; j < runs[i + 5]; j++) {
      slots.push([runs[i] + j * runs[i + 4], runs[i + 1], runs[i + 2], runs[i + 3]]);
    }
  }
  return [
    cell.far,
    cell.u,
    cell.v,
    cell.spanU,
    cell.spanV,
    cell.occupiedArea,
    cell.density,
    cell.count,
    approx(cell.heightSum),
    approx(cell.meanHeight),
    cell.maxHeight,
    cell.blockCount,
    approx(cell.blockHeight),
    cell.peakOffset,
    box(cell.bounds),
    slots,
  ];
}

function overviewMembers(root, members) {
  // The pending slot order is independent of the order of the ranks.
  let start = 0;
  const groups = root.cells.map(({ u, v, count }) => {
    const ranks = members.slice(start, start + count);
    start += count;
    return [u, v, Array.from(ranks.sort())];
  });
  if (start !== members.length) {
    throw new Error('Unaccounted overview members');
  }
  return groups;
}

async function rootData(root, members) {
  const far = root.cells[0]?.far ?? false;
  const approx = (value) => (far && value ? Number(value.toPrecision(12)) : value);
  const winner = { ...root.peak };
  delete winner.address;
  const unpacked = root.cells.map(unpack);
  const supports =
    (far && root.peak ? 1 : 0) + unpacked.reduce((total, row) => total + row.at(-1).length, 0);
  return {
    id: root.id,
    fragmentId: root.fragment.fragmentId,
    bounds: box(root.bounds),
    count: root.count,
    area: root.occupiedArea,
    density: root.density,
    sum: approx(root.heightSum),
    mean: approx(root.meanHeight),
    winner,
    cells: root.cells.length,
    supports,
    grid: await hash(unpacked),
    membership: await hash(members),
  };
}

export async function inspect() {
  const { overview, complete } = globalThis.opening.deliveries;
  if (!complete) {
    if ('members' in overview || 'coverageChecksum' in overview) {
      throw new Error('Overview delivery exposed internal verification fields');
    }
    return {
      primaries: await globalThis.opening.log.primariesPromise,
      root: await rootData(
        overview.root,
        overviewMembers(overview.root, globalThis.opening.overviewMembers),
      ),
    };
  }
  const { model, snapshot } = complete;
  const root = model.regions[model.root];
  const groups = root.cells.map(({ u, v }) => [u, v, []]);
  const byCell = new Map(groups.map(([u, v, ranks]) => [v * root.fragment.spanU + u, ranks]));
  const step = root.cells[0]?.far
    ? Math.max(8, Math.ceil(Math.max(root.fragment.spanU, root.fragment.spanV) / 16))
    : 8;
  const rows = new Array(snapshot.nodes.length);
  for (const { nodes, origin } of snapshot.chunks) {
    for (let i = 0; i < nodes.entityIndex.length; i++) {
      const rank = nodes.entityIndex[i];
      const { id, containerId } = snapshot.nodes[rank];
      const fragment = nodes.fragmentIndex[i];
      const u = origin[0] + nodes.u[i];
      const v = origin[1] + nodes.v[i];
      const x = Math.floor((u - root.fragment.u + nodes.spanU[i] / 2) / step) * step;
      const y = Math.floor((v - root.fragment.v + nodes.spanV[i] / 2) / step) * step;
      byCell.get(y * root.fragment.spanU + x).push(rank);
      rows[rank] = [
        id,
        containerId,
        snapshot.fragments[fragment].fragmentId,
        fragment,
        u,
        v,
        nodes.spanU[i],
        nodes.spanV[i],
        nodes.heightEnvelope[i],
      ];
    }
  }
  for (const [, , ranks] of groups) {
    ranks.sort((a, b) => a - b);
  }
  const regions = snapshot.fragments.map((_, i) => model.regions[model.regionByFragment[i]]);
  const primaries = await primaryGeometry(snapshot.fragments);
  if (primaries !== (await primaryGeometry(regions.map((region) => region.fragment)))) {
    throw new Error('Mismatched resident primary geometry');
  }
  const primaryBounds = await hash(snapshot.fragments.map((fragment) => box(fragment.bounds)));
  if (primaryBounds !== (await hash(regions.map((region) => box(region.bounds))))) {
    throw new Error('Mismatched resident primary bounds');
  }
  return {
    root: await rootData(root, groups),
    positions: await hash(rows),
    primaries,
    primaryBounds,
  };
}

export async function open(path, version, mode) {
  const input = await (await fetch('/input.json')).json();
  const states = [];
  const events = [];
  const probe = (globalThis.opening = createProbe(false, input.containers));
  const graph = { input, version };
  if (path === 'custom') {
    graph.workerFactory = () => new globalThis.Worker('/custom.mjs', { type: 'module' });
  } else if (path === 'main') {
    graph.workerFactory = () => {
      throw new Error('Worker unavailable');
    };
  }
  let installation;
  const engine = mount(globalThis.document.body, {
    graph,
    viewMode: mode,
    lod: { maxInstances: path === 'custom' && input.nodes.length === 10000 ? 5000 : 200_000 },
    reducedMotion: true,
    onGraphState({ stage, version: key, execution, installation: token, reason }) {
      installation ??= token;
      states.push({ stage, key, execution, reason, same: token === installation });
    },
    interaction: {
      onSelectionChange({ target, source }) {
        events.push([source, target?.id]);
      },
    },
  });
  const point = (u, v, z = 0) => engine.project(u, v, z, {});
  const pose = () => [point(0, 0), point(100, 50), point(0, 0, 10)];
  const check = () => {
    const { interaction } = engine;
    const { root } = probe.deliveries.overview;
    const { peak } = root;
    const hidden = input.nodes.find(({ id }) => id !== peak.id).id;
    const active = globalThis.document
      .querySelector('[aria-activedescendant]')
      ?.getAttribute('aria-activedescendant');
    return {
      states,
      events,
      log: probe.log,
      trees: probe.trees,
      pose: pose(),
      selection: interaction.selection,
      focus: interaction.focusedId,
      hover: interaction.hoveredId,
      active: active
        ? globalThis.document.getElementById(active)?.getAttribute('aria-label')
        : null,
      peak: interaction.getTarget(peak.id),
      root: interaction.getTarget(root.id),
      hidden: interaction.getTarget(hidden),
      stats: engine.getStats(),
    };
  };
  Object.assign(globalThis, { states, engine, inspect, check, point });
}

// Compare the actual submitted support, after culling and run compression,
// with all published slots. The oracle checks those slots against Node.
export function coverage(mode) {
  const {
    first,
    deliveries: {
      overview: { root },
    },
  } = globalThis.opening;
  const { fragment, peak } = root;
  for (const u of [root.bounds.minU, root.bounds.maxU]) {
    for (const v of [root.bounds.minV, root.bounds.maxV]) {
      for (const z of [0, root.bounds.maxHeightZ]) {
        const { x, y } = globalThis.point(u, v, z);
        if (!(x > 0 && x < globalThis.innerWidth && y > 0 && y < globalThis.innerHeight)) {
          throw new Error('Initial camera clips the root');
        }
      }
    }
  }
  const expected = new Map();
  const ground = Array.from({ length: fragment.spanV }, () => []);
  const far = root.cells[0]?.far ?? false;
  if (far && peak) {
    const pu = peak.u - fragment.u;
    const pv = peak.v - fragment.v;
    expected.set(pv * fragment.spanU + pu, {
      width: peak.spanU,
      height: peak.spanV,
      z: mode === 'plan' ? 1 : peak.height,
      copies: 1,
    });
  }
  for (const cell of root.cells) {
    const slots = unpack(cell).at(-1);
    for (const [i, [u, v, width, height]] of slots.entries()) {
      const winner = !far && i === cell.peakOffset;
      const key = v * fragment.spanU + u;
      if (expected.has(key)) {
        throw new Error('Duplicate support');
      }
      expected.set(key, {
        width,
        height,
        z: mode === 'plan' ? 1 : winner ? peak.height : cell.blockHeight,
        copies: mode === 'plan' && winner && cell.blockCount ? 2 : 1,
      });
    }
  }

  for (const chunk of first) {
    const x = chunk.originU - fragment.u;
    const y = chunk.originV - fragment.v;
    for (const { rectangles: r } of chunk.ground ?? []) {
      for (let i = 0; i < r.length; i += 4) {
        for (let j = 0; j < r[i + 3]; j++) {
          ground[y + r[i + 1] + j].push([x + r[i], x + r[i] + r[i + 2]]);
        }
      }
    }
    for (const { template, geometry: g } of chunk.volumes ?? []) {
      const n = template.startsWith('runtime-run:') ? Number(template.split(':').at(-1)) : 1;
      for (let i = 0; i < g.length; i += 6) {
        if (!g[i + 3]) {
          continue;
        }
        for (let copy = 0; copy < n; copy++) {
          const u = x + g[i] + copy * 2;
          const v = y + g[i + 1];
          const target = expected.get(v * fragment.spanU + u);
          if (
            u < 0 ||
            v < 0 ||
            u + g[i + 3] > fragment.spanU ||
            v + g[i + 4] > fragment.spanV ||
            !target ||
            target.width !== g[i + 3] ||
            target.height !== g[i + 4] ||
            target.z !== g[i + 5] ||
            g[i + 2] !== 0 ||
            !target.copies
          ) {
            throw new Error('Unexpected submitted support at ' + [u, v]);
          }
          target.copies--;
        }
      }
    }
  }
  for (const line of ground) {
    let edge = 0;
    for (const [start, end] of line.sort(([a], [b]) => a - b)) {
      if (edge !== start) {
        throw new Error('Ground overlap or gap');
      }
      edge = end;
    }
    if (edge !== fragment.spanU) {
      throw new Error('Missing ground');
    }
  }
  for (const item of expected.values()) {
    if (item.copies) {
      throw new Error('Missing visible support');
    }
  }
  return { supports: expected.size, groundRows: ground.length, pages: first.length };
}
