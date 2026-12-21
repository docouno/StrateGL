import type { ViewMode } from 'strategl';

interface Probe {
  hit: { id: string } | null;
}

export function start(options: {
  hash: string;
  viewMode: ViewMode;
  maxInstances: number;
  peak: string;
  warm?: boolean;
}): Promise<{
  frames: { surface: { visible: boolean }; ground?: Probe; tower?: Probe }[];
  errors: string[];
}>;
