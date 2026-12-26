import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { advancePatterns, compilePattern, expandBraces, matchesFile, type PatternCursor } from './patterns.js';

const execFileAsync = promisify(execFile);
const filesystemMayFoldCase = process.platform === 'darwin' || process.platform === 'win32';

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

function unavailable(cause: unknown): boolean {
  return ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes((cause as NodeJS.ErrnoException).code ?? '');
}

function fileInfo(file: string) {
  return lstat(file).catch(cause => {
    if (unavailable(cause)) return null;
    throw cause;
  });
}

async function hasWorktreeMarker(directory: string): Promise<boolean> {
  if (process.env.GIT_DIR) return true;
  for (let dir = directory; ; dir = path.dirname(dir)) {
    try {
      await lstat(path.join(dir, '.git'));
      return true;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
    }
    if (dir === path.dirname(dir)) return false;
  }
}

interface GitInventory {
  root: string;
  paths: Set<string>;
  alternateSpellings: Map<string, string[]>;
}

function foldedPath(file: string): string {
  return file.normalize('NFC').toLowerCase();
}

/** null means the scan root is outside a Git worktree. */
async function gitPaths(cwd: string): Promise<GitInventory | null> {
  try {
    const { stdout } = await execFileAsync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd, env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 64 * 1024 * 1024,
    });
    const visible = new Set<string>();
    for (const item of stdout.split('\0')) {
      if (item === '') continue;
      // Git prints an untracked nested worktree as a single directory entry.
      const file = item.endsWith('/') ? item.slice(0, -1) : item;
      for (let name = file; name !== '.' && !visible.has(name); name = path.posix.dirname(name)) visible.add(name);
    }
    const alternateSpellings = new Map<string, string[]>();
    if (filesystemMayFoldCase) {
      for (const name of visible) {
        const folded = foldedPath(name);
        const alternatives = alternateSpellings.get(folded);
        if (alternatives) alternatives.push(name);
        else alternateSpellings.set(folded, [name]);
      }
    }
    return { root: cwd, paths: visible, alternateSpellings };
  } catch (cause) {
    const error = cause as NodeJS.ErrnoException & { stderr?: string };
    if (error.stderr?.includes('not a git repository (or any')) return null;
    if (error.code === 'ENOENT' && !await hasWorktreeMarker(await realpath(cwd))) return null;
    if (error.code === 'ENOENT') {
      throw new Error(`Git is required for file discovery in ${cwd}. Install Git and ensure it is on PATH.`, { cause });
    }
    const detail = error.stderr?.trim() || error.message;
    throw new Error(`Could not read the Git file inventory for ${cwd}. ${detail}`, { cause });
  }
}

async function hasAlternateGitPath(visible: GitInventory, relative: string): Promise<boolean> {
  if (!filesystemMayFoldCase) return false;
  const spellings = visible.alternateSpellings.get(foldedPath(relative));
  if (!spellings) return false;
  const actual = await fileInfo(path.join(visible.root, relative));
  if (!actual) return false;
  for (const spelling of spellings) {
    // Git can report a different case or Unicode normalization. Let the
    // filesystem confirm that its spelling names the same entry.
    const listed = await fileInfo(path.join(visible.root, spelling));
    if (listed?.dev === actual.dev && listed.ino === actual.ino) return true;
  }
  return false;
}

/** Start explicit paths outside cwd at their nearest literal directory, including absolute patterns. */
function searchRoots(cwd: string, patterns: readonly string[]): Map<string, PatternCursor[]> {
  const roots = new Map<string, PatternCursor[]>();
  for (const pattern of patterns) {
    if (pattern === '' || pattern.endsWith('/')) continue;
    const absolute = path.resolve(cwd, pattern);
    const relative = path.relative(cwd, absolute);
    let root = cwd;
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      const volume = path.parse(absolute).root;
      const parts = absolute.slice(volume.length).split(path.sep);
      const wildcard = parts.findIndex(part => /[*?]/.test(part));
      const depth = wildcard === -1 ? parts.length - 1 : wildcard;
      root = path.join(volume, ...parts.slice(0, depth));
    }
    const member = slash(path.relative(root, absolute));
    const first = slash(pattern).split('/')[0];
    const cursor = compilePattern(member, false, first !== '**');
    const group = roots.get(root);
    if (group) group.push(cursor);
    else roots.set(root, [cursor]);
  }
  return roots;
}

