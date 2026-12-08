import type { ObjectColumns } from '../layout/columns.js';
import type { Container } from '../layout/model.js';
import type { PackedFragment, SceneSnapshot } from '../layout/snapshot.js';
import type { CameraView } from '../viewport/camera.js';
import { ISO_HEIGHT } from '../viewport/geometry.js';

interface FocusTargetBase {
  readonly id: string;
  readonly selected: boolean;
  readonly level: number;
  readonly posInSet: number;
  readonly setSize: number;
  readonly childCount: number;
}

export type FocusTargetInfo =
  | (FocusTargetBase & {
      readonly kind: 'node';
      readonly containerId: string;
      readonly fragmentId: string;
    })
  | (FocusTargetBase & {
      readonly kind: 'landmark';
      readonly landmarkKind: string;
      readonly containerId: string;
      readonly fragmentId: string;
    })
  | (FocusTargetBase & {
      readonly kind: 'container';
      readonly parentId: string | null;
    });

export type FocusCamera = Pick<CameraView, 'mode' | 'centerU' | 'centerV'>;
export type FocusDirection = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown';
export type FocusOrderKey = '[' | ']' | 'Home' | 'End';

type Entry<T> = T extends FocusTargetInfo ? Omit<T, 'selected'> : never;
type FocusEntry = Entry<FocusTargetInfo>;
type EntityEntry = Extract<FocusEntry, { kind: 'node' | 'landmark' }>;
type Positioned<T> = T extends EntityEntry
  ? Omit<T, 'level' | 'setSize' | 'posInSet'> & {
      u: number;
      v: number;
      z: number;
      spanU: number;
      spanV: number;
    }
  : never;
type PositionedEntity = Positioned<EntityEntry>;

interface ContainerBranch {
  container: Container;
  fragment: PackedFragment;
  containers: ContainerBranch[];
  entities: PositionedEntity[];
}

interface PendingBranch {
  branch: ContainerBranch;
  level: number;
  posInSet: number;
  setSize: number;
}

interface FocusTraversal {
  info(id: string, selected: boolean): FocusTargetInfo | null;
  byOrder(current: string | null, key: FocusOrderKey): string | null;
  byDirection(current: string | null, key: FocusDirection, camera: FocusCamera): string | null;
}

function comparePosition(
  au: number,
  av: number,
  aid: string,
  bu: number,
  bv: number,
  bid: string,
): number {
  return av - bv || au - bu || (aid < bid ? -1 : aid > bid ? 1 : 0);
}

