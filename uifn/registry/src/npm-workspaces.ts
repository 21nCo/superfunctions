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
    if (relative.split('/').includes('node_modules')) return undefined;
    const inclusions: string[] = [];
    let exclusions: string[] = [];
    for (const pattern of workspaces) {
      if (typeof pattern !== 'string') continue;
      const prefix = /^!*/.exec(pattern)![0].length;
      const glob = pattern.slice(prefix).replace(/^(?:\.\/|\/)+/, '').replace(/\/$/, '');
      if (prefix % 2) exclusions.push(glob);
      else {
        // npm clears earlier exclusion patterns that match a later inclusion.
        exclusions = exclusions.filter(exclusion => !minimatch(glob, exclusion));
        inclusions.push(glob);
      }
    }
    const excluded = (value: string) => exclusions.some(pattern => minimatch(value, pattern));
    const included = !excluded(relative) && inclusions.some(pattern => !excluded(pattern) && minimatch(relative, pattern));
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
