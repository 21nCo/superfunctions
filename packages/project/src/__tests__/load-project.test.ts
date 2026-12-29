import { cp, mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as configDiscovery from '../config/find.js';
import { loadProject, readLocalWorktreeLock, readWorkspaces } from '../index.js';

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
    'golden-profile': { sources: ['libraries'] },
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
      db: { sources: ['adapter'] }, 'golden-profile': { sources: ['libraries'] },
    }],
    [worker, join(worker, 'superfunctions.config.json'), {
      db: { sources: ['adapter'] }, 'golden-profile': { sources: ['libraries'] },
    }],
  ]);
});

it('uses dependency metadata before the built-in map and classifies specs without a config', async () => {
  await write('package.json', {
    dependencies: {
      'example-library': '1.0.0',
      'legacy-library': '1.0.0',
      'named-library': '1.0.0',
      'structured-library': '1.0.0',
      'init-only-library': '1.0.0',
      'example-consumer': '1.0.0',
      '@filefn/client': '^1.0.0',
      '@iconfn/core': '^1.0.0',
      '@uifn/core': '^1.0.0',
      '@superfunctions/storage-s3': 'file:./storage.tgz',
      'ui-alias': 'npm:@uifn/core@^1.0.0',
      authfn: '^1.0.0',
      'unknownfn': '^1.0.0',
    },
  });
  await write('node_modules/example-library/package.json', { superfunctions: { fn: 'webhooks' } });
  await write('node_modules/legacy-library/package.json', { superfunctions: { namespace: 'queue', libraryNames: ['other'] } });
  await write('node_modules/named-library/package.json', { superfunctions: { libraryNames: ['middleware'] } });
  await write('node_modules/structured-library/package.json', { superfunctions: { fn: { name: 'tasks' } } });
  await write('node_modules/init-only-library/package.json', { superfunctions: { initFunction: 'createExample' } });
  await write('node_modules/example-consumer/package.json', { superfunctions: { uses: ['uifn'], schemaVersion: 1 } });
  await write('node_modules/@uifn/core/package.json', { superfunctions: { lint: {} } });
  await write('node_modules/authfn/package.json', { superfunctions: { fn: 'custom-auth' } });
  const project = await loadProject({ cwd });

  expect(project.config).toBeNull();
  expect(project.adoption).toEqual({
    webhooks: { sources: ['dependency'] },
    queue: { sources: ['dependency'] },
    middleware: { sources: ['dependency'] },
    tasks: { sources: ['dependency'] },
    'init-only-library': { sources: ['dependency'] },
    filefn: { sources: ['dependency'] },
    iconfn: { sources: ['dependency'] },
    uifn: { sources: ['dependency'] },
    'custom-auth': { sources: ['dependency'] },
  });
  expect(project.dependencies.map(({ name, source }) => [name, source.kind])).toEqual([
    ['example-library', 'npm'], ['legacy-library', 'npm'], ['named-library', 'npm'], ['structured-library', 'npm'],
    ['init-only-library', 'npm'], ['example-consumer', 'npm'],
    ['@filefn/client', 'npm'], ['@iconfn/core', 'npm'], ['@uifn/core', 'npm'], ['@superfunctions/storage-s3', 'local'],
    ['ui-alias', 'alias'], ['authfn', 'npm'], ['unknownfn', 'npm'],
  ]);
});

it('groups prefixed Superfunctions packages by their known function', async () => {
  await write('package.json', { dependencies: {
    '@superfunctions/botfn-discord-core': '1.0.0',
    '@superfunctions/botfn-slack-core': '1.0.0',
    '@superfunctions/reviewfn-core': '1.0.0',
    '@superfunctions/http-hono': '1.0.0',
  } });

  expect((await loadProject({ cwd })).adoption).toEqual({
    botfn: { sources: ['dependency'] },
    reviewfn: { sources: ['dependency'] },
    'http-hono': { sources: ['dependency'] },
  });
});

