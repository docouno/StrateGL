import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import process, { argv, env } from 'node:process';
import { chromium } from '@playwright/test';
import { buildDigest, confirmDisplay, displayVerdict, waitForReport } from './driver.ts';
import { evaluateHardware } from '../src/benchmark-report.ts';

const [profilePath, outputPath] = argv.slice(2);
const workbenchOrigin = 'https://workbench.test';
const startedAt = new Date().toISOString();
const failures = new Set();
const unverified = [];
const servedFiles = new Map();
let browser;
let context;
let page;
let operator;
let report;
let chromiumGpu;
let interrupted = false;

function cancel() {
  interrupted = true;
  failures.add('The operator interrupted the benchmark.');
  page
    ?.getByRole('button', { name: 'Cancel benchmark', exact: true })
    .click({ timeout: 2_000 })
    .catch(() => {});
}

async function serveBuild(route) {
  const { origin, pathname } = new URL(route.request().url());
  if (origin === workbenchOrigin && pathname === '/favicon.ico') {
    await route.fulfill({ status: 204 });
    return;
  }
  if (origin !== workbenchOrigin || !(pathname === '/' || /^\/assets\/[\w.-]+$/.test(pathname))) {
    failures.add(`Unexpected asset request: ${route.request().url()}`);
    await route.abort();
    return;
  }
  const file = pathname === '/' ? '/index.html' : pathname;
  try {
    const body = await readFile(new URL(`../dist${file}`, import.meta.url));
    servedFiles.set(file, createHash('sha256').update(body).digest('hex'));
    const contentType =
      file === '/index.html' ? 'text/html' : file.endsWith('.js') ? 'text/javascript' : 'text/css';
    await route.fulfill({ body, contentType });
  } catch (error) {
    failures.add(`Failed to serve ${file}: ${error.message}`);
    await route.abort().catch(() => {});
  }
}

async function prepareWindow(page) {
  const session = await page.context().newCDPSession(page);
  try {
    // Playwright otherwise keeps document.hasFocus() true even after the operator switches windows.
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    const { windowId } = await session.send('Browser.getWindowForTarget');
    // Size this window's actual client area. Chromium handles backing pixels at its display DPR.
    await session.send('Browser.setContentsSize', { windowId, width: 1280, height: 720 });
  } finally {
    await session.detach();
  }
  await page.bringToFront();
}

async function readProfile(path) {
  const json = JSON.parse(await readFile(path, 'utf8'));
  const strings = ['machine', 'cpu', 'integratedGpu', 'displayMode', 'expectedRenderer'];
  const profile = {};
  for (const key of strings) {
    if (typeof json[key] !== 'string') {
      throw new Error(`The operator profile needs the string field ${key}.`);
    }
    profile[key] = json[key].trim();
  }
  if (
    !['laptop', 'other'].includes(json.deviceClass) ||
    !['integrated', 'other'].includes(json.adapterClass) ||
    typeof json.hardwareAccelerationConfirmed !== 'boolean' ||
    (json.refreshHz !== null && (!Number.isFinite(json.refreshHz) || json.refreshHz <= 0))
  ) {
    throw new Error(
      'Invalid deviceClass, adapterClass, hardwareAccelerationConfirmed or refreshHz in the operator profile.',
    );
  }
  return {
    ...profile,
    deviceClass: json.deviceClass,
    adapterClass: json.adapterClass,
    hardwareAccelerationConfirmed: json.hardwareAccelerationConfirmed,
    refreshHz: json.refreshHz,
  };
}

async function inspectChromium() {
  const session = await browser.newBrowserCDPSession();
  try {
    const { gpu, commandLine } = await session.send('SystemInfo.getInfo');
    const disqualifyingFlags =
      commandLine.match(
        /(?:^|\s)--(?:headless|disable-frame-rate-limit|disable-gpu-vsync|disable-gpu(?:-compositing)?|run-all-compositor-stages-before-draw)(?==|\s|$)/g,
      ) ?? [];
    if (!commandLine || disqualifyingFlags.length > 0) {
      unverified.push(
        'Chromium must use a visible hardware window with standard display synchronization.',
      );
    }
    // Avoid persisting the full browser command line or paths from the operator's machine.
    return {
      devices: gpu.devices,
      glRenderer: gpu.auxAttributes?.glRenderer,
      webgl2: gpu.featureStatus?.webgl2,
      disqualifyingFlags: disqualifyingFlags.map((flag) => flag.trim()),
    };
  } finally {
    await session.detach();
  }
}

