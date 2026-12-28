import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadProject } from '../index.js';

const golden = fileURLToPath(new URL('../../../cli/src/__tests__/golden/fixtures/', import.meta.url));
let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(await realpath(tmpdir()), 'sfs-load-project-'));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

async function write(file: string, content: string | object) {
  const target = join(cwd, file);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, typeof content === 'string' ? content : JSON.stringify(content));
}

it('loads the account-settings golden fixture and finds its library call without importing the library file', async () => {
  await cp(join(golden, 'account-settings'), cwd, { recursive: true });
  await cp(join(golden, 'library'), join(cwd, 'node_modules/@superfunctions/golden-profile'), { recursive: true });
  const project = await loadProject({ cwd });

  expect(project.configPath).toBe(join(cwd, 'superfunctions.config.mjs'));
  expect(project.config).toEqual({
    adapter: { type: 'drizzle', drizzle: { dialect: 'postgres' } },
    libraries: ['./src/auth.schema.mjs'],
    migrationsDir: './migrations',
  });
  expect(project.adoption).toEqual({
    db: { sources: ['adapter'] },
    '@superfunctions/golden-profile': { sources: ['libraries'] },
  });
  expect(project.scopes.map(scope => scope.cwd)).toEqual([cwd]);
  expect(project.workspaces).toEqual({ directories: [], patterns: [], catalogs: {} });
  expect(project.dependencies).toEqual([]);
  expect(project.libraryAnalysis).toBe('parsed');
  expect(await project.walkFiles()).toEqual([join(cwd, 'src/auth.schema.mjs')]);
});

it('keeps the configs and adoption of the golden monorepo members scoped to their directories', async () => {
  await cp(join(golden, 'monorepo'), cwd, { recursive: true });
  await cp(join(golden, 'library'), join(cwd, 'node_modules/@superfunctions/golden-profile'), { recursive: true });
  const project = await loadProject({ cwd });
  const web = join(cwd, 'apps/web');
  const worker = join(cwd, 'apps/worker');

  expect(project.config).toBeNull();
  expect(project.adoption).toEqual({});
  expect(project.workspaces.directories).toEqual([web, worker]);
  expect(project.scopes.map(scope => [scope.cwd, scope.configPath, scope.adoption])).toEqual([
    [cwd, null, {}],
    [web, join(web, 'superfunctions.config.json'), {
      db: { sources: ['adapter'] }, '@superfunctions/golden-profile': { sources: ['libraries'] },
    }],
    [worker, join(worker, 'superfunctions.config.json'), {
      db: { sources: ['adapter'] }, '@superfunctions/golden-profile': { sources: ['libraries'] },
    }],
  ]);
});

it('uses dependency metadata before the built-in map and classifies specs without a config', async () => {
  await write('package.json', {
    dependencies: {
      'example-library': '1.0.0',
      'legacy-library': '1.0.0',
      'named-library': '1.0.0',
      '@filefn/client': '^1.0.0',
      '@superfunctions/storage-s3': 'file:./storage.tgz',
      'ui-alias': 'npm:@uifn/core@^1.0.0',
      authfn: '^1.0.0',
      'unknownfn': '^1.0.0',
    },
  });
  await write('node_modules/example-library/package.json', { superfunctions: { fn: 'webhooks' } });
  await write('node_modules/legacy-library/package.json', { superfunctions: { namespace: 'queue', libraryNames: ['other'] } });
  await write('node_modules/named-library/package.json', { superfunctions: { libraryNames: ['middleware'] } });
  await write('node_modules/authfn/package.json', { superfunctions: { fn: 'custom-auth' } });
  const project = await loadProject({ cwd });

  expect(project.config).toBeNull();
  expect(project.adoption).toEqual({
    webhooks: { sources: ['dependency'] },
    queue: { sources: ['dependency'] },
    middleware: { sources: ['dependency'] },
    filefn: { sources: ['dependency'] },
    uifn: { sources: ['dependency'] },
    'custom-auth': { sources: ['dependency'] },
  });
  expect(project.dependencies.map(({ name, source }) => [name, source.kind])).toEqual([
    ['example-library', 'npm'], ['legacy-library', 'npm'], ['named-library', 'npm'],
    ['@filefn/client', 'npm'], ['@superfunctions/storage-s3', 'local'],
    ['ui-alias', 'alias'], ['authfn', 'npm'], ['unknownfn', 'npm'],
  ]);
});

it('records each source once and ignores strings and comments that look like initializer calls', async () => {
  await write('package.json', { dependencies: { authfn: '^1.0.0' } });
  await write('superfunctions.config.json', {
    libraries: ['src/server.ts', 'src/missing.ts'],
    lint: { adopt: ['authfn'] },
  });
  await write('src/server.ts', `
    // sendFn();
    const text = "plugFn()";
    authfn();
    authfn({});
  `);

  expect((await loadProject({ cwd })).adoption).toEqual({
    authfn: { sources: ['dependency', 'libraries', 'lint.adopt'] },
  });
});

it('loads lint-only config and keeps both sets of paths for narrowed adoption', async () => {
  await write('package.json', { dependencies: { authfn: '^1.0.0', datafn: '^1.0.0' } });
  await write('superfunctions.config.mjs', `export const config = {
    lint: {
      adopt: ['webhooks', { fn: 'authfn', paths: ['src/**'] }, { fn: 'authfn', paths: ['server/**'] }],
      decline: {
        datafn: { reason: 'The data migration is pending', issue: 'TEST-1' },
        webhooks: { reason: 'The existing provider owns delivery', issue: 'TEST-2' },
      },
      scopes: { authfn: ['**/*.ts'] },
    },
  };`);

  const project = await loadProject({ cwd });
  expect(project.config).toHaveProperty('lint');
  expect(project.adoption).toEqual({
    authfn: { sources: ['dependency', 'lint.adopt'], paths: ['src/**', 'server/**'], scopePaths: ['**/*.ts'] },
  });
});

it('loads .mts configs with jiti and uses the project walker for opted-in discovery', async () => {
  await write('superfunctions.config.mts', `
    const patterns: string[] = ['app/**/*.ts'];
    export default { autoDiscover: { patterns, exclude: ['**/*.test.ts'] } };
  `);
  await write('app/start.ts', 'sendFn({});');
  await write('app/start.test.ts', 'uiFn({});');

  const project = await loadProject({ cwd });
  expect(project.configPath).toBe(join(cwd, 'superfunctions.config.mts'));
  expect(project.adoption).toEqual({ sendfn: { sources: ['libraries'] } });
});

it('classifies member declarations using the workspace catalog and reads the local-worktree lock', async () => {
  await write('pnpm-workspace.yaml', 'packages: ["apps/*"]\ncatalog:\n  authfn: ^1.0.0\n');
  await write('apps/web/package.json', { dependencies: { authfn: 'catalog:' } });
  await write('superfunctions.lock.json', { mode: 'local-worktree', branch: 'test-branch' });

  const project = await loadProject({ cwd });
  const member = join(cwd, 'apps/web');
  expect(project.workspaces.catalogs).toEqual({ default: { authfn: '^1.0.0' } });
  expect(project.dependencies).toEqual([{
    cwd: member,
    name: 'authfn',
    section: 'dependencies',
    source: { kind: 'catalog', spec: 'catalog:', catalog: 'default', resolvedSpec: '^1.0.0' },
  }]);
  expect(project.scopes[1]).toMatchObject({ cwd: member, adoption: { authfn: { sources: ['dependency'] } } });
  expect(project.localWorktreeLock).toEqual({ mode: 'local-worktree', branch: 'test-branch' });
});
