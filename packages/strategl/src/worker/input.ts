import { checkAttribute, checkScalar } from '../layout/attributes.js';
import { Ranks } from '../layout/edges.js';
import { checkGridFootprint } from '../layout/graph.js';
import type { Attributes, Edge, Landmark, LayoutGraph, Port } from '../layout/model.js';
import {
  checkId,
  indexPortSteps,
  portNameSteps,
  ReadBudget,
  readFootprint,
  readRow,
  uint32,
} from '../layout/validation.js';
import { MAX_VOLUME_EXTENT } from '../render/limits.js';
import {
  checkedEnvelope,
  landmarkRule,
  resolveRuleHeight,
  type HeightSpec,
  type VariantHeightRule,
} from '../world/heights.js';

const sides: readonly Port['side'][] = ['uMin', 'uMax', 'vMin', 'vMax'];
const EXTRACT_BATCH = 4096;
const MAX_BATCH_ATTR_KEYS = 2048;

type DeferredAttrs = readonly [record: Attributes, keys: readonly string[] | undefined];

export interface ContainerPortColumns {
  readonly ids: Uint32Array<ArrayBuffer>;
  readonly owners: Uint32Array<ArrayBuffer>;
  readonly sides: Uint8Array<ArrayBuffer>;
  readonly coordinates: Float64Array<ArrayBuffer>;
}

export interface RaisedPortColumns {
  readonly ranks: Uint32Array<ArrayBuffer>;
  readonly maxZ: Float64Array<ArrayBuffer>;
}

/**
 * Self-contained numeric graph columns transferred zero-copy to the layout worker.
 * Object IDs travel as UTF-16 code units + offsets for exact '<' peak tie-breaking
 * without structured-cloning string[N], and heights are precomputed on the main thread
 * so the worker never needs WorldPack compilation.
 */
export interface GraphColumns {
  readonly nodeCount: number;
  readonly landmarkCount: number;
  readonly containers: string[];
  readonly parents: Uint32Array<ArrayBuffer>;
  readonly owners: Uint32Array<ArrayBuffer>;
  readonly spanU: Uint32Array<ArrayBuffer>;
  readonly spanV: Uint32Array<ArrayBuffer>;
  readonly envelopes: Float64Array<ArrayBuffer>;
  readonly heights: Float64Array<ArrayBuffer>;
  readonly peakRank: number;
  readonly maximum: number;
  readonly idUnits: Uint16Array<ArrayBuffer>;
  readonly idOffsets: Uint32Array<ArrayBuffer>;
  readonly edges: {
    readonly from: Uint32Array<ArrayBuffer>;
    readonly to: Uint32Array<ArrayBuffer>;
    readonly weights: Float64Array<ArrayBuffer>;
  };
  readonly portNames: string[];
  readonly containerPorts?: ContainerPortColumns;
  readonly raisedPorts?: RaisedPortColumns;
}

export interface ExtractedGraph {
  readonly columns: GraphColumns;
  readonly peakHeight: number;
}

/** Lexicographic UTF-16 comparison matching JS `idA < idB` without allocating strings. */
export function compareEncodedId(
  units: Uint16Array,
  offsets: Uint32Array,
  a: number,
  b: number,
): number {
  const startA = offsets[a]!;
  const endA = offsets[a + 1]!;
  const startB = offsets[b]!;
  const endB = offsets[b + 1]!;
  const lenA = endA - startA;
  const lenB = endB - startB;
  const minLen = lenA < lenB ? lenA : lenB;
  for (let i = 0; i < minLen; i++) {
    const diff = units[startA + i]! - units[startB + i]!;
    if (diff !== 0) {
      return diff;
    }
  }
  return lenA - lenB;
}

