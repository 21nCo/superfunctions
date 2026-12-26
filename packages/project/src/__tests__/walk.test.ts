import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { glob } from 'glob';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { walkFiles } from '../files/walk.js';

const fixtures = fileURLToPath(new URL('../../../cli/src/__tests__/golden/fixtures/', import.meta.url));
const legacySourcePatterns = [
  'src/**/*.{ts,tsx,js,jsx,mjs}', 'lib/**/*.{ts,tsx,js,jsx,mjs}',
  'server/**/*.{ts,tsx,js,jsx,mjs}', 'app/**/*.{ts,tsx,js,jsx,mjs}',
];
const legacySourceIgnore = [
  '**/node_modules/**', '**/dist/**', '**/build/**', '**/.next/**',
  '**/*.test.*', '**/*.spec.*', '**/__tests__/**', '**/__mocks__/**',
];
const libraryPatterns = ['*.config.{ts,js,mjs}', '{src,lib,server}/**/*.config.{ts,js,mjs}'];
const libraryIgnore = ['node_modules/**', 'dist/**', 'build/**'];

describe('walkFiles', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'sf-project-walk-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function write(...files: string[]) {
    for (const file of files) {
      const absolute = path.join(root, file);
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, '');
    }
  }

  function git(...args: string[]) {
    execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  }

  async function legacy(cwd: string, patterns = legacySourcePatterns, ignore = legacySourceIgnore) {
    return (await glob(patterns, { cwd, ignore, absolute: true, nodir: true })).sort();
  }

  it.each([
    ['account-settings', ''], ['prisma', ''], ['kysely', ''], ['auto-discover', ''],
    ['monorepo', 'apps/web'], ['monorepo', 'apps/worker'],
  ])('matches the legacy discovery for the %s fixture (%s)', async (fixture, workspace) => {
    await cp(path.join(fixtures, fixture), root, { recursive: true });
    const cwd = path.join(root, workspace);
    await write(path.join(workspace, 'golden-profile.config.ts'));
    const source = await legacy(cwd);
    const configs = await legacy(cwd, libraryPatterns, libraryIgnore);
    expect(source.length).toBeGreaterThan(0);
    expect(configs.length).toBeGreaterThan(0);
    expect(await walkFiles(cwd)).toEqual(source);
    expect(await walkFiles(cwd, { patterns: libraryPatterns, exclude: libraryIgnore })).toEqual(configs);
    git('init', '--quiet');
    expect(await walkFiles(cwd)).toEqual(source);
    expect(await walkFiles(cwd, { patterns: libraryPatterns, exclude: libraryIgnore })).toEqual(configs);
  });

  it('matches legacy defaults with hidden paths, default excludes, and a symlinked directory', async () => {
    await write(
      'src/actual/profile.ts', 'src/actual/deep/profile.mjs', 'src/hidden/.profile.ts', 'src/.hidden/profile.ts',
      'src/node_modules/package/profile.js', 'src/dist/profile.ts', 'src/build/profile.jsx', 'src/.next/profile.js',
      'src/__tests__/profile.ts', 'src/__mocks__/profile.ts', 'src/profile.test.ts', 'src/profile.spec.ts',
    );
    await symlink('actual', path.join(root, 'src/alias'), 'dir');
    const expected = await legacy(root);
    expect(expected).toContain(path.join(root, 'src/alias/profile.ts'));
    expect(expected).not.toContain(path.join(root, 'src/alias/deep/profile.mjs'));
    expect(await walkFiles(root)).toEqual(expected);
    git('init', '--quiet');
    expect(await walkFiles(root)).toEqual(expected);
  });

  it('uses Git ignores, including inherited rules, while keeping tracked files', async () => {
    git('init', '--quiet');
    await write('app/src/ignored/tracked.ts', 'app/src/deleted.ts');
    git('add', '.');
    await rm(path.join(root, 'app/src/deleted.ts'));
    await write('app/src/ignored/untracked.ts', 'app/src/line\nbreak.ts', 'app/src/local/skipped.ts', 'app/src/local/kept.ts');
    await writeFile(path.join(root, '.gitignore'), '/app/src/ignored/\n');
    await writeFile(path.join(root, 'app/src/.gitignore'), 'local/*\n!local/kept.ts\n');
    const cwd = path.join(root, 'app');
    const omitted = ['src/ignored/untracked.ts', 'src/local/skipped.ts'].map(file => path.join(cwd, file));
    const expected = (await legacy(cwd)).filter(file => !omitted.includes(file));
    expect(expected).toEqual(['src/ignored/tracked.ts', 'src/line\nbreak.ts', 'src/local/kept.ts'].map(file => path.join(cwd, file)));
    expect(await walkFiles(cwd)).toEqual(expected);
  });

  it('matches legacy filename and exclude casing on this platform', async () => {
    await write('src/UPPER.TS', 'src/Build/generated.ts', 'src/entry.ts');
    expect(await walkFiles(root)).toEqual(await legacy(root));
  });

  it('handles overlapping patterns, ?, braces, and explicit files outside the scan root', async () => {
    await write('app/src/a1.ts', 'app/src/deep/a2.js', 'app/src/a22.ts', 'app/src/b1.ts', 'shared/init.ts');
    const cwd = path.join(root, 'app');
    const explicit = path.join(root, 'shared/init.ts');
    const patterns = ['./src/**/a?.{ts,js}', 'src/a1.ts', explicit];
    expect(await walkFiles(cwd, { patterns })).toEqual(await legacy(cwd, patterns));
    expect(await walkFiles(cwd, { patterns: [] })).toEqual([]);
  });
});
