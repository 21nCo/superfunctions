import { readFileSync } from 'node:fs';
import path from 'node:path';
import mapWorkspaces from '@npmcli/map-workspaces';

export function readNpmWorkspaceManifest(directory: string, rootDir: string): Record<string, unknown> | undefined {
  try {
    const manifest = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8')) as Record<string, unknown>;
    const config = manifest.workspaces;
    const workspaces = config && typeof config === 'object' && 'packages' in config ? config.packages : config;
    if (!Array.isArray(workspaces) || !workspaces.every(pattern => typeof pattern === 'string')) return undefined;

    const relative = path.relative(directory, rootDir).split(path.sep).join('/');
    // Supply only the known member to npm's synchronous matcher. Membership
    // uses the current manifest and works before npm has written a lockfile.
    const members = mapWorkspaces.virtual({
      cwd: directory,
      lockfile: {
        name: path.basename(directory),
        version: '0.0.0',
        lockfileVersion: 3,
        packages: { '': { workspaces, version: '0.0.0' }, [relative]: { version: '0.0.0' } },
      },
    });
    return [...members.values()].includes(rootDir) ? manifest : undefined;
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