it.each([
  ['@mcpfn/core', 'defineMcpFnServer', 'mcpfn'],
  ['@mcpfn/core', 'createMcpFnServer', 'mcpfn'],
  ['@billfn/core', 'createBillFn', 'billfn'],
  ['@datafn/server', 'createDatafnServer', 'datafn'],
  ['@memoryfn/core', 'memoryfn', 'memoryfn'],
  ['langfn', 'langfn', 'langfn'],
  ['@searchfn/server', 'createSearchFnServer', 'searchfn'],
  ['@mailfn/cloudflare', 'createMailFnCloudflareHandlers', 'mailfn'],
  ['@mdfn/server', 'createMdfnServer', 'mdfn'],
  ['@watchfn/core', 'createWatch', 'watchfn'],
])('records %s %s as a library initializer', async (pkg, init, fn) => {
  await write('superfunctions.config.json', { libraries: ['src/server.ts'] });
  await write('src/server.ts', `import { ${init} } from '${pkg}'; ${init}({});`);

  expect((await loadProject({ cwd })).adoption).toEqual({ [fn]: { sources: ['libraries'] } });
});

it('resolves library metadata from each importing file without reusing the root dependency metadata', async () => {
  await write('package.json', { workspaces: ['apps/*'], dependencies: { 'example-library': '1.0.0' } });
  await write('superfunctions.config.json', { libraries: ['apps/web/src/server.ts', 'apps/worker/src/server.ts'] });
  await write('node_modules/example-library/package.json', { superfunctions: { fn: 'root-library' } });
  for (const app of ['web', 'worker']) {
    await write(`apps/${app}/package.json`, { dependencies: { 'example-library': '1.0.0' } });
    await write(`apps/${app}/node_modules/example-library/package.json`, {
      superfunctions: { fn: `${app}-library`, initFunction: 'createLibrary' },
    });
    await write(`apps/${app}/src/server.ts`, "import { createLibrary } from 'example-library'; createLibrary();");
  }

  expect((await loadProject({ cwd })).adoption).toEqual({
    'root-library': { sources: ['dependency'] },
    'web-library': { sources: ['libraries'] },
    'worker-library': { sources: ['libraries'] },
  });
});

it.each([false, true])('uses the importing member’s resolved alias (also declared at the root: %s)', async (rootAlias) => {
  await write('package.json', {
    workspaces: ['apps/*'],
    ...(rootAlias && { dependencies: { 'library-alias': 'npm:@datafn/server@^1.0.0' } }),
  });
  await write('superfunctions.config.json', { libraries: ['apps/web/src/server.ts'] });
  await write('apps/web/package.json', { dependencies: { 'library-alias': 'npm:@searchfn/server@^1.0.0' } });
  await write('apps/web/node_modules/library-alias/package.json', { name: '@searchfn/server' });
  await write('apps/web/src/server.ts', "import { createSearchFnServer } from 'library-alias'; createSearchFnServer();");

  const project = await loadProject({ cwd });
  expect(project.adoption).toEqual({
    ...(rootAlias && { datafn: { sources: ['dependency'] } }),
    searchfn: { sources: ['libraries'] },
  });
  expect(project.scopes[1].adoption).toEqual({ searchfn: { sources: ['dependency'] } });
});

