import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFile, readdir, rename, writeFile } from 'node:fs/promises';
import process, { argv, env, stdin, stdout } from 'node:process';
import { gunzipSync } from 'node:zlib';
import { chromium } from '@playwright/test';
import { connectChromium, inspectChromium, readProfile } from './operator.mjs';
import { motion } from './motion.mjs';
import { serveInput } from './opening-provider.mjs';
import { measurementContext, measurementDpr, preparePage } from './m1-browser.mjs';
import { verifiedHardware, stageExit } from './m1.ts';
import { hardwareViewport } from '../src/benchmark-report.ts';
import { buildDigest, confirmDisplay, displayVerdict } from './driver.ts';
import { trackStorage } from './gl-memory.mjs';
import { openingReference, matchesOpening } from './open-coverage.ts';
import { measurePresentation } from './open-trace.ts';
import { matchesTransport } from './open-transport.ts';
import { initialize, start } from './open-page.mjs';
import { loseFirstWorker, observeTransfers, processPeaks, sampleHeap } from './open-memory.mjs';

const [, , inputs, results] = argv;
const movement = argv[4] === 'benchmark-motion';
const maxInstances = movement ? 5000 : 200_000;
const diagnostic = !env.BENCHMARK_CDP || env.M1_BACKGROUND === '1';
const filter = new RegExp(diagnostic ? (env.OPENING_CASES ?? '') : '');
const source = {
  commit: env.BENCHMARK_SHA,
  tree: env.BENCHMARK_TREE,
  dirty: env.BENCHMARK_DIRTY !== '0',
};
const dist = new URL('.', import.meta.resolve('strategl'));
const modules = new Map();
for (const name of await readdir(dist)) {
  if (name.endsWith('.mjs')) {
    modules.set('/' + name, await readFile(new URL(name, dist)));
  }
}
const hashes = new Map(
  [...modules].map(([name, body]) => [name, createHash('sha256').update(body).digest('hex')]),
);
const operator = diagnostic ? null : await readProfile('/operator.json');
const dpr = measurementDpr(operator, env.M1_DPR);
const report = {
  dpr,
  source,
  startedAt: new Date().toISOString(),
  buildSha: buildDigest(hashes),
  maxInstances,
  operator,
  cells: [],
  diagnostics: [],
  status: 'unverified',
};

async function save() {
  await writeFile(results + '/report.tmp', JSON.stringify(report, null, 2) + '\n');
  await rename(results + '/report.tmp', results + '/report.json');
}

async function connect() {
  if (!env.BENCHMARK_CDP) {
    return chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader'] });
  }
  return connectChromium(env.BENCHMARK_CDP);
}

async function startTrace(session, memory) {
  await session.send('Tracing.start', {
    transferMode: 'ReturnAsStream',
    streamFormat: 'json',
    streamCompression: 'gzip',
    traceConfig: {
      excludedCategories: ['*'],
      includedCategories: memory
        ? ['disabled-by-default-memory-infra', 'blink.user_timing']
        : [
            'benchmark',
            'blink.user_timing',
            'devtools.timeline',
            'disabled-by-default-devtools.timeline.frame',
            'rail',
          ],
    },
  });
}

async function stopTrace(session, name) {
  const complete = new Promise((resolve) => session.once('Tracing.tracingComplete', resolve));
  await session.send('Tracing.end');
  const { stream, dataLossOccurred } = await complete;
  const blocks = [];
  try {
    let chunk;
    do {
      chunk = await session.send('IO.read', { handle: stream });
      blocks.push(Buffer.from(chunk.data, chunk.base64Encoded ? 'base64' : 'utf8'));
    } while (!chunk.eof);
  } finally {
    await session.send('IO.close', { handle: stream });
  }
  const bytes = Buffer.concat(blocks);
  await writeFile(results + '/' + name, bytes);
  const { traceEvents } = JSON.parse(gunzipSync(bytes), (key, value, context) =>
    key === 'main_frame_id' ? context.source : value,
  );
  return { events: traceEvents, dataLossOccurred };
}

