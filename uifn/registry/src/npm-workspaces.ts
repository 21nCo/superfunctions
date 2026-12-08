import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const resolveWorkspaceMatcher = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);
const npmWorkspaceProbe = `
  const mapWorkspaces = require(process.argv[1]);
  const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  mapWorkspaces({ cwd: input.directory, pkg: { workspaces: input.workspaces } }).then(members => {
    const member = [...members].find(([, directory]) => directory === input.member);
    process.stdout.write(JSON.stringify(member?.[0] ?? null));
  }, error => {
    process.stderr.write(error.message);
    process.exitCode = 1;
  });
`;

export interface NpmWorkspace {
  manifest: Record<string, unknown>;
  memberName: string;
}

export function readNpmWorkspace(directory: string, rootDir: string): NpmWorkspace | undefined {
  let manifest: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    manifest = parsed as Record<string, unknown>;
  } catch {
    // Unreadable workspace metadata cannot establish membership.
    return undefined;
  }
  if (manifest.workspaces === undefined) return undefined;

  // The registry's public planner is synchronous. Run npm's filesystem
  // matcher in a separate Node process to retain its real glob semantics.
  try {
    const probeArgs = ['--input-type=commonjs', '-e', npmWorkspaceProbe, resolveWorkspaceMatcher.resolve('@npmcli/map-workspaces')];
    const output = execFileSync(process.execPath, probeArgs, {
      input: JSON.stringify({ directory, member: rootDir, workspaces: manifest.workspaces }),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const memberName: unknown = JSON.parse(output);
    if (memberName === null) return undefined;
    if (typeof memberName !== 'string') throw new Error('Invalid npm workspace response.');
    return { manifest, memberName };
  } catch (cause) {
    throw Object.assign(new Error(`Could not determine npm workspace membership from ${path.join(directory, 'package.json')}.`, { cause }), {
      code: 'UIFN_REGISTRY_WORKSPACE_INVALID',
    });
  }
}

export function findNpmWorkspace(rootDir: string): NpmWorkspace | undefined {
  let directory = rootDir;
  while (true) {
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    const workspace = readNpmWorkspace(parent, rootDir);
    if (workspace) return workspace;
    directory = parent;
  }
}
