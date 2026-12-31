import { execFile } from 'node:child_process';
import { realpath } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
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

export async function requireCompleteCheckout(cwd: string, missingBaseline?: string) {
  const options = { env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 64 * 1024 * 1024 };
  const root = await exec('git', ['rev-parse', '--show-toplevel'], { ...options, cwd })
    .then(({ stdout }) => stdout.replace(/\r?\n$/, ''))
    .catch(error => {
      if (error.code === 'ENOENT' || (error.code === 128 && error.stderr.includes('not a git repository'))) return;
      throw error;
    });
  const incomplete = new Error('Updating the lint baseline requires a complete Git checkout.');
  async function check(directory: string, prefix: string[] = []) {
    const { stdout } = await exec('git', [...prefix, 'ls-files', '-t', '--stage', '-z'], { ...options, cwd: directory });
    for (const entry of stdout.split('\0')) {
      if (entry.startsWith('S ')) throw incomplete;
      if (entry.slice(2, 9) !== '160000 ') continue;
      const submodule = join(directory, entry.slice(entry.indexOf('\t') + 1));
      if (!await fileStat(join(submodule, '.git'))) throw incomplete;
      await check(submodule, ['--git-dir=.git', '--work-tree=.']);
    }
  }
  if (root === undefined) return;
  await check(root);
  if (missingBaseline !== undefined) {
    const path = relativePath(cwd, missingBaseline);
    const pathspec = `:(literal)${path}`;
    const { stdout } = await exec('git', ['ls-files', '-z', '--', pathspec], { ...options, cwd });
    if (stdout.split('\0').includes(path)) {
      const quoted = `'${pathspec.replaceAll("'", "'\\''")}'`;
      throw new Error(`The saved lint baseline is missing. Run git restore -- ${quoted} to recover it.`);
    }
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
