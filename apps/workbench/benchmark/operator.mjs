import { readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { acceleration } from './m1.ts';

export async function readProfile(path) {
  const json = JSON.parse(await readFile(path, 'utf8'));
  const strings = ['machine', 'cpu', 'gpu', 'displayMode', 'expectedRenderer'];
  const profile = {};
  for (const key of strings) {
    if (typeof json[key] !== 'string') {
      throw new Error(`The operator profile needs the string field ${key}.`);
    }
    profile[key] = json[key].trim();
  }
  if (
    typeof json.hardwareAccelerationConfirmed !== 'boolean' ||
    (json.refreshHz !== null && (!Number.isFinite(json.refreshHz) || json.refreshHz <= 0))
  ) {
    throw new Error('Invalid hardwareAccelerationConfirmed or refreshHz in the operator profile.');
  }
  return {
    ...profile,
    hardwareAccelerationConfirmed: json.hardwareAccelerationConfirmed,
    refreshHz: json.refreshHz,
  };
}

export async function inspectChromium(browser, unverified) {
  const session = await browser.newBrowserCDPSession();
  try {
    const { gpu, commandLine } = await session.send('SystemInfo.getInfo');
    const disqualifyingFlags =
      commandLine.match(
        /(?:^|\s)--(?:headless|disable-frame-rate-limit|disable-gpu-vsync|disable-gpu(?:-compositing)?|run-all-compositor-stages-before-draw)(?==|\s|$)/g,
      ) ?? [];
    if (!commandLine) {
      disqualifyingFlags.push('unknown');
    }
    if (disqualifyingFlags.length > 0) {
      unverified.push(
        'Chromium must use a visible hardware window with standard display synchronization.',
      );
    }
    // Avoid persisting the full browser command line or paths from the operator's machine.
    return {
      devices: gpu.devices,
      glRenderer: gpu.auxAttributes?.glRenderer,
      ...acceleration(gpu.featureStatus),
      disqualifyingFlags: disqualifyingFlags.map((flag) => flag.trim()),
    };
  } finally {
    await session.detach();
  }
}

export async function connectChromium(endpoint) {
  const cdp = new URL(endpoint);
  if (
    !['http:', 'ws:'].includes(cdp.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(cdp.hostname)
  ) {
    throw new Error('Supply the loopback CDP endpoint of a dedicated local Chromium.');
  }

  return chromium.connectOverCDP(cdp.href, { noDefaults: true, timeout: 15_000 });
}
