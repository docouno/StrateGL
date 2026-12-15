import assert from 'node:assert/strict';
import type { JSONReport, JSONReportSuite } from '@playwright/test/reporter';

interface Entry {
  key: string;
  file: string;
  label: string;
}

export function reportTests(report: JSONReport, mode: 'list' | 'run'): Entry[] {
  assert.deepEqual(report.errors, [], 'Playwright reported errors');
  assert(Array.isArray(report.suites), 'Missing Playwright suites');
  const tests: Entry[] = [];
  const seen = new Set<string>();

  function visit(suite: JSONReportSuite, file: string) {
    for (const spec of suite.specs) {
      const label = `${file} › ${spec.title}`;
      assert(typeof spec.id === 'string' && spec.id && spec.tests.length, `Invalid spec: ${label}`);
      for (const test of spec.tests) {
        assert(typeof test.projectId === 'string', `Missing project ID: ${label}`);
        const key = JSON.stringify([spec.id, test.projectId]);
        assert(!seen.has(key), `Duplicate test: ${label}`);
        seen.add(key);
        if (mode === 'run') {
          const [result] = test.results;
          assert(
            spec.ok === true &&
              test.expectedStatus === 'passed' &&
              test.status === 'expected' &&
              test.results.length === 1 &&
              result?.status === 'passed' &&
              result.retry === 0 &&
              !result.error &&
              Array.isArray(result.errors) &&
              result.errors.length === 0,
            `Expected one pass without retries: ${label}`,
          );
        }
        tests.push({ key, file, label });
      }
    }
    for (const child of suite.suites ?? []) {
      visit(child, file);
    }
  }

  for (const suite of report.suites) {
    // The top-level file owns the test even when a helper declares it.
    assert(typeof suite.file === 'string' && suite.file, 'Missing test file');
    visit(suite, suite.file);
  }
  assert(tests.length, 'Empty WebGL suite');
  return tests;
}

export function checkCoverage(expected: Entry[], actual: Entry[]) {
  const remaining = new Map(expected.map(({ key, label }) => [key, label]));
  for (const { key, label } of actual) {
    assert(remaining.delete(key), `Unexpected or repeated test: ${label}`);
  }
  if (remaining.size) {
    throw new Error(`Missing tests:\n${[...remaining.values()].join('\n')}`);
  }
}
