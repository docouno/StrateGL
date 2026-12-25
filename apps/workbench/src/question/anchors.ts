import {
  queryFrustumChunks,
  type CameraView,
  type CompiledWorldPack,
  type Engine,
  type ScreenPoint,
  type ViewportCamera,
} from 'strategl';
import { buildSpatialIndex, type PackedAttributes, type SceneSnapshot } from 'strategl/layout';

export interface Frame {
  id: number;
  camera: ViewportCamera;
  engine: Pick<Engine, 'pickPresented'>;
}

export interface Area {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface Anchor {
  u: number;
  v: number;
  baseZ: number;
  spanU: number;
  spanV: number;
  heightEnvelope: number;
  attributes: PackedAttributes;
  roof?: number;
}

function inside({ widthCss, heightCss }: ViewportCamera, { x, y }: ScreenPoint) {
  return x >= 0 && y >= 0 && x < widthCss && y < heightCss;
}

export function within({ left, top, right, bottom }: Area, { x, y }: ScreenPoint) {
  return x >= left && y >= top && x < right && y < bottom;
}

// Rounding the world center costs more screen precision at higher zoom.
// Cap the allowance at a fraction of a CSS pixel even for distant origins.
export function projectionError(camera: CameraView, steps: number) {
  const { widthCss, heightCss, centerU, centerV, zoom } = camera;
  const scale = widthCss + heightCss + zoom * (Math.abs(centerU) + Math.abs(centerV));
  return Math.min(1 / 64, steps * Number.EPSILON * scale);
}

export function ground(camera: ViewportCamera, { x, y }: ScreenPoint) {
  const { u, v } = camera.unproject(x, y, 0, { u: 0, v: 0, z: 0 });
  return { kind: 'map' as const, u, v };
}

function roof(anchor: Anchor, world: CompiledWorldPack) {
  const { silhouette } = world.resolve({
    source: {
      type: 'node',
      footprint: [anchor.spanU, anchor.spanV],
      heightEnvelope: anchor.heightEnvelope,
    },
    attributes: anchor.attributes,
    view: { mode: 'isometric' },
    detail: 'full',
  });
  const top =
    silhouette.type === 'rectangle' ? 0 : Math.max(...silhouette.boxes.map((box) => box.max[2]));
  return anchor.baseZ + top;
}

// Prepare once, before the engine borrows the snapshot. Copy the packed node
// coordinates and IDs so no interaction needs to revisit the snapshot buffers.
export function prepareAnchors(snapshot: SceneSnapshot, world: () => CompiledWorldPack) {
  const index = buildSpatialIndex(snapshot);
  const anchors = new Map<string, Anchor>();
  const chunks = snapshot.chunks.map(({ origin, nodes }) => {
    const originU = origin[0]!;
    const originV = origin[1]!;
    const ids = new Array<string>(nodes.entityIndex.length);
    for (let row = 0; row < nodes.entityIndex.length; row++) {
      const node = snapshot.nodes[nodes.entityIndex[row]!]!;
      const spanU = nodes.spanU[row]!;
      const spanV = nodes.spanV[row]!;
      ids[row] = node.id;
      anchors.set(node.id, {
        u: originU + (nodes.u[row]! + spanU / 2),
        v: originV + (nodes.v[row]! + spanV / 2),
        baseZ: nodes.baseZ[row]!,
        spanU,
        spanV,
        heightEnvelope: nodes.heightEnvelope[row]!,
        attributes: node.attributes,
      });
    }
    return ids;
  });
  const scratch: ScreenPoint = { x: 0, y: 0 };

  function exact(frame: Frame, id: string, box?: Area, visible?: Area) {
    const anchor = anchors.get(id);
    if (!anchor) {
      return null;
    }
    const z = frame.camera.mode === 'plan' ? 0 : (anchor.roof ??= roof(anchor, world()));
    frame.camera.project(anchor.u, anchor.v, z, scratch);
    const { x, y } = scratch;
    if (
      !inside(frame.camera, scratch) ||
      (visible && !within(visible, scratch)) ||
      (box && (x < box.left || x > box.right || y < box.top || y > box.bottom))
    ) {
      return null;
    }
    const hit = frame.engine.pickPresented(frame.id, x, y);
    return hit?.kind === 'node' && hit.id === id ? { x, y } : null;
  }

  function inBox(frame: Frame, from: ScreenPoint, to: ScreenPoint, visible: Area) {
    const { camera } = frame;
    const minLeft = Math.max(0, visible.left);
    const minTop = Math.max(0, visible.top);
    const maxRight = Math.min(camera.widthCss, visible.right);
    const maxBottom = Math.min(camera.heightCss, visible.bottom);
    const left = Math.max(minLeft, Math.min(from.x, to.x));
    const top = Math.max(minTop, Math.min(from.y, to.y));
    const right = Math.min(maxRight, Math.max(from.x, to.x));
    const bottom = Math.min(maxBottom, Math.max(from.y, to.y));
    if (!(left < right && top < bottom)) {
      return [];
    }
    // A single pan can accumulate hundreds of small steps. Allow for their
    // roundoff only on the closed edges of the user's box.
    const error = projectionError(camera, 256);
    const box = {
      left: left - error,
      top: top - error,
      right: right + error,
      bottom: bottom + error,
    };
    const center = ground(camera, { x: (left + right) / 2, y: (top + bottom) / 2 });
    const candidates = queryFrustumChunks(
      index,
      {
        mode: camera.mode,
        zoom: camera.zoom,
        centerU: center.u,
        centerV: center.v,
        widthCss: right - left,
        heightCss: bottom - top,
      },
      { marginCss: 1 },
    );
    const matches: string[] = [];
    for (const chunk of candidates) {
      for (const id of chunks[chunk]!) {
        if (exact(frame, id, box, visible)) {
          matches.push(id);
        }
      }
    }
    return matches.sort();
  }
  return { has: (id: string) => anchors.has(id), exact, inBox };
}

export type Anchors = ReturnType<typeof prepareAnchors>;
