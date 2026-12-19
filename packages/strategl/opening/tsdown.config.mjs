import { defineConfig } from 'tsdown';

// Only the probe bundle suspends the producer. Keep the two continuations
// at their real delivery boundaries, after ownership has changed hands.
function inject(code, pattern, replacement) {
  const result = code.replace(pattern, replacement);
  if (result === code) {
    throw new Error('Opening probe cannot find ' + pattern);
  }
  return result;
}

export default defineConfig({
  entry: ['../src/index.ts', '../src/layout.ts', '../src/worker.ts', '../src/layout-worker.mts'],
  outDir: '/probe/bundle',
  platform: 'browser',
  target: 'es2023',
  outExtensions: () => ({ js: '.mjs' }),
  dts: false,
  clean: true,
  plugins: [
    {
      name: 'observe-opening',
      transform(code, id) {
        if (id.endsWith('/layout/overview-index.ts')) {
          return inject(
            code,
            /function\* fillOverviewIndexSteps\([^{]*\{/,
            '$& globalThis.opening?.countTree();',
          );
        }
        if (id.endsWith('/layout/spatial-index.ts')) {
          return inject(
            code,
            /function\* buildSpatialIndexFromStructure\([^{]*\{/,
            '$& globalThis.opening?.countTree();',
          );
        }
        if (id.endsWith('/render/webgl2.ts')) {
          code = inject(
            code,
            'pendingChunkUploads++;',
            '$& globalThis.opening?.chunkIds?.push(id);',
          );
          return inject(
            code,
            'function storeChunk(id: ResourceId, chunk: RegisteredChunk): void {',
            '$& if (!chunk.preview) globalThis.opening.register(id, chunk.source);',
          );
        }
        if (id.endsWith('/runtime/engine.ts')) {
          return inject(
            code,
            'previews!.commit();',
            'globalThis.opening.submit(submission.chunks); $&',
          );
        }
        if (id.endsWith('/layout/pack.ts')) {
          return inject(
            code,
            /export function\* packGraphColumns\([^{]*\{/,
            '$& globalThis.opening?.finish();',
          );
        }
        if (id.endsWith('/progressive/produce.ts')) {
          return inject(code, 'yield overview;', 'globalThis.opening.plan(plan); yield overview;');
        }
        if (id.endsWith('/worker/install.ts')) {
          code = inject(code, 'installed = true;', '$& globalThis.opening = createProbe(true);');
          code = inject(code, '(event: MessageEvent<Job>)', 'async $&');
          return (
            "import {createProbe} from '../../opening/probe.mjs';\n" +
            inject(
              code,
              /scope\.postMessage\(\{ \.\.\.context, delivery \},\s*wireTransfers\(delivery\)\);/,
              'globalThis.opening.send(scope, { ...context, delivery }, wireTransfers(delivery)); if (delivery.phase === "overview") await globalThis.opening.wait();',
            )
          );
        }
        if (id.endsWith('/src/transport.ts')) {
          code = inject(
            code,
            'worker.postMessage(job, transfers.slice());',
            'globalThis.opening.send(worker, job, transfers);',
          );
          code = inject(
            code,
            'function local(columns: GraphColumns): void {',
            '$& globalThis.opening.local(columns.edges);',
          );
          code = inject(
            code,
            'function publicOverview(delivery: VerifiedOverviewDelivery): OverviewDelivery {',
            '$& globalThis.opening.captureMembers(delivery.members);',
          );
          code = inject(
            code,
            'function accept(result: GraphDelivery): void {',
            '$& globalThis.opening.capture(result);',
          );
          // A slow software GPU can spend the entire reply timeout drawing
          // test gestures while the producer is forbidden to send that reply.
          // Arm the unchanged final deadline when the test lets it run again.
          code = inject(
            code,
            /else if \(phase === 'complete'\) \{\s*waitForResult\(\);/,
            "else if (phase === 'complete') { globalThis.opening.released.then(() => { if (!signal.aborted && phase === 'complete') waitForResult(); });",
          );
          return inject(
            code,
            /if \(result.phase === 'overview' && !signal\.aborted\) \{\s*runSteps\(next\(\), publish, fail, signal\);/,
            "if (result.phase === 'overview' && !signal.aborted) { globalThis.opening.wait().then(() => runSteps(next(), publish, fail, signal));",
          );
        }
      },
    },
  ],
});
