import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generate, weights } from './fixture.mjs';

const seed = 9;

// Leaf blocks are physical. Direct nodes still belong to their logical parent.
function graph({ n, owner, tree, width, height, z, target }) {
  const containers = tree.filter(f => !f.block).map(f => ({
    id: 'c' + f.id,
    parentId: f.parent ? 'c' + f.parent.id : null,
  }));
  const nodes = Array.from({ length: n }, (_, i) => {
    const f = tree[owner[i]];
    return {
      id: 'n' + i,
      containerId: 'c' + (f.block ? f.parent : f).id,
      footprint: [width[i], height[i]],
      heightEnvelope: z[i],
    };
  });
  const edges = Array.from(target, (to, e) => ({
    id: 'e' + e,
    source: { entityId: nodes[Math.floor(e / 3)].id },
    target: { entityId: nodes[to].id },
    directed: true,
    weight: weights[e % 3],
  }));
  return { containers, nodes, landmarks: [], edges };
}

function sample(shape, n) {
  if (!Number.isSafeInteger(n) || n < 4 || (shape === 'deep' && n % 1000)) {
    throw Error('Expected a positive fixture size, in thousands for deep trees');
  }
  const start = performance.now();
  const fixture = generate(shape, n, seed);
  const input = graph(fixture);
  const generateMs = performance.now() - start;
  const json = JSON.stringify(input);
  const sha256 = createHash('sha256').update(json).digest('hex');
  const file = shape + '-' + n + '.json';
  const info = { shape, n, seed, edges: input.edges.length, file, sha256, generateMs };
  return { info, json, input, fixture };
}

const [mode, arg, size] = process.argv.slice(2);
if (mode === 'cell') {
  const { compare } = await import('./opening-routes.mjs');
  const { info, input, fixture } = sample(arg, Number(size));
  console.log(JSON.stringify({ ...info, ...compare(fixture, input) }));
} else {
  if (mode === 'inputs' && arg) mkdirSync(arg, { recursive: true });
  else if (mode !== 'routes') throw Error('inputs <directory> | routes');
  const manifest = [];
  for (const shape of ['flat', 'balanced', 'zipf', 'deep']) {
    const sizes = shape === 'deep' ? [100000] : [50000, 100000];
    if (mode === 'inputs' && shape === 'balanced') sizes.unshift(10000);
    for (const n of sizes) {
      if (mode === 'inputs') {
        const { info, json } = sample(shape, n);
        writeFileSync(join(arg, info.file), json);
        manifest.push(info);
      } else {
        const child = spawnSync(process.execPath, [process.argv[1], 'cell', shape, n],
          { stdio: 'inherit' });
        if (child.status !== 0) throw child.error ?? Error('Failed ' + shape + ' ' + n);
      }
    }
  }
  if (mode === 'inputs') writeFileSync(join(arg, 'manifest.json'), JSON.stringify(manifest, null, 2));
}
