import { rmSync } from 'node:fs';
import { link, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocalStorageAdapter } from './adapter.js';

const mount = vi.hoisted(() => ({
  root: '',
  /** Whether two names are one entry there; `same` is the file system's own rule. */
  same: (name: string, entry: string) => name.toLowerCase() === entry.toLowerCase(),
  fail: undefined as undefined | ((call: string, path: string) => string | undefined),
}));

// A Linux mount that ignores differences between names (a macOS folder in a
// container, SMB, exFAT, an ext4 casefold directory): every spelling opens the
// file, and realpath() answers with the caller's.
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const onDisk = async (call: string, path: string) => {
    const code = mount.fail?.(call, path);
    if (code) throw Object.assign(new Error(`${code}: ${call}`), { code });
    if (!mount.root || !path.startsWith(mount.root + sep)) return path;
    let real = mount.root;
    for (const name of path.slice(mount.root.length + 1).split(sep)) {
      const listed = await fs.readdir(real).catch(() => [] as string[]);
      real = join(real, listed.find((entry) => entry === name) ?? listed.find((entry) => mount.same(name, entry)) ?? `missing-${name.length}`);
    }
    return real;
  };
  return {
    ...fs,
    stat: async (path: string) => fs.stat(await onDisk('stat', path)),
    lstat: async (path: string, options?: object) => fs.lstat(await onDisk('lstat', path), options),
    readdir: async (path: string) => fs.readdir(await onDisk('readdir', path)),
    realpath: async (path: string) => {
      const real = await fs.realpath(await onDisk('realpath', path));
      return mount.root && path.startsWith(mount.root) ? path : real;
    },
  };
});

