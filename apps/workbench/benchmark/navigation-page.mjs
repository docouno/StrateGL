import assert from 'node:assert/strict';
import { createViewportCamera } from 'strategl';

export const viewport = { width: 1280, height: 720 };
export const dpr = 2;

function observePage() {
  const trace = (window.journey = { reads: [], faults: [] });

  // Reconstruct the camera from the public affine projection. The request
  // clock can precede onFrame, especially on a cold reveal.
  trace.pose = () => {
    const engine = trace.engine;
    const iso = engine.getStats().viewMode === 'isometric';
    const a = engine.project(0, 0, 0, {});
    const b = engine.project(1, 0, 0, {});
    const scale = b.x - a.x;
    const x = (innerWidth / 2 - a.x) / scale;
    const y = (innerHeight / 2 - a.y) / scale;
    return {
      centerU: iso ? y + x / 2 : x,
      centerV: iso ? y - x / 2 : y,
      zoom: iso ? scale * 2 : scale,
    };
  };
  trace.ariaEntry = () => {
    const id = document.activeElement.getAttribute('aria-activedescendant');
    const item = id && document.getElementById(id);
    if (!item || item.getAttribute('aria-hidden') === 'true') {
      throw new Error('No active tree item');
    }
    return {
      id: window.journey.engine.interaction.focusedId,
      name: item.getAttribute('aria-label'),
      level: Number(item.getAttribute('aria-level')),
      position: Number(item.getAttribute('aria-posinset')),
      size: Number(item.getAttribute('aria-setsize')),
    };
  };
  const fetch = window.fetch;
  window.fetch = function (resource, options) {
    const part = /\/(\d+)\.bin$/.exec(resource);
    if (part && trace.engine?.pyramid) {
      trace.reads.push({
        partId: Number(part[1]),
        frameId: trace.engine.getStats().frameId,
        pose: trace.pose(),
      });
    }
    return fetch.call(this, resource, options);
  };

  window.__navigationLocation = (id) => (trace.hint?.id === id ? trace.hint : undefined);
  window.__observeWorkbench = (event) => {
    window.__measureNavigation(event);
    if (event.type === 'mount') {
      trace.engine = event.engine;
    } else if (event.type === 'reveal') {
      trace.result = event;
    } else if (event.type === 'selection' && event.event.source === 'pointer') {
      trace.click = { frameId: trace.engine.getStats().frameId, hit: event.event.hit };
    } else if (event.type === 'frame') {
      const { frameId, detailTransition, submittedInstances, requiredInstances } = event.stats;
      if (!trace.opening && trace.engine.pyramid) {
        trace.opening = event.stats;
      }
      if (trace.cover && (!submittedInstances || requiredInstances !== null)) {
        trace.faults.push({ frameId, submittedInstances, requiredInstances });
      }
      if (trace.pin && (event.selection.length !== 1 || event.selection[0] !== trace.pin)) {
        trace.faults.push({ frameId, pinned: trace.pin, selection: event.selection });
      }
      if (trace.redirect && detailTransition) {
        const pose = trace.redirect;
        trace.redirect = null;
        trace.turn = { frameId, ...detailTransition };
        trace.engine.flyTo(pose, 0);
      }
    }
  };
  document.addEventListener(
    'pointerdown',
    () => {
      trace.down = trace.engine.getStats().frameId;
    },
    true,
  );
}

function checkTarget(target, actual, partId) {
  const { id, containerId, fragmentId, u, v, spanU, spanV, heightEnvelope } = target;
  assert.equal(actual?.id, id);
  assert.equal(actual.storage, 'pyramid');
  assert.equal(actual.containerId, containerId);
  assert.equal(actual.fragmentId, fragmentId);
  assert.equal(actual.partId, partId);
  assert.equal(actual.address.partId, partId);
  assert.deepEqual(actual.bounds, {
    minU: u,
    minV: v,
    minZ: 0,
    maxU: u + spanU,
    maxV: v + spanV,
    maxHeightZ: heightEnvelope,
  });
}

