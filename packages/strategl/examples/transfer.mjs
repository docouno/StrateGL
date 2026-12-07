import {
  buildFlatScene,
  getTransferList,
  openSnapshot,
  packScene,
  readAttribute,
} from 'strategl/layout';

const scene = buildFlatScene({ nodeCount: 10_000, seed: 42, origin: { u: 1e6, v: -1e6 } });
const source = packScene(scene);
const receiver = structuredClone(source, { transfer: getTransferList(source) });
const owner = openSnapshot(receiver);
const change = owner.patchAttribute('node-9999', 'state', 'selected');

if (change) {
  const chunk = receiver.chunks[change.chunk];
  const table = chunk[change.kind];
  const entity = receiver[change.kind][table.entityIndex[change.row]];
  console.log({
    id: entity.id,
    state: readAttribute(entity.attributes, change.key),
    worldU: chunk.origin[0] + table.u[change.row],
    worldV: chunk.origin[1] + table.v[change.row],
    geometryRevision: change.geometryRevision,
    attributeRevision: change.attributeRevision,
  });
}
