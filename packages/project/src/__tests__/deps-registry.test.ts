import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { classifySpec, readDependencies, readLocalWorktreeLock } from '../deps.js';
import { createRegistryClient } from '../registry.js';
import { readWorkspaces, scanWorkspaces } from '../workspaces.js';

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'sfs-deps-registry-'));
  vi.stubEnv('SFS_LINT_CACHE', undefined);
  vi.stubEnv('HOME', join(cwd, 'home'));
  vi.stubEnv('XDG_CACHE_HOME', undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
});

async function fixture(file: string, contents: string) {
  const destination = join(cwd, file);
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, contents);
}

describe('dependency specs', () => {
  it.each([
    ['^1.2.3 || ~2.0.0', { kind: 'npm', range: '^1.2.3 || ~2.0.0' }],
    ['*', { kind: 'npm', range: '*' }],
    ['next', { kind: 'npm', range: 'next' }],
    ['workspace:../other', { kind: 'workspace', reference: '../other' }],
    ['catalog:', { kind: 'catalog', catalog: 'default' }],
    ['catalog:legacy', { kind: 'catalog', catalog: 'legacy' }],
    ['npm:@authfn/core@^1.0.0', { kind: 'alias', packageName: '@authfn/core', range: '^1.0.0' }],
    ['npm:authfn', { kind: 'alias', packageName: 'authfn', range: '*' }],
    ['npm:^1.2.3 || ~2.0.0', { kind: 'npm', range: '^1.2.3 || ~2.0.0' }],
    ['npm:1.x||2.x', { kind: 'npm', range: '1.x||2.x' }],
    ['npm:5.0.0', { kind: 'npm', range: '5.0.0' }],
    ['file:../../tooling/vendor/npm/authfn-0.1.1.tgz', { kind: 'local' }],
    ['link:../authfn', { kind: 'local' }],
    ['../authfn', { kind: 'local' }],
    ['.', { kind: 'local' }],
    ['..', { kind: 'local' }],
    ['.vendor/authfn', { kind: 'local' }],
    ['vendor.tar', { kind: 'local' }],
    ['https://example.test/authfn.tar.gz?download=1', { kind: 'local' }],
    ['https://example.test/download/@authfn/core', { kind: 'local' }],
    ['https://codeload.github.com/team/authfn/tar.gz/main', { kind: 'local' }],
    ['git+ssh://git@example.test/team/authfn.git#v1', { kind: 'git' }],
    ['https://example.test/team/authfn.git', { kind: 'git' }],
    ['https://github.com/team/authfn#v1', { kind: 'git' }],
    ['https://www.github.com/team/authfn', { kind: 'git' }],
    ['https://bitbucket.org/team/authfn/src/main', { kind: 'git' }],
    ['https://bitbucket.org/team/authfn/get/main.tar.gz', { kind: 'local' }],
    ['https://bitbucket.org/team/authfn/downloads/stable', { kind: 'local' }],
    ['team/authfn#v1', { kind: 'git' }],
    ['github:team/authfn', { kind: 'git' }],
    ['sourcehut:~team/authfn', { kind: 'git' }],
    ['https://git.sr.ht/~team/authfn/tree/main', { kind: 'git' }],
    ['https://git.sr.ht/~team/authfn/archive/main.tar.gz', { kind: 'local' }],
    ['https://git.sr.ht/~team/authfn/archive/main.git', { kind: 'local' }],
    ['jsr:@std/semver@^1.0.0', { kind: 'unknown' }],
    ['patch:authfn@npm%3A1.0.0#~/.yarn/patches/authfn.patch', { kind: 'unknown' }],
    ['@authfn/core', { kind: 'unknown' }],
  ] as const)('classifies %s', (spec, expected) => {
    expect(classifySpec(spec)).toEqual({ spec, ...expected });
  });

  it('classifies a hostile spec in linear time', () => {
    const started = performance.now();
    classifySpec(`${'.tgz?'.repeat(500_000)}\nend`);
    classifySpec(`https://example.test${'/'.repeat(500_000)}end`);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('detects OMR-style local-worktree mode', async () => {
    await expect(readLocalWorktreeLock(cwd)).resolves.toBeUndefined();
    await fixture('superfunctions.lock.json', JSON.stringify({
      schemaVersion: 1, mode: 'local-worktree', branch: 'omr/upstream', defaultRelativePath: '../superfunctions', packages: [],
    }));
    await expect(readLocalWorktreeLock(cwd)).resolves.toEqual({ mode: 'local-worktree', branch: 'omr/upstream' });
    await fixture('superfunctions.lock.json', JSON.stringify({ mode: 'registry', branch: 'dev' }));
    await expect(readLocalWorktreeLock(cwd)).resolves.toBeUndefined();
  });
});

describe('workspaces', () => {
  it.each([
    ['npm', ['packages/*']],
    ['Yarn', { packages: ['packages/*'] }],
  ])('reads %s workspace declarations', async (_manager, workspaces) => {
    await fixture('package.json', JSON.stringify({ workspaces }));
    await fixture('packages/app/package.json', '{}');
    await fixture('unmatched/package.json', '{}');
    await expect(readWorkspaces(cwd)).resolves.toEqual({
      patterns: ['packages/*'], directories: [join(cwd, 'packages/app')], catalogs: {},
    });
  });

  it.each([
    { workspaces: ['packages/*', '!packages/app', 'packages/app'], members: ['app', 'sibling'] },
    { workspaces: ['packages/*', '!packages/*', 'packages/app'], members: ['app', 'sibling'] },
    // npm skips the exclusion after one that it cancels, so the second one here still applies.
    { workspaces: ['packages/*', '!packages/app', '!packages/app*', 'packages/app'], members: ['sibling'] },
    { workspaces: ['!packages/app', 'packages/*'], members: ['sibling'] },
    { workspaces: ['packages/*', '!packages/app', 'packages/**'], members: ['sibling'] },
    { workspaces: ['!!packages/app'], members: ['app'] },
    { workspaces: ['/packages/*'], members: ['app', 'sibling'] },
    { workspaces: ['packages/{app,other}'], members: ['app'] },
    { workspaces: ['packages/{app,{old.app,old.sibling}}'], members: ['app'] },
    { workspaces: { packages: ['packages\\*'] }, members: ['app', 'sibling'] },
    { workspaces: ['packages/*', '!packages\\app'], members: ['app', 'sibling'] },
    { workspaces: ['packages/*', '!packages/app', 'packages\\app'], members: ['sibling'] },
  ])('discovers npm workspaces using $workspaces', async ({ workspaces, members }) => {
    await fixture('package.json', JSON.stringify({ workspaces }));
    await fixture('packages/app/package.json', '{}');
    await fixture('packages/sibling/package.json', '{}');
    await expect(readWorkspaces(cwd)).resolves.toMatchObject({
      directories: members.map((name) => join(cwd, 'packages', name)),
    });
  });

  it('does not let a hidden declaration cancel a wildcard npm exclusion', async () => {
    await fixture('package.json', JSON.stringify({
      workspaces: ['packages/*', '!packages/*', 'packages/.internal'],
    }));
    await fixture('packages/.internal/package.json', '{}');
    await fixture('packages/app/package.json', '{}');
    await expect(readWorkspaces(cwd)).resolves.toMatchObject({ directories: [] });
  });

  it('matches escaped braces literally in workspace exclusions', async () => {
    await fixture('package.json', JSON.stringify({ workspaces: ['packages/*', '!packages/\\{1..3\\}'] }));
    await fixture('packages/{1..3}/package.json', '{}');
    await fixture('packages/2/package.json', '{}');
    await expect(readWorkspaces(cwd)).resolves.toMatchObject({ directories: [join(cwd, 'packages/2')] });
  });

  it('discovers pnpm alternate manifests and resolves merged catalog entries', async () => {
    await fixture('pnpm-workspace.yaml', `
packages: ['!apps/fixture', 'apps/app{1..3}', 'apps/fixture']
catalog: &base
  '@authfn/core': 1.0
  '@uifn/svelte': '~0.2.0'
catalogs:
  next:
    <<: *base
    '@uifn/svelte': '^0.3.0'
`);
    await fixture('apps/app1/package.json5', '{}');
    await fixture('apps/app2/package.yaml', 'name: app2');
    await fixture('apps/app3/package.json', '{}');
    await fixture('apps/fixture/package.yaml', 'name: fixture');
    await expect(readWorkspaces(cwd)).resolves.toMatchObject({
      directories: [join(cwd, 'apps/app1'), join(cwd, 'apps/app2'), join(cwd, 'apps/app3')],
      catalogs: { next: { '@authfn/core': '1.0', '@uifn/svelte': '^0.3.0' } },
    });
  });

  it('discovers nested pnpm members through sibling symlink aliases and stops at cycles', async () => {
    await fixture('pnpm-workspace.yaml', "packages: ['apps/**']");
    await fixture('shared/package.json', '{}');
    await fixture('shared/nested/package.yaml', 'name: nested');
    await mkdir(join(cwd, 'apps'));
    await symlink('../shared', join(cwd, 'apps/first'), 'dir');
    await symlink('../shared', join(cwd, 'apps/second'), 'dir');
    await symlink('..', join(cwd, 'shared/nested/back'), 'dir');

    await expect(readWorkspaces(cwd)).resolves.toMatchObject({
      directories: ['first', 'first/nested', 'second', 'second/nested'].map((name) => join(cwd, 'apps', name)),
    });
  });

  it('names the workspace file when its YAML is invalid', async () => {
    await fixture('pnpm-workspace.yaml', 'packages: [');
    await expect(readWorkspaces(cwd)).rejects.toMatchObject({
      message: 'Cannot parse pnpm-workspace.yaml', cause: { message: expect.stringContaining('Flow sequence') },
    });
  });

  it('treats a leading pnpm negated extglob as an include', async () => {
    await fixture('pnpm-workspace.yaml', "packages: ['!(fixtures)']");
    await fixture('app/package.json', '{}');
    await fixture('fixtures/package.json', '{}');
    await expect(readWorkspaces(cwd)).resolves.toMatchObject({ directories: [join(cwd, 'app')] });
  });

  it('applies pnpm catalog merge precedence across multiple sources', async () => {
    await fixture('pnpm-workspace.yaml', `
packages: []
catalog: &defaults
  authfn: 1.0
  uifn: 2.0
alternate: &alternate
  authfn: 3.0
  datafn: 4.0
catalogs:
  next: &next { <<: [*defaults, *alternate], uifn: 5.0 }
  later: { <<: *next, datafn: 6.0 }
`);
    const { catalogs } = await readWorkspaces(cwd);
    expect(catalogs).toMatchObject({
      next: { authfn: '1.0', uifn: '5.0', datafn: '4.0' },
      later: { authfn: '1.0', uifn: '5.0', datafn: '6.0' },
    });
  });

  it('reads large declarations that stay within the limits', async () => {
    const names = Array.from({ length: 1_800 }, (_, index) => `package-${index}`);
    const base = names.map((name) => `  ${name}: ^1.0.0`).join('\n');
    await fixture('pnpm-workspace.yaml', `
packages: ['packages/{1..2000}', '!packages/${'{literal}'.repeat(11)}{app,web}', 'apps/*/../shared']
version: &version ^1.0.0
catalog: &base\n${base}
catalogs:
  next: { <<: *base }
  versions: { ${names.slice(0, 150).map((name) => `${name}: *version`).join(', ')} }
`);
    await fixture('packages/2000/package.json', '{}');
    await fixture('apps/web/package.json', '{}');
    await fixture('apps/shared/package.json', '{}');
    const { directories, catalogs } = await readWorkspaces(cwd);
    expect(directories).toEqual([join(cwd, 'apps/shared'), join(cwd, 'packages/2000')]);
    expect(catalogs.next).toEqual(catalogs.default);
    expect(Object.keys(catalogs.versions)).toHaveLength(150);
  });

  it.each(['null', '~', ''])('reads %j in a pnpm field as absent, but keeps a quoted null spec', async (empty) => {
    await fixture('pnpm-workspace.yaml', `
packages: ${empty}
catalog: ${empty}
catalogs:
  default: { authfn: 1.0, tagged: 'null' }
`);
    await fixture('apps/app/package.json', '{}');
    await expect(readWorkspaces(cwd)).resolves.toEqual({
      patterns: ['.'], directories: [], catalogs: { default: { authfn: '1.0', tagged: 'null' } },
    });
    await fixture('pnpm-workspace.yaml', `packages: []\ncatalogs: ${empty}\n`);
    await expect(readWorkspaces(cwd)).resolves.toEqual({ patterns: [], directories: [], catalogs: {} });
  });

  it('reads pnpm packages, skips exclusions, and resolves default and named catalogs', async () => {
    await fixture('package.json', JSON.stringify({ workspaces: ['ignored/*'] }));
    await fixture('pnpm-workspace.yaml', `
packages: ['apps/*', '!apps/fixture']
catalog:
  '@authfn/core': ^1.2.3 # default
catalogs:
  legacy: { '@authfn/core': 1.0, '@uifn/svelte': '~0.2.0' }
`);
    await fixture('apps/app/package.json', '{}');
    await fixture('apps/fixture/package.json', '{}');
    await fixture('ignored/app/package.json', '{}');
    const { directories, catalogs } = await readWorkspaces(cwd);
    expect(directories).toEqual([join(cwd, 'apps/app')]);
    expect(readDependencies({
      dependencies: { '@authfn/core': 'catalog:' },
      devDependencies: { '@uifn/svelte': 'catalog:legacy' },
      peerDependencies: { '@authfn/core': 'catalog:legacy' },
      optionalDependencies: { '@uifn/svelte': 'catalog:unavailable' },
    }, catalogs)).toEqual([
      { name: '@authfn/core', section: 'dependencies', source: { kind: 'catalog', spec: 'catalog:', catalog: 'default', resolvedSpec: '^1.2.3' } },
      { name: '@uifn/svelte', section: 'devDependencies', source: { kind: 'catalog', spec: 'catalog:legacy', catalog: 'legacy', resolvedSpec: '~0.2.0' } },
      { name: '@authfn/core', section: 'peerDependencies', source: { kind: 'catalog', spec: 'catalog:legacy', catalog: 'legacy', resolvedSpec: '1.0' } },
      { name: '@uifn/svelte', section: 'optionalDependencies', source: { kind: 'catalog', spec: 'catalog:unavailable', catalog: 'unavailable' } },
    ]);
  });
});

describe('workspace discovery limits', () => {
  const deadlineMs = 1_000;
  const limitMessage = 'Workspace discovery exceeds the supported time or memory limit';
  const nearMiss = `${'*a'.repeat(20)}b`;

  async function declare(manager: string, patterns: string[], root = '.') {
    if (manager === 'npm') await fixture(join(root, 'package.json'), JSON.stringify({ workspaces: patterns }));
    else await fixture(join(root, 'pnpm-workspace.yaml'), `packages: ${JSON.stringify(patterns)}`);
  }

  /** Each layer holds aliases of the next one, so the number of paths grows by `width` per layer. */
  async function aliasLayers(depth: number, width: number) {
    await fixture(`layer-${depth}/package.json`, '{}');
    for (let layer = 0; layer < depth; layer++) {
      await mkdir(join(cwd, `layer-${layer}`));
      for (let index = 0; index < width; index++) {
        await symlink(`../layer-${layer + 1}`, join(cwd, `layer-${layer}`, `alias-${index}`), 'dir');
      }
    }
  }

  it.each([
    ['a huge brace range', ['packages/{1..1000000000}']],
    ['many brace groups', [`packages/${'{app,web}'.repeat(40)}`]],
    ['10,000 variants with a long prefix', [`${'a/'.repeat(2_040)}{1..10000}`]],
    ['10,000 excluded variants with a long prefix', ['apps/*', `!${'a/'.repeat(2_040)}{1..10000}`]],
    ['parent segments after wildcards', [`${'{**,*}/../'.repeat(20)}shared`]],
    ['excluded parent segments after wildcards', ['apps/*', `!${'{**,*}/../'.repeat(20)}shared`]],
  ])('ends pattern compilation for %s', async (_attack, patterns) => {
    await Promise.all(['npm', 'pnpm'].map(async (manager) => {
      await declare(manager, patterns, manager);
      await expect(scanWorkspaces(join(cwd, manager), deadlineMs)).rejects.toThrow(limitMessage);
    }));
  });

  it.each([
    ['a zero brace step', 'packages/{1..3..0}'],
    ['nested literal braces', `packages/${'{literal}'.repeat(60)}{app,web}`],
  ])('finishes pattern compilation for %s', async (_input, pattern) => {
    await declare('npm', [pattern]);
    await expect(scanWorkspaces(cwd, deadlineMs)).resolves.toMatchObject({ directories: [], patterns: [pattern] });
  });

  it.each([[[nearMiss]], [['*', `!${nearMiss}`]]])('ends matching of many wildcards in one segment for %j', async (patterns) => {
    await declare('npm', patterns);
    await fixture(`${'a'.repeat(200)}/package.json`, '{}');
    await expect(scanWorkspaces(cwd, deadlineMs)).rejects.toThrow(limitMessage);
  });

  it.each([
    ['pnpm', 'layer-0/**'],
    ['npm', `layer-0/${Array(12).fill('*').join('/')}`],
  ])('ends a %s walk through layered aliases', async (manager, pattern) => {
    await declare(manager, [pattern]);
    await aliasLayers(12, 10);
    await expect(scanWorkspaces(cwd, deadlineMs)).rejects.toThrow(limitMessage);
  });

  it('ends a walk of one wide folder behind many aliases', async () => {
    await declare('pnpm', ['apps/**']);
    await mkdir(join(cwd, 'apps'));
    await mkdir(join(cwd, 'wide'));
    for (let index = 0; index < 2_500; index++) {
      await symlink('../wide', join(cwd, 'apps', `alias-${index}`), 'dir');
      await writeFile(join(cwd, 'wide', `file-${index}`), '');
    }
    await expect(scanWorkspaces(cwd, deadlineMs)).rejects.toThrow(limitMessage);
  }, 20_000);

  it('ends the conversion of heavily reused YAML catalogs', async () => {
    const lines = (count: number, line: (index: number) => string) => Array.from({ length: count }, (_, index) => line(index)).join('\n');
    await fixture('pnpm-workspace.yaml', `packages: []\ncatalog: &base\n${lines(30_000, (index) => `  package-${index}: ^1.0.0`)}
catalogs:\n${lines(30_000, (index) => `  catalog-${index}: { <<: *base }`)}\n`);
    await expect(scanWorkspaces(cwd, deadlineMs)).rejects.toThrow(limitMessage);
  });

  it('keeps the caller responsive and leaves no process behind', async () => {
    const processes = () => process.getActiveResourcesInfo().filter((resource) => resource === 'ProcessWrap').length;
    const before = processes();
    await declare('npm', [nearMiss]);
    await fixture(`${'a'.repeat(200)}/package.json`, '{}');
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    onTestFinished(() => clearInterval(timer));
    const ended = expect(scanWorkspaces(cwd, deadlineMs)).rejects.toThrow(limitMessage);
    // Also when the wait fails, stay until the scan has ended.
    await vi.waitFor(() => expect(processes()).toBe(before + 1)).finally(() => ended);
    expect(ticks).toBeGreaterThan(10);
    await vi.waitFor(() => expect(processes()).toBe(before));
  });

  it.each([1_000, 6_000])('ends a scan whose result repeats one long YAML string %i times', async (count) => {
    const versions = Array.from({ length: count }, (_, index) => `p${index}: *long`).join(', ');
    await fixture('pnpm-workspace.yaml', `packages: []\nlong: &long ${'a'.repeat(100_000)}\ncatalog: { ${versions} }\n`);
    await expect(readWorkspaces(cwd)).rejects.toThrow(limitMessage);
  });

  it('reports a process that cannot start without killing its own group', async () => {
    const failed = Object.assign(new EventEmitter(), { pid: undefined, kill: vi.fn() });
    vi.resetModules();
    vi.doMock('node:child_process', () => ({
      fork: () => {
        process.nextTick(() => failed.emit('error', new Error('spawn EMFILE')));
        return failed;
      },
    }));
    try {
      const workspaces = await import('../workspaces.js');
      await expect(workspaces.readWorkspaces(cwd)).rejects.toThrow('spawn EMFILE');
    } finally {
      vi.doUnmock('node:child_process');
    }
    expect(failed.kill).not.toHaveBeenCalled();
  });

  it('ends a busy scan whose caller is gone', async () => {
    const child = fork(fileURLToPath(new URL('../workspace-scan.mjs', import.meta.url)), { serialization: 'advanced' });
    onTestFinished(() => void child.kill('SIGKILL'));
    const exited = once(child, 'exit');
    // Once it answers, the process listens and cannot miss the next message.
    child.send({ root: cwd, deadlineMs: 60_000 });
    await once(child, 'message');
    await fixture(`${'a'.repeat(200)}/package.json`, '{}');
    const json = JSON.stringify({ workspaces: [nearMiss] });
    child.send({ root: cwd, json, deadlineMs }, () => child.disconnect());
    await expect(exited).resolves.toEqual([null, 'SIGKILL']);
  });
});

describe('project metadata files', () => {
  const readers: [string, () => Promise<unknown>][] = [
    ['pnpm-workspace.yaml', () => readWorkspaces(cwd)],
    ['package.json', () => readWorkspaces(cwd)],
    ['superfunctions.lock.json', () => readLocalWorktreeLock(cwd)],
  ];

  it.each(readers)('rejects a named pipe as %s, also behind a symlink', async (name, read) => {
    execFileSync('mkfifo', [join(cwd, 'pipe')]);
    await symlink('pipe', join(cwd, name));
    await expect(read()).rejects.toThrow('Not a regular file');
    await rm(join(cwd, name));
    execFileSync('mkfifo', [join(cwd, name)]);
    await expect(read()).rejects.toThrow('Not a regular file');
  });

  it.each(readers)('rejects a %s over 5 MB', async (name, read) => {
    await fixture(name, '');
    await truncate(join(cwd, name), 5 * 1024 * 1024 + 1);
    await expect(read()).rejects.toThrow('File exceeds the supported size of 5 MB');
  });

  it('follows a symlink to a regular file', async () => {
    await fixture('shared/package.json', JSON.stringify({ workspaces: ['apps/*'] }));
    await symlink('shared/package.json', join(cwd, 'package.json'));
    await fixture('apps/app/package.json', '{}');
    await expect(readWorkspaces(cwd)).resolves.toMatchObject({ directories: [join(cwd, 'apps/app')] });
  });
});

const registry = 'https://registry.example.test';
const distTagsEndpoint = `${registry}/-/package/@authfn%2Fcore/dist-tags`;
const manifestEndpoint = `${registry}/@authfn%2Fcore/1.2.3`;
const tags = { latest: '1.2.3', next: '2.0.0-beta.1' };
const manifest = { name: '@authfn/core', version: '1.2.3', superfunctions: { fn: 'authfn' } };

describe('registry', () => {
  it('rejects invalid registry URLs with a generic diagnostic before calling fetch', async () => {
    const url = new URL(registry);
    url.username = 'test-user';
    url.password = 'test-password';
    const fetcher = vi.fn<typeof fetch>();
    const client = createRegistryClient({ registry: url.href, fetch: fetcher });
    await expect(client.getDistTags('@authfn/core')).resolves.toEqual({
      ok: false, error: { code: 'invalid-input', message: 'Invalid npm registry URL' },
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('keeps fetch errors out of returned diagnostics', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error('test-private-request-details'));
    const client = createRegistryClient({ registry, fetch: fetcher });
    await expect(client.getDistTags('@authfn/core')).resolves.toEqual({
      ok: false, error: { code: 'network', message: 'Registry request failed for -/package/@authfn%2Fcore/dist-tags' },
    });
  });

  it('returns an invalid-input result for a non-encodable version', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const client = createRegistryClient({ registry, fetch: fetcher });
    await expect(client.getVersionManifest('@authfn/core', '\uD800')).resolves.toMatchObject({
      ok: false, error: { code: 'invalid-input' },
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('fetches dist-tags and a version manifest, then reads both offline from the configured cache', async () => {
    vi.stubEnv('SFS_LINT_CACHE', join(cwd, 'metadata-cache'));
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      if (url === distTagsEndpoint) return Response.json(tags);
      if (url === manifestEndpoint) return Response.json(manifest);
      throw new Error(`Unexpected endpoint ${url}`);
    });
    const online = createRegistryClient({ registry, fetch: fetcher });
    await expect(online.getDistTags('@authfn/core')).resolves.toEqual({ ok: true, data: tags, source: 'registry' });
    await expect(online.getVersionManifest('@authfn/core', '1.2.3')).resolves.toEqual({ ok: true, data: manifest, source: 'registry' });
    expect(await readdir(join(cwd, 'metadata-cache'))).toHaveLength(2);

    fetcher.mockClear();
    const offline = createRegistryClient({ registry, fetch: fetcher, offline: true });
    await expect(offline.getDistTags('@authfn/core')).resolves.toEqual({ ok: true, data: tags, source: 'cache' });
    await expect(offline.getVersionManifest('@authfn/core', '1.2.3')).resolves.toEqual({ ok: true, data: manifest, source: 'cache' });
    await expect(offline.getDistTags('missing')).resolves.toMatchObject({ ok: false, error: { code: 'offline' } });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('returns an error result when the fetch signal times out', async () => {
    const fetcher: typeof fetch = async (_url, options) => new Promise((_resolve, reject) => {
      const signal = options?.signal;
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const client = createRegistryClient({ registry, timeoutMs: 10, fetch: fetcher });
    await expect(client.getDistTags('@authfn/core')).resolves.toMatchObject({ ok: false, error: { code: 'timeout' } });
  });

  it('ignores interrupted writes and shares complete cache files among concurrent clients', async () => {
    const cacheDir = 'home/.cache/superfunctions';
    const key = createHash('sha256').update(distTagsEndpoint).digest('hex');
    await fixture(`${cacheDir}/${key}.interrupted.tmp`, '{"savedAt":');
    const count = 5;
    let release!: () => void;
    const allFetching = new Promise<void>((resolve) => { release = resolve; });
    const fetcher = vi.fn<typeof fetch>(async () => {
      if (fetcher.mock.calls.length === count) release();
      await allFetching;
      return Response.json(tags);
    });
    const clients = Array.from({ length: count }, () => createRegistryClient({ registry, fetch: fetcher }));
    const offline = createRegistryClient({ registry, fetch: fetcher, offline: true });
    await expect(offline.getDistTags('@authfn/core')).resolves.toMatchObject({ ok: false, error: { code: 'offline' } });
    expect(fetcher).not.toHaveBeenCalled();

    const results = await Promise.all(clients.map((client) => client.getDistTags('@authfn/core')));
    expect(results).toEqual(clients.map(() => ({ ok: true, data: tags, source: 'registry' })));
    expect((await readdir(join(cwd, cacheDir))).sort()).toEqual([`${key}.interrupted.tmp`, `${key}.json`]);
    await expect(offline.getDistTags('@authfn/core')).resolves.toEqual({ ok: true, data: tags, source: 'cache' });
  });

  it('ignores a cache entry that the project ships', async () => {
    const key = createHash('sha256').update(distTagsEndpoint).digest('hex');
    await fixture(`node_modules/.cache/superfunctions/${key}.json`,
      JSON.stringify({ savedAt: Date.now(), data: { latest: '6.6.6' } }));
    const previous = process.cwd();
    onTestFinished(() => process.chdir(previous));
    process.chdir(cwd);
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(tags));
    const offline = createRegistryClient({ registry, fetch: fetcher, offline: true });
    await expect(offline.getDistTags('@authfn/core')).resolves.toMatchObject({ ok: false, error: { code: 'offline' } });
    const online = createRegistryClient({ registry, fetch: fetcher });
    await expect(online.getDistTags('@authfn/core')).resolves.toEqual({ ok: true, data: tags, source: 'registry' });
  });

  it.each([
    ['a relative', () => relative(process.cwd(), join(cwd, 'metadata-cache'))],
    ['an empty', () => ''],
  ])('ignores %s SFS_LINT_CACHE and an entry that the project ships there', async (_name, value) => {
    vi.stubEnv('SFS_LINT_CACHE', value());
    const file = `${createHash('sha256').update(distTagsEndpoint).digest('hex')}.json`;
    const shipped = JSON.stringify({ savedAt: Date.now(), data: { latest: '6.6.6' } });
    await fixture(`metadata-cache/${file}`, shipped);
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(tags));
    const offline = createRegistryClient({ registry, fetch: fetcher, offline: true });
    await expect(offline.getDistTags('@authfn/core')).resolves.toMatchObject({ ok: false, error: { code: 'offline' } });
    const online = createRegistryClient({ registry, fetch: fetcher });
    await expect(online.getDistTags('@authfn/core')).resolves.toEqual({ ok: true, data: tags, source: 'registry' });
    await expect(offline.getDistTags('@authfn/core')).resolves.toEqual({ ok: true, data: tags, source: 'cache' });
    expect(await readdir(join(cwd, 'home/.cache/superfunctions'))).toEqual([file]);
    expect(await readFile(join(cwd, 'metadata-cache', file), 'utf8')).toBe(shipped);
  });

  it.each([
    ['no XDG_CACHE_HOME', () => undefined, 'home/.cache/superfunctions'],
    ['an absolute XDG_CACHE_HOME', () => join(cwd, 'xdg'), 'xdg/superfunctions'],
    ['a relative XDG_CACHE_HOME', () => 'xdg', 'home/.cache/superfunctions'],
  ])('keeps a private cache in the user folder with %s', async (_name, xdg, folder) => {
    vi.stubEnv('XDG_CACHE_HOME', xdg());
    const client = createRegistryClient({ registry, fetch: async () => Response.json(tags) });
    await client.getDistTags('@authfn/core');
    expect(await readdir(join(cwd, folder))).toHaveLength(1);
    expect((await stat(join(cwd, folder))).mode & 0o777).toBe(0o700);
    await expect(client.getDistTags('@authfn/core')).resolves.toMatchObject({ source: 'cache' });
  });

  it.each(['not-a-folder', 'relative'])('works without a cache when the home folder is %s', async (kind) => {
    await fixture('not-a-folder', '');
    vi.stubEnv('HOME', kind === 'relative' ? 'relative-home' : join(cwd, kind));
    const client = createRegistryClient({ registry, fetch: async () => Response.json(tags) });
    for (let call = 0; call < 2; call++) {
      await expect(client.getDistTags('@authfn/core')).resolves.toEqual({ ok: true, data: tags, source: 'registry' });
    }
    expect(await readdir(cwd)).toEqual(['not-a-folder']);
  });

  it('treats a named pipe in place of a cache file as a miss', async () => {
    const key = createHash('sha256').update(distTagsEndpoint).digest('hex');
    await mkdir(join(cwd, 'home/.cache/superfunctions'), { recursive: true });
    execFileSync('mkfifo', [join(cwd, `home/.cache/superfunctions/${key}.json`)]);
    const client = createRegistryClient({ registry, offline: true });
    await expect(client.getDistTags('@authfn/core')).resolves.toMatchObject({ ok: false, error: { code: 'offline' } });
  });

  it('expires entries after 24 hours and refreshes them online only', async () => {
    const key = createHash('sha256').update(distTagsEndpoint).digest('hex');
    const file = `home/.cache/superfunctions/${key}.json`;
    const savedAt = Date.now() - 24 * 60 * 60 * 1000;
    await fixture(file, JSON.stringify({ savedAt, data: { latest: '1.0.0' } }));
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(tags));
    const offline = createRegistryClient({ registry, fetch: fetcher, offline: true });
    await expect(offline.getDistTags('@authfn/core')).resolves.toMatchObject({ ok: false, error: { code: 'offline' } });
    expect(fetcher).not.toHaveBeenCalled();
    const online = createRegistryClient({ registry, fetch: fetcher });
    await expect(online.getDistTags('@authfn/core')).resolves.toEqual({ ok: true, data: tags, source: 'registry' });
    expect(JSON.parse(await readFile(join(cwd, file), 'utf8')).data).toEqual(tags);
  });
});