/** Decode container ports from GraphColumns into a container-indexed array. */
export function decodeContainerPorts(columns: GraphColumns): (Port[] | undefined)[] | undefined {
  const ports = columns.containerPorts;
  if (!ports) {
    return undefined;
  }
  const result = new Array<Port[] | undefined>(columns.containers.length);
  const { ids, owners, sides: sideCols, coordinates } = ports;
  const { portNames } = columns;
  for (let i = 0; i < ids.length; i++) {
    const owner = owners[i]!;
    let list = result[owner];
    if (!list) {
      list = [];
      result[owner] = list;
    }
    list.push({
      id: portNames[ids[i]!]!,
      side: sides[sideCols[i]!]!,
      u: coordinates[3 * i]!,
      v: coordinates[3 * i + 1]!,
      z: coordinates[3 * i + 2]!,
    });
  }
  return result;
}

interface NodeExtractState {
  idUnits: Uint16Array<ArrayBuffer>;
  unitOffset: number;
  maximum: number;
  peakRank: number;
  tallest: number;
  winner: string;
}

/** Non-generator hot loop for V8 TurboFan optimization of node/landmark column extraction. */
function extractObjectBatch(
  rows: LayoutGraph['nodes'] | LayoutGraph['landmarks'],
  isNode: boolean,
  start: number,
  end: number,
  rankOffset: number,
  checkOwn: boolean,
  singleContainerId: string | undefined,
  containerRanks: Map<string, number>,
  entityRanks: Ranks,
  heightSpec: HeightSpec,
  owners: Uint32Array,
  spanU: Uint32Array,
  spanV: Uint32Array,
  envelopes: Float64Array,
  heights: Float64Array,
  idOffsets: Uint32Array,
  state: NodeExtractState,
  rowsWithPorts: number[],
  deferredAttributes: DeferredAttrs[],
): void {
  const tableName = isNode ? 'nodes' : 'landmarks';
  const nodeRule: VariantHeightRule = heightSpec.node;
  const defaultStageMaxZ = nodeRule.stages[0]!.maxZ;
  const size = { spanU: 1, spanV: 1 };
  let idUnits = state.idUnits;
  let unitOffset = state.unitOffset;
  let maximum = state.maximum;
  let peakRank = state.peakRank;
  let tallest = state.tallest;
  let winner = state.winner;
  let checkedKeys = 0;

  for (let i = start; i < end; i++) {
    const row = rows[i];
    if (
      row === undefined ||
      row === null ||
      typeof row !== 'object' ||
      (checkOwn && !Object.hasOwn(rows, i))
    ) {
      throw new Error(`Invalid row ${i} in ${tableName}`);
    }
    const rank = rankOffset + i;
    const id = row.id;
    entityRanks.add(id, rank, 'entity ID');

    const idLen = id.length;
    if (unitOffset + idLen > idUnits.length) {
      let nextLen = idUnits.length * 2;
      while (nextLen < unitOffset + idLen) {
        nextLen *= 2;
      }
      const grown = new Uint16Array(nextLen);
      grown.set(idUnits.subarray(0, unitOffset));
      idUnits = grown;
    }
    for (let k = 0; k < idLen; k++) {
      idUnits[unitOffset++] = id.charCodeAt(k);
    }
    idOffsets[rank + 1] = unitOffset;

    const cid = row.containerId;
    let owner: number | undefined;
    if (singleContainerId !== undefined && cid === singleContainerId) {
      owner = 0;
    } else {
      owner = containerRanks.get(cid);
      if (owner === undefined) {
        throw new Error(`Unknown container for ${id}`);
      }
    }
    owners[rank] = owner;

    let su = 1;
    let sv = 1;
    const fp = row.footprint;
    if (fp !== undefined) {
      if (Array.isArray(fp) && fp.length === 2 && fp[0] === 1 && fp[1] === 1) {
        // Common 1x1 unit footprint fast path.
      } else {
        readFootprint(fp, id, size);
        checkGridFootprint(id, size.spanU, size.spanV);
        su = size.spanU;
        sv = size.spanV;
      }
    }
    spanU[rank] = su;
    spanV[rank] = sv;

    const rawEnv = row.heightEnvelope;
    const env = rawEnv === undefined ? 1 : rawEnv;
    let envF32: number;
    if (typeof env === 'number' && env > 0 && env <= MAX_VOLUME_EXTENT) {
      envF32 = Math.fround(env);
      if (!(envF32 > 0 && envF32 <= MAX_VOLUME_EXTENT)) {
        envF32 = checkedEnvelope(env, 'graph envelope', true);
      }
    } else {
      envF32 = checkedEnvelope(env, 'graph envelope', true);
    }
    envelopes[rank] = env;
    if (env > maximum) {
      maximum = env;
    }
    if (envF32 > maximum) {
      maximum = envF32;
    }

    const attributes = row.attributes;
    let h: number;
    if (isNode && attributes === undefined) {
      h = defaultStageMaxZ * envF32;
    } else {
      let rule = nodeRule;
      if (!isNode) {
        const kind = (row as Landmark).kind;
        checkId(kind, 'landmark.kind');
        rule = landmarkRule(heightSpec, kind);
      }
      if (attributes !== undefined) {
        if (Object.prototype.toString.call(attributes) !== '[object Object]') {
          throw new Error('Invalid attributes record');
        }
        if (checkedKeys >= MAX_BATCH_ATTR_KEYS) {
          deferredAttributes.push([attributes, undefined]);
        } else {
          const keys = Object.keys(attributes);
          if (checkedKeys + keys.length > MAX_BATCH_ATTR_KEYS) {
            checkedKeys = MAX_BATCH_ATTR_KEYS;
            deferredAttributes.push([attributes, keys]);
          } else {
            checkedKeys += keys.length;
            for (let k = 0; k < keys.length; k++) {
              const key = keys[k]!;
              checkAttribute(key, attributes[key]!);
            }
          }
        }
      }
      h = resolveRuleHeight(rule, envF32, attributes);
    }
    heights[rank] = h;
    if (h > tallest || (h === tallest && id < winner)) {
      peakRank = rank;
      tallest = h;
      winner = id;
    }

    const ports = row.ports;
    if (ports !== undefined && !(Array.isArray(ports) && ports.length === 0)) {
      rowsWithPorts.push(rank);
    }
  }

  state.idUnits = idUnits;
  state.unitOffset = unitOffset;
  state.maximum = maximum;
  state.peakRank = peakRank;
  state.tallest = tallest;
  state.winner = winner;
}

