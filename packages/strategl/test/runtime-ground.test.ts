import { describe, expect, it } from 'vitest';
import { buildSpatialIndex, getTransferList, packScene, type PlacedScene } from '../src/layout.js';
import { sectionColumns } from '../src/layout/columns.js';
import { drain } from '../src/layout/steps.js';
import { createDecorationBuilder, createGroundBuilder } from '../src/runtime/ground.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { sampleScene } from './scene-fixture.js';

const world = compileWorldPack(Prisms);
const prepareGround = createGroundBuilder(world);
const origin = { u: 1_000_000.125, v: -1_000_000.25 };

function fieldScene(): PlacedScene {
  return {
    origin,
    containers: [{ id: 'root', parentId: null }],
    fragments: [
      {
        fragmentId: 'field',
        logicalContainerId: 'root',
        spatialHostId: 'root',
        role: 'primary',
        u: origin.u + 1.25,
        v: origin.v + 2.5,
        spanU: 49,
        spanV: 33,
      },
    ],
    nodes: [],
    landmarks: [],
    placements: [],
    edges: [],
    corridors: [],
    routes: [],
  };
}

describe('runtime ground preparation', () => {
  it('rejects a transferred port detached from its owning face', () => {
    const packed = packScene(sampleScene());
    const received = structuredClone(packed, { transfer: getTransferList(packed) });
    Reflect.set(received.landmarks[0]!.ports[0]!, 'u', 9);
    expect(() => buildSpatialIndex(received)).toThrow('Invalid coordinates or side of port b/far');
  });

  it('clips the field and the authored perimeter separately', () => {
    const snapshot = packScene(fieldScene());
    const getGround = (u: number, v: number) =>
      prepareGround({
        snapshot,
        chunk: snapshot.chunks.find(({ cellU, cellV }) => cellU === u && cellV === v)!,
      });
    const corner = getGround(0, 0);
    const interior = getGround(1, 1);
    expect(interior.ground![0]!.rectangles).toEqual(new Float32Array([0, 0, 16, 16]));
    expect(interior.polylines!.map(({ color }) => color)).toEqual(['hairline']);
    const neighbor = getGround(2, 1);
    expect(neighbor.ground![0]).toBe(interior.ground![0]);
    expect(neighbor.polylines![0]).not.toBe(interior.polylines![0]);
    const bottom = (u: number) =>
      getGround(u, 0).polylines!.find(({ color }) => color === 'outline')!.segments;
    const first = bottom(0);
    const second = bottom(1);
    expect(corner.ground![0]!.rectangles).toEqual(new Float32Array([1.25, 2.5, 14.75, 13.5]));
    expect(first[0]).toBe(second[0]! + 16);
    expect(first[3]).toBe(second[3]! + 16);
    expect(first.subarray(6, 13)).toEqual(second.subarray(6, 13));
    expect(first[13]).toBe(0);
    expect(first[14]).toBe(14.75 / 49);
    expect(second[13]).toBe(first[14]);
    expect(first.subarray(6, 12)).toEqual(new Float64Array([0, -33, 0, 0, 33, 0]));
  });

  it('retains authored directions, lengths and shared cuts through a reversed closed path', () => {
    const points = [
      { u: origin.u + 41.25, v: origin.v + 7.125 },
      { u: origin.u + 2.25, v: origin.v + 7.125 },
      { u: origin.u + 2.25, v: origin.v + 19.125 },
      { u: origin.u + 41.25, v: origin.v + 19.125 },
      { u: origin.u + 41.25, v: origin.v + 7.125 },
    ];
    const snapshot = packScene({ ...fieldScene(), corridors: [{ id: 'loop', points }] });
    const sections = snapshot.chunks.flatMap((chunk) => {
      if (chunk.corridors.pathIndex.length === 0) {
        return [];
      }
      const { polylines } = prepareGround({ snapshot, chunk });
      const segments = polylines!.at(-1)!.segments;
      return Array.from({ length: segments.length / 15 }, (_, i) => {
        const row = Array.from(segments.subarray(i * 15, (i + 1) * 15));
        row[0] = row[0]! + chunk.origin[0]!;
        row[1] = row[1]! + chunk.origin[1]!;
        row[3] = row[3]! + chunk.origin[0]!;
        row[4] = row[4]! + chunk.origin[1]!;
        return row;
      });
    });
    const reversed = sections.filter((row) => row[12] === 0).sort((a, b) => a[13]! - b[13]!);
    expect(reversed).toHaveLength(3);
    for (const row of reversed) {
      expect(row.slice(0, 12)).toEqual([
        points[0]!.u,
        points[0]!.v,
        0,
        points[1]!.u,
        points[1]!.v,
        0,
        0,
        -12,
        0,
        0,
        12,
        0,
      ]);
    }
    expect(reversed.map((r) => r[13])).toEqual([0, reversed[0]![14], reversed[1]![14]]);
    expect(reversed[2]![14]).toBe(1);
    expect(new Set(sections.map((row) => row[12]))).toEqual(new Set([0, 39, 51, 90]));
  });

  it('uses the placement and physical ports for the shared Full overlay', () => {
    const snapshot = packScene(sampleScene());
    const noPorts = snapshot.chunks.find(({ nodes }) => nodes.entityIndex.length > 0)!;
    const raised = snapshot.chunks.find(({ landmarks }) => landmarks.entityIndex.length > 0)!;
    const portTops = new Float64Array(1);
    expect(
      createDecorationBuilder(world)(snapshot, noPorts, 0, 1, portTops).polylines.map(
        ({ color }) => color,
      ),
    ).toEqual(['outline']);
    const lines = createDecorationBuilder(world)(snapshot, raised, 0, 1, portTops).polylines;
    expect(lines.map(({ color }) => color)).toEqual(['outline', 'contact']);
    expect(lines[0]!.segments[2]).toBe(2);
    expect(lines[1]!.segments[2]).toBe(2 + 1 / 64);
    expect(portTops[0]).toBe(2 + 1 / 64);
    expect(lines[1]!.segments[0]).toBe(18 + Prisms.field.contact.radiusWorld);
    expect(lines[1]!.segments[1]).toBe(16);
  });

  it('retains only noncollapsed segments in a subpixel contact ring', () => {
    const snapshot = packScene(sampleScene());
    const chunk = snapshot.chunks.find(({ landmarks }) => landmarks.entityIndex.length > 0)!;
    const pack = compileWorldPack({
      ...Prisms,
      field: { ...Prisms.field, contact: { ...Prisms.field.contact, radiusWorld: 3e-15 } },
    });
    const ring = createDecorationBuilder(pack)(snapshot, chunk, 0, 1, new Float64Array(1))
      .polylines[1]!;
    expect(ring.segments.length).toBeGreaterThan(0);
    expect(ring.segments.length).toBeLessThan(16 * 15);
    for (let i = 0; i < ring.segments.length; i += 15) {
      expect(
        ring.segments[i] !== ring.segments[i + 3] || ring.segments[i + 1] !== ring.segments[i + 4],
      ).toBe(true);
    }
  });

  it('rejects gaps, overlaps, and missing owners in packed path sections', () => {
    const input = {
      ...fieldScene(),
      corridors: [
        {
          id: 'cut',
          points: [
            { u: origin.u + 2, v: origin.v + 2 },
            { u: origin.u + 30, v: origin.v + 2 },
          ],
        },
      ],
    };
    for (const cut of [0.25, 0.75]) {
      const snapshot = structuredClone(packScene(input));
      const first = snapshot.chunks.find(({ corridors }) => corridors.t0[0] === 0)!;
      first.corridors.t1[0] = cut;
      expect(() => buildSpatialIndex(snapshot)).toThrow('Invalid snapshot path section coverage');
    }
    const snapshot = packScene(input);
    expect(() =>
      buildSpatialIndex({
        ...snapshot,
        chunks: snapshot.chunks.map((chunk) =>
          chunk.corridors.t1[0] === 1 ? { ...chunk, corridors: drain(sectionColumns([])) } : chunk,
        ),
      }),
    ).toThrow('Missing snapshot path section');
  });

  it('rejects shifted or missing ground rectangles after transfer', () => {
    const snapshot = structuredClone(packScene(fieldScene()));
    const first = snapshot.chunks[0]!;
    first.ground.minU[0] = 4;
    expect(() => buildSpatialIndex(snapshot)).toThrow('Invalid snapshot ground rectangle coverage');
    const unmodified = packScene(fieldScene());
    expect(() =>
      buildSpatialIndex({
        ...unmodified,
        chunks: unmodified.chunks.slice(0, -1),
      }),
    ).toThrow('Missing snapshot ground rectangle');
  });
});
