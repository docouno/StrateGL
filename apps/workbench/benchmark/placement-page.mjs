import { mount } from 'strategl';
import { check, fixture } from './placement-scene.mjs';

const now = () => performance.now();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const different = (a, b, delta = 50) => a.some((value, i) => Math.abs(value - b[i]) > delta);

export async function open(profile) {
  const { mode, adaptive, diagnostic, control, operation, pins, automatic, warm, samples, budget } =
    profile;
  const probe = diagnostic && (await import('./placement-gl.mjs')).observe();
  const prepared = now();
  const { scene, initial, baseKey, world, point, destinations, neighbors, base, slot, metadata } =
    fixture(profile);
  const preparationMs = now() - prepared;
  const host = document.querySelector('main');
  const { u: centerU, v: centerV } = world(15.5, 8.5);
  const pose = { centerU, centerV, zoom: mode === 'plan' ? 40 : 80 };
  const report = {
    metadata,
    pose,
    preparationMs,
    idle: [],
    lanes: {},
    views: [],
    clicks: [],
    hover: [],
  };
  let marker,
    change,
    step,
    armed,
    lane,
    action = 0;
  let revision = initial.revision;
  const swapping = operation === 'swap';
  const cameraOffset = [centerU - metadata.field.u, centerV - metadata.field.v];
  const anchors = metadata.owners.map(({ cellU, cellV }) =>
    [cellU * 16 - centerU, cellV * 16 - centerV].join(),
  );
  const paths = Object.fromEntries(
    Object.entries(metadata.path).map(([name, { points }]) => [
      name,
      points.map(([u, v]) => [u - cameraOffset[0], v - cameraOffset[1]]),
    ]),
  );
  let pressed, checkedFrame, edgeSample;
  const project = (u, v, z = 0) => {
    const p = world(u, v);
    return engine.project(p.u, p.v, z, {});
  };
  const destination = () => destinations[lane];
  const editor = () => engine.placement;
  const placePoint = ({ localU, localV }, z = 0.18) => project(localU + 0.5, localV + 0.5, z);
  const from = () => placePoint(base);
  const to = () => placePoint(destination(), swapping ? 0.18 : 0);
  const interaction = {
    selection: [],
    onSelectionChange({ hit, target }) {
      check(
        checkedFrame && pressed === checkedFrame && hit?.id === 'a' && target?.id === 'a',
        'Unexpected click',
      );
      const { chunk, row } = target.address;
      check(
        scene.nodes[scene.chunks[chunk].nodes.entityIndex[row]].id === 'a',
        'Wrong public address',
      );
      report.clicks.push({ frameId: pressed, id: target.id, chunk, row });
      checkedFrame = undefined;
    },
  };
  const placement = {
    baseKey,
    initial,
    canMove: () => true,
    canSwap: () => swapping,
    onPreview(next) {
      marker = next;
      if (step?.name === 'preview' && next && !next.reason) {
        step.published = now();
      }
    },
    onChange(next) {
      check(
        next.kind === step?.name && next.transaction.revision === ++revision && !step.published,
        'Wrong transaction',
      );
      step.published = now();
      change = next.transaction;
    },
  };

  function start(name, event) {
    check(!step && (!event || event.isTrusted), 'Overlapping or synthetic operation');
    const at = now();
    step = { id: ++action, name, at, eventAt: event?.timeStamp ?? at, frames: 0, chunkUploads: 0 };
  }
  function command(name, call) {
    start(name);
    const result = call();
    step.finished = now();
    check(result?.ok !== false, name + ' rejected: ' + result?.reason);
    return result;
  }

  function pixels(place) {
    const a = placePoint(base, 0);
    const b = placePoint(place, 0);
    const length = Math.hypot(a.x - b.x, a.y - b.y);
    const along = (p, q, offset) =>
      probe.pixel({
        x: p.x + Math.round(((p.x - q.x) * offset) / length),
        y: p.y + Math.round(((p.y - q.y) * offset) / length),
      });
    // In plan, sample the lit indicator inside the open end of the arrow.
    // In isometric the indicator projects above the ground marker.
    const inset = swapping && mode === 'plan';
    return {
      actor: inset ? along(a, b, -2) : probe.pixel(from()),
      destination: inset ? along(b, a, -2) : probe.pixel(placePoint(place)),
      ...(swapping
        ? { tips: [along(a, b, 6), along(b, a, 6)] }
        : { outline: probe.pixel(project(place.localU + 0.5, place.localV + 1)) }),
    };
  }
  function checkPlace(frameId, id, place, pinned) {
    const actual = editor().get(id);
    const { bounds, address } = engine.interaction.getTarget(id);
    const { u, v } = world(place.localU, place.localV);
    check(
      actual.pinned === pinned &&
        actual.slot.localU === place.localU &&
        actual.slot.localV === place.localV &&
        actual.slot.explicitContainerId === 'field' &&
        bounds.minU === u &&
        bounds.minV === v,
      'Wrong slot, bounds or mode for ' + id,
    );
    const { x, y } = placePoint(place);
    const hit = engine.pickPresented(frameId, x, y);
    const { chunk, row } = address;
    check(
      hit?.kind === 'node' &&
        hit.id === id &&
        hit.address.chunk === chunk &&
        hit.address.row === row &&
        scene.nodes[scene.chunks[chunk].nodes.entityIndex[row]].id === id,
      'Wrong first-frame hit or address for ' + id,
    );
    return { id, chunk, row, slot: actual.slot, pinned: actual.pinned };
  }
  function frame(frameId) {
    const submitted = now();
    if (!step) {
      return;
    }
    const stats = engine.getStats();
    check(
      stats.frameId === frameId &&
        stats.state === 'ready' &&
        !stats.requiredInstances &&
        !stats.detailTransition &&
        stats.dpr === 1,
      'Invalid submission',
    );
    step.chunkUploads += stats.chunkUploads;
    if (step.frames++ > 0) {
      return;
    }
    const { frameAtMs, cpuFramePrepMs, viewMode, visibleInstances, submittedInstances, detail } =
      stats;
    const route = stats.edgeHighlight?.status;
    const first = (step.first = {
      frameId,
      frameAtMs,
      cpuFramePrepMs,
      submitted,
      viewMode,
      detail,
      visibleInstances,
      submittedInstances,
      route,
      revision: editor()?.revision,
      hover: engine.interaction.hoveredId,
    });
    if (step.name === 'mount' && probe) {
      report.base = { within: pixels(destinations.within), across: pixels(destinations.across) };
      probe.verifyRoute(paths.base, anchors);
    }
    if (edgeSample) {
      first.edge = probe.pixel(edgeSample);
    }
    if (!lane || !['preview', operation, 'undo'].includes(step.name)) {
      return;
    }
    const preview = step.name === 'preview';
    const moved = step.name === operation;
    const target = destination();
    const neighbor = neighbors[lane];
    check(
      step.published !== undefined &&
        first.revision === revision &&
        visibleInstances === report.mount.first.visibleInstances &&
        route === 'shown' &&
        mode === viewMode,
      'Unconfirmed first frame',
    );
    first.targets = [checkPlace(frameId, 'a', moved ? target : base, moved)];
    if (swapping) {
      first.targets.push(checkPlace(frameId, neighbor, moved ? base : target, false));
    }
    if (preview) {
      check(
        marker?.nodeId === 'a' &&
          marker.reason === null &&
          marker.target.localU === target.localU &&
          marker.target.localV === target.localV &&
          (swapping
            ? marker.swap?.[0].nodeId === 'a' &&
              marker.swap[1].nodeId === neighbor &&
              marker.swap[0].to.pinned &&
              !marker.swap[1].to.pinned
            : marker.swap === null),
        'Wrong preview',
      );
    } else {
      check(
        !marker &&
          change.forward.length === first.targets.length &&
          change.forward.every(({ nodeId }, i) => nodeId === first.targets[i].id),
        'Wrong transaction owners',
      );
    }
    if (probe) {
      probe.verifyRoute(paths[moved ? lane : 'base'], anchors);
      const sample = (first.pixels = pixels(target));
      const original = report.base[lane];
      check(
        different(original.actor, original.destination) &&
          (swapping
            ? !different(sample.actor, moved ? original.destination : original.actor, 10) &&
              !different(sample.destination, moved ? original.actor : original.destination, 10)
            : different(sample.actor, original.actor) === moved &&
              different(sample.destination, original.destination) === moved),
        'Wrong occupied pixels: ' + JSON.stringify({ name: step.name, lane, original, sample }),
      );
      if (preview) {
        check(
          swapping
            ? sample.tips.every((color, i) => different(color, original.tips[i]))
            : different(sample.outline, original.outline),
          'Missing marker: ' + JSON.stringify({ lane, original, sample }),
        );
      }
    }
  }

  async function settle() {
    const end = now() + 30000;
    for (;;) {
      const stats = engine.getStats();
      check(!document.hidden && !stats.error && now() < end, 'Stalled or interrupted frame');
      if (stats.state === 'ready' && stats.frameId && stats.idle) {
        return stats;
      }
      await delay(4);
    }
  }
  async function quiet(label) {
    const before = await settle();
    const requests = probe && probe.requests;
    const at = now();
    await delay(501);
    const after = engine.getStats();
    check(
      after.idle &&
        before.frameId === after.frameId &&
        now() - at >= 500 &&
        (!probe || requests === probe.requests),
      'Frames during idle ' + label,
    );
    report.idle.push({
      label,
      frameIds: [before.frameId, after.frameId],
      idle: after.idle,
      elapsedMs: now() - at,
      ...(probe && { requests: probe.requests - requests }),
    });
  }
  async function finish(name) {
    await settle();
    check(
      step?.name === name && step.first && step.finished !== undefined,
      'No successful frame for ' + name,
    );
    const row = step;
    step = undefined;
    if (probe) {
      row.gl = probe.finish();
    } else {
      row.ms = {
        toFrame: row.first.submitted - row.eventAt,
        dispatch: row.at - row.eventAt,
        synchronous: row.finished - row.at,
        ...(row.published !== undefined && { toPublication: row.published - row.at }),
        draw: row.first.submitted - row.first.frameAtMs,
        prep: row.first.cpuFramePrepMs,
      };
    }
    return row;
  }

  // Save only after the accepted frame. Include the reversible record in
  // the same host write, and time materialization, JSON and storage separately.
  function save(row) {
    const at = now();
    const state = editor().save();
    const saved = now();
    const value = JSON.stringify({ state, transaction: row.name === 'undo' ? null : change });
    const serialized = now();
    localStorage.setItem('pair', value);
    const written = now();
    row.savedBytes = value.length;
    check(
      state.revision === revision &&
        state.patch.nodePins.length === pins + Number(row.name === operation) &&
        state.automaticSlots.length === automatic + Number(row.name === 'swap') &&
        (state.undoOf === null) === (row.name === 'undo'),
      'Unexpected patch',
    );
    if (!probe) {
      Object.assign(row.ms, {
        save: saved - at,
        serialize: serialized - saved,
        storage: written - serialized,
      });
    }
  }

  const timing = new AbortController();
  let engine;
  try {
    for (const [type, name] of [
      ['pointermove', 'preview'],
      ['pointerup', operation],
    ]) {
      window.addEventListener(
        type,
        (event) => {
          if (armed && (event.buttons || type === 'pointerup')) {
            start(name, event);
          }
        },
        { capture: true, signal: timing.signal },
      );
    }
    engine = command('mount', () =>
      mount(host, {
        scene,
        viewMode: mode,
        routing: true,
        reducedMotion: true,
        interaction,
        onFrame: frame,
        ...(adaptive && { lod: { maxInstances: budget } }),
        ...(!control && { placement }),
      }),
    );
    engine.flyTo(pose, 0);
    engine.setEdgeHighlight('link');
    report.mount = await finish('mount');
    const { state, backend, gpuRenderer, dpr } = engine.getStats();
    report.environment = {
      state,
      backend,
      gpuRenderer,
      dpr,
      css: [host.clientWidth, host.clientHeight],
    };
    check(
      report.mount.first.route === 'shown' &&
        report.mount.first.detail === 'full' &&
        (editor() === null) === control,
      'Unexpected initial view',
    );
    const center = project(15.5, 8.5);
    check(center.x === host.clientWidth / 2 && center.y === host.clientHeight / 2, 'Camera shift');
    const view = engine.getPresentedCamera();
    report.normalized = {
      fieldSize: [metadata.field.spanU, metadata.field.spanV],
      fieldCenter: [view.centerU - metadata.field.u, view.centerV - metadata.field.v],
      zoom: view.zoom,
      mode: view.mode,
      css: report.environment.css,
      dpr,
      anchors,
      paths,
      local: metadata.local,
      source: from(),
      targets: Object.entries(destinations).map(([name, place]) => ({
        name,
        id: neighbors[name] ?? null,
        place,
        point: placePoint(place, swapping ? 0.18 : 0),
      })),
    };
    if (!control) {
      report.participants = [checkPlace(view.frameId, 'a', base, false)];
      for (const [name, id] of Object.entries(neighbors)) {
        report.participants.push(checkPlace(view.frameId, id, destinations[name], false));
      }
    }
    const surface = host.querySelector('canvas').parentElement;
    surface.addEventListener('pointerdown', () => (pressed = engine.getStats().frameId), true);
    for (const [type, name] of [
      ['pointermove', 'preview'],
      ['pointerup', operation],
    ]) {
      surface.addEventListener(type, () => {
        if (armed && step?.name === name) {
          step.finished = now();
        }
      });
    }
  } catch (error) {
    timing.abort();
    throw error;
  }

  async function pan(dx, dy) {
    command('pan', () => engine.panBy(dx, dy));
    return finish('pan');
  }
  async function turn() {
    for (const next of [mode === 'plan' ? 'isometric' : 'plan', mode]) {
      command('switch', () => engine.setViewMode(next));
      const row = await finish('switch');
      check(
        row.first.viewMode === next && !row.chunkUploads && !row.gl?.volumeBytes,
        'Deferred page reload',
      );
      report.views.push(row);
    }
  }
  async function accept(name) {
    const row = await finish(name);
    save(row);
    return row;
  }
  async function undo() {
    command('undo', () => editor().undo(change));
    return accept('undo');
  }
  const lines = () => report.lanes[lane];
  return {
    async navigate() {
      report.pan = [];
      for (let i = 0; i < warm + samples; i++) {
        report.pan.push({ outward: await pan(1, 0), back: await pan(-1, 0) });
      }
      await turn();
      await quiet('read-only');
    },
    async configure(name) {
      await settle();
      lane = name;
      report.lanes[name] = { commands: [], drags: [] };
      return { from: from(), to: to() };
    },
    async arm() {
      await settle();
      check(engine.interaction.hoveredId === 'a' && !marker && !armed, 'Unready source');
      if (probe) {
        probe.finish();
      }
      armed = true;
    },
    async preview(cancel) {
      const preview = await finish('preview');
      if (cancel) {
        lines().held = preview;
        await quiet('held-' + lane);
        armed = false;
        check(
          command('cancel', () => editor().cancel()),
          'No pending gesture',
        );
        lines().cancel = await finish('cancel');
      } else {
        lines().drags.push({ preview });
      }
    },
    async cancelled() {
      await quiet('cancelled-' + lane);
      check(!marker && !editor().get('a').pinned && editor().revision === revision, 'Late commit');
    },
    async moved(last) {
      armed = false;
      const row = await accept(operation);
      lines().drags.at(-1)[operation] = row;
      if (last) {
        await quiet('moved-' + lane);
        checkedFrame = row.first.frameId;
      }
    },
    async restored(last) {
      check(!checkedFrame, 'Missing click at destination');
      await settle();
      if (probe) {
        probe.finish();
      }
      const row = await undo();
      lines().drags.at(-1).undo = row;
      if (last) {
        await quiet('restored-' + lane);
        checkedFrame = row.first.frameId;
      }
    },
    async commands() {
      check(!checkedFrame, 'Missing click at source');
      await settle();
      if (probe) {
        probe.finish();
      }
      for (let i = 0; i < warm + samples; i++) {
        command(operation, () =>
          swapping
            ? editor().swap('a', neighbors[lane], revision)
            : editor().move('a', destination()),
        );
        const edit = await accept(operation);
        if (i === warm + samples - 1) {
          await turn();
        }
        lines().commands.push({ [operation]: edit, undo: await undo() });
      }
      lane = undefined;
    },
    async aim({ id, k }) {
      engine.setEdgeHighlight(null);
      const { u, v } = point(id);
      engine.flyTo({ ...pose, centerU: u + 0.5, centerV: v + 0.5 }, 0);
      await settle();
      probe.finish();
      const selection = k ? [id, ...Array.from({ length: k - 1 }, (_, i) => 'r' + i)] : [];
      engine.interaction.sync({ selection });
      await settle();
      return engine.project(u + 0.5, v + 0.5, 0, {});
    },
    async held({ id, k, pass }) {
      await settle();
      const edge = id === 'edge';
      const { interaction } = engine;
      const selection = interaction.selection;
      check(interaction.hoveredId === id && selection.length === k, 'Unexpected hover source');
      const row = { id, k, pass, enter: probe.finish() };
      async function role(next) {
        command('hover', () => interaction.setHover(next));
        const op = await finish('hover');
        check(op.first.hover === next, 'Wrong hover role');
        return op;
      }
      if (k) {
        row.toField = await role('field');
        row.toActor = await role(id);
      }
      if (edge) {
        edgeSample = project(0, 9.5);
      }
      command('move', () => editor().move(id, slot(edge ? 3 : 9)));
      row.move = await finish('move');
      check(
        row.move.first.hover === 'field' && row.move.gl.visible.length === 1,
        'Missed exposed field',
      );
      if (!k) {
        if (!edge) {
          edgeSample = { x: host.clientWidth / 2 - 20, y: host.clientHeight / 2 };
          row.approach = await pan(7 * pose.zoom, 0);
        }
        row.clear = await role(null);
        row.restore = await role('field');
        check(
          row.clear.gl.dynamicLines === 0 &&
            row.clear.gl.removedDynamic === 1 &&
            row.restore.gl.dynamicLines === 1 &&
            row.restore.gl.dynamicBytes === 1152,
          'Unexpected field contour buffers',
        );
        // The 1.5px hover stroke covers the field's existing 1.25px line of
        // the same color. Inspect the antialiasing difference at the edge.
        check(
          different(row.clear.first.edge, row.restore.first.edge, 12),
          `Missing field perimeter (${row.clear.first.edge} vs ${row.restore.first.edge})`,
        );
        row.along = await pan(0, -4 * pose.zoom);
        check(
          row.along.first.hover === 'field' &&
            !different(row.along.first.edge, row.restore.first.edge, 2),
          'Broken perimeter on pan',
        );
        row.back = await pan(0, 4 * pose.zoom);
        check(
          row.along.gl.dynamicLines === 2 && row.back.gl.dynamicLines === 1,
          'Unexpected retained perimeter',
        );
        if (!edge) {
          edgeSample = undefined;
          row.return = await pan(-7 * pose.zoom, 0);
        }
      }
      command('undo', () => editor().undo(change));
      row.undo = await finish('undo');
      edgeSample = undefined;
      check(
        row.undo.first.hover === id && interaction.selection === selection,
        'Lost stationary hover or selection',
      );
      report.hover.push(row);
    },
    async leave() {
      await settle();
      check(!engine.interaction.hoveredId, 'Hover did not clear');
      const row = report.hover.at(-1);
      row.release = probe.finish();
      check(row.release.dynamicLines === (row.k ? 3 : 0), 'Unexpected retained contours');
    },
    async close() {
      timing.abort();
      check(!armed && !step && !checkedFrame && !marker, 'Unfinished sequence');
      engine.dispose();
      localStorage.removeItem('pair');
      if (probe) {
        check(!probe.finish().live, 'Leaked GL buffers');
      }
      return report;
    },
  };
}
