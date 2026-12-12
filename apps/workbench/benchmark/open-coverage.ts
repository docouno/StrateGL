import type { Bounds, EngineStats, ViewMode } from 'strategl';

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
  'flat-50000': {
    sha256: '3e3a8583daa07fc14fa97df40252c725afe0618c38e2efebef6911f034b4864c',
    root: [467, 492],
    peak: [401, 19, 3, 2, 32],
    ground: { overview: 'c0', ready: 'c0' },
    plan: { overviewRows: 13505, readyRows: 13505, readyVisible: 1, readyDetail: 'summary' },
    isometric: { overviewRows: 13504, readyRows: 13504, readyVisible: 1, readyDetail: 'summary' },
  },
  'flat-100000': {
    sha256: '773d10658e7c15b97929a12a8b345581e8aed28f886814f99f8e0c04b5c7e0b4',
    root: [659, 696],
    peak: [501, 1, 3, 2, 32],
    ground: { overview: 'c0', ready: 'c0' },
    plan: { overviewRows: 26890, readyRows: 26890, readyVisible: 1, readyDetail: 'summary' },
    isometric: { overviewRows: 26889, readyRows: 26889, readyVisible: 1, readyDetail: 'summary' },
  },
  'balanced-50000': {
    sha256: 'bbab2b3bcb8e1e51c6dbd7bb5b89c27878c03d7ca5c9c6f10f35c572229fda74',
    root: [832, 472],
    peak: [348, 121, 3, 2, 32],
    ground: { overview: 'c0', ready: 'c0' },
    plan: { overviewRows: 18779, readyRows: 28214, readyVisible: 448, readyDetail: 'summary' },
    isometric: { overviewRows: 18778, readyRows: 27766, readyVisible: 448, readyDetail: 'summary' },
  },
  'balanced-100000': {
    sha256: '01ce8f1cff02c70f740ce69e01c1735cd9d0410ce57a07f40884f27a5ae73ed0',
    root: [1088, 600],
    peak: [50, 41, 3, 2, 32],
    ground: { overview: 'c0', ready: 'c0' },
    plan: { overviewRows: 34177, readyRows: 47908, readyVisible: 512, readyDetail: 'summary' },
    isometric: { overviewRows: 34176, readyRows: 47396, readyVisible: 512, readyDetail: 'summary' },
  },
  // In both Zipf layouts the sole child shares the root's entire ground.
  'zipf-50000': {
    sha256: '8e7306c2a2a45d38d0c96ed9c4c1400c3cf8e0f743afd6dcbf1cd83eb23c36ac',
    root: [469, 512],
    peak: [295, 15, 3, 1, 32],
    ground: { overview: 'c0', ready: 'c1' },
    plan: { overviewRows: 13609, readyRows: 15659, readyVisible: 16, readyDetail: 'summary' },
    isometric: { overviewRows: 13608, readyRows: 15643, readyVisible: 16, readyDetail: 'summary' },
  },
  'zipf-100000': {
    sha256: 'f0b71ae2ef264e380a0635d7abab1573623c4a0c1b7de61bf797082df2c26541',
    root: [471, 1156],
    peak: [203, 27, 3, 2, 32],
    ground: { overview: 'c0', ready: 'c1' },
    plan: { overviewRows: 27186, readyRows: 31896, readyVisible: 19, readyDetail: 'summary' },
    isometric: { overviewRows: 27185, readyRows: 31877, readyVisible: 19, readyDetail: 'summary' },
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
  target: { bounds: Bounds; address: unknown } | null;
  stage: string;
  stats: Pick<EngineStats, 'submittedInstances' | 'visibleInstances' | 'detail'>;
}

export function matchesOpening(
  { probed, surface, ground, root, target, stage, stats }: Observation,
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
      stats.detail === 'summary' &&
      stats.visibleInstances === 1 &&
      stats.submittedInstances === expected.overviewRows
    );
  }
  return (
    typeof target.address === 'object' &&
    target.address !== null &&
    stats.detail === expected.readyDetail &&
    stats.visibleInstances === expected.readyVisible &&
    stats.submittedInstances === expected.readyRows
  );
}
