import fs, { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addArtifact } from '../add';
import { checksumContent } from '../lockfile';
import { commitTransaction, type TransactionChange } from '../transaction';

const INTERRUPTED = { code: 'UIFN_REGISTRY_TRANSACTION_INTERRUPTED' };

let base: string;
let rootDir: string;
let outside: string;

beforeEach(() => {
  base = mkdtempSync(path.join(os.tmpdir(), 'uifn-rollback-'));
  rootDir = path.join(base, 'project');
  outside = path.join(base, 'outside');
  mkdirSync(rootDir);
  mkdirSync(outside);
});

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  rmSync(base, { recursive: true, force: true });
});

const inProject = (relative: string) => path.join(rootDir, relative);

function seed(relative: string, contents: string): void {
  mkdirSync(path.dirname(inProject(relative)), { recursive: true });
  writeFileSync(inProject(relative), contents);
}

function change(operation: TransactionChange['operation'], relative: string, before = ''): TransactionChange {
  return {
    path: relative,
    operation,
    ...(operation === 'create' ? {} : { expectedSha256: checksumContent(before) }),
    ...(operation === 'delete' ? {} : { contents: `new ${relative}\n` }),
  };
}

/** Every entry under the project with its type, mode and contents. */
function tree(): string[] {
  return (readdirSync(rootDir, { recursive: true }) as string[]).sort().map((name) => {
    const stat = lstatSync(inProject(name));
    return `${name} ${stat.mode.toString(8)} ${stat.isFile() ? readFileSync(inProject(name), 'utf8') : ''}`;
  });
}

const stagingLeft = () => readdirSync(rootDir).filter((name) => name.startsWith('.uifn-stage-'));

/** Runs `tamper` right after the commit renames its staged file onto `relative`, before the injected failure. */
function afterWriting(relative: string, tamper: () => void): void {
  let done = false;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    renameOriginal(from, to);
    if (!done && to === inProject(relative)) {
      done = true;
      tamper();
    }
  });
  syncBuiltinESMExports();
}
const renameOriginal = renameSync.bind(fs);
const linkOriginal = linkSync.bind(fs);

/** Fails like a mounted directory at `mount`: no link or rename crosses its edge. */
function mountAt(mount: string): void {
  const inside = (file: unknown) => String(file).startsWith(`${inProject(mount)}${path.sep}`);
  const refuse = (from: unknown, to: unknown) => {
    if (inside(from) !== inside(to)) throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
  };
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { refuse(from, to); renameOriginal(from, to); });
  vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => { refuse(from, to); linkOriginal(from, to); });
  syncBuiltinESMExports();
}

