import type { Stats } from 'node:fs';
import { link, lstat, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ArtifactStore } from '../src/artifact-store.js';
import { SessionOwnership } from '../src/session-ownership.js';

type Look = (filename: string) => Promise<Stats>;
// Each test decides what a look at a path answers, so no sequence here depends on timing.
const hook = vi.hoisted(() => ({
  look: undefined as undefined | ((filename: string, real: Look) => Promise<Stats>),
  beforeList: undefined as undefined | (() => void),
}));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const real = actual.lstat as unknown as Look;
  return {
    ...actual,
    lstat: (filename: string) => hook.look ? hook.look(filename, real) : real(filename),
    readdir: (directory: string) => { hook.beforeList?.(); return actual.readdir(directory); },
  };
});

const REFUSED = { code: 'E_STORAGE_WRITE_FAILED', message: 'Artifact path must be a regular file without links.' };
const databases = [
  ['registry', /[\\/]registry\.sqlite$/],
  ['lock slot', /[\\/][0-9a-f]{64}\.sqlite$/],
  ['accounting', /[\\/]\.quota\.sqlite$/],
] as const;
const target = '.artifacts/runs/run/evidence.txt';
let root: string;
let regularFile: string;
const write = (content = 'evidence') => new ArtifactStore({ repoRoot: root }).writeArtifact(target, content);

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'probefn-ownership-races-'));
  regularFile = path.join(root, 'regular-file');
  await writeFile(regularFile, 'regular');
});
afterEach(async () => {
  hook.look = undefined;
  hook.beforeList = undefined;
  await rm(root, { recursive: true, force: true });
});

const unlinked = async (real: Look) => Object.assign(await real(regularFile), { nlink: 0 });
const isJournalOf = (database: RegExp, filename: string) => filename.endsWith('-journal') && database.test(filename.slice(0, -'-journal'.length));

/** Answers the first `times` looks at matching paths with a regular file of link count 0; returns the looks so far. */
function answerUnlinked(matches: (filename: string) => boolean, times: number, afterFirst?: (filename: string) => Promise<void>): string[] {
  const looks: string[] = [];
  hook.look = async (filename, real) => {
    if (!matches(filename)) return real(filename);
    looks.push(filename);
    if (looks.length > times) return real(filename);
    const info = await unlinked(real);
    if (looks.length === 1) await afterFirst?.(filename);
    return info;
  };
  return looks;
}

async function databasePath(database: RegExp): Promise<string> {
  const directories = [path.join(root, '.artifacts'), path.join(root, '.artifacts/.ownership')];
  const names = await Promise.all(directories.map(async directory => (await readdir(directory)).map(name => path.join(directory, name))));
  return names.flat().find(name => database.test(name))!;
}

it.each(databases)('writes when the %s journal is removed during the first look', async (_name, database) => {
  const looks = answerUnlinked(filename => isJournalOf(database, filename), 1);
  await write();
  expect(looks.length).toBeGreaterThanOrEqual(2);
  expect(looks[1]).toBe(looks[0]);
  expect(await readFile(path.join(root, target), 'utf8')).toBe('evidence');
});

it('acquires when another owner creates the registry and its slots after the registry was found absent', async () => {
  const args = { repoRoot: root, artifactRoot: '.artifacts' };
  let second: SessionOwnership | undefined;
  let absent: unknown;
  let secondIsAcquiring = false;
  let listedSince = false;
  hook.beforeList = () => { if (absent && !secondIsAcquiring) listedSince = true; };
  hook.look = async (filename, real) => {
    if (secondIsAcquiring || path.basename(filename) !== 'registry.sqlite') return real(filename);
    // The first owner keeps its first answer, however often it looks, until it lists the folder again.
    if (listedSince) return real(filename);
    if (absent) throw absent;
    try { return await real(filename); } catch (error) { absent = error; }
    secondIsAcquiring = true;
    second = await SessionOwnership.acquire({ ...args, sessionId: 'second', runId: 'second' });
    secondIsAcquiring = false;
    throw absent;
  };
  let first: SessionOwnership | undefined;
  try {
    first = await SessionOwnership.acquire({ ...args, sessionId: 'first', runId: 'first' });
    expect(absent).toMatchObject({ code: 'ENOENT' });
    first.assertOwned();
    second!.assertOwned();
  } finally { first?.release(); second?.release(); }
});

it.each(databases)('refuses a %s journal that is a symbolic link or has two links', async (_name, database) => {
  await write();
  const journal = `${await databasePath(database)}-journal`;
  for (const create of [symlink, link]) {
    await create(regularFile, journal);
    await expect(write('changed')).rejects.toMatchObject(REFUSED);
    await unlink(journal);
  }
  expect(await readFile(path.join(root, target), 'utf8')).toBe('evidence');
});

it.each(databases)('refuses a %s journal whose link count stays 0 after a bounded number of looks', async (_name, database) => {
  const looks = answerUnlinked(filename => isJournalOf(database, filename), Infinity);
  await expect(write()).rejects.toMatchObject(REFUSED);
  expect(looks).toHaveLength(4);
});

it.each(databases)('refuses a symbolic link that replaced a removed %s journal', async (_name, database) => {
  await write();
  const looks = answerUnlinked(filename => isJournalOf(database, filename), 1, filename => symlink(regularFile, filename));
  await expect(write('changed')).rejects.toMatchObject(REFUSED);
  expect(looks).toHaveLength(2);
  expect((await lstat(looks[0]!)).isSymbolicLink()).toBe(true);
});

it.each(databases)('refuses a %s database with link count 0 without looking again', async (_name, database) => {
  await write();
  const looks = answerUnlinked(filename => database.test(filename), 1);
  await expect(write('changed')).rejects.toMatchObject(REFUSED);
  expect(looks).toHaveLength(1);
});

it('refuses a removed registry while lock slots remain', async () => {
  await write();
  await unlink(await databasePath(/[\\/]registry\.sqlite$/));
  await expect(write('changed')).rejects.toMatchObject({ code: 'E_STORAGE_WRITE_FAILED', message: 'Ownership registry disappeared while lock slots remain.' });
});

it('refuses a registry removed during its side-file checks while lock slots remain', async () => {
  await write();
  const registry = await databasePath(/[\\/]registry\.sqlite$/);
  let removed = false;
  hook.look = async (filename, real) => {
    if (!removed && path.basename(filename) === 'registry.sqlite-journal') { removed = true; await unlink(registry); }
    return real(filename);
  };
  await expect(write('changed')).rejects.toMatchObject({ code: 'E_STORAGE_WRITE_FAILED', message: 'Ownership registry disappeared while lock slots remain.' });
  expect(removed).toBe(true);
  await expect(lstat(registry)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('refuses a registry removed after another owner made its slots since the first listing', async () => {
  const args = { repoRoot: root, artifactRoot: '.artifacts' };
  const registry = path.join(root, '.artifacts/.ownership/registry.sqlite');
  let removed = false;
  hook.look = async (filename, real) => {
    if (path.basename(filename) === 'registry.sqlite-journal') {
      hook.look = undefined;
      (await SessionOwnership.acquire({ ...args, sessionId: 'second', runId: 'second' })).release();
      await unlink(registry);
      removed = true;
    }
    return real(filename);
  };
  await expect(SessionOwnership.acquire({ ...args, sessionId: 'first', runId: 'first' }))
    .rejects.toMatchObject({ code: 'E_STORAGE_WRITE_FAILED', message: 'Ownership registry disappeared while lock slots remain.' });
  expect(removed).toBe(true);
  await expect(lstat(registry)).rejects.toMatchObject({ code: 'ENOENT' });
});
