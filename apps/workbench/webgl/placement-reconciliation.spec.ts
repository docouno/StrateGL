import { expect, test } from '@playwright/test';
import { checkErrors, placementPage, slot } from './placement-fixture.js';

test.afterEach(checkErrors);

const stale = { ok: false, reason: 'stale' };
const denied = { ok: false, reason: 'denied' };

for (const { swap, mode } of [
  { swap: false, mode: 'plan' as const },
  { swap: true, mode: 'plan' as const },
  { swap: true, mode: 'isometric' as const },
]) {
  test(`undoes a reconciled ${swap ? 'swap' : 'move'} across chunks on the updated graph in ${mode}`, async ({
    page,
  }) => {
    await placementPage(page, { swap, adaptive: swap, mode });
    const result = await page.evaluate(
      ({ swap, mode, far }) => {
        const { engine, layout, api, step, pixel } = window.runtimeLab;
        const { graph, options, changes } = window.placementLab;
        const old = engine.placement!;
        const other = old.move('n3', { ...far, localU: 3 });
        if (!other.ok) {
          throw new Error(other.reason);
        }
        step();
        if (swap) {
          const seed = old.move('n1', far);
          if (!seed.ok) {
            throw new Error(seed.reason);
          }
          step();
        }
        const edit = swap ? old.swap('n0', 'n1', old.revision) : old.move('n0', far);
        if (!edit.ok) {
          throw new Error(edit.reason);
        }
        step();
        changes.length = 0;
        const state = old.save();
        const updated = layout.layoutGraph({
          containers: graph.scene.containers,
          nodes: graph.scene.nodes.map((node) =>
            node.id === 'n0'
              ? {
                  ...node,
                  ports: [{ id: 'new', side: 'vMin' as const, u: 0.75, v: 0, z: 0 }],
                  attributes: { metric: 0.25, message: 'updated' },
                }
              : node.id === 'n2'
                ? { ...node, id: 'added' }
                : node,
          ),
          landmarks: [],
          edges: [
            {
              id: 'arrival',
              source: { entityId: 'n0', portId: 'new' },
              target: { entityId: 'added' },
              directed: true,
              weight: 0,
            },
          ],
        });
        const scene = layout.packScene(updated, { geometryRevision: 18 });
        const baseKey = 'updated';
        let rejected = false;
        try {
          engine.setScene(scene, { placement: { ...options, baseKey, initial: state } });
        } catch (error) {
          rejected =
            error instanceof api.PlacementError &&
            error.code === 'invalid-initial' &&
            engine.placement === old;
        }
        const proposal = layout.reconcilePlacement(scene, {
          baseKey,
          state,
          transaction: edit.transaction,
        });
        const { state: initial, transaction } = JSON.parse(
          JSON.stringify(proposal),
        ) as typeof proposal;
        if (!transaction) {
          throw new Error(proposal.undoFailure?.reason);
        }
        const calls: string[] = [];
        let veto = swap ? 'n1' : 'n0';
        engine.setScene(scene, {
          routing: true,
          ...(swap && { lod: { maxInstances: 48_000 } }),
          placement: {
            ...options,
            baseKey,
            initial,
            canMove(id) {
              calls.push(id);
              return id !== veto;
            },
            canSwap(steps, action) {
              calls.push(action);
              return (
                action !== veto && JSON.stringify(steps) === JSON.stringify(transaction.inverse)
              );
            },
          },
        });
        step();
        const editor = engine.placement!;
        const patch = engine.patchAttribute('n0', 'metric', 0.75);
        engine.setEdgeHighlight('arrival');
        const read = () => ({
          state: editor.save(),
          places: scene.nodes.map(({ id }) => editor.get(id)),
          frame: step().frameId,
          changes: changes.length,
        });
        const before = read();
        const data = JSON.stringify(scene);
        const previous = [old.undo(edit.transaction), editor.undo(edit.transaction)];
        const refused = [editor.undo(transaction)];
        if (swap) {
          veto = 'undo';
          refused.push(editor.undo(transaction));
        }
        const unchanged = JSON.stringify(read()) === JSON.stringify(before);
        veto = '';
        const undo = editor.undo(transaction);
        const after = read();
        const hits = [1.5, 19.5].map((v) => {
          const p = engine.project(1.5, v, mode === 'isometric' ? 0.5 : 0, { x: 0, y: 0 });
          const hit = engine.pickPresented(after.frame, p.x, p.y);
          return hit?.kind === 'node' ? hit.id : null;
        });
        // Compare both leads on the first frame after undo with the same view unhighlighted.
        const leads = () =>
          [1.75, 5.5].map((u) => {
            const p = engine.project(u, 0.8, 0, { x: 0, y: 0 });
            return pixel(p.x, p.y);
          });
        const highlighted = engine.getStats().edgeHighlight;
        const on = leads();
        engine.setEdgeHighlight(null);
        step();
        const off = leads();
        let removed = false;
        try {
          engine.setEdgeHighlight('out');
        } catch (error) {
          removed = error instanceof RangeError;
        }
        return {
          rejected,
          previous,
          refused,
          unchanged,
          calls,
          undo,
          changes,
          patch,
          hits,
          highlighted,
          leads: on.map((sample, i) => sample.some((c, j) => c !== off[i]![j])),
          removed,
          missing: engine.interaction.getTarget('n2'),
          added: editor.get('added'),
          attributes: scene.nodes[0]!.attributes,
          dataKept: JSON.stringify(scene) === data,
          earlier: editor.get('n3'),
          before,
          after,
          inverse: transaction.inverse,
          retry: editor.undo(transaction),
        };
      },
      { swap, mode, far: slot(1, 19) },
    );
    expect(result).toMatchObject({
      rejected: true,
      previous: [stale, stale],
      refused: swap ? [denied, denied] : [denied],
      unchanged: true,
      calls: swap ? ['n0', 'n1', 'n0', 'n1', 'undo', 'n0', 'n1', 'undo'] : ['n0', 'n0'],
      patch: { geometryRevision: 18, attributeRevision: 1 },
      undo: { ok: true, kind: 'undo', transaction: { forward: result.inverse } },
      changes: [{ kind: 'undo', transaction: { forward: result.inverse } }],
      hits: ['n0', swap ? 'n1' : null],
      highlighted: { edgeId: 'arrival', status: 'shown' },
      leads: [true, true],
      removed: true,
      missing: null,
      added: { slot: slot(5, 1) },
      attributes: { metric: 0.75, message: 'updated' },
      dataKept: true,
      earlier: { slot: slot(3, 19), pinned: true },
      retry: stale,
    });
    const { before, after, inverse } = result;
    expect(before.changes).toBe(0);
    expect(after.frame).toBe(before.frame + 1);
    expect(after.state.revision).toBe(before.state.revision + 1);
    expect(after.state.undoOf).toBeNull();
    expect(after.places).toEqual([
      ...inverse.map((s) => s.to),
      ...before.places.slice(inverse.length),
    ]);
  });
}