function collectBranches(snapshot: SceneSnapshot): ContainerBranch[] {
  const branches = new Map<string, ContainerBranch>();
  const containers = new Map(snapshot.containers.map((container) => [container.id, container]));
  for (const fragment of snapshot.fragments) {
    if (fragment.role === 'primary') {
      branches.set(fragment.logicalContainerId, {
        container: containers.get(fragment.logicalContainerId)!,
        fragment,
        containers: [],
        entities: [],
      });
    }
  }

  let rows = 0;
  for (const chunk of snapshot.chunks) {
    if (chunk.origin.byteLength !== 24) {
      throw new RangeError('Detached scene snapshot');
    }
    const ou = chunk.origin[0]!;
    const ov = chunk.origin[1]!;
    collectRows(chunk.nodes, 'node', ou, ov);
    collectRows(chunk.landmarks, 'landmark', ou, ov);
  }
  if (rows !== snapshot.nodes.length + snapshot.landmarks.length) {
    throw new RangeError('Unexpected scene entity count');
  }

  const roots: ContainerBranch[] = [];
  for (const branch of branches.values()) {
    const parentId = branch.container.parentId;
    (parentId === null ? roots : branches.get(parentId)!.containers).push(branch);
  }
  const compareBranches = (a: ContainerBranch, b: ContainerBranch): number =>
    comparePosition(
      a.fragment.u,
      a.fragment.v,
      a.container.id,
      b.fragment.u,
      b.fragment.v,
      b.container.id,
    );
  roots.sort(compareBranches);
  for (const branch of branches.values()) {
    branch.containers.sort(compareBranches);
    branch.entities.sort((a, b) => comparePosition(a.u, a.v, a.id, b.u, b.v, b.id));
  }
  return roots;

  function collectRows(
    columns: ObjectColumns,
    kind: 'node' | 'landmark',
    ou: number,
    ov: number,
  ): void {
    const count = columns.entityIndex.length;
    if (Object.values(columns).some((column) => column.length !== count)) {
      throw new RangeError('Unexpected scene column length');
    }
    for (let row = 0; row < count; row++) {
      const index = columns.entityIndex[row]!;
      const fragment = snapshot.fragments[columns.fragmentIndex[row]!];
      const record = (kind === 'node' ? snapshot.nodes : snapshot.landmarks)[index];
      if (!record || !fragment) {
        throw new RangeError('Invalid scene entity or fragment index');
      }
      const common = {
        id: record.id,
        containerId: record.containerId,
        fragmentId: fragment.fragmentId,
        childCount: 0,
        u: ou + columns.u[row]!,
        v: ov + columns.v[row]!,
        z: columns.baseZ[row]! + columns.heightEnvelope[row]! * 0.5,
        spanU: columns.spanU[row]!,
        spanV: columns.spanV[row]!,
      };
      branches
        .get(record.containerId)!
        .entities.push(
          kind === 'landmark'
            ? { ...common, kind, landmarkKind: snapshot.landmarks[index]!.kind }
            : { ...common, kind },
        );
    }
    rows += count;
  }
}

