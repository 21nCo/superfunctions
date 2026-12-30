import { execFile } from 'node:child_process';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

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
      return git('cat-file', 'blob', `${mergeBase}:${path}`);
    };
  }

  // Keep deleted paths so an update can remove their baseline entries.
  return { files: new Set(`${paths}${untracked}`.split('\0').filter(Boolean)), messages, baseFile };
}