describe('transaction rollback', () => {
  it.each([1, 2, 3, 4])('restores the project exactly when interrupted after %i writes', (faultAfterWrites) => {
    seed('src/keep.ts', 'old keep\n');
    seed('src/drop.ts', 'old drop\n');
    chmodSync(inProject('src/keep.ts'), 0o750);
    mkdirSync(inProject('empty'));
    const before = tree();
    const result = commitTransaction({ rootDir, changes: [
      change('update', 'src/keep.ts', 'old keep\n'),
      change('delete', 'src/drop.ts', 'old drop\n'),
      change('create', 'empty/nested/one.ts'),
      change('create', 'empty/nested/deep/two.ts'),
    ] }, { faultAfterWrites });
    expect(result).toMatchObject({ ok: false, committed: [], rolledBack: true, error: INTERRUPTED });
    expect(result).not.toHaveProperty('notRestored');
    expect(tree()).toEqual(before);
  });

  it.each([
    ['updated', 'update'],
    ['created', 'create'],
  ] as const)('leaves an outside file alone when an %s target became a symlink to it', (_label, operation) => {
    const secret = path.join(outside, 'file.txt');
    writeFileSync(secret, 'outside\n');
    seed('src/first.ts', 'old first\n');
    if (operation === 'update') seed('src/target.ts', 'old target\n');
    afterWriting('src/target.ts', () => {
      unlinkSync(inProject('src/target.ts'));
      symlinkSync(secret, inProject('src/target.ts'));
    });
    const result = commitTransaction({ rootDir, changes: [
      change('update', 'src/first.ts', 'old first\n'),
      change(operation, 'src/target.ts', 'old target\n'),
    ] }, { faultAfterWrites: 2 });
    expect(result).toMatchObject({ ok: false, rolledBack: false, notRestored: ['src/target.ts'], error: INTERRUPTED });
    expect(readFileSync(secret, 'utf8')).toBe('outside\n');
    expect(lstatSync(inProject('src/target.ts')).isSymbolicLink()).toBe(true);
    expect(readFileSync(inProject('src/first.ts'), 'utf8')).toBe('old first\n');
    expect(stagingLeft()).toEqual([]);
  });

  it('leaves outside files and directories alone when a parent became a symlink', () => {
    mkdirSync(path.join(outside, 'nested'));
    writeFileSync(path.join(outside, 'made.ts'), 'outside\n');
    afterWriting('lib/nested/empty.ts', () => {
      rmSync(inProject('lib'), { recursive: true });
      symlinkSync(outside, inProject('lib'));
    });
    const result = commitTransaction({ rootDir, changes: [
      change('create', 'lib/made.ts'),
      change('create', 'lib/nested/empty.ts'),
    ] }, { faultAfterWrites: 2 });
    expect(result).toMatchObject({ ok: false, rolledBack: false, error: INTERRUPTED });
    expect([...result.notRestored!].sort()).toEqual(['lib/made.ts', 'lib/nested/empty.ts']);
    expect(readFileSync(path.join(outside, 'made.ts'), 'utf8')).toBe('outside\n');
    expect(existsSync(path.join(outside, 'nested'))).toBe(true);
    expect(stagingLeft()).toEqual([]);
  });

  it('does not stage restores through a staging directory that became a symlink', () => {
    seed('src/target.ts', 'old target\n');
    afterWriting('src/target.ts', () => {
      const stage = inProject(stagingLeft()[0]);
      rmSync(stage, { recursive: true });
      symlinkSync(outside, stage);
    });
    const result = commitTransaction({ rootDir, changes: [change('update', 'src/target.ts', 'old target\n')] }, { faultAfterWrites: 1 });
    expect(result).toMatchObject({ ok: false, rolledBack: false, notRestored: ['src/target.ts'] });
    expect(readdirSync(outside)).toEqual([]);
    expect(stagingLeft()).toEqual([]);
  });

  it('runs the remaining restores and removes staging when one restore throws', () => {
    for (const name of ['a', 'b', 'c']) seed(`src/${name}.ts`, `old ${name}\n`);
    // A directory cannot be replaced by renaming a file over it, so this restore throws.
    afterWriting('src/c.ts', () => {
      unlinkSync(inProject('src/b.ts'));
      mkdirSync(inProject('src/b.ts'));
    });
    const result = commitTransaction({ rootDir, changes: ['a', 'b', 'c'].map((name) => change('update', `src/${name}.ts`, `old ${name}\n`)) }, { faultAfterWrites: 3 });
    expect(result).toMatchObject({ ok: false, rolledBack: false, notRestored: ['src/b.ts'], error: INTERRUPTED });
    expect(readFileSync(inProject('src/a.ts'), 'utf8')).toBe('old a\n');
    expect(readFileSync(inProject('src/c.ts'), 'utf8')).toBe('old c\n');
    expect(statSync(inProject('src/b.ts')).isDirectory()).toBe(true);
    expect(stagingLeft()).toEqual([]);
  });

  it.each(['delete', 'update'] as const)('refuses to %s a file on another filesystem before touching it', (operation) => {
    seed('src/first.ts', 'old first\n');
    seed('mounted/file.ts', 'old mounted\n');
    const before = tree();
    mountAt('mounted');
    const result = commitTransaction({ rootDir, changes: [
      change('delete', 'src/first.ts', 'old first\n'),
      change(operation, 'mounted/file.ts', 'old mounted\n'),
    ] });
    expect(result).toMatchObject({ ok: false, committed: [], rolledBack: true, error: { code: 'EXDEV' } });
    expect(tree()).toEqual(before);
  });

  it.each([true, false])('restores the original files themselves without writing anything (hard links: %s)', (hardLinks) => {
    seed('src/keep.ts', 'old keep\n');
    seed('src/drop.ts', 'old drop\n');
    chmodSync(inProject('src/keep.ts'), 0o4750);
    const before = tree();
    const inodes = () => ['src/keep.ts', 'src/drop.ts'].map((name) => lstatSync(inProject(name)).ino);
    const originals = inodes();
    const noSpace = () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); };
    afterWriting('src/keep.ts', () => {
      vi.spyOn(fs, 'writeFileSync').mockImplementation(noSpace);
      vi.spyOn(fs, 'mkdtempSync').mockImplementation(noSpace);
      syncBuiltinESMExports();
    });
    if (!hardLinks) {
      vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); });
      syncBuiltinESMExports();
    }
    const result = commitTransaction({ rootDir, changes: [
      change('delete', 'src/drop.ts', 'old drop\n'),
      change('update', 'src/keep.ts', 'old keep\n'),
    ] }, { faultAfterWrites: 2 });
    expect(result).toMatchObject({ ok: false, rolledBack: true, error: INTERRUPTED });
    expect(inodes()).toEqual(originals);
    expect(tree()).toEqual(before);
  });

  it.each([true, false])('restores an update whose own write fails (hard links: %s)', (hardLinks) => {
    seed('src/keep.ts', 'old keep\n');
    const before = tree();
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === inProject('src/keep.ts') && String(from).includes(`${path.sep}new${path.sep}`)) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      renameOriginal(from, to);
    });
    if (!hardLinks) vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); });
    syncBuiltinESMExports();
    const result = commitTransaction({ rootDir, changes: [change('update', 'src/keep.ts', 'old keep\n')] });
    expect(result).toMatchObject({ ok: false, rolledBack: true, error: { code: 'EIO' } });
    expect(tree()).toEqual(before);
  });

  it('passes the paths that were not restored on to the add result', () => {
    writeFileSync(inProject('package.json'), '{"name":"consumer","private":true}\n');
    const target = 'components/uifn/react/button.ts';
    const secret = path.join(outside, 'file.txt');
    writeFileSync(secret, 'outside\n');
    afterWriting(target, () => {
      unlinkSync(inProject(target));
      symlinkSync(secret, inProject(target));
    });
    const writes = addArtifact({ rootDir, artifact: 'button', framework: 'react', dryRun: true }).plan!.files.filter((file) => file.operation !== 'unchanged').length;
    const result = addArtifact({ rootDir, artifact: 'button', framework: 'react', faultAfterWrites: writes });
    expect(result).toMatchObject({ ok: false, rolledBack: false, notRestored: [target] });
    expect(readFileSync(secret, 'utf8')).toBe('outside\n');
  });
});
