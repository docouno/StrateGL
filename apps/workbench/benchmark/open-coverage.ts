import type { Bounds, EngineStats, RowAddress, ViewMode } from 'strategl';

interface Counts {
  overviewRows: number;
  readyRows: number;
  readyVisible: number;
  readyDetail: EngineStats['detail'];
}

interface Profile {
  sha256: string;
  root: [width: number, height: number];
  peak: [u: number, v: number, width: number, height: number, envelope: number];
  ground: { overview: string; ready: string };
  plan: Counts;
  isometric: Counts;
}

// From the functional opening matrix at the original fit, without highlights.
// Never learn these values from a timing run or send them to the browser.
const profiles: Record<string, Profile> = {
  'balanced-10000': {
    sha256: '558373985a4b8570f11764b219d01c6db9003205527ac661cd268834ff680536',
    root: [240, 272],
    peak: [66, 36, 3, 1, 32],
    ground: { overview: 'c0', ready: 'c0' },
    plan: { overviewRows: 265, readyRows: 3766, readyVisible: 64, readyDetail: 'summary' },
    isometric: { overviewRows: 265, readyRows: 3702, readyVisible: 64, readyDetail: 'summary' },
  },
  'flat-50000': {
    sha256: '3e3a8583daa07fc14fa97df40252c725afe0618c38e2efebef6911f034b4864c',
    root: [467, 492],
    peak: [401, 19, 3, 2, 32],
    ground: { overview: 'c0', ready: 'c0' },
    plan: { overviewRows: 341, readyRows: 341, readyVisible: 1, readyDetail: 'summary' },
    isometric: { overviewRows: 341, readyRows: 341, readyVisible: 1, readyDetail: 'summary' },
  },
  'flat-100000': {
    sha256: '773d10658e7c15b97929a12a8b345581e8aed28f886814f99f8e0c04b5c7e0b4',
    root: [659, 696],
    peak: [501, 1, 3, 2, 32],
    ground: { overview: 'c0', ready: 'c0' },
    plan: { overviewRows: 393, readyRows: 393, readyVisible: 1, readyDetail: 'summary' },
    isometric: { overviewRows: 393, readyRows: 393, readyVisible: 1, readyDetail: 'summary' },
  },
  'balanced-50000': {
    sha256: 'bbab2b3bcb8e1e51c6dbd7bb5b89c27878c03d7ca5c9c6f10f35c572229fda74',
    root: [832, 472],
    peak: [348, 121, 3, 2, 32],
    ground: { overview: 'c0', ready: 'c0' },
    plan: { overviewRows: 294, readyRows: 18386, readyVisible: 448, readyDetail: 'summary' },
    isometric: { overviewRows: 294, readyRows: 17938, readyVisible: 448, readyDetail: 'summary' },
  },
  'balanced-100000': {
    sha256: '01ce8f1cff02c70f740ce69e01c1735cd9d0410ce57a07f40884f27a5ae73ed0',
    root: [1088, 600],
    peak: [50, 41, 3, 2, 32],
    ground: { overview: 'c0', ready: 'c0' },
    plan: { overviewRows: 372, readyRows: 32840, readyVisible: 512, readyDetail: 'summary' },
    isometric: { overviewRows: 372, readyRows: 32328, readyVisible: 512, readyDetail: 'summary' },
  },
  // In both Zipf layouts the sole child shares the root's entire ground.
  'zipf-50000': {
    sha256: '8e7306c2a2a45d38d0c96ed9c4c1400c3cf8e0f743afd6dcbf1cd83eb23c36ac',
    root: [469, 512],
    peak: [295, 15, 3, 1, 32],
    ground: { overview: 'c0', ready: 'c1' },
    plan: { overviewRows: 332, readyRows: 742, readyVisible: 16, readyDetail: 'summary' },
    isometric: { overviewRows: 332, readyRows: 727, readyVisible: 16, readyDetail: 'summary' },
  },
  'zipf-100000': {
    sha256: 'f0b71ae2ef264e380a0635d7abab1573623c4a0c1b7de61bf797082df2c26541',
    root: [471, 1156],
    peak: [203, 27, 3, 2, 32],
    ground: { overview: 'c0', ready: 'c1' },
    plan: { overviewRows: 311, readyRows: 1780, readyVisible: 19, readyDetail: 'summary' },
    isometric: { overviewRows: 311, readyRows: 1765, readyVisible: 19, readyDetail: 'summary' },
  },
};

export function openingReference(
  fixture: { shape: string; n: number; sha256: string },
  mode: ViewMode,
) {
  const name = fixture.shape + '-' + fixture.n;
  const profile = profiles[name];
  if (!profile || fixture.sha256 !== profile.sha256) {
    throw new Error('No matching opening profile for ' + name);
  }
  return { root: profile.root, peak: profile.peak, ground: profile.ground, ...profile[mode] };
}

interface Observation {
  probed: boolean;
  surface: { visible: boolean };
  ground?: { hit: { kind: string; id: string; fragmentId: string } | null };
  root?: Bounds;
  target: { bounds: Bounds; address: Partial<RowAddress> | null } | null;
  tower?: { hit: { kind: string; address: RowAddress | null } | null };
  stage: string;
  stats: Pick<EngineStats, 'submittedInstances' | 'visibleInstances' | 'detail'>;
}

export function matchesOpening(
  { probed, surface, ground, root, target, tower, stage, stats }: Observation,
  expected: ReturnType<typeof openingReference>,
) {
  if (
    !probed ||
    !surface.visible ||
    !root ||
    !target ||
    (stage !== 'overview' && stage !== 'ready')
  ) {
    return false;
  }
  const owner = expected.ground[stage];
  const hit = ground?.hit;
  if (hit?.kind !== 'container' || hit.id !== owner || hit.fragmentId !== 'p:' + owner) {
    return false;
  }
  const [width, height] = expected.root;
  const [u, v, w, h, envelope] = expected.peak;
  const b = target.bounds;
  if (
    root.minU !== 0 ||
    root.minV !== 0 ||
    root.minZ !== 0 ||
    root.maxU !== width ||
    root.maxV !== height ||
    root.maxHeightZ !== 0 ||
    b.minU !== u ||
    b.minV !== v ||
    b.minZ !== 0 ||
    b.maxU !== u + w ||
    b.maxV !== v + h ||
    b.maxHeightZ !== envelope
  ) {
    return false;
  }
  if (stage === 'overview') {
    return (
      target.address === null &&
      tower?.hit?.address === null &&
      stats.detail === 'summary' &&
      stats.visibleInstances === 1 &&
      stats.submittedInstances === expected.overviewRows
    );
  }
  const address = target.address;
  const peak = tower?.hit;
  return (
    !!address &&
    !!peak?.address &&
    Number.isSafeInteger(address.chunk) &&
    address.chunk === peak.address.chunk &&
    address.chunk >= 0 &&
    Number.isSafeInteger(address.row) &&
    address.row === peak.address.row &&
    address.row >= 0 &&
    address.kind === peak.address.kind &&
    ((peak.kind === 'node' && address.kind === 'nodes') ||
      (peak.kind === 'landmark' && address.kind === 'landmarks')) &&
    stats.detail === expected.readyDetail &&
    stats.visibleInstances === expected.readyVisible &&
    stats.submittedInstances === expected.readyRows
  );
}