/** Non-generator hot loop for V8 TurboFan optimization of 300k edge extraction & validation. */
function extractEdgeBatch(
  rawEdges: readonly Edge[],
  start: number,
  end: number,
  checkOwn: boolean,
  entityRanks: Ranks,
  entityPorts: Map<number, Map<string, Port>> | undefined,
  seenEdges: Ranks,
  edgeFrom: Uint32Array,
  edgeTo: Uint32Array,
  edgeWeights: Float64Array,
  deferredMetadata: DeferredAttrs[],
): void {
  const hasAnyPorts = entityPorts !== undefined && entityPorts.size > 0;
  let lastSrcId: string | undefined;
  let lastSrcRank = 0;
  let checkedKeys = 0;
  for (let i = start; i < end; i++) {
    const edge = rawEdges[i];
    if (
      edge === undefined ||
      edge === null ||
      typeof edge !== 'object' ||
      (checkOwn && !Object.hasOwn(rawEdges, i))
    ) {
      throw new Error(`Invalid row ${i} in edges`);
    }
    const id = edge.id;
    seenEdges.add(id, i, 'edge.id');
    if (typeof edge.directed !== 'boolean') {
      throw new Error('Invalid directed flag: ' + id);
    }
    const weight = edge.weight;
    if (weight !== undefined && (!Number.isFinite(weight) || weight < 0)) {
      throw new Error('Invalid edge weight: ' + id);
    }

    const source = edge.source;
    if (!source || typeof source !== 'object') {
      throw new Error(`Invalid edge endpoint source of ${id}`);
    }
    const srcId = source.entityId;
    let srcRank: number | undefined;
    if (srcId !== undefined && srcId === lastSrcId) {
      srcRank = lastSrcRank;
    } else {
      srcRank = entityRanks.get(srcId);
      if (srcRank !== undefined) {
        lastSrcId = srcId;
        lastSrcRank = srcRank;
      }
    }
    const srcPort = source.portId;
    if (
      srcRank === undefined ||
      (srcPort !== undefined && (!hasAnyPorts || !entityPorts.get(srcRank)?.has(srcPort)))
    ) {
      throw new Error(`Unknown edge endpoint source of ${id}`);
    }
    edgeFrom[i] = srcRank;

    const target = edge.target;
    if (!target || typeof target !== 'object') {
      throw new Error(`Invalid edge endpoint target of ${id}`);
    }
    const tgtRank = entityRanks.get(target.entityId);
    const tgtPort = target.portId;
    if (
      tgtRank === undefined ||
      (tgtPort !== undefined && (!hasAnyPorts || !entityPorts.get(tgtRank)?.has(tgtPort)))
    ) {
      throw new Error(`Unknown edge endpoint target of ${id}`);
    }
    edgeTo[i] = tgtRank;
    edgeWeights[i] = weight === undefined ? 1 : weight;

    const metadata = edge.metadata;
    if (metadata !== undefined) {
      if (Object.prototype.toString.call(metadata) !== '[object Object]') {
        throw new Error('Invalid metadata record');
      }
      if (checkedKeys >= MAX_BATCH_ATTR_KEYS) {
        deferredMetadata.push([metadata, undefined]);
      } else {
        const keys = Object.keys(metadata);
        if (checkedKeys + keys.length > MAX_BATCH_ATTR_KEYS) {
          checkedKeys = MAX_BATCH_ATTR_KEYS;
          deferredMetadata.push([metadata, keys]);
        } else {
          checkedKeys += keys.length;
          for (let k = 0; k < keys.length; k++) {
            const key = keys[k]!;
            checkScalar(key, metadata[key]!);
          }
        }
      }
    }
  }
}

