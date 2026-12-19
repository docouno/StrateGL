import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { checkCoverage, reportTests } from './coverage.ts';
import { groups, inGroup } from './groups.ts';

const group = process.env.WEBGL_GROUP;
const all = process.argv[2] === '--all';
assert(all ? group === '' : groups.includes(group), 'Unexpected WebGL group');

function playwright(selection, mode) {
  const list = mode === 'list';
  const output = list
    ? all
      ? '/test-results/discovery.json'
      : `/tmp/discovery-${selection}.json`
    : '/test-results/report.json';
  const args = [
    'node_modules/@playwright/test/cli.js',
    'test',
    '--config=webgl/playwright.config.ts',
    '--output=/test-results/output',
    '--forbid-only',
    '--repeat-each=1',
    '--retries=0',
    ...(list ? ['--list', '--reporter=json'] : ['--reporter=list,json']),
  ];
  execFileSync(process.execPath, args, {
    env: { ...process.env, WEBGL_GROUP: selection, PLAYWRIGHT_JSON_OUTPUT_FILE: output },
    stdio: ['ignore', list ? 'ignore' : 'inherit', 'inherit'],
  });
  return reportTests(JSON.parse(readFileSync(output, 'utf8')), mode);
}

const full = playwright('', 'list');
if (group === 'workbench') {
  const combined = groups.flatMap((name) => {
    const listed = playwright(name, 'list');
    for (const { file, label } of listed) {
      assert(inGroup(file, name), `Wrong group ${name}: ${label}`);
    }
    console.log(`Discovered ${listed.length} ${name} tests`);
    return listed;
  });
  checkCoverage(full, combined);
}

const expected = all ? full : full.filter(({ file }) => inGroup(file, group));
assert(expected.length, `Empty WebGL group: ${group}`);
checkCoverage(expected, playwright(group, 'run'));
console.log(
  `Verified ${expected.length} of ${full.length} WebGL tests in ${group || 'all groups'}`,
);
