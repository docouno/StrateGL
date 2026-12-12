import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { generate } from './fixture.mjs';
import { layout } from './layout.mjs';
import { serialize } from './pyramid.mjs';
import { verify } from './routes.mjs';

const round = value => Math.round(value * 10) / 10;
const digest = (...data) => {
  const hash = createHash('sha256');
  for (const piece of data) hash.update(piece);
  return hash.digest('hex');
};

function cell({ shape, n, method, seed, holdout, conductance }) {
  const g = generate(shape, n, seed, holdout);
  let heap = 0;
  function sample() {
    heap = Math.max(heap, process.memoryUsage().heapUsed);
  }
  sample();
  const t0 = performance.now();
  layout(g, method, conductance);
  const t1 = performance.now();
  sample();
  const t2 = performance.now();
  const s = serialize(g);
  const t3 = performance.now();
  sample();
  const rssKiB = process.resourceUsage().maxRSS;
  console.log('BUILD_END');
  const input = digest(JSON.stringify(g.tree.map(f => [f.parent?.id, f.count, f.block])),
    g.owner, g.target, g.width, g.height, g.z);
  const output = digest(new Uint8Array(s.buffer));
  const start = performance.now();
  const metrics = verify(g, s, conductance);
  const verifyMs = round(performance.now() - start);
  const warm = [];
  if (n === 10000) {
    for (let i = 0; i < 11; i++) {
      const t = performance.now();
      layout(g, method, conductance);
      const next = serialize(g);
      const ms = performance.now() - t;
      if (digest(new Uint8Array(next.buffer)) !== output) throw Error('unstable build');
      if (i >= 2) warm.push(round(ms));
    }
  }
  console.log(JSON.stringify({ input, output, fragments: g.tree.length,
    packMs: round(t1 - t0), pyramidMs: round(t3 - t2), warm, rssKiB, heap,
    bytes: s.bytes, verifyMs, ...metrics }));
}

const [mode = 'matrix', arg] = process.argv.slice(2);
if (mode === 'cell') cell(JSON.parse(arg));
else {
  if (!['matrix', 'quick', 'control', 'holdout'].includes(mode)) throw Error('matrix | quick | control | holdout');
  const source = digest(...['fixture', 'partition', 'layout', 'pyramid', 'routes', 'run']
    .map(name => readFileSync(new URL(name + '.mjs', import.meta.url))));
  const holdout = mode === 'holdout';
  const seed = holdout ? 73 : 9;
  console.log(JSON.stringify({ source, node: process.version, platform: process.platform, seed }));
  for (const shape of ['balanced', 'zipf', 'deep', 'flat']) {
    const sizes = shape === 'flat' ? [50000] : (mode === 'matrix' || holdout) ? [10000, 100000, 1000000] : [10000];
    for (const n of sizes) {
      let input;
      for (const method of mode === 'control' ? ['shelf'] : ['shelf', 'slice']) {
        const options = { shape, n, method, seed, holdout, conductance: mode !== 'control' };
        const child = spawnSync(process.execPath, ['--trace-gc-nvp', process.argv[1],
          'cell', JSON.stringify(options)], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
        if (child.status !== 0) throw child.error ?? Error(child.stderr);
        const lines = child.stdout.split(/\r?\n/);
        const end = lines.indexOf('BUILD_END');
        if (end < 0) throw Error('Missing build marker');
        const result = JSON.parse(lines.find(line => line.startsWith('{')));
        result.heapAtStages = result.heap;
        result.heapBeforeGC = 0;
        result.gcSamples = 0;
        for (const line of lines.slice(0, end)) {
          if (!line.trim()) continue;
          const before = line.match(/\b(?:start_object_size|total_size_before)=(\d+)\b/);
          if (!before) throw Error('Unrecognized GC trace: ' + line);
          result.gcSamples++;
          result.heapBeforeGC = Math.max(result.heapBeforeGC, Number(before[1]));
        }
        result.heap = Math.max(result.heapAtStages, result.heapBeforeGC);
        if (input && result.input !== input) throw Error('unpaired input');
        input = result.input;
        console.log(JSON.stringify({ ...options, ...result }));
      }
    }
  }
}