/** Build only from a snapshot accepted by the interaction controller. */
export function buildFocusTraversal(snapshot: SceneSnapshot): FocusTraversal {
  const roots = collectBranches(snapshot);
  const objectCount = snapshot.nodes.length + snapshot.landmarks.length;
  const count = objectCount + snapshot.containers.length;
  const centers = new Float64Array(count * 3);
  const subtreeEnds = new Uint32Array(count);
  const entries: FocusEntry[] = [];
  const indexById = new Map<string, number>();
  const pending: PendingBranch[] = [];
  const openBranches: number[] = [];
  enqueue(roots, 1, 0);
  while (pending.length > 0) {
    const { branch, level, posInSet, setSize } = pending.pop()!;
    while (openBranches.length >= level) {
      subtreeEnds[openBranches.pop()!] = entries.length;
    }
    openBranches.push(entries.length);
    const { container, fragment, entities, containers } = branch;
    const childCount = entities.length + containers.length;
    add(
      {
        kind: 'container',
        id: container.id,
        parentId: container.parentId,
        level,
        posInSet,
        setSize,
        childCount,
      },
      fragment.u + fragment.spanU * 0.5,
      fragment.v + fragment.spanV * 0.5,
      0,
    );
    for (let i = 0; i < entities.length; i++) {
      const { u, v, z, spanU, spanV, ...entity } = entities[i]!;
      add(
        {
          ...entity,
          level: level + 1,
          posInSet: i + 1,
          setSize: childCount,
        },
        u + spanU * 0.5,
        v + spanV * 0.5,
        z,
      );
    }
    enqueue(containers, level + 1, entities.length);
  }
  for (const index of openBranches) {
    subtreeEnds[index] = entries.length;
  }

  return { info, byOrder, byDirection };

  function enqueue(branches: ContainerBranch[], level: number, positionsTaken: number): void {
    for (let i = branches.length - 1; i >= 0; i--) {
      pending.push({
        branch: branches[i]!,
        level,
        posInSet: positionsTaken + i + 1,
        setSize: positionsTaken + branches.length,
      });
    }
  }

  function add(entry: FocusEntry, u: number, v: number, z: number): void {
    const index = entries.length;
    indexById.set(entry.id, index);
    entries.push(entry);
    centers[index * 3] = u;
    centers[index * 3 + 1] = v;
    centers[index * 3 + 2] = z;
  }

  function info(id: string, selected: boolean): FocusTargetInfo | null {
    const index = indexById.get(id);
    return index === undefined ? null : { ...entries[index]!, selected };
  }

  function byOrder(current: string | null, key: FocusOrderKey): string | null {
    const index = current === null ? undefined : indexById.get(current);
    const last = entries.length - 1;
    let next: number;
    switch (key) {
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = last;
        break;
      case ']':
        next = index === undefined ? 0 : Math.min(last, index + 1);
        break;
      case '[':
        next = index === undefined ? last : Math.max(0, index - 1);
        break;
    }
    return entries[next]?.id ?? null;
  }

  function byDirection(
    current: string | null,
    key: FocusDirection,
    camera: FocusCamera,
  ): string | null {
    if (entries.length === 0) {
      return null;
    }
    const index = current === null ? undefined : indexById.get(current);
    const iso = camera.mode === 'isometric';
    if (index === undefined) {
      return (
        nearest(camera.centerU, camera.centerV, 0, iso, objectCount === 0, 0, count)?.id ?? null
      );
    }

    const u = centers[index * 3]!;
    const v = centers[index * 3 + 1]!;
    const z = centers[index * 3 + 2]!;
    const container = entries[index]!.kind === 'container';
    const horizontal = key === 'ArrowLeft' || key === 'ArrowRight';
    const sign = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1;
    const weight = iso ? 4 : 2;
    const match = inDirection(container, 0, count);
    if (match || !container) {
      return match?.id ?? current;
    }
    const end = subtreeEnds[index]!;
    return (
      inDirection(false, index + 1, end)?.id ??
      nearest(u, v, z, iso, false, index + 1, end)?.id ??
      current
    );

    function inDirection(containers: boolean, start: number, end: number): FocusEntry | undefined {
      let best: FocusEntry | undefined;
      let bestCone = false;
      let bestScore = Infinity;
      let bestAcross = Infinity;
      let bestAlong = Infinity;
      for (let i = start; i < end; i++) {
        const candidate = entries[i]!;
        if ((candidate.kind === 'container') !== containers) {
          continue;
        }
        const du = centers[i * 3]! - u;
        const dv = centers[i * 3 + 1]! - v;
        const sx = iso ? du - dv : du;
        const sy = iso ? du * 0.5 + dv * 0.5 - ISO_HEIGHT * (centers[i * 3 + 2]! - z) : dv;
        const along = (horizontal ? sx : sy) * sign;
        if (!(along > 1e-9)) {
          continue;
        }
        const across = Math.abs(horizontal ? sy : sx);
        const inCone = across <= along;
        const score = along + weight * across;
        if (
          !best ||
          (inCone !== bestCone
            ? inCone
            : score < bestScore ||
              (score === bestScore &&
                (across < bestAcross || (across === bestAcross && along < bestAlong))))
        ) {
          best = candidate;
          bestCone = inCone;
          bestScore = score;
          bestAcross = across;
          bestAlong = along;
        }
      }
      return best;
    }
  }

  function nearest(
    u: number,
    v: number,
    z: number,
    iso: boolean,
    containers: boolean,
    start: number,
    end: number,
  ): FocusEntry | undefined {
    let best: FocusEntry | undefined;
    let bestDistance = Infinity;
    for (let i = start; i < end; i++) {
      const candidate = entries[i]!;
      if ((candidate.kind === 'container') !== containers) {
        continue;
      }
      const du = centers[i * 3]! - u;
      const dv = centers[i * 3 + 1]! - v;
      const distance = iso
        ? Math.hypot(du - dv, du * 0.5 + dv * 0.5 - ISO_HEIGHT * (centers[i * 3 + 2]! - z))
        : Math.hypot(du, dv);
      if (!best || distance < bestDistance) {
        best = candidate;
        bestDistance = distance;
      }
    }
    return best;
  }
}
