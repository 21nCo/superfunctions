import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const resolveWorkspaceMatcher = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);
const npmWorkspaceProbe = `
  const fs = require('node:fs');
  const path = require('node:path');
  const mapWorkspaces = require(process.argv[1]);
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  async function findMember() {
    for (const [index, project] of input.projects.entries()) {
      let cwd = project.directory;
      let target = input.member;
      if (input.plannedDirectory) {
        cwd = path.join(input.plannedDirectory, String(index));
        target = path.join(cwd, path.relative(project.directory, input.member));
        fs.mkdirSync(target, { recursive: true });
        fs.writeFileSync(path.join(target, 'package.json'), '{"name":"uifn-planned-workspace-member"}');
      }
      const members = await mapWorkspaces({ cwd, pkg: { workspaces: project.workspaces } });
      const member = [...members].find(([, directory]) => path.resolve(directory) === target);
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
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'workspaces' in parsed && parsed.workspaces) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Unreadable workspace metadata cannot establish membership.
  }
}

interface WorkspaceSearchOptions {
  eligible?: (directory: string) => boolean;
  includePlannedMember?: boolean;
}

export function findNpmWorkspace(rootDir: string, options: WorkspaceSearchOptions = {}): NpmWorkspace | undefined {
  const projects: Array<{ directory: string; manifest: Record<string, unknown> }> = [];
  for (let directory = rootDir; directory !== path.dirname(directory); ) {
    directory = path.dirname(directory);
    if (options.eligible && !options.eligible(directory)) continue;
    const manifest = readWorkspaceManifest(directory);
    if (manifest) projects.push({ directory, manifest });
  }
  if (!projects.length) return undefined;

  // Run npm's asynchronous filesystem matcher once for the synchronous planner.
  try {
    const probeArgs = ['--input-type=commonjs', '-e', npmWorkspaceProbe, resolveWorkspaceMatcher.resolve('@npmcli/map-workspaces')];
    const plannedMember = options.includePlannedMember && !existsSync(path.join(rootDir, 'package.json'));
    // Check prospective members with npm's filesystem matcher without touching the project.
    const plannedDirectory = plannedMember ? mkdtempSync(path.resolve(tmpdir(), 'uifn-planned-workspace-')) : undefined;
    let output: string;
    try {
      output = execFileSync(process.execPath, probeArgs, {
        input: JSON.stringify({ member: rootDir, plannedDirectory, projects: projects.map(({ directory, manifest }) => ({ directory, workspaces: manifest.workspaces })) }),
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 30_000,
      });
    } finally {
      if (plannedDirectory) rmSync(plannedDirectory, { recursive: true, force: true });
    }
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