async function serve(route, origin, memory) {
  const request = route.request();
  const url = new URL(request.url());
  if (url.origin !== origin) {
    return route.abort();
  }
  if (url.pathname === '/') {
    const { width, height } = hardwareViewport;
    return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html>
      <title>StrateGL opening measurement</title>
      <script type="importmap">{"imports":{"strategl":"/index.mjs","strategl/layout":"/layout.mjs"}}</script>
      <style>body{margin:0}main{width:${width}px;height:${height}px}</style><main></main>`,
    });
  }
  if (url.pathname === '/input') {
    return route.continue();
  }
  if (url.pathname === '/favicon.ico') {
    return route.fulfill({ status: 204 });
  }
  let body = modules.get(url.pathname);
  if (!body) {
    return route.abort();
  }
  if (memory && url.pathname === '/layout-worker.mjs') {
    body = `(${observeTransfers})();\n${body}`;
  }
  await route.fulfill({ body, contentType: 'text/javascript' });
}

async function withInput(fixture, memory, run) {
  const name = fixture.shape + '-' + fixture.n + '.json';
  if (fixture.file !== name) {
    throw new Error('Unexpected input file');
  }
  const input = await serveInput(await readFile(inputs + '/' + name));
  try {
    const context = await measurementContext(browser, operator, dpr);
    try {
      await context.route('**/*', (route) => serve(route, input.origin, memory));
      const result = await run(context, input.origin);
      if (operator && (await context.pages()[0].evaluate(() => window.displayInterrupted))) {
        throw new Error('Display interrupted.');
      }
      return result;
    } finally {
      await context.close();
    }
  } finally {
    input.close();
  }
}

async function measure(options, memory) {
  return withInput(options.fixture, memory, (context, origin) =>
    measurePage(context, origin, options, memory),
  );
}

async function measurePage(context, origin, { expected, ...options }, memory) {
  const { id, recovery, execution } = options;
  const trace = id.replaceAll('/', '-') + (memory ? '-memory' : '') + '.json.gz';
  const result = { trace, errors: [], transfers: [], samples: [] };
  let timer;
  let sampling = Promise.resolve();
  let tracing = false;
  let polling = false;
  try {
    if (memory) {
      await context.addInitScript(trackStorage);
      await context.addInitScript(observeTransfers);
      if (recovery) {
        await context.addInitScript(loseFirstWorker);
      }
    }
    const page = await context.newPage();
    page.on('pageerror', (err) => result.errors.push(err.message));
    page.on('console', (msg) => {
      if (memory && msg.text().startsWith('buffers ')) {
        result.transfers.push(JSON.parse(msg.text().slice(8)));
      }
    });
    const tab = await preparePage(page, origin, operator, dpr);
    result.platform = await page.evaluate(() => navigator.platform);
    await page.evaluate(initialize, options);
    await startTrace(client, memory);
    tracing = true;
    polling = true;
    if (memory) {
      const sample = () => {
        sampling = sampleHeap(tab, result.samples)
          .catch((e) => {
            if (polling) {
              result.errors.push(e.message);
            }
          })
          .then(() => {
            if (polling) {
              timer = setTimeout(sample, 50);
            }
          });
        return sampling;
      };
      await sample();
    }
    const finish = page.evaluate(start, options);
    finish.catch(() => {});
    let deadline;
    try {
      const timeout = new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('Opening did not complete')), 180000);
      });
      result.page = await Promise.race([finish, timeout]);
    } finally {
      clearTimeout(deadline);
    }
    result.errors.push(...result.page.errors);
    if (!matchesTransport(result.page, options)) {
      result.errors.push('Unexpected transport path, installation, reason or startup delay.');
    }
    if (!result.page.frames.length) {
      result.errors.push('No successful submission.');
    }
    // Keep the reference geometry out of the measured page. Check each
    // submission independently, including a direct first draw of ready.
    for (const frame of result.page.frames) {
      frame.selectable = matchesOpening(frame, expected);
      if (!frame.selectable) {
        result.errors.push(
          'Missing coverage, visibility or synchronous hit on frame ' + frame.frameId,
        );
      }
    }
    if (memory) {
      polling = false;
      clearTimeout(timer);
      await sampling;
      await sampleHeap(tab, result.samples);
      result.afterDispose = await page.evaluate(() => {
        window.engine.dispose();
        window.phase = 'disposed';
        return window.glStorage();
      });
      await sampleHeap(tab, result.samples);
      if (result.afterDispose.bytes !== 0) {
        result.errors.push('Live GL allocations after disposal.');
      }
      const phases = execution === 'worker' ? ['input', 'overview', 'complete'] : [];
      const expected = recovery ? [...phases, ...phases] : phases;
      if (
        result.transfers.length !== expected.length ||
        result.transfers.some(
          (record, i) =>
            record.phase !== expected[i] ||
            !record.onlyDataBuffers ||
            record.detached !== record.transferCount ||
            record.transferred !== record.dataBytes ||
            record.transferCount !== record.dataBuffers,
        )
      ) {
        result.errors.push('Transfer accounting failed.');
      }
      const { success } = await client.send('Tracing.requestMemoryDump', {
        levelOfDetail: 'background',
      });
      result.dumpComplete = success;
    }
  } catch (error) {
    result.errors.push(String(error));
  } finally {
    polling = false;
    clearTimeout(timer);
    await sampling;
    try {
      if (tracing) {
        tracing = false;
        const { events, dataLossOccurred } = await stopTrace(client, trace);
        if (memory) {
          result.peakRss = processPeaks(events);
          result.dumpComplete &&= !dataLossOccurred;
        } else if (result.page) {
          result.presentation = measurePresentation(
            events,
            result.page.frames,
            dataLossOccurred,
            options.limitMs,
          );
          // Real input comes strictly after the measured interval. Each frame
          // has already been checked against its own active targets.
          const point = result.page.frames.at(-1)?.tower?.point;
          if (point) {
            const page = context.pages()[0];
            await page.mouse.click(point.x, point.y);
            result.selection = await page.evaluate(() => window.engine.interaction.selection);
            if (result.selection[0] !== options.peak) {
              result.errors.push('Peak click failed.');
            }
          }
        }
      }
    } catch (error) {
      result.errors.push(String(error));
    }
  }
  if (operator && result.errors.length) {
    throw new Error(id + ': ' + result.errors.join(' '));
  }
  return result;
}

function classify(cell) {
  const { time, memory } = cell;
  const errors = [...time.errors, ...(memory?.errors ?? [])];
  if (errors.length) {
    return { status: 'invalid', reasons: errors };
  }
  const reasons = [];
  for (const { stats, surface } of [...time.page.frames, ...(memory?.page.frames ?? [])]) {
    if (!verifiedHardware(operator, report.gpu, stats.gpuRenderer)) {
      reasons.push('Unverified device or display profile.');
    }
    if (
      !surface.visible ||
      surface.width !== 1280 ||
      surface.height !== 720 ||
      surface.dpr !== dpr ||
      surface.backingWidth !== 1280 * dpr ||
      surface.backingHeight !== 720 * dpr
    ) {
      return { status: 'invalid', reasons: ['Unexpected drawing surface.'] };
    }
  }
  if (time.presentation.reason) {
    reasons.push(time.presentation.reason);
  }
  if (
    memory &&
    (!memory.dumpComplete || !memory.peakRss.some((sample) => sample.page && sample.bytes > 0))
  ) {
    reasons.push('Missing memory high-water mark.');
  }
  // Every intermediate save must remain unverified until the operator
  // confirms the active adapter and uninterrupted display of the whole run.
  return reasons.length
    ? { status: 'unverified', reasons: [...new Set(reasons)] }
    : displayVerdict(time.presentation.status, [], 'unconfirmed');
}

async function runMotion(fixture) {
  const result = await withInput(fixture, false, async (context, origin) => {
    const errors = [];
    const page = await context.newPage();
    page.on('pageerror', (err) => errors.push(err.message));
    await preparePage(page, origin, operator, dpr);
    await page.evaluate(initialize, { execution: 'worker', hash: fixture.sha256 });
    const result = await motion(page, fixture, report);

    if (errors.length) {
      throw new Error(errors.join(' '));
    }
    return result;
  });
  report.motion = result;
  if (operator && result.status !== 'invalid') {
    const measured = result.status;
    if (measured !== 'unverified') {
      Object.assign(result, displayVerdict(measured, [], 'unconfirmed'));
    }
    await save();
    if (stdin.isTTY) {
      const answer = await confirmDisplay(stdin, stdout, operator.displayMode, operator.refreshHz);
      report.operatorAnswer = answer;
      if (measured !== 'unverified') {
        Object.assign(result, displayVerdict(measured, [], answer));
      }
    }
  }
  report.status = result.status;
  console.log(result.status, ...result.reasons);
}

async function run() {
  report.browserVersion = browser.version();
  report.gpu = await inspectChromium(browser, []);
  if (
    env.M1_BACKGROUND === '1' &&
    !report.gpu.disqualifyingFlags.some((flag) => flag.startsWith('--headless'))
  ) {
    throw new Error('Background measurements require a headless browser');
  }
  const manifest = JSON.parse(await readFile(inputs + '/manifest.json', 'utf8'));
  if (movement) {
    const fixture = manifest.find(
      (f) => f.shape === 'balanced' && f.n === 10000 && f.edges === 30000 && f.seed === 9,
    );
    openingReference(fixture, 'plan');
    return runMotion(fixture);
  }
  for (const shape of ['flat', 'balanced', 'zipf']) {
    for (const n of shape === 'balanced' ? [10000, 50000, 100000] : [50000, 100000]) {
      const fixture = manifest.find(
        (f) => f.shape === shape && f.n === n && f.seed === 9 && f.edges === 3 * n,
      );
      // The fixture uses one Prisms stage. Compute the expected ID in the
      // host process, independently of any geometry produced by the engine.
      let peak;
      for (const viewMode of ['plan', 'isometric']) {
        for (const trial of n === 10000
          ? ['cold', 'warm-1', 'warm-2', 'warm-3']
          : ['worker', 'main']) {
          const execution = trial === 'main' ? 'main' : 'worker';
          const id = [shape + '-' + n, viewMode, trial].join('/');
          if (!filter.test(id)) {
            continue;
          }
          const expected = openingReference(fixture, viewMode);
          if (!peak) {
            const { nodes } = JSON.parse(
              await readFile(inputs + '/' + shape + '-' + n + '.json', 'utf8'),
            );
            peak = nodes.reduce((a, b) =>
              a.heightEnvelope > b.heightEnvelope ||
              (a.heightEnvelope === b.heightEnvelope && a.id < b.id)
                ? a
                : b,
            ).id;
          }
          const options = {
            id,
            fixture,
            warm: trial.startsWith('warm'),
            limitMs: n !== 10000 ? 250 : trial === 'cold' ? 300 : 150,
            expected,
            hash: fixture.sha256,
            maxInstances,
            peak,
            execution,
            viewMode,
          };
          const time = await measure(options, false);
          const memory = options.warm ? null : await measure(options, true);
          const cell = { ...options, time, memory };
          if (trial === 'cold') {
            cell.target250 =
              time.presentation?.durationMs === undefined
                ? null
                : time.presentation.durationMs < 250;
          }
          Object.assign(cell, classify(cell));
          report.cells.push(cell);
          console.log(id, cell.status, time.presentation?.durationMs, cell.reasons.join(' '));
          await save();
          if (id === 'flat-50000/plan/worker') {
            for (const failure of ['factory', 'timeout', 'recovery']) {
              const recovery = failure === 'recovery';
              const sample = await measure(
                {
                  ...options,
                  id: id + '-' + failure,
                  execution: recovery ? 'worker' : 'main',
                  failure,
                  recovery,
                },
                recovery,
              );
              report.diagnostics.push({ failure, sample });
              await save();
            }
          }
        }
      }
    }
  }
  if (!report.cells.length) {
    throw new Error('No matching case.');
  }
  if (operator && report.cells.every((c) => c.status !== 'invalid')) {
    const answer = stdin.isTTY
      ? await confirmDisplay(stdin, stdout, operator.displayMode, operator.refreshHz)
      : 'unconfirmed';
    report.operatorAnswer = answer;
    for (const cell of report.cells) {
      if (cell.displayConfirmation === 'unconfirmed') {
        Object.assign(cell, displayVerdict(cell.time.presentation.status, [], answer));
      }
    }
  }
  report.status = report.diagnostics.some((d) => d.sample.errors.length)
    ? 'invalid'
    : ['invalid', 'fail', 'unverified', 'pass'].find((s) =>
        report.cells.some((c) => c.status === s),
      );
}

let browser;
let client;
try {
  browser = await connect();
  client = await browser.newBrowserCDPSession();
  await run();
} catch (error) {
  report.status = 'invalid';
  report.error = String(error);
} finally {
  await save();
  await browser?.close();
}
console.log(report.status.toUpperCase(), report.error ?? '');
process.exitCode = stageExit(report.status, diagnostic, report.operatorAnswer);
