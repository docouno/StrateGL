import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { execPath } from 'node:process';

export const matrix = [
  'balanced:36',
  'balanced:1000000',
  'wide:10000',
  'wide:100000',
  'wide:1000000',
  'flat:100000',
  'star:100000',
  'wide-star:1000000',
];

// Finish all CPU- and disk-intensive work before connecting to the display.
// Limit peak memory to one publication even on a many-core host.
export async function preparePyramids(output, names, prepared) {
  assert.ok(
    names.every((name) => matrix.includes(name)),
    'Choose pyramid_cases from ' + matrix,
  );
  assert.equal(new Set(names).size, names.length);
  for (const name of names) {
    const [shape, n] = name.split(':');
    const key = shape + '-' + n;
    const dir = output + '/' + key;
    if (prepared) {
      await mkdir(dir);
      for (const file of ['host.json', 'initial.bin', 'replacement.bin']) {
        await copyFile(prepared + '/' + key + '/' + file, dir + '/' + file);
      }
    } else {
      console.log('Preparing', name);
      execFileSync(
        execPath,
        ['--max-old-space-size=5632', '--expose-gc', 'benchmark/pyramid-host.mjs', dir, shape, n],
        { stdio: 'inherit' },
      );
    }
    const host = JSON.parse(await readFile(dir + '/host.json', 'utf8'));
    assert.equal(host.shape, shape);
    assert.equal(host.size, Number(n));
    assert.equal(host.seed, 9);
  }
}
