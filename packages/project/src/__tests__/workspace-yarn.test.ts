import { mkdir, mkdtemp, open, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readDependencies } from '../deps.js';
import { readMetadataFile } from '../files/metadata-read.mjs';
import { readWorkspaces } from '../workspaces.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open) };
});

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'sfs-workspace-yarn-'));
});

afterEach(() => rm(cwd, { recursive: true, force: true }));

/** Write files; an object becomes JSON. */
async function project(files: Record<string, string | object>) {
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(dirname(join(cwd, file)), { recursive: true });
    await writeFile(join(cwd, file), typeof contents === 'string' ? contents : JSON.stringify(contents));
  }
}

const members = (...names: string[]) => names.map((name) => join(cwd, name));
const yarn = { packageManager: 'yarn@4.12.0' };
const supportsConfinedReads = process.platform === 'linux' || process.platform === 'darwin';
const itWithConfinedReads = it.skipIf(!supportsConfinedReads);

describe('Yarn metadata containment', () => {
  itWithConfinedReads.each([
    ['.yarnrc.yml', 'catalogs: { legacy: { is-odd: 2.0 } }\n'],
    ['yarn.lock', '__metadata:\n  version: 8\n'],
  ])('ignores %s outside the project even if it contains valid Yarn metadata', async (file, contents) => {
    const root = join(cwd, 'tree');
    await project({
      'tree/package.json': { workspaces: ['app'] },
      'tree/app/package.json': { workspaces: ['plugins/*'] },
      'tree/app/plugins/ui/package.json': {},
      [`tree-other/${file}`]: contents,
    });
    await symlink(join(cwd, 'tree-other', file), join(root, file));
    expect(await readWorkspaces(root)).toEqual({ patterns: ['app'], directories: members('tree/app'), catalogs: {} });
  });

  itWithConfinedReads('checks the opened file before streaming any bytes', async () => {
    await project({ 'tree/app/package.json': {}, 'tree-other/app/package.json': {} });
    const root = await realpath(join(cwd, 'tree'));
    const file = join(root, 'app', 'package.json');
    const outside = await open(join(cwd, 'tree-other/app/package.json'), 'r');
    const read = vi.spyOn(outside, 'createReadStream');
    const close = vi.spyOn(outside, 'close');
    // Simulate a path changing between resolution and open by substituting the resulting handle.
    vi.mocked(open).mockResolvedValueOnce(outside);
    await expect(readMetadataFile(file, { root })).resolves.toBeUndefined();
    expect(open).toHaveBeenLastCalledWith(file, expect.any(Number));
    expect(read).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('rejects existing confined metadata before opening it where containment cannot be verified', async () => {
    await project({ 'package.json': '{}' });
    const root = await realpath(cwd);
    const file = join(root, 'package.json');
    const platform = process.platform;
    vi.mocked(open).mockClear();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await expect(readMetadataFile(join(root, '.yarnrc.yml'), { root })).resolves.toBeUndefined();
      await expect(readMetadataFile(file, { root })).rejects.toThrow('Cannot verify that Yarn metadata');
      expect(open).not.toHaveBeenCalled();
      await expect(readMetadataFile(file)).resolves.toBe('{}');
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  it('reports unavailable Yarn configuration and member metadata, and still ignores Yarn config for npm', async () => {
    await project({ 'package.json': yarn, '.yarnrc.yml': 'catalog: { is-odd: ^3.0.0 }\n' });
    await project({
      'nested/package.json': { ...yarn, workspaces: ['app'] },
      'nested/app/package.json': { workspaces: ['plugins/*'] },
      'nested/app/plugins/ui/package.json': {},
    });
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await expect(readWorkspaces(cwd)).rejects.toThrow('Cannot verify that Yarn metadata');
      await expect(readWorkspaces(join(cwd, 'nested'))).rejects.toThrow('Cannot verify that Yarn metadata');
      await project({ 'package.json': {} });
      await expect(readWorkspaces(cwd)).rejects.toThrow('Cannot verify that Yarn metadata');
      await project({ 'package-lock.json': {}, 'yarn.lock': '# yarn lockfile v1\n' });
      expect((await readWorkspaces(cwd)).catalogs).toEqual({});
      await project({ 'package.json': { packageManager: 'npm@10.9.9' } });
      expect((await readWorkspaces(cwd)).catalogs).toEqual({});
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });
});

// The expected results in this file are those of Yarn 4.12.0 and npm 10.9.9.
describe('Yarn catalogs', () => {
  itWithConfinedReads('resolves the default and a named catalog of .yarnrc.yml', async () => {
    await project({
      'package.json': {},
      '.yarnrc.yml': 'nodeLinker: node-modules\ncatalog: { is-odd: ^3.0.0 }\ncatalogs: { legacy: { is-odd: 2.0 } }\n',
    });
    const { catalogs } = await readWorkspaces(cwd);
    expect(readDependencies({
      dependencies: { 'is-odd': 'catalog:' }, devDependencies: { 'is-odd': 'catalog:legacy' },
    }, catalogs).map(({ source }) => source)).toEqual([
      { kind: 'catalog', spec: 'catalog:', catalog: 'default', resolvedSpec: '^3.0.0' },
      { kind: 'catalog', spec: 'catalog:legacy', catalog: 'legacy', resolvedSpec: '2.0' },
    ]);
  });

  it.for<[string, string, string | undefined, string | undefined, string?, string?]>([
    ['both catalogs', 'catalog: { is-odd: ^3.0.0 }\ncatalogs: { default: { is-odd: ^2.0.0 } }\n', '^3.0.0', '^2.0.0'],
    ['the named default alone', 'catalogs: { default: { is-odd: ^2.0.0 } }\n', undefined, '^2.0.0'],
    ['a repeated key', 'catalog: { is-odd: ^3.0.0 }\ncatalog: { is-odd: ^2.0.0 }\n', '^2.0.0', undefined],
    ['conditional fallbacks', 'catalog: { is-odd: "${PROJECT_TEST_VERSION:-^3.0.0}" }\ncatalogs: { default: { is-odd: "${PROJECT_TEST_VERSION-^2.0.0}" } }\n', undefined, undefined],
    ['an ignored Yarn environment file', 'catalog: { is-odd: "${PROJECT_TEST_VERSION:-^3.0.0}" }\ncatalogs: { default: { is-odd: "${PROJECT_TEST_NAMED_VERSION}" } }\n', undefined, undefined, '.yarnrc.yml', 'PROJECT_TEST_VERSION=^4.0.0\nexport PROJECT_TEST_NAMED_VERSION="^2.0.0" # named\n'],
    ['unresolved environment references', 'catalog: { is-odd: "${PATH}" }\ncatalogs: { default: { is-odd: "${PROJECT_TEST_VERSION}" } }\n', undefined, undefined],
    ['empty literal specs', 'catalog: { is-odd: "" }\ncatalogs: { default: { is-odd: "" } }\n', undefined, undefined],
    ['an empty field', 'catalog:\n', undefined, undefined],
    ['an empty file', '# nothing set\n', undefined, undefined],
    ['both pnpm spellings', 'catalog: { is-odd: ^3.0.0 }\ncatalogs: { default: { is-odd: ^2.0.0 } }\n', '^3.0.0', '^3.0.0', 'pnpm-workspace.yaml'],
  ])('resolves catalog: and catalog:default with %s', async ([_case, yaml, unnamed, named, file = '.yarnrc.yml', environment], { skip }) => {
    skip(file === '.yarnrc.yml' && !supportsConfinedReads);
    await project({ 'package.json': yarn, [file]: yaml, ...(environment ? { '.env.yarn': environment } : {}) });
    const { catalogs } = await readWorkspaces(cwd);
    expect(readDependencies({
      dependencies: { 'is-odd': 'catalog:' }, devDependencies: { 'is-odd': 'catalog:default' },
    }, catalogs).map(({ source }) => source)).toEqual([
      { kind: 'catalog', spec: 'catalog:', catalog: 'default', resolvedSpec: unnamed },
      { kind: 'catalog', spec: 'catalog:default', catalog: 'default', resolvedSpec: named },
    ]);
  });

  itWithConfinedReads('ignores configured environment files', async () => {
    const manifest = { ...yarn, dependencies: { 'is-odd': 'catalog:' } };
    await project({
      'package.json': manifest,
      '.yarnrc.yml': 'injectEnvironmentFiles: [defaults.env, override.env]\ncatalog: { is-odd: "${PROJECT_TEST_VERSION}" }\n',
      '.env.yarn': 'PROJECT_TEST_VERSION=^1.0.0\n',
      'defaults.env': 'PROJECT_TEST_VERSION=^2.0.0\n',
      'override.env': 'PROJECT_TEST_VERSION=^3.0.0\n',
    });
    const { catalogs } = await readWorkspaces(cwd);
    expect(readDependencies(manifest, catalogs)[0]?.source).toMatchObject({ resolvedSpec: undefined });
  });

  it.each(['npm@10.9.9', 'pnpm@10.0.0'])('ignores .yarnrc.yml in a project of %s', async (packageManager) => {
    const manifest = { packageManager, dependencies: { 'is-odd': 'catalog:' } };
    await project({ 'package.json': manifest, '.yarnrc.yml': 'catalog: { is-odd: ^3.0.0 }\n' });
    const yarnrc = await realpath(join(cwd, '.yarnrc.yml'));
    vi.mocked(open).mockClear();
    const { catalogs } = await readWorkspaces(cwd);
    expect(vi.mocked(open).mock.calls.map(([file]) => file)).not.toContain(yarnrc);
    expect(readDependencies(manifest, catalogs).map(({ source }) => source)).toEqual([
      { kind: 'catalog', spec: 'catalog:', catalog: 'default', resolvedSpec: undefined },
    ]);
    await truncate(join(cwd, '.yarnrc.yml'), 5 * 1024 * 1024 + 1);
    expect((await readWorkspaces(cwd)).catalogs).toEqual({});
  });

  itWithConfinedReads('rejects a .yarnrc.yml over 5 MB', async () => {
    await project({ 'package.json': yarn, '.yarnrc.yml': '' });
    await truncate(join(cwd, '.yarnrc.yml'), 5 * 1024 * 1024 + 1);
    await expect(readWorkspaces(cwd)).rejects.toThrow('File exceeds the supported size of 5 MB');
  });

  itWithConfinedReads('names the line of invalid YAML without quoting the file, which can hold tokens', async () => {
    await project({ 'package.json': yarn, '.yarnrc.yml': 'nodeLinker: pnp\nnpmAuthToken: "test-token" test-token\n' });
    const error = await readWorkspaces(cwd).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ message: 'Cannot parse .yarnrc.yml at line 2' });
    expect(error).not.toHaveProperty('cause');
    expect((error as Error).stack).not.toContain('test-token');
  });
});

describe('workspaces of a Yarn member', () => {
  const nested = {
    'packages/app/package.json': { workspaces: ['plugins/*'] },
    'packages/app/plugins/ui/package.json': { workspaces: { packages: ['themes/*', '!themes/old'] } },
    'packages/app/plugins/ui/themes/dark/package.json': {},
    'packages/app/plugins/ui/themes/old/package.json': {},
  };
  const nestedMembers = ['packages/app', 'packages/app/plugins/ui', 'packages/app/plugins/ui/themes/dark'];

  it.for<[string, Record<string, string | object>, string[]]>([
    ['Yarn 4', { 'package.json': { ...yarn, workspaces: ['packages/*'] } }, nestedMembers],
    ['.yarnrc.yml alone', { 'package.json': { workspaces: ['packages/*'] }, '.yarnrc.yml': '' }, nestedMembers],
    ['Yarn 1 with a Modern Yarn release selected by yarnPath', {
      'package.json': { packageManager: 'yarn@1.22.22', workspaces: ['packages/*'] },
      '.yarnrc.yml': 'yarnPath: .yarn/releases/yarn-4.12.0.cjs\n',
    }, nestedMembers],
    ['a lockfile alone', { 'package.json': { workspaces: ['packages/*'] }, 'yarn.lock': '__metadata:\n  version: 8\n' }, nestedMembers],
    ['an empty lockfile', { 'package.json': { workspaces: ['packages/*'] }, 'yarn.lock': '' }, nestedMembers],
    ['a Yarn 1 lockfile', {
      'package.json': { workspaces: ['packages/*'] }, 'yarn.lock': '# THIS IS AN AUTOGENERATED FILE.\n# yarn lockfile v1\n',
    }, ['packages/app']],
    ['npm with a Yarn lockfile', {
      'package.json': { packageManager: 'npm@10.9.9', workspaces: ['packages/*'] }, 'yarn.lock': '',
    }, ['packages/app']],
    ['an npm lockfile and a leftover .yarnrc.yml', {
      'package.json': { workspaces: ['packages/*'] }, 'package-lock.json': {}, '.yarnrc.yml': '',
    }, ['packages/app']],
    ['both npm and modern Yarn lockfiles', {
      'package.json': { workspaces: ['packages/*'] }, 'package-lock.json': {}, 'yarn.lock': '',
    }, ['packages/app']],
    ['Yarn 1', { 'package.json': { packageManager: 'yarn@1.22.22', workspaces: ['packages/*'] } }, ['packages/app']],
    ['npm', { 'package.json': { workspaces: ['packages/*'] } }, ['packages/app']],
    ['pnpm', { 'package.json': yarn, 'pnpm-workspace.yaml': "packages: ['packages/*']" }, ['packages/app']],
  ])('lists what %s lists', async ([_manager, root, expected], { skip }) => {
    skip(expected === nestedMembers && !supportsConfinedReads);
    await project({ ...nested, ...root });
    await expect(readWorkspaces(cwd)).resolves.toMatchObject({ directories: members(...expected) });
  });

  itWithConfinedReads('keeps Yarn 1 workspaces flat with an unrelated .yarnrc.yml', async () => {
    await project({
      ...nested,
      'package.json': { packageManager: 'yarn@1.22.22', workspaces: ['packages/*'] },
      '.yarnrc.yml': 'nodeLinker: node-modules\ncatalog: { is-odd: ^3.0.0 }\n',
    });
    await expect(readWorkspaces(cwd)).resolves.toEqual({
      patterns: ['packages/*'], directories: members('packages/app'), catalogs: {},
    });
  });

  itWithConfinedReads('omits a member whose manifest disappears before it can be read', async () => {
    await project({ ...nested, 'package.json': { ...yarn, workspaces: ['packages/*'] } });
    const file = await realpath(join(cwd, 'packages/app/package.json'));
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    await vi.mocked(open).withImplementation(async (path, ...options) => {
      if (path === file) throw Object.assign(new Error('Missing fixture manifest'), { code: 'ENOENT' });
      return fs.open(path, ...options);
    }, async () => {
      await expect(readWorkspaces(cwd)).resolves.toMatchObject({ directories: [] });
    });
  });

  itWithConfinedReads('reads only the start of a long lockfile', async () => {
    await project({ ...nested, 'package.json': { workspaces: ['packages/*'] }, 'yarn.lock': '__metadata:\n' });
    await truncate(join(cwd, 'yarn.lock'), 5 * 1024 * 1024 + 1);
    await expect(readWorkspaces(cwd)).resolves.toMatchObject({ directories: members(...nestedMembers) });
  });

  itWithConfinedReads.each<[string[], string[]]>([
    [['!(fixtures)'], ['a', 'ui']],
    [['p/!(fixtures)'], ['p/a', 'p/link', 'p/ui']],
    [['!p/ui', 'p/*'], ['p/a', 'p/fixtures', 'p/link']],
    [['!p/ui', 'p/ui'], []],
    [['./p/*', '!./p/ui/'], ['p/a', 'p/fixtures', 'p/link']],
    [['p/*', '!/p/ui'], ['p/a', 'p/fixtures', 'p/link', 'p/ui']],
    // An exclusion with a plain name also covers what is below, unless a pattern starts there.
    [['p/**', '!p/a'], ['p/fixtures', 'p/link', 'p/link/two', 'p/ui']],
    [['p/**', '!p/a*'], ['p/a/deep', 'p/fixtures', 'p/link', 'p/link/two', 'p/ui']],
    [['p/**', '!p/{a,f*}'], ['p/link', 'p/link/two', 'p/ui']],
    [['*/a/*', '!p/a'], []],
    [['p/a/*', '!p/a'], ['p/a/deep']],
    [['p/a/*', 'u*', '!p/a'], ['ui']],
    [['p/a/*', '[u]i', '!p/a'], ['ui']],
    [['p/a/*', 'ui', '!p/a'], ['p/a/deep', 'ui']],
    [['p/**', 'p/a/*', '!p/a'], ['p/a/deep', 'p/fixtures', 'p/link', 'p/link/two', 'p/ui']],
    [['**/deep', '!p/a/'], ['p/a/deep']],
    [['bower_components/*', '**/x'], ['bower_components/x']],
  ])('matches %j in a member like Yarn', async (workspaces, expected) => {
    const folders = [
      'a', 'ui', 'fixtures', 'p/a', 'p/a/deep', 'p/fixtures', 'p/ui', 'bower_components/x', 'node_modules/x', '.yarn/x',
    ];
    await project({
      'package.json': { ...yarn, workspaces: ['app'] },
      'app/package.json': { workspaces },
      'shared/two/package.json': {},
      'shared/package.json': {},
      ...Object.fromEntries(folders.map((folder) => [`app/${folder}/package.json`, {}])),
    });
    await symlink('../../shared', join(cwd, 'app/p/link'), 'dir');
    const { directories } = await readWorkspaces(cwd);
    expect(directories).toEqual(members('app', ...expected.map((folder) => `app/${folder}`)));
  });

  itWithConfinedReads('lists two members that declare each other and the root once', async () => {
    await project({
      'package.json': { ...yarn, workspaces: ['packages/a'] },
      'packages/a/package.json': { workspaces: ['../b'] },
      'packages/b/package.json': { workspaces: ['../a', '../..'] },
    });
    await expect(readWorkspaces(cwd)).resolves.toEqual({
      patterns: ['packages/a'], directories: members('packages/a', 'packages/b'), catalogs: {},
    });
  });

  itWithConfinedReads.each<[string[], string[]]>([
    [['plugins/**'], ['plugins/bom', 'plugins/empty']],
    [['plugins/**', 'plugins'], ['plugins', 'plugins/bom', 'plugins/empty']],
    [['plugins/**', 'ui-*'], ['plugins', 'plugins/bom', 'plugins/empty', 'ui-good']],
  ])('matches %j with empty manifests and case-sensitive wildcard matching', async (workspaces, expected) => {
    await project({
      'package.json': { ...yarn, workspaces: ['app'] },
      'app/package.json': { workspaces },
      'app/plugins/package.json': {},
      'app/plugins/empty/package.json': '',
      'app/plugins/bom/package.json': '\uFEFF',
      'app/ui-good/package.json': {},
      'app/UI-other/package.json': {},
    });
    expect((await readWorkspaces(cwd)).directories).toEqual(members('app', ...expected.map((folder) => `app/${folder}`)));
  });

  itWithConfinedReads('ends at a symlink back to the member, but follows two links to one folder', async () => {
    await project({
      'package.json': { ...yarn, workspaces: ['packages/*'] },
      'packages/app/package.json': { workspaces: ['loop/*'] },
      'shared/package.json': { workspaces: ['plugins/*'] },
      'shared/plugins/ui/package.json': {},
    });
    await symlink('..', join(cwd, 'packages/app/loop'), 'dir');
    await symlink('../shared', join(cwd, 'packages/one'), 'dir');
    await symlink('../shared', join(cwd, 'packages/two'), 'dir');
    const { directories } = await readWorkspaces(cwd);
    expect(directories).toEqual(expect.arrayContaining(members(
      'packages/app', 'packages/one', 'packages/one/plugins/ui', 'packages/two', 'packages/two/plugins/ui',
    )));
    expect(directories).not.toContain(join(cwd, 'packages/app/loop/app'));
  });

  itWithConfinedReads('keeps workspace discovery and manifest reads inside the Yarn root', async () => {
    const root = join(cwd, 'tree');
    await project({
      'tree/package.json': { ...yarn, workspaces: ['packages/*'] },
      'tree/packages/app/package.json': { workspaces: ['plugins/*', '../../../tree-other/*', join(cwd, 'tree-other/*')] },
      'tree/packages/app/plugins/ui/package.json': {},
      'tree-other/external/package.json': 'invalid fixture JSON',
    });
    await mkdir(join(root, 'packages/file-link'));
    await symlink(join(cwd, 'tree-other/external'), join(root, 'packages/directory-link'), 'dir');
    await symlink(join(cwd, 'tree-other/external/package.json'), join(root, 'packages/file-link/package.json'));
    expect((await readWorkspaces(root)).directories).toEqual(members('tree/packages/app', 'tree/packages/app/plugins/ui'));
  });

  itWithConfinedReads('reads a member manifest with a byte order mark, and applies the file limits', async () => {
    await project({
      'package.json': { ...yarn, workspaces: ['packages/*'] },
      'packages/app/package.json': '\uFEFF{"workspaces":["plugins/*"]}',
      'packages/app/plugins/ui/package.json': {},
    });
    await expect(readWorkspaces(cwd)).resolves.toMatchObject({ directories: members('packages/app', 'packages/app/plugins/ui') });
    await truncate(join(cwd, 'packages/app/plugins/ui/package.json'), 5 * 1024 * 1024 + 1);
    await expect(readWorkspaces(cwd)).rejects.toThrow('File exceeds the supported size of 5 MB');
  });

  itWithConfinedReads('names the member whose manifest is invalid without quoting it', async () => {
    await project({ 'package.json': { ...yarn, workspaces: ['packages/*'] }, 'packages/app/package.json': {}, 'private.txt': 'test-token' });
    await rm(join(cwd, 'packages/app/package.json'));
    await symlink('../../private.txt', join(cwd, 'packages/app/package.json'));
    const error = await readWorkspaces(cwd).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ message: `Cannot parse ${join(cwd, 'packages/app/package.json')}` });
    expect(error).not.toHaveProperty('cause');
    expect((error as Error).stack).not.toContain('test-token');
  });
});

describe('the case of an exclusion', () => {
  const npmIgnoresCase = process.platform === 'darwin' || process.platform === 'win32';

  it.for([
    ['npm', { packageManager: 'npm@10.9.9' }, npmIgnoresCase ? [] : ['packages/project']],
    ['Yarn', yarn, ['packages/project']],
  ])('matches like %s on this platform', async ([manager, manifest, expected], { skip }) => {
    skip(manager === 'Yarn' && !supportsConfinedReads);
    await project({
      'package.json': { ...manifest, workspaces: ['packages/projec?', '!packages/PROJECT'] },
      'packages/project/package.json': {},
    });
    await expect(readWorkspaces(cwd)).resolves.toMatchObject({ directories: members(...expected) });
  });
});
