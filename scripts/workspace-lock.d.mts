interface PackageDependencies {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

export interface PnpmLock {
  importers: Record<string, unknown>;
}

export interface PnpmPackageGraph {
  packages: Record<string, PackageDependencies & { targets: Record<string, string> }>;
}

export function readPnpmLock(root: string): PnpmLock;
export function pnpmPackageGraph(lock: PnpmLock): PnpmPackageGraph;
