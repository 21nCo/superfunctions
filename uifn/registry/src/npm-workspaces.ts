import { readFileSync } from 'node:fs';
import path from 'node:path';
import { minimatch } from 'minimatch';

export function readNpmWorkspaceManifest(directory: string, rootDir: string): Record<string, unknown> | undefined {
  try {
    const manifest = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8')) as Record<string, unknown>;
    const config = manifest.workspaces;
    const workspaces = config && typeof config === 'object' && 'packages' in config ? config.packages : config;
    if (!Array.isArray(workspaces)) return undefined;

    const relative = path.relative(directory, rootDir).split(path.sep).join('/');
    let included = false;
    for (const pattern of workspaces) {
      if (typeof pattern !== 'string') continue;
      const prefix = /^!*/.exec(pattern)![0].length;
      const glob = pattern.slice(prefix).replace(/^(?:\.\/|\/)+/, '').replace(/\/$/, '');
      if (minimatch(relative, glob)) included = prefix % 2 === 0;
    }
    return included ? manifest : undefined;
  } catch {
    // Unreadable workspace metadata cannot establish membership.
    return undefined;
  }
}

export function findNpmWorkspaceManifest(rootDir: string): Record<string, unknown> | undefined {
  let directory = rootDir;
  while (true) {
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    const manifest = readNpmWorkspaceManifest(parent, rootDir);
    if (manifest) return manifest;
    directory = parent;
  }
}
