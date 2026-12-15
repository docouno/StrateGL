// @vitest-environment node
import type { JSONReport } from '@playwright/test/reporter';
import { expect, it } from 'vitest';
import { checkCoverage, reportTests } from '../webgl/coverage.js';
import { groups, ignoredFiles, inGroup } from '../webgl/groups.js';

it.each([
  ['workbench-old/new.test.mts', 'engine'],
  ['nested/webgl/workbench-new.spec.ts', 'workbench'],
  ['workbench-benchmark-extra.spec.ts', 'workbench'],
  ['nested/workbench-benchmark.spec.ts', 'benchmark'],
])('selects %s once by its basename', (file, group) => {
  const absolute = '/workspace/webgl/' + file;
  expect(groups.filter((name) => inGroup(file, name))).toEqual([group]);
  expect(groups.filter((name) => !ignoredFiles(name).some((re) => re.test(absolute)))).toEqual([
    group,
  ]);
});

it('leaves discovery intact by default and rejects unknown groups', () => {
  expect(ignoredFiles('')).toEqual([]);
  expect(() => ignoredFiles('typo')).toThrow('Unknown WebGL group');
});

const passed = { status: 'passed', retry: 0, errors: [] };
function report(results: object[] = [passed]) {
  const specs = ['item 1', 'item 11'].map((title) => ({
    title,
    id: 'id-' + title,
    file: 'helper.ts',
    line: 42,
    ok: true,
    tests: [{ projectId: '', status: 'expected', expectedStatus: 'passed', results }],
  }));
  return {
    errors: [],
    suites: [{ file: 'nested/workbench-new.spec.ts', specs: [], suites: [{ specs }] }],
  } as unknown as JSONReport;
}

it('checks nested test IDs including the project, independently of order and source line', () => {
  const listed = reportTests(report([]), 'list');
  const actual = reportTests(report(), 'run').reverse();
  expect(actual.map((test) => test.file)).toEqual(Array(2).fill('nested/workbench-new.spec.ts'));
  checkCoverage(listed, actual);
  const first = actual[0]!;
  expect(() => checkCoverage(listed, [first])).toThrow('Missing tests');
  expect(() => checkCoverage(listed, [first, first])).toThrow('repeated test');
  const other = report();
  other.suites[0]!.suites![0]!.specs[0]!.tests[0]!.projectId = 'other';
  expect(() => checkCoverage(listed, reportTests(other, 'run'))).toThrow('Unexpected');
});

it('rejects invalid discovery, empty selections and duplicate identities', () => {
  const invalid = report([]);
  invalid.errors.push({ message: 'discovery failed' });
  expect(() => reportTests(invalid, 'list')).toThrow('Playwright reported errors');
  const empty = report([]);
  empty.suites = [];
  expect(() => reportTests(empty, 'list')).toThrow('Empty');
  const duplicate = report([]);
  duplicate.suites.push(...duplicate.suites);
  expect(() => reportTests(duplicate, 'list')).toThrow('Duplicate');
});

it.each([
  { results: [] },
  { results: [passed, passed] },
  { results: [{ ...passed, retry: 1 }] },
  { results: [{ ...passed, status: 'skipped' }] },
  { results: [{ ...passed, status: 'interrupted' }] },
  { results: [{ ...passed, status: 'failed' }] },
])('requires one successful execution per test for $results', ({ results }) => {
  expect(() => reportTests(report(results), 'run')).toThrow('workbench-new.spec.ts › item 1');
});