export async function pageDriver(page, provider, mode, directory) {
  const client = await page.context().newCDPSession(page);
  const input = page.getByLabel('Map ID', { exact: true });
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.addInitScript(observePage);
  await page.goto(
    provider.url + '?scene=precomputed&mode=' + mode + '&motion=allow&drawer=controls',
  );
  await page.evaluate(() => document.fonts.ready.then(() => undefined));

  async function idle(pending = 0) {
    await page.waitForFunction((count) => {
      const stats = window.journey.engine?.getStats();
      if (stats?.state === 'failed' || stats?.pyramid?.state === 'error') {
        throw new Error(stats.error?.message ?? stats.pyramid.error?.message);
      }
      return stats?.idle && stats.pyramid?.detail?.pending === count;
    }, pending);
    return page.evaluate(() => window.journey.engine.getStats());
  }

  async function controls(open) {
    if ((await button('Controls').getAttribute('aria-expanded')) !== String(open)) {
      await button('Controls').click();
    }
  }

  async function reopen(profile, pending) {
    await controls(true);
    await page.evaluate((next) => {
      document.querySelector('#precomputed-root').textContent = JSON.stringify(next);
      window.journey.previous = window.journey.engine.pyramid;
    }, profile);
    await button('Reopen map').click();
    await page.waitForFunction(() => window.journey.previous !== window.journey.engine.pyramid);
    return idle(pending);
  }

  async function fly(pose, pending) {
    await page.evaluate((target) => window.journey.engine.flyTo(target, 0), pose);
    return idle(pending);
  }

  const getPose = () => page.evaluate(() => window.journey.pose());
  const getTarget = (id) =>
    page.evaluate((id) => window.journey.engine.interaction.getTarget(id), id);

  async function checkPose(expected) {
    const actual = await getPose();
    const distance = Math.hypot(
      actual.centerU - expected.centerU,
      actual.centerV - expected.centerV,
    );
    assert.ok(
      Math.abs(actual.zoom - expected.zoom) < 1e-6 && distance * expected.zoom < 1e-4,
      'Unexpected camera after settling: ' + JSON.stringify({ expected, actual }),
    );
    return actual;
  }

  async function interrupt(name, mid, pose, target) {
    await page.evaluate(() => window.journey.engine.interaction.clearSelection());
    await idle();
    await page.evaluate(
      ({ mid, pose }) => {
        const trace = window.journey;
        trace.turn = null;
        trace.redirect = pose;
        trace.engine.flyTo(mid, 0);
      },
      { mid, pose },
    );
    const settled = await idle();
    const mixed = await page.evaluate(() => window.journey.turn);
    assert.ok(mixed && mixed.frameId < settled.frameId, 'Did not interrupt a mixed frame');
    assert.equal(settled.detailTransition, null);
    const end = await checkPose(pose);
    const proof = await roof(name, target.object, target.steps.at(-1).ref.partId);
    assert.equal(proof.frameId, settled.frameId);
    assert.equal(proof.hit.address.source, 'object');
    assert.equal(proof.hit.address.row, target.row);
    assert.deepEqual(proof.hit.address.version, target.location.version);
    await idle();
    return { mixed, end, proof };
  }

  async function go(target, hint, expected = 'focused') {
    await controls(true);
    await input.fill(target.id);
    await page.evaluate((hint) => {
      window.journey.result = null;
      window.journey.hint = hint;
      window.journey.reads = [];
    }, hint);
    const start = await getPose();
    const before = (await provider.getRequests()).length;
    await input.press('Enter');
    await page.waitForFunction(() => window.journey.result);
    const state = await idle();
    const requests = (await provider.getRequests()).slice(before);
    const { result, reads } = await page.evaluate(() => {
      const { result, reads } = window.journey;
      return { result, reads };
    });
    assert.equal(result.id, target.id);
    assert.equal(result.result, expected, JSON.stringify({ result, pyramid: state.pyramid }));
    const end = await getPose();
    if (expected !== 'focused') {
      assert.deepEqual(end, start);
      return { requests, reads };
    }
    const row = await getTarget(target.id);
    const terminal = target.steps.at(-1).ref.partId;
    checkTarget(target.object, row, terminal);
    assert.equal(row.address.source, 'object');
    assert.equal(row.address.row, target.row);
    assert.deepEqual(row.version, target.location.version);
    const focus = await page.evaluate(() => window.journey.ariaEntry());
    assert.equal(focus.id, target.id);
    assert.equal(focus.name, 'Node ' + target.id + ', in ' + target.object.containerId);
    assert.ok(focus.position > 0 && focus.position <= focus.size);
    assert.equal(
      focus.level,
      1 + target.steps.filter((step) => step.summary.kind === 'primary').length,
    );
    return { start, end, focus, requests, reads };
  }

  async function traverse() {
    await page.getByRole('application').focus();
    const focus = await page.evaluate(() => window.journey.ariaEntry());
    const key = async (value) => {
      await page.keyboard.press(value);
      return page.evaluate(() => window.journey.ariaEntry());
    };
    const directions = [];
    for (const arrow of ['Left', 'Up', 'Right', 'Down']) {
      directions.push(await key('Shift+Arrow' + arrow));
    }
    const home = await key('Home');
    const end = await key('End');
    await key('Home');
    // Keep the presented set fixed while collecting every bracket stop.
    // Dispatch to the same focused element used by the native key probes.
    const { order, backward } = await page.evaluate(
      ({ end, focus }) => {
        const surface = document.activeElement;
        const { ariaEntry } = window.journey;
        const press = (key) => {
          for (const type of ['keydown', 'keyup']) {
            surface.dispatchEvent(
              new KeyboardEvent(type, { key, bubbles: true, cancelable: true }),
            );
          }
          return ariaEntry();
        };
        const order = [ariaEntry()];
        const visited = new Set([order[0].id]);
        while (order.at(-1).id !== end) {
          const next = press(']');
          if (visited.has(next.id)) {
            throw new Error('Cycle in keyboard traversal');
          }
          visited.add(next.id);
          order.push(next);
        }
        const backward = [ariaEntry()];
        for (let i = 1; i < order.length; i++) {
          backward.push(press('['));
        }
        const offset = order.findIndex((entry) => entry.id === focus);
        for (let i = 0; i < offset; i++) {
          press(']');
        }
        return { order, backward };
      },
      { end: end.id, focus: focus.id },
    );
    assert.deepEqual(order[0], home);
    assert.deepEqual(order.at(-1), end);
    assert.deepEqual(backward, order.toReversed());
    assert.deepEqual(await page.evaluate(() => window.journey.ariaEntry()), focus);
    await idle();
    return { order, directions, focus };
  }

  // A press also updates hover. Settle that frame before capturing the
  // pixel so a delayed release still checks the exact same submission.
  async function aim(x, y, pending) {
    await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    return idle(pending);
  }

  async function clickAt(x, y, frameId) {
    await page.evaluate(() => (window.journey.click = null));
    await Promise.all(
      ['mousePressed', 'mouseReleased'].map((type) =>
        client.send('Input.dispatchMouseEvent', {
          type,
          x,
          y,
          button: 'left',
          buttons: type === 'mousePressed' ? 1 : 0,
          clickCount: 1,
        }),
      ),
    );
    const { click, down } = await page.evaluate(() => {
      const { click, down } = window.journey;
      return { click, down };
    });
    assert.equal(down, frameId);
    assert.equal(click?.frameId, frameId);
    return click;
  }

  // Decode the compositor capture. Reading from the engine's drawing buffer
  // would miss a stale, hidden or covered canvas.
  async function sample(name, point, id, partId, pending = 0) {
    await controls(false);
    await page.evaluate(() => window.journey.engine.interaction.clearSelection());
    await idle(pending);
    const screen = await page.evaluate(
      ({ u, v, z }) => window.journey.engine.project(u, v, z, {}),
      point,
    );
    const camera = createViewportCamera({
      mode,
      ...(await getPose()),
      widthCss: viewport.width,
      heightCss: viewport.height,
    });
    const check = camera.project(point.u, point.v, point.z, {});
    assert.ok(Math.hypot(screen.x - check.x, screen.y - check.y) < 1e-4);
    const x = (Math.floor(screen.x * dpr) + 0.5) / dpr;
    const y = (Math.floor(screen.y * dpr) + 0.5) / dpr;
    assert.ok(
      x > 0 && y > 0 && x < viewport.width && y < viewport.height,
      'Probe outside viewport: ' + JSON.stringify({ point, screen }),
    );
    const state = await aim(x, y, pending);
    const png = await page.screenshot({ path: directory + '/' + name + '.png' });
    const click = await clickAt(x, y, state.frameId);
    const rgb = await page.evaluate(
      async ({ capture, x, y }) => {
        const decoder = new ImageDecoder({
          type: 'image/png',
          data: Uint8Array.fromBase64(capture),
        });
        const { image } = await decoder.decode();
        try {
          const rect = {
            x: Math.floor(x * devicePixelRatio),
            y: Math.floor(y * devicePixelRatio),
            width: 1,
            height: 1,
          };
          const pixel = new Uint8Array(4);
          await image.copyTo(pixel, { format: 'RGBA', rect });
          return [...pixel.slice(0, 3)];
        } finally {
          image.close();
          decoder.close();
        }
      },
      { capture: png.toString('base64'), x, y },
    );
    assert.equal(click.hit.id, id, JSON.stringify({ point, click, rgb }));
    assert.equal(click.hit.partId, partId);
    assert.ok(Math.abs(click.hit.worldPoint.z - (mode === 'plan' ? 0 : point.z)) < 1e-4);
    return { ...click, rgb, point, x, y };
  }

  async function roof(name, object, partId, pending) {
    checkTarget(object, await getTarget(object.id), partId);
    const { id, u, v, height, spanU, spanV } = object;
    const point = { u: u + spanU / 2, v: v + spanV / 2, z: height };
    const proof = await sample(name, point, id, partId, pending);
    const { rgb } = proof;
    const face = mode === 'plan' ? [81, 204, 195] : [214, 221, 228];
    const signal =
      Math.min(...rgb) >= 120 &&
      Math.max(...rgb) <= 165 &&
      Math.max(...rgb) - Math.min(...rgb) <= 8;
    assert.ok(
      signal || face.every((channel, i) => Math.abs(channel - rgb[i]) <= 5),
      'No Prisms roof at the click: ' + rgb.join(','),
    );
    return proof;
  }

  return {
    idle,
    fly,
    checkPose,
    getTarget,
    go,
    traverse,
    sample,
    roof,
    interrupt,
    aim,
    clickAt,
    reopen,
    controls,
    button,
  };
}