it('matches aliased imports and ignores shadowed and unrelated calls', async () => {
  await write('package.json', { dependencies: { authfn: '^1.0.0' } });
  await write('superfunctions.config.json', {
    libraries: ['src/server.ts', 'src/missing.ts'],
    lint: { adopt: ['authfn'] },
  });
  await write('src/server.ts', `
    import { authfn as makeAuth } from 'authfn';
    import { searchFn } from '@searchfn/client';
    // sendFn();
    const text = "plugFn()";
    const sendFn = () => null;
    sendFn();
    function run(searchFn: () => void) { searchFn(); }
    makeAuth();
    makeAuth({});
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
  await write('app/start.ts', "import * as mail from 'sendfn'; mail.sendfn({});");
  await write('app/start.test.ts', "import { uiFn } from '@uifn/core'; uiFn({});");
  await write('app/large.ts', '');
  await truncate(join(cwd, 'app/large.ts'), 5 * 1024 * 1024 + 1);

  const project = await loadProject({ cwd });
  expect(project.configPath).toBe(join(cwd, 'superfunctions.config.mts'));
  expect(project.adoption).toEqual({ sendfn: { sources: ['libraries'] } });
});

it('unwraps CommonJS config and uses its explicit libraries in preference to discovery', async () => {
  await write('superfunctions.config.cjs', `module.exports = { config: {
    adapter: {},
    libraries: ['src/selected.ts', 'src/send.cjs'],
    autoDiscover: true,
  } };`);
  await write('node_modules/@filefn/server/package.json', { superfunctions: { initFunction: 'createFileFn' } });
  await write('src/selected.ts', `
    import { filefn } from '@filefn/server';
    import { datafn } from '@datafn/server';
    filefn();
    datafn({});
  `);
  await write('src/send.cjs', `
    const { createSendFn: makeSender } = require('sendfn');
    makeSender({});
  `);
  await write('src/extra.ts', "import { authfn } from 'authfn'; authfn({});");

  const project = await loadProject({ cwd });
  expect(project.config).toEqual({ adapter: {}, libraries: ['src/selected.ts', 'src/send.cjs'], autoDiscover: true });
  expect(project.adoption).toEqual({
    db: { sources: ['adapter'] },
    filefn: { sources: ['libraries'] },
    datafn: { sources: ['libraries'] },
    sendfn: { sources: ['libraries'] },
  });
});

it('ignores a discovered JSON config that points outside the inspected project', async () => {
  await write('project/package.json', {});
  await write('outside.json', { adapter: {} });
  await symlink(join(cwd, 'outside.json'), join(cwd, 'project/superfunctions.config.json'));

  const project = await loadProject({ cwd: join(cwd, 'project') });
  expect(project.config).toBeNull();
  expect(project.adoption).toEqual({});
});

it('applies the JSON config size limit to mixed-case extensions returned by discovery', async () => {
  const file = 'app/superfunctions.config.Json';
  await write(file, '{}'.padEnd(5 * 1024 * 1024 + 1));
  const discovery = vi.spyOn(configDiscovery, 'findConfig').mockResolvedValueOnce({
    configPath: null,
    nested: [join(cwd, file)],
  });
  try {
    await expect(loadProject({ cwd })).rejects.toThrow('File exceeds the supported size of 5 MB');
  } finally {
    discovery.mockRestore();
  }
});

it('reads a manifest with a byte order mark and tolerates empty Yarn members', async () => {
  await write('package.json', '\uFEFF{"packageManager":"yarn@4.0.0","workspaces":["apps/*"],"dependencies":{"authfn":"^1.0.0"}}');
  await write('apps/web/package.json', '');

  const project = await loadProject({ cwd });
  expect(project.dependencies.map(({ name }) => name)).toEqual(['authfn']);
  expect(project.scopes[1]).toMatchObject({ cwd: join(cwd, 'apps/web'), dependencies: [] });
});

it.each([
  ['npm', 'package.json'], ['yarn', 'package.json'],
  ['pnpm', 'package.json'], ['pnpm', 'package.json5'], ['pnpm', 'package.yaml'],
])('keeps other %s members when a member has a malformed %s', async (manager, manifest) => {
  await write('package.json', {
    workspaces: ['apps/*'],
    ...(manager === 'yarn' && { packageManager: 'yarn@4.0.0' }),
  });
  if (manager === 'pnpm') await write('pnpm-workspace.yaml', 'packages: ["apps/*"]\n');
  await write(`apps/broken/${manifest}`, '{');
  if (manager === 'pnpm' && manifest !== 'package.yaml') {
    await write('apps/broken/package.yaml', 'dependencies:\n  datafn: 1.0\n');
  }
  await write('apps/web/package.json', { dependencies: { authfn: '1.0' } });

  const project = await loadProject({ cwd });
  expect(project.scopes.slice(1)).toMatchObject([
    { cwd: join(cwd, 'apps/broken'), dependencies: [] },
    { cwd: join(cwd, 'apps/web'), adoption: { authfn: { sources: ['dependency'] } } },
  ]);
  expect(project.dependencies.map(({ name }) => name)).toEqual(['authfn']);
});

it('names a malformed root manifest without quoting its contents', async () => {
  await write('package.json', 'invalid fixture JSON');

  await expect(loadProject({ cwd })).rejects.toMatchObject({
    message: `Cannot parse ${join(cwd, 'package.json')}`,
  });
});

it.each([false, true])('confines both root manifest reads to the project (target inside: %s)', async (inside) => {
  const manifestPath = inside ? 'project/manifest.json' : 'outside.json';
  await write(manifestPath, { workspaces: ['apps/*'], dependencies: { authfn: '^1.0.0' } });
  await write('project/apps/web/package.json', {});
  await symlink(join(cwd, manifestPath), join(cwd, 'project/package.json'));
  await symlink('project', join(cwd, 'alias'), 'dir');

  const root = join(cwd, 'alias');
  const project = await loadProject({ cwd: root });
  expect(project.workspaces.patterns).toEqual(inside ? ['apps/*'] : []);
  expect(project.workspaces.directories).toEqual(inside ? [join(root, 'apps/web')] : []);
  expect(project.dependencies.map(({ name }) => name)).toEqual(inside ? ['authfn'] : []);
  await expect(readWorkspaces(root)).resolves.toEqual(project.workspaces);
});

it.each([false, true])('confines the workspace YAML and worktree lock (targets inside: %s)', async (inside) => {
  const directory = inside ? 'project/shared' : 'other';
  const lock = { mode: 'local-worktree', branch: 'test-branch' };
  await write(`${directory}/workspace.yaml`, 'packages: ["apps/web"]\ncatalog:\n  authfn: ^1.0.0\n');
  await write(`${directory}/lock.json`, lock);
  await write('project/package.json', { workspaces: ['apps/worker'] });
  await write('project/apps/web/package.json', { dependencies: { authfn: 'catalog:' } });
  await write('project/apps/worker/package.json', {});
  const root = join(cwd, 'project');
  await symlink(join(cwd, directory, 'workspace.yaml'), join(root, 'pnpm-workspace.yaml'));
  await symlink(join(cwd, directory, 'lock.json'), join(root, 'superfunctions.lock.json'));

  const project = await loadProject({ cwd: root });
  expect(project.workspaces.patterns).toEqual([inside ? 'apps/web' : 'apps/worker']);
  expect(project.workspaces.catalogs).toEqual(inside ? { default: { authfn: '^1.0.0' } } : {});
  expect(project.dependencies.map(({ name, source }) => [name, source])).toEqual(inside ? [
    ['authfn', { kind: 'catalog', spec: 'catalog:', catalog: 'default', resolvedSpec: '^1.0.0' }],
  ] : []);
  expect(project.localWorktreeLock).toEqual(inside ? lock : undefined);
  await expect(readWorkspaces(root)).resolves.toEqual(project.workspaces);
  await expect(readLocalWorktreeLock(root)).resolves.toEqual(inside ? lock : undefined);
});

it.each([
  ['npm', true], ['npm', false], ['pnpm', true], ['pnpm', false],
] as const)('confines %s root declarations without descriptor verification (targets inside: %s)', async (manager, inside) => {
  const source = inside ? 'project/declarations' : 'other';
  const root = join(cwd, 'project');
  const lock = { mode: 'local-worktree', branch: 'test-branch' };
  await mkdir(root);
  await write(`${source}/package.json`, { workspaces: ['apps/npm-*'], dependencies: { authfn: '^1.0.0' } });
  await write(`${source}/superfunctions.lock.json`, lock);
  await symlink(join(cwd, source, 'package.json'), join(root, 'package.json'));
  await symlink(join(cwd, source, 'superfunctions.lock.json'), join(root, 'superfunctions.lock.json'));
  if (manager === 'pnpm') {
    await write(`${source}/pnpm-workspace.yaml`, 'packages: ["apps/pnpm-*"]\n');
    await symlink(join(cwd, source, 'pnpm-workspace.yaml'), join(root, 'pnpm-workspace.yaml'));
  }

  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const project = await loadProject({ cwd: root });
    expect(project.workspaces.patterns).toEqual(inside ? [`apps/${manager}-*`] : []);
    expect(project.dependencies.map(({ name }) => name)).toEqual(inside ? ['authfn'] : []);
    expect(project.localWorktreeLock).toEqual(inside ? lock : undefined);
    await expect(readWorkspaces(root)).resolves.toEqual(project.workspaces);
    await expect(readLocalWorktreeLock(root)).resolves.toEqual(inside ? lock : undefined);
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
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

it.each([
  { name: 'package.json5', source: "{ // the only manifest\n dependencies: { authfn: '1.0', }, }", shadowed: [] },
  { name: 'package.yaml', source: 'dependencies:\n  authfn: 1.0\n', shadowed: [] },
  { name: 'package.json', source: '{"dependencies":{"authfn":"1.0"}}', shadowed: ['package.json5', 'package.yaml'] },
  { name: 'package.json5', source: "{ dependencies: { authfn: '1.0', }, }", shadowed: ['package.yaml'] },
])('reads the pnpm member manifest $name ahead of $shadowed', async ({ name, source, shadowed }) => {
  await write('pnpm-workspace.yaml', 'packages: ["apps/*"]\n');
  await write(`apps/web/${name}`, source);
  for (const file of shadowed) await write(`apps/web/${file}`, '{');

  const project = await loadProject({ cwd });
  const member = join(cwd, 'apps/web');
  expect(project.workspaces.directories).toEqual([member]);
  expect(project.dependencies).toEqual([{
    cwd: member, name: 'authfn', section: 'dependencies', source: { kind: 'npm', spec: '1.0', range: '1.0' },
  }]);
  expect(project.scopes[1]).toMatchObject({ cwd: member, adoption: { authfn: { sources: ['dependency'] } } });
});

it('does not read a pnpm member manifest outside the project boundary', async () => {
  await write('project/pnpm-workspace.yaml', 'packages: ["apps/*"]\n');
  await write('outside.yaml', 'dependencies:\n  authfn: 1.0\n');
  const member = join(cwd, 'project/apps/web');
  await mkdir(member, { recursive: true });
  await symlink(join(cwd, 'outside.yaml'), join(member, 'package.yaml'));

  const project = await loadProject({ cwd: join(cwd, 'project') });
  expect(project.workspaces.directories).toEqual([member]);
  expect(project.scopes[1]).toMatchObject({ cwd: member, dependencies: [], adoption: {} });
  expect(project.dependencies).toEqual([]);
});

it('uses the importing member’s alias declaration before the package is installed', async () => {
  await write('project/package.json', { workspaces: ['apps/*'] });
  await write('project/superfunctions.config.json', { libraries: ['search.ts'] });
  await write('project/apps/web/package.json', { dependencies: { 'search-library': 'npm:@searchfn/server@^1.0.0' } });
  await write('project/apps/web/src/superfunctions.config.json', {});
  await write('project/apps/web/src/search.ts', "import { createSearchFnServer } from 'search-library'; createSearchFnServer();");
  await symlink(join(cwd, 'project/apps/web/src/search.ts'), join(cwd, 'project/search.ts'));
  const linkedRoot = join(cwd, 'linked-project');
  await symlink(join(cwd, 'project'), linkedRoot, 'dir');

  expect((await loadProject({ cwd: linkedRoot })).adoption).toEqual({ searchfn: { sources: ['libraries'] } });
});

it('skips a configured library source linked outside the project', async () => {
  await write('outside.ts', "import { authfn } from 'authfn'; authfn({});");
  await write('project/superfunctions.config.json', { libraries: ['linked.ts'] });
  await symlink(join(cwd, 'outside.ts'), join(cwd, 'project/linked.ts'));

  const project = await loadProject({ cwd: join(cwd, 'project') });
  expect(project.libraryAnalysis).toBe('parsed');
  expect(project.adoption).toEqual({});
});

it('uses linked node_modules metadata when the descriptor path is unavailable', async () => {
  await write('linked-search/package.json', {
    name: '@searchfn/server', superfunctions: { initFunction: 'createLinkedSearch' },
  });
  await write('project/superfunctions.config.mjs', "export default { libraries: ['search.ts'] };");
  await write('project/search.ts', "import { createLinkedSearch } from 'linked-search'; createLinkedSearch();");
  const modules = join(cwd, 'project/node_modules');
  await mkdir(modules);
  await symlink(join(cwd, 'linked-search'), join(modules, 'linked-search'), 'dir');

  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const project = await loadProject({ cwd: join(cwd, 'project') });
    expect(project.adoption).toEqual({ searchfn: { sources: ['libraries'] } });
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});
