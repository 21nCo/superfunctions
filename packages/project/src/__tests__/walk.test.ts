import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { glob, globSync } from 'glob';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expandBraces } from '../files/patterns.js';
import { walkFiles, type WalkFilesOptions } from '../files/walk.js';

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

// A Git hook passes on its repository and index. Drop them so that the fixtures
// use their own. Tests that need a Git variable stub it themselves.
for (const name of Object.keys(process.env)) {
  if (name.startsWith('GIT_')) delete process.env[name];
}
// Personal and system Git settings can ignore fixture files. Git also reads
// an ignore file below XDG_CONFIG_HOME when no configuration names one.
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.XDG_CONFIG_HOME = path.join(os.devNull, 'config');

describe('walkFiles', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'sf-project-walk-'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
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

  async function walkSorted(cwd: string, options?: WalkFilesOptions) {
    return (await walkFiles(cwd, options)).sort();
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
    expect(await walkSorted(cwd)).toEqual(source);
    expect(await walkSorted(cwd, { patterns: libraryPatterns, exclude: libraryIgnore })).toEqual(configs);
    git('init', '--quiet');
    expect(await walkSorted(cwd)).toEqual(source);
    expect(await walkSorted(cwd, { patterns: libraryPatterns, exclude: libraryIgnore })).toEqual(configs);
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
    expect(await walkSorted(root)).toEqual(expected);
    git('init', '--quiet');
    expect(await walkSorted(root)).toEqual(expected);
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
    expect(await walkSorted(cwd)).toEqual(expected);
  });

  it('returns matching symlinks to executable files in a Git worktree', async () => {
    await write('src/init.ts', 'bin/tool');
    await chmod(path.join(root, 'bin/tool'), 0o755);
    await symlink('../bin/tool', path.join(root, 'src/tool.ts'), 'file');
    git('init', '--quiet');

    const expected = await legacy(root);
    expect(expected).toContain(path.join(root, 'src/tool.ts'));
    expect(await walkSorted(root)).toEqual(expected);
  });

  it('matches legacy filename and exclude casing on this platform', async () => {
    await write('src/UPPER.TS', 'src/Build/generated.ts', 'src/entry.ts');
    expect(await walkSorted(root)).toEqual(await legacy(root));
  });

  it('uses the filesystem lookup rules for literal directory prefixes', async () => {
    await write('Src/init.ts', 'Src/nested/entry.ts');
    const expected = await legacy(root);
    expect(await walkSorted(root)).toEqual(expected);
    git('init', '--quiet');
    expect(await walkSorted(root)).toEqual(expected);
  });

  it('returns direct source matches before nested matches', async () => {
    await write('src/admin/init.ts', 'src/index.ts');
    const expected = await glob(legacySourcePatterns, {
      cwd: root, ignore: legacySourceIgnore, absolute: true, nodir: true,
    });
    expect(expected).toEqual(['src/index.ts', 'src/admin/init.ts'].map(file => path.join(root, file)));
    expect(await walkFiles(root)).toEqual(expected);
  });

  it.each([
    ['default', undefined],
    ['custom', ['lib/**/*.ts', 'src/**/*.ts']],
  ] as const)('keeps sibling and source directory order for %s patterns', async (_, patterns) => {
    await write('src/admin.ts', 'src/public.js', 'src/public.ts', 'lib/auth.ts');
    // The async legacy walker starts the same reads, but their completion can race.
    const expected = globSync(patterns ? [...patterns] : legacySourcePatterns, {
      cwd: root, ignore: legacySourceIgnore, absolute: true, nodir: true,
    });
    expect(await walkFiles(root, { patterns })).toEqual(expected);
    git('init', '--quiet');
    expect(await walkFiles(root, { patterns })).toEqual(expected);
  });

  it('starts literal source roots in pattern order regardless of prefix depth', async () => {
    await write('packages/web/src/init.ts', 'lib/init.ts');
    const patterns = ['packages/web/src/**/*.ts', 'lib/**/*.ts'];
    const expected = globSync(patterns, { cwd: root, absolute: true, nodir: true });
    expect(expected).toEqual(['packages/web/src/init.ts', 'lib/init.ts'].map(file => path.join(root, file)));
    expect(await walkFiles(root, { patterns })).toEqual(expected);
    git('init', '--quiet');
    expect(await walkFiles(root, { patterns })).toEqual(expected);
  });

  it('uses native lookup and spelling for literal runs after a wildcard', async () => {
    await write('src/admin/Entry/Init.ts', 'src/user/entry/init.ts');
    const patterns = ['src/*/entry/init.ts'];
    const expected = await legacy(root, patterns);
    expect(expected).toContain(path.join(root, 'src/user/entry/init.ts'));
    expect(await walkSorted(root, { patterns })).toEqual(expected);
    git('init', '--quiet');
    expect(await walkSorted(root, { patterns })).toEqual(expected);
  });

  it('discovers initialized submodules and unignored nested repositories', async () => {
    git('init', '--quiet');
    await write(
      'lib/root.ts', 'seed/profile.ts', 'lib/nested/profile.ts', 'lib/nested/ignored.ts',
      'lib/excluded/profile.ts',
    );
    await writeFile(path.join(root, '.gitignore'), '/lib/excluded/\n');
    await writeFile(path.join(root, 'lib/nested/.gitignore'), 'ignored.ts\n');
    git('-C', 'lib/nested', 'init', '--quiet');
    git('-C', 'lib/excluded', 'init', '--quiet');
    git('-C', 'seed', 'init', '--quiet');
    git('-C', 'seed', 'add', 'profile.ts');
    git('-C', 'seed', '-c', 'user.name=Fixture Author', '-c', 'user.email=fixture@example.com',
      '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Add profile');
    git('-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', './seed', 'lib/module');
    await write('lib/module/ignored.ts', 'lib/module/local.ts');
    await writeFile(path.join(root, 'lib/module/.gitignore'), 'ignored.ts\nprofile.ts\n');

    const expected = [
      'lib/module/local.ts', 'lib/module/profile.ts', 'lib/nested/profile.ts', 'lib/root.ts',
    ].map(file => path.join(root, file));
    expect(await walkSorted(root)).toEqual(expected);

    vi.stubEnv('GIT_INDEX_FILE', '.git/index');
    expect(await walkSorted(root)).toEqual(expected);

    await symlink('module', path.join(root, 'lib/current'), 'dir');
    expect(await walkSorted(root)).toEqual([
      ...expected, path.join(root, 'lib/current/local.ts'), path.join(root, 'lib/current/profile.ts'),
    ].sort());
  }, 20_000);

  it('passes command-scope Git configuration to nested repositories', async () => {
    git('init', '--quiet');
    await write('src/nested/kept.ts', 'src/nested/excluded.ts');
    git('-C', 'src/nested', 'init', '--quiet');
    const ignoreFile = path.join(root, 'src/nested/command.ignore');
    await writeFile(ignoreFile, 'excluded.ts\n');
    const expected = [path.join(root, 'src/nested/kept.ts')];

    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'core.excludesFile');
    vi.stubEnv('GIT_CONFIG_VALUE_0', ignoreFile);
    expect(await walkFiles(root)).toEqual(expected);

    vi.unstubAllEnvs();
    vi.stubEnv('GIT_CONFIG_PARAMETERS', "'core.excludesFile=command.ignore'");
    expect(await walkFiles(root)).toEqual(expected);
  });

  it('uses filesystem equivalence for differently cased names in the Git inventory', async () => {
    git('init', '--quiet');
    git('config', 'core.ignorecase', 'true');
    await write('app/SRC/init.ts');
    git('add', '.');
    await rename(path.join(root, 'app/SRC'), path.join(root, 'app/renamed'));
    await rename(path.join(root, 'app/renamed'), path.join(root, 'app/src'));
    const trackedSpellingExists = lstatSync(path.join(root, 'app/SRC'), { throwIfNoEntry: false });
    expect(await walkFiles(root)).toEqual(trackedSpellingExists ? [path.join(root, 'app/src/init.ts')] : []);
  });

  it('handles overlapping patterns, ?, braces, and explicit files outside the scan root', async () => {
    await write('app/src/a1.ts', 'app/src/deep/a2.js', 'app/src/a22.ts', 'app/src/b1.ts', 'shared/init.ts');
    const cwd = path.join(root, 'app');
    const explicit = path.join(root, 'shared/init.ts');
    const patterns = ['./src/**/a?.{ts,js}', 'src/a1.ts', explicit];
    expect(await walkSorted(cwd, { patterns })).toEqual(await legacy(cwd, patterns));
    expect(await walkFiles(cwd, { patterns: [] })).toEqual([]);
  });

  it('matches legacy question-mark width for non-BMP filenames', async () => {
    await write('src/model-a.ts', 'src/model-😀.ts');
    const patterns = ['src/model-?.ts', 'src/model-??.ts'];
    for (const pattern of patterns) {
      expect(await walkSorted(root, { patterns: [pattern] })).toEqual(await legacy(root, [pattern]));
    }
  });

  it('expands brace alternatives before resolving their search roots', async () => {
    await write('app/src/local.ts', 'shared/outside.ts');
    const cwd = path.join(root, 'app');
    const patterns = ['{src,../shared}/**/*.ts'];
    const expected = await legacy(cwd, patterns);
    expect(expected).toEqual([path.join(cwd, 'src/local.ts'), path.join(root, 'shared/outside.ts')]);
    expect(await walkSorted(cwd, { patterns })).toEqual(expected);
  });

  it('expands nested braces and keeps groups without alternatives literal', async () => {
    await write('src/a.ts', 'src/b.js', 'src/c.js', 'src/{d}.ts', 'src/{d}.js', 'src/e.ts');
    for (const pattern of ['src/{a,{b,c}}.{ts,js}', 'src/{d}.{ts,js}', 'src/{a.ts', 'src/}{e,a}.ts', 'src/{{a,e}.ts']) {
      expect(await walkSorted(root, { patterns: [pattern] })).toEqual(await legacy(root, [pattern]));
    }
  });

  it('searches nested brace alternatives in written order', async () => {
    await write('server/init.ts', 'app/init.ts');
    const patterns = ['{src,{lib,server},app}/**/*.ts'];
    const expected = globSync(patterns, { cwd: root, absolute: true, nodir: true });
    expect(expected).toEqual(['server/init.ts', 'app/init.ts'].map(file => path.join(root, file)));
    expect(await walkFiles(root, { patterns })).toEqual(expected);
  });

  it('expands repeated brace alternatives once and limits the total', async () => {
    expect(expandBraces('{a,a}'.repeat(30))).toEqual(['a'.repeat(30)]);
    expect(expandBraces('{b,a,b}{c,{c,d}}')).toEqual(['bc', 'bd', 'ac', 'ad']);
    expect(expandBraces('{a,{b},c}')).toEqual(['a', '{b}', 'c']);
    await expect(walkFiles(root, { patterns: ['{a,b}'.repeat(30)] })).rejects.toThrow('expands to more than 10000 paths');
  });

  it('reads a long unclosed brace group in linear time', () => {
    const pattern = '{{,' + ','.repeat(200_000);
    const started = performance.now();
    expect([...expandBraces(pattern)]).toEqual([pattern]);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('preserves symlink matching when a globstar follows a relative or absolute prefix', async () => {
    await write('app/target/init.ts', 'app/target/deep/init.ts', 'shared/target/init.ts', 'shared/target/deep/init.ts');
    const cwd = path.join(root, 'app');
    await symlink('target', path.join(cwd, 'alias'), 'dir');
    await symlink('target', path.join(root, 'shared/alias'), 'dir');
    for (const pattern of ['**/*.ts', './**/*.ts', './**', '../shared/**/*.ts', path.join(cwd, '**/*.ts')]) {
      expect(await walkSorted(cwd, { patterns: [pattern] })).toEqual(await legacy(cwd, [pattern]));
    }
  });

  it('matches relative exclusions without treating the working directory as a pattern', async () => {
    await write('project{old,new}/src/init.ts', 'project{old,new}/src/init.test.ts', 'project{old,new}/src/build/init.ts');
    const cwd = path.join(root, 'project{old,new}');
    expect(await walkFiles(cwd)).toEqual([path.join(cwd, 'src/init.ts')]);
  });

  it('applies wildcard exclusions only inside the working directory', async () => {
    await write('app/src/init.js', 'app/src/dist/init.js', 'shared/dist/init.js');
    const cwd = path.join(root, 'app');
    const patterns = ['src/**/*.js', '../shared/dist/**/*.js'];
    const local = path.join(cwd, 'src/init.js');
    const outside = path.join(root, 'shared/dist/init.js');
    const expected = await legacy(cwd, patterns);
    expect(expected).toEqual([local, outside]);
    expect(await walkSorted(cwd, { patterns })).toEqual(expected);

    const exclude = [...legacySourceIgnore, '../shared/dist/**'];
    expect(await legacy(cwd, patterns, exclude)).toEqual([local]);
    expect(await walkSorted(cwd, { patterns, exclude })).toEqual([local]);
  });

  it('uses the filesystem without Git outside a worktree and reports missing Git inside one', async () => {
    await write('repo/src/init.ts', 'plain/src/init.ts', 'repo/src/ignored.ts');
    await writeFile(path.join(root, 'repo/.gitignore'), 'src/ignored.ts\n');
    git('-C', 'repo', 'init', '--quiet');
    vi.stubEnv('PATH', root);
    await expect(walkFiles(path.join(root, 'plain'))).resolves.toEqual([path.join(root, 'plain/src/init.ts')]);
    await expect(walkFiles(path.join(root, 'repo'))).rejects.toThrow('Install Git and ensure it is on PATH.');
  });

  it('reports Git inventory failures without falling back to a filesystem scan', async () => {
    await write('src/init.ts');
    git('init', '--quiet');
    const invalidIndex = path.join(root, '.git/index');
    await writeFile(invalidIndex, 'bad index');
    vi.stubEnv('GIT_INDEX_FILE', invalidIndex);
    await expect(walkFiles(root)).rejects.toThrow('Could not read the Git file inventory');
  });
});
