import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { advancePatterns, compilePattern, expandBraces, matchesFile, type PatternCursor } from './patterns.js';

export { readProjectSourceFile } from './metadata-read.mjs';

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

function matchPath(patterns: readonly PatternCursor[], file: string, dot = false) {
  let possible = patterns;
  for (const name of slash(file).split('/').filter(Boolean)) {
    possible = advancePatterns(possible, name, { dot });
    if (possible.length === 0) break;
  }
  return possible;
}

/** Match an absolute file path or a possible ancestor against relative project globs without reading the filesystem. */
export function createFileMatcher(cwd: string, patterns: readonly string[]) {
  const includes = patterns.flatMap(pattern => {
    const expanded = expandBraces(pattern);
    if (expanded.some(member => path.isAbsolute(member) || slash(member).split('/').includes('..'))) return [];
    return expanded.filter(member => member && !slash(member).endsWith('/'))
      .map(member => compilePattern(slash(path.normalize(member)), false));
  });
  return (file: string, { directory = false } = {}): boolean => {
    if (!path.isAbsolute(file)) return false;
    const relative = slash(path.relative(cwd, file));
    return relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('../')
      && matchPath(includes, relative).some(cursor => directory ? !matchesFile(cursor) : matchesFile(cursor));
  };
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

async function worktreeRoot(directory: string): Promise<string | null> {
  for (let dir = directory; ; dir = path.dirname(dir)) {
    try {
      await lstat(path.join(dir, '.git'));
      return dir;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
    }
    if (dir === path.dirname(dir)) return null;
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

async function independentGitEnvironment(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  if (!Object.keys(env).some(name => name.startsWith('GIT_'))) return env;

  // Drop hook variables tied to the parent repository. Command-scope config
  // still applies to child repositories, including settings like safe.directory.
  const probeEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('GIT_')));
  const { stdout } = await execFileAsync('git', ['rev-parse', '--local-env-vars'], { env: probeEnv });
  const localNames = new Set(stdout.trim().split(/\r?\n/));
  localNames.delete('GIT_CONFIG_COUNT');
  localNames.delete('GIT_CONFIG_PARAMETERS');
  return Object.fromEntries(Object.entries(env).filter(([name]) => !localNames.has(name)));
}

/** null means the scan root is outside a Git worktree. */
async function gitPaths(
  cwd: string,
  getEnv: () => NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>,
  useInheritedGitDir: boolean,
): Promise<GitInventory | null> {
  try {
    const { stdout } = await execFileAsync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd, env: await getEnv(), maxBuffer: 64 * 1024 * 1024,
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
    if (error.code === 'ENOENT') {
      if (!useInheritedGitDir && !await worktreeRoot(await realpath(cwd))) return null;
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

/** Group patterns by their full literal directory prefix, in first occurrence order. */
function searchRoots(cwd: string, patterns: readonly string[]) {
  const roots = new Map<string, { directory: string; candidates: PatternCursor[]; literalDepth: number }>();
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
    const wildcard = cursor.literals.indexOf(undefined);
    const literalDepth = wildcard === -1 ? Math.max(0, cursor.literals.length - 1) : wildcard;
    const prefix = path.join(root, ...member.split('/').slice(0, literalDepth));
    const group = roots.get(prefix);
    if (group) group.candidates.push(cursor);
    else roots.set(prefix, { directory: root, candidates: [cursor], literalDepth });
  }
  return roots.values();
}

async function literalAliases(
  directory: string,
  candidates: readonly PatternCursor[],
  names: readonly string[],
): Promise<Map<string, Set<string>> | undefined> {
  if (!filesystemMayFoldCase) return;
  const aliases = new Map<string, Set<string>>();
  for (const { literals, index } of candidates) {
    const literal = literals[index];
    if (literal === undefined) continue;
    const folded = foldedPath(literal);
    const name = names.includes(literal) ? literal : names.find(name => foldedPath(name) === folded);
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
  for (const pattern of exclude.flatMap(expandBraces)) {
    const group = path.isAbsolute(pattern) ? absoluteIgnore : relativeIgnore;
    group.push(compilePattern(slash(path.normalize(pattern)), true));
  }
  const files = new Set<string>();
  const inventories = new Map<string, Promise<GitInventory | null>>();
  const independentInventories = new Map<string, Promise<GitInventory | null>>();
  const gitEnv: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C' };
  let independentEnv: Promise<NodeJS.ProcessEnv> | undefined;

  interface DirectoryScan {
    directory: string;
    candidates: readonly PatternCursor[];
    inventoryRoot: string | null;
    independent?: boolean;
    prefix?: string;
  }

  function inventory(dir: string, independent: boolean) {
    const cache = independent ? independentInventories : inventories;
    let cached = cache.get(dir);
    if (!cached) {
      const getEnv = () => independent ? (independentEnv ??= independentGitEnvironment(gitEnv)) : gitEnv;
      cached = gitPaths(dir, getEnv, !independent && Boolean(gitEnv.GIT_DIR));
      cache.set(dir, cached);
    }
    return cached;
  }

  function exclusions(file: string) {
    return [
      ...matchPath(relativeIgnore, path.relative(root, file), true),
      ...matchPath(absoluteIgnore, file, true),
    ];
  }

  async function visit({
    directory,
    candidates,
    inventoryRoot,
    independent = false,
    prefix = '',
  }: DirectoryScan, children: DirectoryScan[]): Promise<void> {
    const directoryIgnored = exclusions(directory).some(({ segments, index }) =>
      segments.at(-1) === '**' && index >= segments.length - 1);
    if (directoryIgnored) return;

    const entries = await readdir(directory, { withFileTypes: true }).catch(cause => {
      if (unavailable(cause)) return [];
      throw cause;
    });
    if (entries.length === 0) return;
    const visible = inventoryRoot === null ? null : await inventory(inventoryRoot, independent);
    const aliases = await literalAliases(directory, candidates, entries.map(entry => entry.name));
    const spelling = (name: string) => aliases?.get(name)?.values().next().value ?? name;
    // PathScurry prepends directory entries, and Glob visits literal prefixes
    // in pattern order. Preserve both when discovery order decides schema output.
    entries.reverse();
    const literalOrder = new Map<string, number>();
    for (const { literals, index } of candidates) {
      const literal = literals[index];
      if (literal !== undefined && !literalOrder.has(literal)) literalOrder.set(literal, literalOrder.size);
    }
    if (literalOrder.size > 0) {
      const order = (name: string) => literalOrder.get(spelling(name)) ?? literalOrder.size;
      entries.sort((first, second) => order(first.name) - order(second.name));
    }
    for (const entry of entries) {
      const relative = prefix + entry.name;
      if (entry.name === '.git') continue;
      const literalSpellings = aliases?.get(entry.name);
      // Glob resolves literal runs as paths, keeping their spelling.
      const file = path.join(directory, spelling(entry.name));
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
          children.push({ directory: file, candidates: descendants, inventoryRoot: file, independent: true });
        } else {
          children.push({ directory: file, candidates: descendants, inventoryRoot: visible ? inventoryRoot : null,
            independent, prefix: relative + '/' });
        }
      } else if (symlink) {
        if (visible === null) {
          children.push({ directory: file, candidates: descendants, inventoryRoot: null });
          continue;
        }
        // Git lists the link itself. Ask Git about its target before scanning the alias.
        const target = await realpath(file)
          .then(async resolved => {
            if (!(await lstat(resolved)).isDirectory()) return null;
            await access(resolved, constants.X_OK);
            return resolved;
          })
          .catch(cause => {
            if (unavailable(cause)) return null;
            throw cause;
          });
        if (target) {
          const crossesWorktree = !independent &&
            await worktreeRoot(target) !== await worktreeRoot(await realpath(directory));
          children.push({ directory: file, candidates: descendants, inventoryRoot: target,
            independent: independent || crossesWorktree });
        }
      }
    }
  }

  // Walk the literal directories first, keeping their Git and exclusion checks.
  // Prefix depth must not change which search root emits its direct matches first.
  let pending: DirectoryScan[] = [];
  for (const { directory, candidates, literalDepth } of searchRoots(root, patterns.flatMap(expandBraces))) {
    let scan: DirectoryScan | undefined = { directory, candidates, inventoryRoot: directory };
    for (let depth = 0; scan && depth < literalDepth; depth++) {
      // All candidates in this group have the same literal directory at this depth.
      const children: DirectoryScan[] = [];
      await visit(scan, children);
      [scan] = children;
    }
    if (scan) pending.push(scan);
  }

  // Emit direct matches before descending. The CLI uses the first match
  // when multiple initializations generate the same output filename.
  while (pending.length > 0) {
    const children: DirectoryScan[] = [];
    for (const scan of pending) await visit(scan, children);
    pending = children;
  }
  return [...files];
}
