import { execFile } from 'node:child_process';
import { realpath } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { contains, relativePath } from './severity.js';

const exec = promisify(execFile);
const physicalPath = promisify(realpath.native);

export function resolveProjectPath(cwd: string, path: string, label: string): string {
  const file = resolve(cwd, path);
  if (file === resolve(cwd) || !contains(cwd, file)) throw new Error(`The ${label} must be a file within the project directory.`);
  return file;
}

export const BASELINE_FILE_ERROR = 'The lint baseline must resolve to a regular file within the project directory.';

export async function fileStat(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

function uniqueUnicodePaths(files: Iterable<string>) {
  const paths = new Map<string, string | undefined>();
  for (const file of new Set(files)) {
    const normalized = file.normalize('NFC');
    paths.set(normalized, paths.has(normalized) ? undefined : file);
  }
  return paths;
}

async function physicalPathWithMissingTail(file: string): Promise<string> {
  try {
    return await physicalPath(file);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    return join(await physicalPathWithMissingTail(dirname(file)), basename(file));
  }
}

export async function requireCompleteCheckout(cwd: string, missingBaseline?: string) {
  const options = { env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 64 * 1024 * 1024 };
  const root = await exec('git', ['rev-parse', '--show-toplevel'], { ...options, cwd })
    .then(({ stdout }) => stdout.replace(/\r?\n$/, ''))
    .catch(error => {
      if (error.code === 'ENOENT' || (error.code === 128 && error.stderr.includes('not a git repository'))) return;
      throw error;
    });
  if (root === undefined) return;
  const baselinePaths = missingBaseline === undefined ? [] : [
    join(await physicalPath(cwd), relativePath(cwd, missingBaseline)),
    await physicalPathWithMissingTail(missingBaseline),
  ];
  const incomplete = new Error('Updating the lint baseline requires a complete Git checkout.');
  let recovery: { directory: string; path: string } | undefined;
  async function check(directory: string, prefix: string[] = []) {
    const git = (...args: string[]) => exec('git', [...prefix, ...args], { ...options, cwd: directory });
    const { stdout } = await git('ls-files', '-t', '--stage', '-z');
    const config = async (name: string) => (await git('config', '--type=bool', '--default', 'false', '--get', name)).stdout.trim() === 'true';
    const [ignoreCase, precompose] = baselinePaths.length ? await Promise.all([
      config('core.ignoreCase'), process.platform === 'darwin' && config('core.precomposeUnicode'),
    ]) : [];
    const spelling = (path: string) => {
      const normalized = precompose ? path.normalize('NFC') : path;
      return ignoreCase ? normalized.toLowerCase() : normalized;
    };
    const expected = new Set(baselinePaths.map(spelling));
    for (const entry of stdout.split('\0')) {
      if (entry.startsWith('S ')) throw incomplete;
      const isSubmodule = entry.slice(2, 9) === '160000 ';
      if (!entry || (!isSubmodule && !expected.size)) continue;
      const path = entry.slice(entry.indexOf('\t') + 1);
      const absolute = join(directory, path);
      if (isSubmodule) {
        if (!await fileStat(join(absolute, '.git'))) throw incomplete;
        await check(absolute, ['--git-dir=.git', '--work-tree=.']);
      } else if (expected.has(spelling(absolute))) {
        recovery ??= { directory, path };
      }
    }
  }
  await check(await physicalPath(root));
  if (recovery) {
    const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
    const restore = `git -C ${quote(recovery.directory)} --literal-pathspecs restore -- ${quote(recovery.path)}`;
    throw new Error(`The saved lint baseline is missing. Run ${restore} to recover it.`);
  }
}

/** Git can precompose names even after the directory entry that supplied the baseline spelling is gone. */
export async function includeDeletedAliases(cwd: string, files: Set<string>, baselineFiles: Iterable<string>) {
  if (process.platform !== 'darwin' || files.size === 0) return;
  const { stdout } = await exec('git', ['config', '--type=bool', '--default', 'false', '--get', 'core.precomposeUnicode'], { cwd });
  if (stdout.trim() !== 'true') return;
  const changed = uniqueUnicodePaths(files);
  for (const [normalized, file] of uniqueUnicodePaths(baselineFiles)) {
    if (file === undefined || files.has(file)) continue;
    const alias = changed.get(normalized);
    const absolute = resolve(cwd, file);
    if (alias !== undefined && contains(cwd, absolute) &&
        !await fileStat(join(cwd, alias)) && !await fileStat(absolute)) files.add(file);
  }
}

/** Changed paths relative to cwd, and commit bodies in ref..HEAD. */
export async function changedSince(cwd: string, ref: string) {
  const git = async (...args: string[]) => {
    const { stdout } = await exec('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  };
  const [base, head] = await Promise.all([ref, 'HEAD'].map(async rev =>
    (await git('rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`)).trim()));
  const mergeBase = (await git('merge-base', base, head)).trim();
  const [paths, untracked, messages, prefix] = await Promise.all([
    git('diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--relative', mergeBase, '--', '.'),
    git('ls-files', '--others', '--exclude-standard', '-z', '--', '.'),
    git('log', '--no-notes', '--no-show-signature', '--format=%B', `${base}..${head}`, '--'),
    git('rev-parse', '--show-prefix'),
  ]);
  function baseFile(file: string) {
    const path = join(prefix.slice(0, -1), relative(cwd, file));
    if (path === '..' || path.startsWith('../')) return undefined;
    return async () => {
      const entry = await git('ls-tree', '--full-tree', '-z', mergeBase, '--', `:(top,literal)${path}`);
      if (!entry) return undefined;
      if (!/^100(?:644|755) blob /.test(entry)) throw new Error(BASELINE_FILE_ERROR);
      return git('cat-file', 'blob', `${mergeBase}:${path}`);
    };
  }

  // Keep deleted paths so an update can remove their baseline entries.
  const files = new Set(`${paths}${untracked}`.split('\0').filter(Boolean));
  if (process.platform === 'darwin' && files.size > 0) {
    const root = await physicalPath(cwd);
    const aliases = await Promise.all([...files].map(async file => {
      const physical = await physicalPath(join(root, file)).catch(() => undefined);
      if (!physical || !contains(root, physical)) return;
      const spelling = relative(root, physical);
      // Only add alternate filesystem spellings of the same path, never a symlink's unrelated target.
      return spelling.normalize('NFC').toLowerCase() === file.normalize('NFC').toLowerCase()
        ? spelling : undefined;
    }));
    for (const alias of aliases) if (alias !== undefined) files.add(alias);
  }
  return { files, messages, baseFile };
}
