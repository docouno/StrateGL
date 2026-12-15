// Playwright matches absolute paths. Only inspect the final component and leave
// its default discovery patterns (including nested *.test.* files) intact.
const patterns = {
  benchmark: /(?:^|\/)workbench-benchmark\.spec\.ts$/,
  workbench: /(?:^|\/)workbench-(?!benchmark\.spec\.ts$)[^/]*$/,
  engine: /(?:^|\/)(?!workbench-)[^/]+$/,
};

export type Group = keyof typeof patterns;
export const groups = Object.keys(patterns) as Group[];

export function ignoredFiles(group: string | undefined) {
  if (!group) {
    return [];
  }
  if (!Object.hasOwn(patterns, group)) {
    throw new Error(`Unknown WebGL group: ${group}`);
  }
  return groups.filter((other) => other !== group).map((other) => patterns[other]);
}

export function inGroup(file: string, group: Group) {
  return patterns[group].test(file);
}
