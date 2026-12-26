import { execFile } from 'node:child_process';
import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { advancePatterns, compilePatterns, matchesFile, type PatternCursor } from './patterns.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_PATTERNS = ['src', 'lib', 'server', 'app'].map(dir => `${dir}/**/*.{ts,tsx,js,jsx,mjs}`);
export const DEFAULT_EXCLUDE = [
  '**/node_modules/**', '**/dist/**', '**/build/**', '**/.next/**',
  '**/*.test.*', '**/*.spec.*', '**/__tests__/**', '**/__mocks__/**',
];

export interface WalkFilesOptions {
  patterns?: readonly string[];
  exclude?: readonly string[];
}

function slash(file: string): string {
  return path.sep === '/' ? file : file.split(path.sep).join('/');
}

/** null means there is no Git inventory, so the filesystem supplies the candidates. */
async function gitPaths(cwd: string): Promise<Set<string> | null> {
  try {
    const { stdout } = await execFileAsync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd, env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 64 * 1024 * 1024,
    });
    const visible = new Set<string>();
    for (const file of stdout.split('\0')) {
      if (file === '' || file.endsWith('/')) continue;
      for (let name = file; name !== '.' && !visible.has(name); name = path.posix.dirname(name)) visible.add(name);
    }
    return visible;
  } catch (cause) {
    const error = cause as NodeJS.ErrnoException & { stderr?: string };
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.stderr?.includes('not a git repository (or any')) return null;
    throw error;
  }
}

function unavailable(cause: unknown): boolean {
  return ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes((cause as NodeJS.ErrnoException).code ?? '');
}

/** Start explicit paths outside cwd at their nearest literal directory, including absolute patterns. */
function searchRoots(cwd: string, patterns: readonly string[]): Map<string, string[]> {
  const roots = new Map<string, string[]>();
  for (const pattern of patterns) {
    if (pattern === '' || pattern.endsWith('/')) continue;
    const absolute = path.resolve(cwd, pattern);
    const relative = path.relative(cwd, absolute);
    let root = cwd;
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      const volume = path.parse(absolute).root;
      const parts = absolute.slice(volume.length).split(path.sep);
      const wildcard = parts.findIndex(part => /[*?{]/.test(part));
      const depth = wildcard === -1 ? parts.length - 1 : wildcard;
      root = path.join(volume, ...parts.slice(0, depth));
    }
    const member = slash(path.relative(root, absolute));
    const group = roots.get(root);
    if (group) group.push(member);
    else roots.set(root, [member]);
  }
  return roots;
}

/** List absolute file paths, using Git's tracked and unignored inventory inside a worktree. */
export async function walkFiles(cwd: string, {
  patterns = DEFAULT_PATTERNS,
  exclude = DEFAULT_EXCLUDE,
}: WalkFilesOptions = {}): Promise<string[]> {
  const root = path.resolve(cwd);
  const ignore = compilePatterns(exclude.map(pattern => slash(path.resolve(root, pattern))), true);
  const files = new Set<string>();
  const inventories = new Map<string, Promise<Set<string> | null>>();

  function inventory(dir: string) {
    let cached = inventories.get(dir);
    if (!cached) {
      cached = gitPaths(dir);
      inventories.set(dir, cached);
    }
    return cached;
  }

  function exclusions(file: string) {
    let possible = ignore;
    for (const name of slash(file).split('/').filter(Boolean)) {
      possible = advancePatterns(possible, name, { dot: true });
      if (possible.length === 0) break;
    }
    return possible;
  }

  async function visit(
    directory: string,
    candidates: readonly PatternCursor[],
    visible: Set<string> | null,
    prefix = '',
  ): Promise<void> {
    const directoryIgnored = exclusions(directory).some(({ segments, index }) =>
      segments.at(-1) === '**' && index >= segments.length - 1);
    if (directoryIgnored) return;

    const entries = await readdir(directory, { withFileTypes: true }).catch(cause => {
      if (unavailable(cause)) return [];
      throw cause;
    });
    for (const entry of entries) {
      const relative = prefix + entry.name;
      if (entry.name === '.git' || (visible && !visible.has(relative))) continue;
      const file = path.join(directory, entry.name);
      const symlink = entry.isSymbolicLink();
      const next = advancePatterns(candidates, entry.name, { symlink });
      const descendants = next.filter(pattern => !matchesFile(pattern));
      if (!entry.isDirectory() && next.some(matchesFile) && !exclusions(file).some(matchesFile)) files.add(file);

      if (descendants.length === 0) continue;
      if (entry.isDirectory()) {
        await visit(file, descendants, visible, relative + '/');
      } else if (symlink) {
        if (visible === null) {
          await visit(file, descendants, null);
          continue;
        }
        // Git lists the link itself. Ask Git about its target before scanning the alias.
        const target = await realpath(file).catch(cause => {
          if (unavailable(cause)) return null;
          throw cause;
        });
        if (target) await visit(file, descendants, await inventory(target));
      }
    }
  }

  for (const [directory, group] of searchRoots(root, patterns)) {
    await visit(directory, compilePatterns(group, false), await inventory(directory));
  }
  return [...files].sort();
}
