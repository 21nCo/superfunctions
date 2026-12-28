import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readDependencies } from '../deps.js';
import { readWorkspaces } from '../workspaces.js';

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

// The expected results in this file are those of Yarn 4.12.0 and npm 10.9.9.
describe('Yarn catalogs', () => {
  it('resolves the default and a named catalog of .yarnrc.yml', async () => {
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

  it.each([
    ['a repeated key', 'catalog: { is-odd: ^3.0.0 }\ncatalog: { is-odd: ^2.0.0 }\n', { default: { 'is-odd': '^2.0.0' } }],
    ['an empty field', 'catalog:\n', {}],
    ['an empty file', '# nothing set\n', {}],
  ])('reads %s like Yarn', async (_case, yarnrc, catalogs) => {
    await project({ 'package.json': yarn, '.yarnrc.yml': yarnrc });
    await expect(readWorkspaces(cwd)).resolves.toMatchObject({ catalogs });
  });

  it.each(['npm@10.9.9', 'pnpm@10.0.0'])('ignores .yarnrc.yml in a project of %s', async (packageManager) => {
    await project({ 'package.json': { packageManager }, '.yarnrc.yml': 'catalog: { is-odd: ^3.0.0 }\n' });
    await expect(readWorkspaces(cwd)).resolves.toMatchObject({ catalogs: {} });
  });

  it('rejects a .yarnrc.yml over 5 MB', async () => {
    await project({ 'package.json': yarn, '.yarnrc.yml': '' });
    await truncate(join(cwd, '.yarnrc.yml'), 5 * 1024 * 1024 + 1);
    await expect(readWorkspaces(cwd)).rejects.toThrow('File exceeds the supported size of 5 MB');
  });

  it('names the line of invalid YAML without quoting the file, which can hold tokens', async () => {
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

  it.each<[string, Record<string, string | object>, string[]]>([
    ['Yarn 4', { 'package.json': { ...yarn, workspaces: ['packages/*'] } }, nestedMembers],
    ['.yarnrc.yml alone', { 'package.json': { workspaces: ['packages/*'] }, '.yarnrc.yml': '' }, nestedMembers],
    ['Yarn 1 with .yarnrc.yml', {
      'package.json': { packageManager: 'yarn@1.22.22', workspaces: ['packages/*'] }, '.yarnrc.yml': '',
    }, nestedMembers],
    ['Yarn 1', { 'package.json': { packageManager: 'yarn@1.22.22', workspaces: ['packages/*'] } }, ['packages/app']],
    ['npm', { 'package.json': { workspaces: ['packages/*'] } }, ['packages/app']],
    ['pnpm', { 'package.json': yarn, 'pnpm-workspace.yaml': "packages: ['packages/*']" }, ['packages/app']],
  ])('lists what %s lists', async (_manager, root, expected) => {
    await project({ ...nested, ...root });
    await expect(readWorkspaces(cwd)).resolves.toMatchObject({ directories: members(...expected) });
  });

  it('lists two members that declare each other and the root once', async () => {
    await project({
      'package.json': { ...yarn, workspaces: ['packages/a'] },
      'packages/a/package.json': { workspaces: ['../b'] },
      'packages/b/package.json': { workspaces: ['../a', '../..'] },
    });
    await expect(readWorkspaces(cwd)).resolves.toEqual({
      patterns: ['packages/a'], directories: members('packages/a', 'packages/b'), catalogs: {},
    });
  });

  it('ends at a symlink back to the member, but follows two links to one folder', async () => {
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

  it('reads a member manifest with a byte order mark, and applies the file limits', async () => {
    await project({
      'package.json': { ...yarn, workspaces: ['packages/*'] },
      'packages/app/package.json': '\uFEFF{"workspaces":["plugins/*"]}',
      'packages/app/plugins/ui/package.json': {},
    });
    await expect(readWorkspaces(cwd)).resolves.toMatchObject({ directories: members('packages/app', 'packages/app/plugins/ui') });
    await truncate(join(cwd, 'packages/app/plugins/ui/package.json'), 5 * 1024 * 1024 + 1);
    await expect(readWorkspaces(cwd)).rejects.toThrow('File exceeds the supported size of 5 MB');
  });

  it('names the member whose manifest is invalid', async () => {
    await project({ 'package.json': { ...yarn, workspaces: ['packages/*'] }, 'packages/app/package.json': '{' });
    await expect(readWorkspaces(cwd)).rejects.toThrow(`Cannot parse ${join(cwd, 'packages/app/package.json')}`);
  });
});

describe('the case of an exclusion', () => {
  const npmIgnoresCase = process.platform === 'darwin' || process.platform === 'win32';

  it.each([
    ['npm', { packageManager: 'npm@10.9.9' }, npmIgnoresCase ? [] : ['packages/project']],
    ['Yarn', yarn, ['packages/project']],
  ])('matches like %s on this platform', async (_manager, manifest, expected) => {
    await project({
      'package.json': { ...manifest, workspaces: ['packages/projec?', '!packages/PROJECT'] },
      'packages/project/package.json': {},
    });
    await expect(readWorkspaces(cwd)).resolves.toMatchObject({ directories: members(...expected) });
  });
});