async function run() {
  operator = await readProfile(profilePath);
  const cdp = new URL(env.BENCHMARK_CDP);
  if (
    !['http:', 'ws:'].includes(cdp.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(cdp.hostname)
  ) {
    throw new Error('Supply the loopback CDP endpoint of a dedicated local Chromium.');
  }

  browser = await chromium.connectOverCDP(cdp.href, { noDefaults: true, timeout: 15_000 });
  operator.browserVersion = browser.version();
  chromiumGpu = await inspectChromium();
  context = await browser.newContext({ viewport: null, serviceWorkers: 'block' });
  await context.route('**/*', serveBuild);
  page = await context.newPage();
  page.on('pageerror', (error) => failures.add(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') {
      failures.add(message.text());
    }
  });
  page.on('requestfailed', (request) => failures.add(`Failed request: ${request.url()}`));
  await prepareWindow(page);
  await page.goto(`${workbenchOrigin}/?scene=prisms-100&drawer=controls`);
  await page.getByText('IDLE 0 FPS', { exact: true }).waitFor({ timeout: 30_000 });
  operator.os = await page.evaluate(async () => {
    const platform = await navigator.userAgentData?.getHighEntropyValues([
      'platform',
      'platformVersion',
    ]);
    return platform ? `${platform.platform} ${platform.platformVersion}` : navigator.platform;
  });
  if (interrupted) {
    throw new Error('Benchmark cancelled before the first measurement.');
  }

  await page.getByRole('button', { name: 'Run benchmark', exact: true }).click({ timeout: 30_000 });
  const download = page.getByRole('link', { name: 'Download report', exact: true });
  const cancelButton = page.getByRole('button', { name: 'Cancel benchmark', exact: true });
  await waitForReport(download, cancelButton, (message) => failures.add(message));
  report = await download.evaluate(async (link) => (await fetch(link.href)).json());
}

process.on('SIGINT', cancel);
process.on('SIGTERM', cancel);
try {
  await run();
} catch (error) {
  failures.add(error.message);
} finally {
  await context?.close().catch((error) => failures.add(error.message));
  await browser?.close().catch((error) => failures.add(error.message));
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
}

if (operator && servedFiles.size > 0) {
  operator.buildSha = buildDigest(servedFiles);
}
let verdict;
try {
  verdict = report
    ? evaluateHardware(report, operator)
    : { status: 'invalid', reasons: ['No browser report was received.'] };
} catch (error) {
  verdict = { status: 'invalid', reasons: [`Unreadable browser report: ${error.message}`] };
}
const status = failures.size
  ? 'invalid'
  : unverified.length && verdict.status !== 'invalid'
    ? 'unverified'
    : verdict.status;
const reasons = [...new Set([...verdict.reasons, ...failures, ...unverified])];
const source = { commit: env.BENCHMARK_SHA, dirty: env.BENCHMARK_DIRTY !== '0' };
const result = { startedAt, ...report, source, operator, chromiumGpu, ...verdict, status, reasons };

async function save() {
  const temp = outputPath + '.tmp';
  await writeFile(temp, JSON.stringify(result, null, 2) + '\n');
  await rename(temp, outputPath);
}

if (status === 'pass' || status === 'fail') {
  // A refresh-only change is invisible to Web APIs. Keep every measurement if
  // the terminal closes or the operator leaves before confirming the run.
  Object.assign(result, displayVerdict(status, reasons, 'unconfirmed'));
  await save();
  if (process.stdin.isTTY) {
    const confirmation = await confirmDisplay(
      process.stdin,
      process.stdout,
      operator.displayMode,
      operator.refreshHz,
    );
    Object.assign(result, displayVerdict(status, reasons, confirmation));
  }
}
await save();
console.log([result.status.toUpperCase(), ...result.reasons].join('\n'));
process.exitCode = result.status === 'pass' ? 0 : 1;
