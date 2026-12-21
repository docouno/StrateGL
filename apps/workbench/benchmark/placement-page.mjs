import { mount } from 'strategl';
import { check, fixture } from './placement-scene.mjs';

const now = () => performance.now();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const different = (a, b, delta = 50) => a.some((value, i) => Math.abs(value - b[i]) > delta);

export async function open(profile) {
  const { mode, adaptive, diagnostic, control, pins, warm, samples, budget } = profile;
  const probe = diagnostic && (await import('./placement-gl.mjs')).observe();
  const prepared = now();
  const { scene, initial, baseKey, world, point, destinations, slot, metadata } = fixture(profile);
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
  let revision = pins;
  let pressed, checkedFrame, edgeSample;
  const project = (u, v, z = 0) => {
    const p = world(u, v);
    return engine.project(p.u, p.v, z, {});
  };
  const destination = () => destinations[lane];
  const editor = () => engine.placement;
  const from = () => project(15.5, 9.5, 0.18);
  const to = () => project(destination().localU + 0.5, 9.5);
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

  function pixels(localU) {
    return {
      actor: probe.pixel(from()),
      destination: probe.pixel(project(localU + 0.5, 9.5, 0.18)),
      outline: probe.pixel(project(localU + 0.5, 10)),
    };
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
      report.base = { within: pixels(13), across: pixels(17) };
    }
    if (edgeSample) {
      first.edge = probe.pixel(edgeSample);
    }
    if (!lane || !['preview', 'move', 'undo'].includes(step.name)) {
      return;
    }
    const preview = step.name === 'preview';
    const moved = step.name === 'move';
    const u = destination().localU;
    const { pinned, slot: place } = editor().get('a');
    const { bounds } = engine.interaction.getTarget('a');
    check(
      step.published !== undefined &&
        first.revision === revision &&
        visibleInstances === report.mount.first.visibleInstances &&
        route === 'shown' &&
        mode === viewMode,
      'Unconfirmed first frame',
    );
    check(
      place.localU === (moved ? u : 15) && place.localV === 9 && pinned === moved,
      'Wrong mode or slot',
    );
    check(bounds.minU === world(place.localU, 9).u && bounds.minV === point('a').v, 'Stale bounds');
    check(
      preview
        ? marker?.nodeId === 'a' &&
            marker.reason === null &&
            marker.target.localU === u &&
            marker.target.localV === 9
        : !marker,
      'Stale preview',
    );
    if (probe) {
      const sample = (first.pixels = pixels(u));
      const base = report.base[lane];
      check(
        different(base.actor, base.destination) &&
          different(sample.actor, base.actor) === moved &&
          different(sample.destination, base.destination) === moved,
        'Wrong occupied pixels',
      );
      if (preview) {
        check(different(sample.outline, base.outline), 'Missing destination outline');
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
    const value = JSON.stringify({ state, transaction: row.name === 'move' ? change : null });
    const serialized = now();
    localStorage.setItem('pair', value);
    const written = now();
    row.savedBytes = value.length;
    check(
      state.revision === revision &&
        state.patch.nodePins.length === pins + Number(row.name === 'move'),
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

  const engine = command('mount', () =>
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
  const surface = host.querySelector('canvas').parentElement;
  surface.addEventListener('pointerdown', () => (pressed = engine.getStats().frameId), true);
  for (const [type, name] of [
    ['pointermove', 'preview'],
    ['pointerup', 'move'],
  ]) {
    surface.addEventListener(
      type,
      (event) => {
        if (armed && (event.buttons || type === 'pointerup')) {
          start(name, event);
        }
      },
      true,
    );
    surface.addEventListener(type, () => {
      if (armed && step?.name === name) {
        step.finished = now();
      }
    });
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
      const row = await accept('move');
      lines().drags.at(-1).move = row;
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
        command('move', () => editor().move('a', destination()));
        const move = await accept('move');
        if (i === warm + samples - 1) {
          await turn();
        }
        lines().commands.push({ move, undo: await undo() });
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