describe('a Linux mount that ignores letter case', () => {
  const platform = process.platform;
  const ignoringCase = mount.same;
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await realpath(await mkdtemp(join(tmpdir(), 'storage-mount-')));
    await mkdir(join(rootDir, 'external'));
    await writeFile(join(rootDir, 'external', 'a.txt'), 'content');
    mount.root = rootDir;
    Object.defineProperty(process, 'platform', { value: 'linux' });
  });

  afterEach(async () => {
    Object.defineProperty(process, 'platform', { value: platform });
    mount.root = '';
    mount.same = ignoringCase;
    mount.fail = undefined;
    await rm(rootDir, { recursive: true, force: true });
  });

  it.each(['external/a.txt', 'External/A.TXT', 'external//A.txt'])('reports the name on disk for %s', async (key) => {
    const adapter = createLocalStorageAdapter({ rootDir });
    expect(await adapter.statObject({ key })).toMatchObject({ key: 'external/a.txt', size: 7 });
  });

  it('names the directories on disk for a file that is not there yet', async () => {
    const adapter = createLocalStorageAdapter({ rootDir });
    await expect(adapter.statObject({ key: 'External/New.txt' })).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND', key: 'external/New.txt' });
  });

  // One-way upper cases: neither whole name in upper case is another spelling here.
  it.each([['Kap\u0131.txt', 'kap\u0131.txt'], ['Stra\u00dfe.txt', 'stra\u00dfe.txt'], ['\u0416\u0131', '\u0436\u0131']])('reports %s for %s', async (onDisk, spelling) => {
    await writeFile(join(rootDir, onDisk), 'content');
    const adapter = createLocalStorageAdapter({ rootDir });
    expect(await adapter.statObject({ key: spelling })).toMatchObject({ key: onDisk });
    expect(await adapter.statObject({ key: onDisk })).toMatchObject({ key: onDisk });
  });

  it.each([['123', '1\u200d23'], ['1\u200d23', '123']])('finds the entry by its inode where the file system ignores a character', async (onDisk, spelling) => {
    const plain = (name: string) => name.replace(/\u200d/g, '').toLowerCase();
    mount.same = (name, entry) => plain(name) === plain(entry);
    await writeFile(join(rootDir, onDisk), 'content');
    expect(await createLocalStorageAdapter({ rootDir }).statObject({ key: spelling })).toMatchObject({ key: onDisk });
  });

  it('fails when hard links leave the entry unclear', async () => {
    mount.same = (name, entry) => name === 'x1' && entry === 'one';
    await writeFile(join(rootDir, 'one'), 'content');
    await link(join(rootDir, 'one'), join(rootDir, 'two'));
    await expect(createLocalStorageAdapter({ rootDir }).statObject({ key: 'x1' })).rejects.toMatchObject({ code: 'STORAGE_KEY_AMBIGUOUS' });
  });

  it('does not use letter case to choose between hard links', async () => {
    mount.same = (name, entry) => name === 'ALIAS' && entry === 'other';
    await writeFile(join(rootDir, 'other'), 'content');
    await link(join(rootDir, 'other'), join(rootDir, 'alias'));
    await expect(createLocalStorageAdapter({ rootDir }).statObject({ key: 'ALIAS' })).rejects.toMatchObject({ code: 'STORAGE_KEY_AMBIGUOUS' });
  });

  // vfat and exFAT ignore periods at the end of a name, and open a file by its short name.
  it.each([['123', '123.'], ['123', '123..'], ['123.45', '123.45.'], ['a.txt', 'a.txt.'], ['123 456 789', '123456~1']])('reports %s for %s, also when letter case counts', async (onDisk, spelling) => {
    const plain = (name: string) => (name === '123456~1' ? '123 456 789' : name.replace(/\.+$/, ''));
    mount.same = (name, entry) => plain(name) === entry;
    await writeFile(join(rootDir, 'external', onDisk), 'content');
    const adapter = createLocalStorageAdapter({ rootDir });
    for (const key of [onDisk, spelling]) expect(await adapter.statObject({ key: `external/${key}` })).toMatchObject({ key: `external/${onDisk}` });
  });

  it('keeps names apart that are files of their own', async () => {
    mount.same = () => false;
    const adapter = createLocalStorageAdapter({ rootDir });
    // Win32 strips trailing periods when creating fixtures on the host volume.
    const keys = platform === 'win32' ? ['123', '124', 'a.txt', 'A.txtx'] : ['123', '123.', '123..', 'a.txt', 'A.txt.'];
    for (const key of keys) await writeFile(join(rootDir, 'external', key), 'content');
    for (const key of keys) {
      expect(await adapter.statObject({ key: `external/${key}` })).toMatchObject({ key: `external/${key}` });
    }
  });

  it.each(['linux', 'darwin'])('reports a file deleted during spelling lookup as missing (%s)', async (platform) => {
    Object.defineProperty(process, 'platform', { value: platform });
    const adapter = createLocalStorageAdapter({ rootDir });
    const key = 'external/A.txt';
    const file = join(rootDir, 'external', 'a.txt');
    const lookupPath = join(rootDir, key);
    let sawStat = false;
    let gone = false;
    mount.fail = (call, path) => {
      // Linux reads the directory after stat; Darwin asks realpath again.
      const lookingUpSpelling = platform === 'linux'
        ? call === 'readdir' && basename(path) === 'external'
        : call === 'realpath' && path === lookupPath;
      if (sawStat && lookingUpSpelling && !gone) {
        gone = true;
        rmSync(file, { force: true });
      }
      if (call === 'stat') sawStat = true;
      return undefined;
    };
    await expect(adapter.statObject({ key })).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND', key });
    expect(gone).toBe(true);
  });

  it.each(['linux', 'darwin'])('fails instead of guessing when the file system does (%s)', async (name) => {
    Object.defineProperty(process, 'platform', { value: name });
    const adapter = createLocalStorageAdapter({ rootDir });
    for (const failing of name === 'linux' ? ['lstat', 'readdir'] : ['realpath']) {
      let seen = 0;
      // The first realpath() of the file is the check for symbolic links.
      mount.fail = (call, path) => (call === failing && path !== rootDir && (failing !== 'realpath' || (seen += 1) > 1) ? 'EIO' : undefined);
      await expect(adapter.statObject({ key: 'External/A.txt' })).rejects.toMatchObject({ code: 'EIO' });
    }
  });

  it('takes a path through a file for a missing one', async () => {
    mount.root = '';
    await expect(createLocalStorageAdapter({ rootDir }).statObject({ key: 'external/a.txt/b.txt' })).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND' });
  });
});
