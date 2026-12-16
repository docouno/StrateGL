import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { argv, env, execPath, version } from 'node:process';
import { chromium } from '@playwright/test';
import { intervalMs, trial } from './edge-browser.mjs';
import { startProvider } from './pyramid-provider.mjs';

const output = argv[2];
const report = {
  source: {
    commit: env.BENCHMARK_SHA,
    tree: env.BENCHMARK_TREE,
    dirty: env.BENCHMARK_DIRTY !== '0',
  },
  node: version,
  startedAt: new Date().toISOString(),
  status: 'incomplete',
  cases: {},
  profile: {
    viewport: '1280x720 CSS at DPR 1, Prisms, reduced motion, SwiftShader',
    transfer:
      'Loopback HTTP without content coding. Client and provider verify UTF-8 body sizes independently. No header bytes.',
    runs: 'Fresh browser context and provider per trial. Plan includes pagination. Memory replays plan.',
    memory:
      'Separate replay in bytes. Provider process.memoryUsage and peak RSS. Linux renderer VmRSS and VmHWM, CDP heap and backing storage. Logical WebGL allocations. Categories overlap and are not VRAM.',
    intervalMs,
  },
};
const save = () => writeFile(output + '/report.json', JSON.stringify(report, null, 2) + '\n');
async function measure(shape) {
  const directory = output + '/' + shape;
  execFileSync(
    execPath,
    ['--max-old-space-size=5632', 'benchmark/edge-build.mjs', directory, shape],
    { stdio: 'inherit' },
  );
  const host = JSON.parse(await readFile(directory + '/host.json', 'utf8'));
  const runs = {};
  report.cases[shape] = { host, runs };
  await save();
  const browser = await chromium.launch({
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-precise-memory-info'],
  });
  report.browser = browser.version();
  try {
    for (const name of ['plan', 'isometric', 'memory']) {
      const service = await startProvider(new URL('edge-provider.mjs', import.meta.url), [
        directory,
      ]);
      try {
        report.source.buildSha ??= service.provider.buildSha;
        assert.equal(report.source.buildSha, service.provider.buildSha);
        const run = await trial(
          browser,
          service,
          host,
          name === 'isometric' ? name : 'plan',
          name === 'memory',
        );
        runs[name] = run;
        console.log(shape, name, run.elapsedMs, run.detail);
        await save();
      } finally {
        await service.provider.close();
      }
    }
  } finally {
    await browser.close();
  }
}

try {
  for (const shape of ['balanced', 'star']) {
    await measure(shape);
  }
  report.status = 'passed';
} catch (error) {
  report.status = 'failed';
  report.reason = String(error);
  throw error;
} finally {
  await save();
}