async function literalAliases(
  directory: string,
  candidates: readonly PatternCursor[],
  names: readonly string[],
): Promise<Map<string, Set<string>> | undefined> {
  if (!filesystemMayFoldCase) return;
  const aliases = new Map<string, Set<string>>();
  for (const { segments, literalPrefix, index } of candidates) {
    const literal = literalPrefix[index];
    const segment = segments[index];
    if (literal === undefined || segment === '**') continue;
    const name = names.includes(literal) ? literal : names.find(name => segment.test(name));
    if (name === undefined) continue;
    let spellings = aliases.get(name);
    if (spellings?.has(literal)) continue;
    if (name !== literal && !await fileInfo(path.join(directory, literal))) continue;
    if (!spellings) aliases.set(name, spellings = new Set());
    spellings.add(literal);
  }
  return aliases;
}

/** List absolute file paths, using Git's tracked and unignored inventory inside a worktree. */
export async function walkFiles(cwd: string, {
  patterns = DEFAULT_PATTERNS,
  exclude = DEFAULT_EXCLUDE,
}: WalkFilesOptions = {}): Promise<string[]> {
  const root = path.resolve(cwd);
  const relativeIgnore: PatternCursor[] = [];
  const absoluteIgnore: PatternCursor[] = [];
  for (const pattern of exclude.flatMap(pattern => [...expandBraces(pattern)])) {
    const group = path.isAbsolute(pattern) ? absoluteIgnore : relativeIgnore;
    group.push(compilePattern(slash(path.normalize(pattern)), true));
  }
  const files = new Set<string>();
  const inventories = new Map<string, Promise<GitInventory | null>>();

  function inventory(dir: string) {
    let cached = inventories.get(dir);
    if (!cached) {
      cached = gitPaths(dir);
      inventories.set(dir, cached);
    }
    return cached;
  }

  function matchExclusions(file: string, patterns: readonly PatternCursor[]) {
    let possible = patterns;
    for (const name of slash(file).split('/').filter(Boolean)) {
      possible = advancePatterns(possible, name, { dot: true });
      if (possible.length === 0) break;
    }
    return possible;
  }

  function exclusions(file: string) {
    return [
      ...matchExclusions(path.relative(root, file), relativeIgnore),
      ...matchExclusions(file, absoluteIgnore),
    ];
  }

  async function visit(
    directory: string,
    candidates: readonly PatternCursor[],
    inventoryRoot: string | null,
    prefix = '',
  ): Promise<void> {
    const directoryIgnored = exclusions(directory).some(({ segments, index }) =>
      segments.at(-1) === '**' && index >= segments.length - 1);
    if (directoryIgnored) return;

    const entries = await readdir(directory, { withFileTypes: true }).catch(cause => {
      if (unavailable(cause)) return [];
      throw cause;
    });
    if (entries.length === 0) return;
    const visible = inventoryRoot === null ? null : await inventory(inventoryRoot);
    const aliases = await literalAliases(directory, candidates, entries.map(entry => entry.name));
    for (const entry of entries) {
      const relative = prefix + entry.name;
      if (entry.name === '.git') continue;
      const literalSpellings = aliases?.get(entry.name);
      // Glob resolves literal prefixes before it reads directory entries.
      const file = path.join(directory, literalSpellings?.values().next().value ?? entry.name);
      const symlink = entry.isSymbolicLink();
      const next = advancePatterns(candidates, entry.name, { symlink, literalSpellings });
      if (next.length === 0) continue;
      if (visible && !visible.paths.has(relative) && !await hasAlternateGitPath(visible, relative)) continue;
      const descendants = next.filter(pattern => !matchesFile(pattern));
      if (!entry.isDirectory() && next.some(matchesFile) && !exclusions(file).some(matchesFile)) files.add(file);

      if (descendants.length === 0) continue;
      if (entry.isDirectory()) {
        if (await fileInfo(path.join(file, '.git'))) {
          // A submodule or nested repository has its own tracked and ignored paths.
          await visit(file, descendants, file);
        } else {
          await visit(file, descendants, visible ? inventoryRoot : null, relative + '/');
        }
      } else if (symlink) {
        if (visible === null) {
          await visit(file, descendants, null);
          continue;
        }
        // Git lists the link itself. Ask Git about its target before scanning the alias.
        const target = await realpath(file)
          .then(async resolved => {
            await access(resolved, constants.X_OK);
            return resolved;
          })
          .catch(cause => {
            if (unavailable(cause)) return null;
            throw cause;
          });
        if (target) await visit(file, descendants, target);
      }
    }
  }

  for (const [directory, group] of searchRoots(root, patterns.flatMap(pattern => [...expandBraces(pattern)]))) {
    await visit(directory, group, directory);
  }
  return [...files].sort();
}
