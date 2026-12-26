// @vitest-environment node
import { createViewportCamera } from 'strategl';
import { buildLayoutPyramid, openPyramidPart } from 'strategl/layout';
import { expect, it } from 'vitest';
import {
  buildOverlayRegionsDataset,
  buildVariantSpec,
  OVERLAY_LIMITS,
  VARIANTS,
} from './dataset.js';
import {
  consistentHostData,
  type HostFixedIndex,
  type HostGroupData,
  type HostMeta,
} from './host.js';

const PRECOMPUTED_LABELS = new Set([
  'Haven',
  'South',
  'Jetty',
  'Dock',
  'Север',
  'Mast',
  'Spire',
  'Маяк',
  'باب A14',
]);

it('satisfies overview OPEN_PITCH < 6, leaf reveal isolation, and tightCache window across all 4 variants in plan and isometric', () => {
  const built = buildOverlayRegionsDataset({ buildLayoutPyramid, openPyramidPart });

  // Descriptor embedded in HTML must not leak region names or node IDs.
  const htmlJson = JSON.stringify(built.descriptor);
  for (const forbidden of ['Finance', 'Orders', 'Warehouse', 'returns', 'requests', 'campus']) {
    expect(htmlJson).not.toContain(forbidden);
  }

  for (const { key, edition, access } of VARIANTS) {
    const stat = built.stats[key];
    // 1. Tight cache inequalities on both bytes and records.
    expect(stat.tightCache.maxBytes, key).toBeGreaterThanOrEqual(stat.maxTwoBytes);
    expect(stat.tightCache.maxBytes, key).toBeLessThan(stat.minThreeBytes);
    expect(stat.tightCache.maxRecords, key).toBeGreaterThanOrEqual(stat.maxTwoRecords);
    expect(stat.tightCache.maxRecords, key).toBeLessThan(stat.minThreeRecords);

    // 2. Open root part via public layout codec and verify geometry with public ViewportCamera.
    const rootBytes = built.files.get('/' + key + '/' + stat.root.partId + '.bin') as Uint8Array;
    const rootPart = openPyramidPart(
      new Uint8Array(rootBytes).buffer,
      { kind: 'root', ref: stat.root },
      OVERLAY_LIMITS,
    );
    expect(rootPart.children.length).toBe(access === 'all' ? 4 : 3);
    const { bounds } = built.descriptor.variants[key];
    expect(bounds).toEqual({
      ...rootPart.summary.bounds,
      maxHeightZ: rootPart.summary.peak?.height ?? 0,
    });

    for (const mode of ['plan', 'isometric'] as const) {
      const camera = createViewportCamera({ mode, widthCss: 1280, heightCss: 720 });
      camera.fitBounds(bounds, { paddingCss: 8, durationMs: 0 });
      // Starting fitBounds overview opens campus root (extent >= 6) while keeping every leaf collapsed (SLOT_PITCH=2 < 6).
      expect(
        camera.cellPitchCss(rootPart.summary.extent),
        `${key} ${mode} root`,
      ).toBeGreaterThanOrEqual(6);
      expect(camera.cellPitchCss(2), `${key} ${mode} leaf`).toBeLessThan(6);

      // Pairwise leaf reveal isolation: fitting any single leaf keeps every other leaf outside the frustum.
      for (const child of rootPart.children) {
        const f = child.summary.fragment;
        const leafBounds = {
          minU: f.u,
          minV: f.v,
          minZ: 0,
          maxU: f.u + f.spanU,
          maxV: f.v + f.spanV,
          maxHeightZ: 0,
        };
        camera.fitBounds(leafBounds, { paddingCss: 0, durationMs: 0 });
        for (const other of rootPart.children) {
          if (other === child) {
            continue;
          }
          expect(
            camera.intersectsBounds(other.summary.bounds),
            `${key} ${mode} ${child.summary.id} isolates ${other.summary.id}`,
          ).toBe(false);
        }
      }
    }

    // 3. Verify edition & access membership, partial/complete counts, and label isolation.
    const spec = buildVariantSpec(edition, access);
    for (const label of Object.values(spec.containerLabels)) {
      expect(PRECOMPUTED_LABELS.has(label)).toBe(false);
    }
    const meta = JSON.parse(built.files.get('/' + key + '/host/meta.json') as string) as HostMeta;
    const urgent = JSON.parse(
      built.files.get('/' + key + '/host/groups/tag-urgent.json') as string,
    ) as HostGroupData;
    const review = JSON.parse(
      built.files.get('/' + key + '/host/groups/tag-review.json') as string,
    ) as HostGroupData;
    const orders = JSON.parse(
      built.files.get('/' + key + '/host/groups/container-orders.json') as string,
    ) as HostGroupData;

    const index = JSON.parse(
      built.files.get('/' + key + '/host/fixed-index.json') as string,
    ) as HostFixedIndex;
    for (const group of [orders, urgent, review]) {
      expect(consistentHostData(meta, group, index)).toBe(true);
    }
    const moved = { ...index.entries.requests!, containerId: 'archive' };
    expect(
      consistentHostData(meta, urgent, {
        ...index,
        entries: { ...index.entries, requests: moved },
      }),
    ).toBe(false);

    expect(orders.ids).toHaveLength(64);
    expect(orders.ids.includes('returns')).toBe(edition === 'v1');
    expect(orders.ids.includes('warranty')).toBe(edition === 'v2');
    expect(urgent.regionCounts.warehouse).toEqual({
      total: 31,
      capped: 20,
      completeness: 'partial',
    });
    expect(urgent.regionCounts.archive).toEqual({
      total: 0,
      capped: 0,
      completeness: 'complete',
    });

    if (access === 'all') {
      expect(spec.graph.nodes.length).toBe(edition === 'v1' ? 256 : 257);
      expect(urgent.ids.length).toBe(48);
      expect(review.ids.length).toBe(3);
      expect(urgent.regionCounts.orders?.total).toBe(edition === 'v1' ? 3 : 2);
      expect(urgent.regionCounts.finance?.total).toBe(edition === 'v1' ? 14 : 15);
      // Overlapping sets on 'returns' without duplication or container mismatch.
      expect(spec.membership.returns).toEqual(
        edition === 'v1'
          ? { containerId: 'orders', groups: ['container-orders', 'tag-urgent', 'tag-review'] }
          : { containerId: 'finance', groups: ['tag-urgent', 'tag-review'] },
      );
    } else {
      expect(spec.graph.nodes.length).toBe(192);
      expect(meta.containerLabels.finance).toBeUndefined();
      expect(urgent.regionCounts.finance).toBeUndefined();
      expect(built.files.has('/' + key + '/location/finance.json')).toBe(false);
      expect(built.files.has('/' + key + '/location/audit.json')).toBe(false);
      expect(built.files.has('/' + key + '/location/returns.json')).toBe(edition === 'v1');
      expect(urgent.ids.length).toBe(edition === 'v1' ? 34 : 33);
      expect(review.ids.length).toBe(edition === 'v1' ? 2 : 1);
    }
  }
});