test('rejects undo without displacing a new occupant or publishing a change', async ({ page }) => {
  await placementPage(page);
  const proof = await page.evaluate(
    (far) => {
      const { engine, layout, step, trace, resetTrace } = window.runtimeLab;
      const { graph, options, changes } = window.placementLab;
      const old = engine.placement!;
      const move = old.move('n0', far);
      if (!move.ok) {
        throw new Error(move.reason);
      }
      step();
      changes.length = 0;
      const scene = layout.packScene(
        layout.layoutGraph({
          containers: graph.scene.containers,
          nodes: [{ id: 'added', containerId: 'root' }, ...graph.scene.nodes.slice(0, -1)],
          landmarks: [],
          edges: [],
        }),
        { geometryRevision: 18 },
      );
      const baseKey = 'occupied';
      const proposal = layout.reconcilePlacement(scene, {
        baseKey,
        state: old.save(),
        transaction: move.transaction,
      });
      engine.setScene(scene, { placement: { ...options, baseKey, initial: proposal.state } });
      const editor = engine.placement!;
      const read = () => ({
        frame: step().frameId,
        state: editor.save(),
        places: scene.nodes.map(({ id }) => editor.get(id)),
      });
      const before = read();
      resetTrace();
      const attempts = [
        editor.undo(move.transaction),
        editor.undo({ ...move.transaction, baseKey }),
      ];
      const after = read();
      return { proposal, attempts, before, after, changes, writes: trace.writes.length };
    },
    slot(1, 19),
  );
  expect(proof).toMatchObject({
    proposal: {
      transaction: null,
      state: { revision: 1, undoOf: null },
      undoFailure: { reason: 'occupied', nodeId: 'n0', slot: slot(1, 1), occupantId: 'added' },
    },
    attempts: [stale, stale],
    changes: [],
    writes: 0,
  });
  expect(proof.before.places.slice(0, 2)).toEqual([
    { slot: slot(1, 1), pinned: false },
    { slot: slot(1, 19), pinned: true },
  ]);
  expect(proof.after).toEqual(proof.before);
});
