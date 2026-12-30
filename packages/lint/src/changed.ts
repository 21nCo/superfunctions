import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** Tracked paths relative to cwd, and commit bodies in ref..HEAD. */
export async function changedSince(cwd: string, ref: string) {
  const git = async (...args: string[]) => {
    const { stdout } = await exec('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  };
  const [base, head] = await Promise.all([ref, 'HEAD'].map(async rev =>
    (await git('rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`)).trim()));
  const mergeBase = (await git('merge-base', base, head)).trim();
  const [paths, messages] = await Promise.all([
    git('diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--relative', mergeBase, '--', '.'),
    git('log', '--no-notes', '--no-show-signature', '--format=%B', `${base}..${head}`, '--'),
  ]);
  // Keep deleted paths so an update can remove their baseline entries.
  return { files: new Set(paths.split('\0').filter(Boolean)), messages };
}
