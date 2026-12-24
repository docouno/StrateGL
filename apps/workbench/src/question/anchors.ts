import {
  queryFrustumChunks,
  type CameraView,
  type CompiledWorldPack,
  type Engine,
  type ScreenPoint,
  type ViewportCamera,
} from 'strategl';
import {
  buildSpatialIndex,
  type Node,
  type PlacedScene,
  type Placement,
  type SceneSnapshot,
} from 'strategl/layout';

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
  node: Node;
  placement: Placement;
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

function roof({ node, placement }: Anchor, world: CompiledWorldPack) {
  const { silhouette } = world.resolve({
    source: {
      type: 'node',
      footprint: node.footprint ?? [1, 1],
      heightEnvelope: placement.heightEnvelope,
    },
    ...(node.attributes && { attributes: node.attributes }),
    view: { mode: 'isometric' },
    detail: 'full',
  });
  const top =
    silhouette.type === 'rectangle' ? 0 : Math.max(...silhouette.boxes.map((box) => box.max[2]));
  return placement.baseZ + top;
}

// Prepare once, before the engine borrows the snapshot. Keep IDs and host-owned
// placement data so no interaction needs to revisit the packed buffers.
export function prepareAnchors(
  scene: PlacedScene,
  snapshot: SceneSnapshot,
  world: () => CompiledWorldPack,
) {
  const index = buildSpatialIndex(snapshot);
  const chunks = snapshot.chunks.map(({ nodes }) =>
    Array.from(nodes.entityIndex, (i) => snapshot.nodes[i]!.id),
  );
  const placements = new Map(scene.placements.map((p) => [p.entityId, p]));
  const anchors = new Map<string, Anchor>();
  for (const node of scene.nodes) {
    anchors.set(node.id, { node, placement: placements.get(node.id)! });
  }

  function exact(frame: Frame, id: string, box?: Area) {
    const anchor = anchors.get(id);
    if (!anchor) {
      return null;
    }
    const { node, placement } = anchor;
    const [w, h] = node.footprint ?? [1, 1];
    const z = frame.camera.mode === 'plan' ? 0 : (anchor.roof ??= roof(anchor, world()));
    const point = frame.camera.project(placement.u + w / 2, placement.v + h / 2, z, { x: 0, y: 0 });
    const { x, y } = point;
    if (
      !inside(frame.camera, point) ||
      (box && (x < box.left || x > box.right || y < box.top || y > box.bottom))
    ) {
      return null;
    }
    const hit = frame.engine.pickPresented(frame.id, x, y);
    return hit?.kind === 'node' && hit.id === id ? point : null;
  }

  function inBox(frame: Frame, from: ScreenPoint, to: ScreenPoint, visible: Area) {
    const { camera } = frame;
    const left = Math.max(0, Math.min(from.x, to.x));
    const top = Math.max(0, Math.min(from.y, to.y));
    const right = Math.min(camera.widthCss, Math.max(from.x, to.x));
    const bottom = Math.min(camera.heightCss, Math.max(from.y, to.y));
    if (left >= right || top >= bottom) {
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
        const point = exact(frame, id, box);
        if (point && within(visible, point)) {
          matches.push(id);
        }
      }
    }
    return matches.sort();
  }
  return { has: (id: string) => anchors.has(id), exact, inBox };
}

export type Anchors = ReturnType<typeof prepareAnchors>;