/**
 * Single-pass validation and columnar extraction of a LayoutGraph.
 * Runs chunked non-generator loops for TurboFan throughput while yielding cooperatively.
 */
export function* extractGraphColumns(
  input: LayoutGraph,
  heightSpec: HeightSpec,
): Generator<void, ExtractedGraph> {
  if (!input || typeof input !== 'object') {
    throw new Error('Invalid graph input');
  }
  if (!Array.isArray(input.containers)) {
    throw new Error('Invalid table: containers');
  }
  if (!Array.isArray(input.nodes)) {
    throw new Error('Invalid table: nodes');
  }
  if (!Array.isArray(input.landmarks)) {
    throw new Error('Invalid table: landmarks');
  }
  if (!Array.isArray(input.edges)) {
    throw new Error('Invalid table: edges');
  }
  const containers: LayoutGraph['containers'] = input.containers;
  const nodes: LayoutGraph['nodes'] = input.nodes;
  const landmarks: LayoutGraph['landmarks'] = input.landmarks;
  const rawEdges: LayoutGraph['edges'] = input.edges;

  const cCount = containers.length;
  const nodeCount = nodes.length;
  const landmarkCount = landmarks.length;
  const n = nodeCount + landmarkCount;
  uint32(n + cCount, 'entity count');

  const checkOwn = Object.keys(Array.prototype).length > 0;
  const budget = new ReadBudget();
  const hasEdges = rawEdges.length > 0;
  const entityRanks = new Ranks(new Array<string>(n + cCount));
  const entityPorts = hasEdges ? new Map<number, Map<string, Port>>() : undefined;

  const containerIds = new Array<string>(cCount);
  const containerRanks = new Map<string, number>();
  const portNames: string[] = [];
  let portNameRanks: Map<string, number> | undefined;
  function portNameRank(name: string): number {
    portNameRanks ??= new Map();
    const existing = portNameRanks.get(name);
    if (existing !== undefined) {
      return existing;
    }
    portNameRanks.set(name, portNames.length);
    return portNames.push(name) - 1;
  }

  let containerPortCount = 0;
  let maximum = 0;
  for (let i = 0; i < cCount; i++) {
    if (budget.spent()) {
      yield;
    }
    const row = readRow(containers, i, 'containers');
    const { id, ports } = row;
    entityRanks.add(id, n + i, 'container.id');
    containerIds[i] = id;
    containerRanks.set(id, i);
    if (ports !== undefined && !(Array.isArray(ports) && ports.length === 0)) {
      const byId = yield* portNameSteps(ports, id, budget);
      containerPortCount += byId.size;
      for (const port of byId.values()) {
        if (budget.spent()) {
          yield;
        }
        const z = port.z;
        if (z > maximum) {
          maximum = z;
        }
      }
      if (entityPorts && byId.size) {
        entityPorts.set(n + i, byId);
      }
    }
  }

  const parents = new Uint32Array(cCount);
  let containerPorts: ContainerPortColumns | undefined;
  if (containerPortCount > 0) {
    uint32(containerPortCount, 'port count');
    containerPorts = {
      ids: new Uint32Array(containerPortCount),
      owners: new Uint32Array(containerPortCount),
      sides: new Uint8Array(containerPortCount),
      coordinates: new Float64Array(containerPortCount * 3),
    };
  }
  let rootCount = 0;
  let portAt = 0;
  for (let i = 0; i < cCount; i++) {
    if (budget.spent()) {
      yield;
    }
    const row = containers[i]!;
    if (row.parentId === null) {
      rootCount++;
      if (rootCount > 1) {
        throw new Error('Expected only one root container');
      }
      parents[i] = 0;
    } else {
      const parentRank = containerRanks.get(row.parentId);
      if (parentRank === undefined) {
        throw new Error(`Unknown parent container for ${row.id}`);
      }
      parents[i] = parentRank + 1;
    }
    if (containerPorts && row.ports !== undefined) {
      for (let p = 0; p < row.ports.length; p++) {
        if (budget.spent()) {
          yield;
        }
        const port = row.ports[p]!;
        const pid = port.id;
        const side = sides.indexOf(port.side);
        const pu = port.u;
        const pv = port.v;
        const pz = port.z;
        if (side < 0 || !Number.isFinite(pu) || !Number.isFinite(pv) || !Number.isFinite(pz)) {
          throw new Error(`Invalid coordinates or side of port ${row.id}/${pid}`);
        }
        containerPorts.ids[portAt] = portNameRank(pid);
        containerPorts.owners[portAt] = i;
        containerPorts.sides[portAt] = side;
        containerPorts.coordinates[3 * portAt] = pu;
        containerPorts.coordinates[3 * portAt + 1] = pv;
        containerPorts.coordinates[3 * portAt + 2] = pz;
        portAt++;
      }
    }
  }
  if (cCount > 0 && rootCount === 0) {
    throw new Error('Missing root container');
  }

  const owners = new Uint32Array(n);
  const spanU = new Uint32Array(n);
  const spanV = new Uint32Array(n);
  const envelopes = new Float64Array(n);
  const heights = new Float64Array(n);
  const idOffsets = new Uint32Array(n + 1);
  const singleContainerId = cCount === 1 ? containerIds[0] : undefined;
  const state: NodeExtractState = {
    idUnits: new Uint16Array(Math.max(16, n * 8)),
    unitOffset: 0,
    maximum,
    peakRank: -1,
    tallest: -1,
    winner: '',
  };
  const rowsWithPorts: number[] = [];
  const deferredAttributes: DeferredAttrs[] = [];

  function* drainDeferred(deferred: DeferredAttrs[], metadata: boolean): Generator<void> {
    if (deferred.length === 0) {
      return;
    }
    yield;
    for (let i = 0; i < deferred.length; i++) {
      const [record, existingKeys] = deferred[i]!;
      if (existingKeys === undefined && budget.spent()) {
        yield;
      }
      const keys = existingKeys ?? Object.keys(record);
      for (let k = 0; k < keys.length; k++) {
        if (budget.spent()) {
          yield;
        }
        const key = keys[k]!;
        if (metadata) {
          checkScalar(key, record[key]!);
        } else {
          checkAttribute(key, record[key]!);
        }
      }
    }
    deferred.length = 0;
  }

  for (let start = 0; start < nodeCount; start += EXTRACT_BATCH) {
    if (start > 0 || cCount > 0) {
      yield;
    }
    extractObjectBatch(
      nodes,
      true,
      start,
      Math.min(nodeCount, start + EXTRACT_BATCH),
      0,
      checkOwn,
      singleContainerId,
      containerRanks,
      entityRanks,
      heightSpec,
      owners,
      spanU,
      spanV,
      envelopes,
      heights,
      idOffsets,
      state,
      rowsWithPorts,
      deferredAttributes,
    );
    yield* drainDeferred(deferredAttributes, false);
  }
  for (let start = 0; start < landmarkCount; start += EXTRACT_BATCH) {
    if (start > 0 || nodeCount > 0) {
      yield;
    }
    extractObjectBatch(
      landmarks,
      false,
      start,
      Math.min(landmarkCount, start + EXTRACT_BATCH),
      nodeCount,
      checkOwn,
      singleContainerId,
      containerRanks,
      entityRanks,
      heightSpec,
      owners,
      spanU,
      spanV,
      envelopes,
      heights,
      idOffsets,
      state,
      rowsWithPorts,
      deferredAttributes,
    );
    yield* drainDeferred(deferredAttributes, false);
  }

  const raisedRanksList: number[] = [];
  const raisedMaxZList: number[] = [];
  for (let i = 0; i < rowsWithPorts.length; i++) {
    if (budget.spent()) {
      yield;
    }
    const rank = rowsWithPorts[i]!;
    const row = rank < nodeCount ? nodes[rank]! : landmarks[rank - nodeCount]!;
    const su = spanU[rank]!;
    const sv = spanV[rank]!;
    const env = envelopes[rank]!;
    const envF32 = Math.fround(env);
    const byId = yield* indexPortSteps(row.ports, su, sv, row.id, budget, env);
    if (env > envF32) {
      let top = envF32;
      for (const port of byId.values()) {
        if (budget.spent()) {
          yield;
        }
        const pz = port.z;
        if (pz > top) {
          top = pz;
        }
      }
      if (top > envF32) {
        raisedRanksList.push(rank);
        raisedMaxZList.push(top);
      }
    }
    if (entityPorts && byId.size) {
      entityPorts.set(rank, byId);
    }
  }

  const idUnits =
    state.unitOffset !== state.idUnits.length
      ? state.idUnits.slice(0, state.unitOffset)
      : state.idUnits;

  const edgeCount = rawEdges.length;
  const edgeFrom = new Uint32Array(edgeCount);
  const edgeTo = new Uint32Array(edgeCount);
  const edgeWeights = new Float64Array(edgeCount);
  if (edgeCount > 0) {
    const seenEdges = new Ranks(new Array<string>(edgeCount));
    const deferredMetadata: DeferredAttrs[] = [];
    for (let start = 0; start < edgeCount; start += EXTRACT_BATCH) {
      if (start > 0 || n > 0) {
        yield;
      }
      extractEdgeBatch(
        rawEdges,
        start,
        Math.min(edgeCount, start + EXTRACT_BATCH),
        checkOwn,
        entityRanks,
        entityPorts,
        seenEdges,
        edgeFrom,
        edgeTo,
        edgeWeights,
        deferredMetadata,
      );
      yield* drainDeferred(deferredMetadata, true);
    }
  }

  const raisedPorts: RaisedPortColumns | undefined = raisedRanksList.length
    ? {
        ranks: new Uint32Array(raisedRanksList),
        maxZ: new Float64Array(raisedMaxZList),
      }
    : undefined;

  const columns: GraphColumns = {
    nodeCount,
    landmarkCount,
    containers: containerIds,
    parents,
    owners,
    spanU,
    spanV,
    envelopes,
    heights,
    peakRank: state.peakRank,
    maximum: state.maximum,
    idUnits,
    idOffsets,
    edges: { from: edgeFrom, to: edgeTo, weights: edgeWeights },
    portNames,
    ...(containerPorts ? { containerPorts } : {}),
    ...(raisedPorts ? { raisedPorts } : {}),
  };

  return {
    columns,
    peakHeight: state.peakRank < 0 ? 0 : heights[state.peakRank]!,
  };
}
