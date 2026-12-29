import fs, { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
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
  beforeRename = undefined;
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

/** Lets a test refuse a rename that `afterWriting` would pass on. */
let beforeRename: ((to: string) => void) | undefined;

/** Runs `tamper` right after the commit renames its staged file onto `relative`, before the injected failure. */
function afterWriting(relative: string, tamper: () => void): void {
  let done = false;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    beforeRename?.(String(to));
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

  it.each([
    ['rollback', 1],
    ['successful commit', undefined],
  ] as const)('skips staging cleanup through a symlinked project root after %s', (_phase, faultAfterWrites) => {
    const target = 'src/target.ts';
    seed(target, 'old target\n');
    const remove = vi.spyOn(fs, 'rmSync');
    const movedProject = path.join(base, 'moved-project');
    let stage = '';
    afterWriting(target, () => {
      [stage] = stagingLeft();
      renameOriginal(rootDir, movedProject);
      symlinkSync(outside, rootDir);
    });
    const result = commitTransaction({ rootDir, changes: [change('update', target, 'old target\n')] }, { faultAfterWrites });
    expect(remove).not.toHaveBeenCalled();
    expect(readdirSync(movedProject)).toContain(stage);
    if (faultAfterWrites) {
      expect(result).toMatchObject({ ok: false, rolledBack: false, notRestored: [target, stage], error: INTERRUPTED });
    } else {
      expect(result).toMatchObject({ ok: true, committed: [target], rolledBack: false, stagingLeft: stage });
    }
  });

  it.each([1, undefined])('leaves staging alone when an ancestor redirects the project (fault: %s)', (faultAfterWrites) => {
    const ancestor = path.join(base, 'ancestor');
    mkdirSync(ancestor);
    rootDir = path.join(ancestor, 'project');
    mkdirSync(rootDir);
    mkdirSync(path.join(outside, 'project'));
    const target = 'target.ts';
    seed(target, 'old target\n');
    const remove = vi.spyOn(fs, 'rmSync').mockImplementation(() => {});
    let stage = '';
    afterWriting(target, () => {
      [stage] = stagingLeft();
      mkdirSync(path.join(outside, 'project', stage));
      renameOriginal(ancestor, path.join(base, 'moved-ancestor'));
      symlinkSync(outside, ancestor);
    });
    const result = commitTransaction({ rootDir, changes: [change('update', target, 'old target\n')] }, { faultAfterWrites });
    expect(remove).not.toHaveBeenCalled();
    expect(result).toMatchObject(faultAfterWrites
      ? { ok: false, rolledBack: false, notRestored: [target, stage], error: INTERRUPTED }
      : { ok: true, committed: [target], stagingLeft: stage });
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

  /** Commits one update and one delete, and makes the restore of both fail or be skipped. */
  function commitWithBlockedRestores(blocked: 'fails' | 'is skipped') {
    seed('src/keep.ts', 'old keep\n');
    seed('lib/drop.ts', 'old drop\n');
    afterWriting('src/last.ts', () => {
      if (blocked === 'fails') {
        // A directory at the target makes the rename of the original throw.
        unlinkSync(inProject('src/keep.ts'));
        for (const name of ['src/keep.ts', 'lib/drop.ts']) mkdirSync(inProject(name));
      } else {
        for (const name of ['src', 'lib']) {
          rmSync(inProject(name), { recursive: true });
          symlinkSync(outside, inProject(name));
        }
      }
    });
    return commitTransaction({ rootDir, changes: [
      change('update', 'src/keep.ts', 'old keep\n'),
      change('delete', 'lib/drop.ts', 'old drop\n'),
      change('create', 'src/last.ts'),
    ] }, { faultAfterWrites: 3 });
  }
  const keptFolders = () => readdirSync(rootDir).filter((name) => name.startsWith('.uifn-kept-'));

  it.each(['fails', 'is skipped'] as const)('keeps the originals of an update and a delete when their restore %s', (blocked) => {
    const result = commitWithBlockedRestores(blocked);
    expect(result).toMatchObject({ ok: false, rolledBack: false, error: INTERRUPTED });
    const [folder, ...others] = keptFolders();
    expect(others).toEqual([]);
    expect(result.error!.message).toContain(folder);
    expect(result.notRestored).toEqual(expect.arrayContaining(['src/keep.ts', 'lib/drop.ts']));
    expect(result.notRestored).not.toContain(folder);
    expect(readFileSync(inProject(`${folder}/src/keep.ts`), 'utf8')).toBe('old keep\n');
    expect(readFileSync(inProject(`${folder}/lib/drop.ts`), 'utf8')).toBe('old drop\n');
    expect(readdirSync(outside)).toEqual([]);
    expect(stagingLeft()).toEqual([]);
  });

  // Rollback works backwards, so the deleted file is moved first.
  it.each([
    ['the folder cannot be made', []],
    ['the first move fails', []],
    ['the second move fails', ['lib/drop.ts']],
  ])('keeps staging and lists it when %s', (reason, movedOut) => {
    const refuse = () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
    const makeTemporary = mkdtempSync.bind(fs);
    vi.spyOn(fs, 'mkdtempSync').mockImplementation(((prefix: string) => {
      if (reason === 'the folder cannot be made' && prefix.includes('.uifn-kept-')) refuse();
      return makeTemporary(prefix);
    }) as typeof mkdtempSync);
    let moves = 0;
    beforeRename = (to) => {
      if (!to.includes('.uifn-kept-')) return;
      moves += 1;
      if (moves === (reason === 'the first move fails' ? 1 : 2)) refuse();
    };
    const result = commitWithBlockedRestores('fails');
    const [stage] = stagingLeft();
    const folders = keptFolders();
    expect(result).toMatchObject({ ok: false, rolledBack: false, error: INTERRUPTED });
    expect(result.notRestored).toEqual(expect.arrayContaining(['src/keep.ts', 'lib/drop.ts', stage]));
    expect(folders).toHaveLength(movedOut.length);
    for (const name of [stage, ...folders]) expect(result.error!.message).toContain(name);
    for (const name of movedOut) expect(readFileSync(inProject(`${folders[0]}/${name}`), 'utf8')).toBe('old drop\n');
    const staged = readdirSync(inProject(`${stage}/old`)).map((name) => readFileSync(inProject(`${stage}/old/${name}`), 'utf8'));
    expect(staged.sort()).toEqual(movedOut.length > 0 ? ['old keep\n'] : ['old drop\n', 'old keep\n']);
  });

  it('keeps a directory that took the place of staging', () => {
    seed('src/target.ts', 'old target\n');
    let stage = '';
    afterWriting('src/target.ts', () => {
      [stage] = stagingLeft();
      renameOriginal(inProject(stage), path.join(base, 'moved-stage'));
      seed(`${stage}/mine.txt`, 'mine\n');
    });
    const result = commitTransaction({ rootDir, changes: [change('update', 'src/target.ts', 'old target\n')] }, { faultAfterWrites: 1 });
    expect(result).toMatchObject({ ok: false, rolledBack: false, notRestored: ['src/target.ts', stage] });
    expect(result.error!.message).toContain('were not found');
    expect(readFileSync(inProject(`${stage}/mine.txt`), 'utf8')).toBe('mine\n');
  });

  it('skips reading backups when staging has been replaced', () => {
    const target = 'src/target.ts';
    seed(target, 'old target\n');
    const stat = vi.spyOn(fs, 'lstatSync');
    let stage = '';
    afterWriting(target, () => {
      [stage] = stagingLeft();
      renameOriginal(inProject(stage), path.join(base, 'moved-stage'));
      mkdirSync(inProject(stage));
      stat.mockClear();
    });

    const result = commitTransaction({ rootDir, changes: [change('update', target, 'old target\n')] }, { faultAfterWrites: 1 });

    expect(result).toMatchObject({ ok: false, rolledBack: false, notRestored: [target, stage], error: INTERRUPTED });
    expect(stat.mock.calls.some(([file]) => String(file).startsWith(`${inProject(stage)}${path.sep}`))).toBe(false);
  });

  it('refuses to restore or recover files from a replacement backup directory', () => {
    const target = 'src/target.ts';
    seed(target, 'old target\n');
    const movedOriginals = path.join(base, 'moved-originals');
    let stage = '';
    afterWriting(target, () => {
      [stage] = stagingLeft();
      renameOriginal(inProject(`${stage}/old`), movedOriginals);
      seed(`${stage}/old/0`, 'unrelated file\n');
    });

    const result = commitTransaction({ rootDir, changes: [change('update', target, 'old target\n')] }, { faultAfterWrites: 1 });

    expect(result).toMatchObject({ ok: false, rolledBack: false, notRestored: [target, stage], error: INTERRUPTED });
    expect(result.error!.message).toContain('were not found');
    expect(readFileSync(inProject(target), 'utf8')).toBe(`new ${target}\n`);
    expect(readFileSync(inProject(`${stage}/old/0`), 'utf8')).toBe('unrelated file\n');
    expect(readFileSync(path.join(movedOriginals, '0'), 'utf8')).toBe('old target\n');
    expect(keptFolders()).toEqual([]);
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

  it.each([true, false])('restores the originals without writing anything (hard links: %s)', (hardLinks) => {
    seed('src/keep.ts', 'old keep\n');
    seed('src/drop.ts', 'old drop\n');
    chmodSync(inProject('src/keep.ts'), 0o4750);
    const before = tree();
    // Without hard links an update keeps a copy, so only the deleted file is the same inode again.
    const inodes = () => ['src/drop.ts', ...(hardLinks ? ['src/keep.ts'] : [])].map((name) => lstatSync(inProject(name)).ino);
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

  it('keeps every committed change when removing staging fails part-way', () => {
    seed('src/keep.ts', 'old keep\n');
    seed('src/drop.ts', 'old drop\n');
    const remove = rmSync.bind(fs);
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (!path.basename(String(target)).startsWith('.uifn-stage-')) return remove(target, options);
      remove(path.join(String(target), 'old'), { recursive: true });
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    });
    syncBuiltinESMExports();
    const result = commitTransaction({ rootDir, changes: [
      change('update', 'src/keep.ts', 'old keep\n'),
      change('delete', 'src/drop.ts', 'old drop\n'),
      change('create', 'src/made.ts'),
    ] });
    expect(result).toEqual({ ok: true, committed: ['src/keep.ts', 'src/drop.ts', 'src/made.ts'], rolledBack: false, stagingLeft: stagingLeft()[0] });
    expect(readFileSync(inProject('src/keep.ts'), 'utf8')).toBe('new src/keep.ts\n');
    expect(existsSync(inProject('src/drop.ts'))).toBe(false);
    expect(readFileSync(inProject('src/made.ts'), 'utf8')).toBe('new src/made.ts\n');
  });

  it.each(['no file may enter the directory', 'the original cannot be copied'])('never moves the original of an update without hard links when %s', (reason) => {
    seed('src/keep.ts', 'old keep\n');
    const before = tree();
    const refuse = () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
    vi.spyOn(fs, 'linkSync').mockImplementation(refuse);
    if (reason === 'the original cannot be copied') vi.spyOn(fs, 'copyFileSync').mockImplementation(refuse);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.dirname(String(to)) === inProject('src')) refuse();
      renameOriginal(from, to);
    });
    syncBuiltinESMExports();
    const result = commitTransaction({ rootDir, changes: [change('update', 'src/keep.ts', 'old keep\n')] });
    expect(result).toMatchObject({ ok: false, committed: [], rolledBack: true, error: { code: 'EACCES' } });
    expect(tree()).toEqual(before);
  });

  it('names the directory when a created directory cannot be removed', () => {
    const removeDirectory = rmdirSync.bind(fs);
    vi.spyOn(fs, 'rmdirSync').mockImplementation((target, options) => {
      if (String(target).startsWith(inProject('lib'))) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      removeDirectory(target, options);
    });
    syncBuiltinESMExports();
    const result = commitTransaction({ rootDir, changes: [change('create', 'lib/nested/one.ts')] }, { faultAfterWrites: 1 });
    expect(result).toMatchObject({ ok: false, rolledBack: false, notRestored: ['lib/nested'], error: INTERRUPTED });
    expect(existsSync(inProject('lib/nested/one.ts'))).toBe(false);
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
