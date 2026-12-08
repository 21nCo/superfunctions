import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const resolveWorkspaceMatcher = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);
const npmWorkspaceProbe = `
  const mapWorkspaces = require(process.argv[1]);
  const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  async function findMember() {
    for (const [index, project] of input.projects.entries()) {
      const members = await mapWorkspaces({ cwd: project.directory, pkg: { workspaces: project.workspaces } });
      const member = [...members].find(([, directory]) => directory === input.member);
      if (member) return { index, memberName: member[0] };
    }
    return null;
  }
  findMember().then(member => {
    process.stdout.write(JSON.stringify(member));
  }, error => {
    process.stderr.write(error.message);
    process.exitCode = 1;
  });
`;

export interface NpmWorkspace {
  directory: string;
  manifest: Record<string, unknown>;
  memberName: string;
}

function readWorkspaceManifest(directory: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'workspaces' in parsed) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Unreadable workspace metadata cannot establish membership.
  }
}

export function findNpmWorkspace(rootDir: string, eligible?: (directory: string) => boolean): NpmWorkspace | undefined {
  const projects: Array<{ directory: string; manifest: Record<string, unknown> }> = [];
  for (let directory = rootDir; directory !== path.dirname(directory); ) {
    directory = path.dirname(directory);
    if (eligible && !eligible(directory)) continue;
    const manifest = readWorkspaceManifest(directory);
    if (manifest) projects.push({ directory, manifest });
  }
  if (!projects.length) return undefined;

  // Run npm's asynchronous filesystem matcher once for the synchronous planner.
  try {
    const probeArgs = ['--input-type=commonjs', '-e', npmWorkspaceProbe, resolveWorkspaceMatcher.resolve('@npmcli/map-workspaces')];
    const output = execFileSync(process.execPath, probeArgs, {
      input: JSON.stringify({ member: rootDir, projects: projects.map(({ directory, manifest }) => ({ directory, workspaces: manifest.workspaces })) }),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 30_000,
    });
    const member: unknown = JSON.parse(output);
    if (member === null) return undefined;
    if (typeof member !== 'object' || !('index' in member) || typeof member.index !== 'number' || !Number.isInteger(member.index) ||
        !('memberName' in member) || typeof member.memberName !== 'string' || !projects[member.index]) {
      throw new Error('Invalid npm workspace response.');
    }
    return { ...projects[member.index], memberName: member.memberName };
  } catch (cause) {
    throw Object.assign(new Error(`Could not determine npm workspace membership for ${rootDir}.`, { cause }), {
      code: 'UIFN_REGISTRY_WORKSPACE_INVALID',
    });
  }
}
