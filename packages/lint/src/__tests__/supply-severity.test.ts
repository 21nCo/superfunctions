import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadProject, type LintConfig } from '@superfunctions/project';
import { loadSource } from '@superfunctions/project/source';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readDirectives } from '../directives.js';
import { readFile } from '../facets.js';
import { formatJson, formatText, LintConfigurationError, runLint, type Pack } from '../index.js';
import { createPolicy } from '../severity.js';

let cwd: string;
beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), 'sfs-supply-')); });
afterEach(() => rm(cwd, { recursive: true, force: true }));

async function write(files: Record<string, string | object>) {
  for (const [file, value] of Object.entries(files)) {
    const path = join(cwd, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
  }
}

function pack(fn: string): Pack {
  return { id: fn, fn, engine: '^0.1', rules: [{ id: `${fn}/old-call`, message: 'Use the package.', match: { call: 'oldCall' } }] };
}

async function lint(...packs: Pack[]) {
  return runLint({ project: await loadProject({ cwd }), packs });
}

it('enforces a library initialized through a configured source file and db through the adapter', async () => {
  await write({
    'superfunctions.config.json': { libraries: ['./src/auth.ts'], adapter: { type: 'drizzle' } },
    'package.json': { dependencies: { authfn: '0.13.2' } },
    'node_modules/authfn/package.json': { name: 'authfn', version: '0.13.2' },
    'src/auth.ts': "import { authfn as init } from 'authfn'; init({}); oldCall();",
  });
  const findings = await lint(pack('authfn'), pack('db'));
  expect(findings.map(({ rule, severity }) => [rule, severity])).toEqual([
    ['authfn/old-call', 'error'], ['db/old-call', 'error'],
  ]);
});

it('enforces metadata-only adoption, reports a confirmation note, and suggests an unadopted fn', async () => {
  await write({
    'package.json': { dependencies: { '@example/custom': '1.0.0' } },
    'node_modules/@example/custom/package.json': { name: '@example/custom', version: '1.0.0', superfunctions: { fn: 'custom' } },
    'src/index.ts': 'oldCall();',
  });
  const findings = await lint(pack('custom'), pack('authfn'));
  expect(findings).toEqual([
    expect.objectContaining({ rule: 'superfunctions/adopted-by-dependency-only', fn: 'custom', severity: 'info' }),
    expect.objectContaining({ rule: 'authfn/old-call', severity: 'info' }),
    expect.objectContaining({ rule: 'custom/old-call', severity: 'error' }),
  ]);
});

it('keeps a member dependency adoption note when only the root configures an adapter', async () => {
  await write({
    'package.json': { workspaces: ['apps/*'] },
    'superfunctions.config.json': { adapter: { type: 'drizzle' } },
    'apps/web/package.json': { dependencies: { '@superfunctions/db': '0.0.1' } },
  });
  expect(await lint()).toContainEqual(expect.objectContaining({
    rule: 'superfunctions/adopted-by-dependency-only', file: 'apps/web/package.json', fn: 'db', severity: 'info',
  }));
});

it('keeps declined findings in JSON counts and hides them from the visible results', async () => {
  const config: LintConfig = { decline: { searchfn: { reason: 'Project-specific search' } }, rules: { 'searchfn/old-call': 'error' } };
  await write({
    'superfunctions.config.json': { lint: config },
    'package.json': { dependencies: { searchfn: '0.4.1' } },
    'src/index.ts': 'oldCall();',
  });
  const findings = await lint(pack('searchfn'));
  expect(findings).toEqual([expect.objectContaining({ rule: 'searchfn/old-call', severity: 'off' })]);
  expect(JSON.parse(formatJson(findings))).toMatchObject({
    findings: [], counts: { bySeverity: { off: 1 }, byRule: { 'searchfn/old-call': 1 }, byFunction: { searchfn: 1 } },
  });
  expect(formatText(findings)).toBe('0 findings\n');
});

it('intersects scoped adoption paths with lint.scopes and reports an adopted fn without a dependency', async () => {
  await write({
    'superfunctions.config.json': { lint: {
      adopt: [{ fn: 'mcpfn', paths: ['src/{api,extra}/**'] }], scopes: { mcpfn: ['src/{api,ui}/**'] },
    } },
    'src/api/runtime.ts': 'oldCall();',
    'src/extra/runtime.ts': 'oldCall();',
    'src/ui/runtime.ts': 'oldCall();',
  });
  expect((await lint(pack('mcpfn'))).map(({ file, rule, severity }) => [file, rule, severity])).toEqual([
    ['src/api/runtime.ts', 'mcpfn/old-call', 'error'],
    ['src/extra/runtime.ts', 'mcpfn/old-call', 'info'],
    ['src/ui/runtime.ts', 'mcpfn/old-call', 'info'],
    ['superfunctions.config.json', 'superfunctions/declared-not-installed', 'info'],
  ]);
});

it('applies paths and severity overrides in nested configs relative to their own directories', async () => {
  await write({
    'package.json': { workspaces: ['apps/*'], dependencies: { '@mcpfn/core': '0.0.7' } },
    'apps/one/package.json': {},
    'apps/two/package.json': {},
    'apps/one/superfunctions.config.json': { lint: {
      rules: { 'mcpfn/old-call': 'warn' }, allow: { 'mcpfn/old-call': ['src/generated.ts'] },
    } },
    'apps/one/src/generated.ts': 'oldCall();',
    'apps/one/src/index.ts': 'oldCall();',
    'apps/two/src/index.ts': 'oldCall();',
  });
  const findings = (await lint(pack('mcpfn'))).filter(({ rule }) => rule === 'mcpfn/old-call');
  expect(findings.map(({ file, severity }) => [file, severity])).toEqual([
    ['apps/one/src/generated.ts', 'off'], ['apps/one/src/index.ts', 'warn'], ['apps/two/src/index.ts', 'error'],
  ]);
});

it('honours adapter directories and active exceptions while expired exceptions warn and leave the rule active', async () => {
  await write({
    'superfunctions.config.json': { adapter: { type: 'drizzle' }, lint: {
      adapterDirs: ['src/adapters', 'src/other-adapters/**', 'src/(internal)/adapters', 'src/*/database'],
      exceptions: [
        { rule: 'db/old-call', paths: ['src/expired.ts'], issue: 'SFNS-101', expires: '2000-01-01' },
        { rule: 'db/old-call', paths: ['src/active.ts'], issue: 'SFNS-102', expires: '2999-01-01' },
      ],
    } },
    'src/(internal)/adapters/query.ts': 'oldCall();',
    'src/adapters/query.ts': 'oldCall();',
    'src/other-adapters/query.ts': 'oldCall();',
    'src/expired.ts': 'oldCall();',
    'src/active.ts': 'oldCall();',
    'src/team/database/query.ts': 'oldCall();',
  });
  const findings = await lint(pack('db'), pack('mcpfn'));
  expect(findings.filter(({ pack }) => pack !== 'mcpfn').map(({ file, rule, severity }) => [file, rule, severity])).toEqual([
    ['src/(internal)/adapters/query.ts', 'db/old-call', 'off'],
    ['src/active.ts', 'db/old-call', 'off'],
    ['src/adapters/query.ts', 'db/old-call', 'off'],
    ['src/expired.ts', 'db/old-call', 'error'],
    ['src/other-adapters/query.ts', 'db/old-call', 'off'],
    ['src/team/database/query.ts', 'db/old-call', 'off'],
    ['superfunctions.config.json', 'superfunctions/stale-exception', 'warn'],
  ]);
  expect(findings.find(({ pack, file }) => pack === 'mcpfn' && file === 'src/adapters/query.ts')?.severity).toBe('info');
});

it.each([
  ['src/index.ts', '// sfs-lint-disable-next-line authfn/old-call -- SFNS-101'],
  ['src/index.ts', '/*\n * sfs-lint-disable-next-line authfn/old-call -- SFNS-101\n */'],
  ['src/index.ts', '/**\n * sfs-lint-disable-next-line authfn/old-call -- SFNS-101\n */'],
  ['src/index.svelte', '<!-- sfs-lint-disable-next-line authfn/old-call -- SFNS-101 -->'],
])('applies the %s directive to the following line only', async (file, comment) => {
  const call = file.endsWith('.svelte') ? '<script>\noldCall();\n</script>' : 'oldCall();';
  const first = file.endsWith('.svelte') ? '<script>oldCall();</script>' : 'oldCall();';
  await write({ [file]: `${comment}\r\n${first}\r\n${call}\n` });
  expect((await lint(pack('authfn'))).map(({ severity }) => severity)).toEqual(['off', 'info']);
});

it('requires a valid issue key in real directive comments and ignores directive-shaped strings', async () => {
  await write({ 'src/index.ts': [
    "const message = '// sfs-lint-disable-next-line authfn/old-call';",
    '// sfs-lint-disable-next-line authfn/old-call',
    'oldCall();',
    '/* sfs-lint-disable-next-line authfn/old-call -- missing */',
    'oldCall();',
  ].join('\n') });
  expect((await lint(pack('authfn'))).map(({ rule, line, severity }) => [rule, line, severity])).toEqual([
    ['superfunctions/disable-needs-issue', 2, 'error'], ['authfn/old-call', 3, 'info'],
    ['superfunctions/disable-needs-issue', 4, 'error'], ['authfn/old-call', 5, 'info'],
  ]);
});

it('honors issue-backed SQL line directives and reports those without an issue', async () => {
  const rule = 'db/legacy-table';
  const migration = 'CREATE TABLE legacy_table (id int);';
  await write({
    'superfunctions.config.json': { adapter: { type: 'drizzle' } },
    'migrations/001.sql': [
      `-- sfs-lint-disable-next-line ${rule} -- SFNS-101`, migration,
      `-- sfs-lint-disable-next-line ${rule}`, migration,
    ].join('\n'),
  });
  const findings = await lint({ ...pack('db'), rules: [{ id: rule, message: 'Use the replacement table.', match: { sqlTable: '^legacy_table$' } }] });
  expect(findings.map(({ rule, line, severity }) => [rule, line, severity])).toEqual([
    [rule, 2, 'off'], ['superfunctions/disable-needs-issue', 3, 'error'], [rule, 4, 'error'],
  ]);
});

it('flags Pager-style tarballs, catalog-resolved git specs and an OMR-style local-worktree lock', async () => {
  await write({
    'package.json': { dependencies: {
      '@mcpfn/core': 'file:vendor/npm/mcpfn-core.tgz', '@authfn/password': 'catalog:forks',
      '@filefn/server': 'workspace:*', other: './vendor/other',
    } },
    'pnpm-workspace.yaml': "catalogs:\n  forks:\n    '@authfn/password': github:example/authfn#test-branch\n",
    'superfunctions.lock.json': { mode: 'local-worktree', branch: 'test-branch' },
  });
  const findings = (await lint()).filter(({ rule }) => rule === 'superfunctions/no-local-source');
  expect(findings).toHaveLength(3);
  expect(findings.map(({ match }) => match)).toEqual([
    expect.stringContaining('catalog:forks → github:example/authfn'), expect.stringContaining('file:vendor/npm/'), 'local-worktree',
  ]);
  expect(findings.every(({ severity }) => severity === 'error')).toBe(true);
});

it('finds the Subset-style mixed pins, including a catalog pin, and a plugin incompatible with its resolved authfn', async () => {
  await write({
    'package.json': { dependencies: { authfn: '0.13.2', '@authfn/password': '0.3.5' } },
    'pnpm-workspace.yaml': "packages: ['apps/*']\ncatalog:\n  '@mcpfn/core': 0.0.5\n",
    'apps/one/package.json': { dependencies: { '@mcpfn/core': 'catalog:' } },
    'apps/two/package.json': { dependencies: { '@mcpfn/core': '0.0.7' } },
    'node_modules/authfn/package.json': { name: 'authfn', version: '0.13.2' },
    'node_modules/@authfn/password/package.json': {
      name: '@authfn/password', version: '0.3.5', peerDependencies: { authfn: '^0.12.0' },
    },
  });
  const findings = (await lint()).filter(({ rule }) => rule === 'superfunctions/mixed-versions');
  expect(findings.map(({ fn, match }) => [fn, match])).toEqual([
    ['mcpfn', '@mcpfn/core: 0.0.5, 0.0.7'], ['authfn', '@authfn/password@^0.12.0 vs authfn@0.13.2'],
  ]);
});

it('rejects invalid lint config with an exit-code-2 diagnostic and JSON pointer before checking source', async () => {
  await write({ 'superfunctions.config.json': { lint: { rules: { 'db/old-call': 'warning' } } } });
  const check = lint(pack('db'));
  await expect(check).rejects.toBeInstanceOf(LintConfigurationError);
  await expect(check).rejects.toMatchObject({
    exitCode: 2, message: expect.stringContaining('superfunctions.config.json/lint/rules/db~1old-call'),
  });
});

it('finds distinct installed workspace copies even when the declared ranges are identical', async () => {
  await write({
    'package.json': { workspaces: ['apps/*'] },
    'apps/one/package.json': { dependencies: { '@mcpfn/core': '^0.0' } },
    'apps/two/package.json': { dependencies: { '@mcpfn/core': '^0.0' } },
    'apps/one/node_modules/@mcpfn/core/package.json': { name: '@mcpfn/core', version: '0.0.5' },
    'apps/two/node_modules/@mcpfn/core/package.json': { name: '@mcpfn/core', version: '0.0.7' },
  });
  const findings = (await lint()).filter(({ rule }) => rule === 'superfunctions/mixed-versions');
  expect(findings).toEqual([expect.objectContaining({ fn: 'mcpfn', match: '@mcpfn/core: 0.0.5, 0.0.7' })]);
});

it.each([
  ['=0.0.5', '^0.0.7', '0.0.7', true],
  ['=0.0.5', '0.0.7', undefined, true],
  ['=0.0.5', '*', undefined, false],
  ['=0.0.5', '0.0.5', undefined, false],
])('compares workspace pins %s and %s with available resolved evidence', async (one, two, installed, mixed) => {
  await write({
    'package.json': { workspaces: ['apps/*'] },
    'apps/one/package.json': { dependencies: { '@mcpfn/core': one } },
    'apps/two/package.json': { dependencies: { '@mcpfn/core': two } },
    ...(installed && { 'apps/two/node_modules/@mcpfn/core/package.json': { version: installed } }),
    ...(!mixed && { 'apps/one/node_modules/@mcpfn/core/package.json': { version: '0.0.7' } }),
  });
  const findings = (await lint()).filter(({ rule }) => rule === 'superfunctions/mixed-versions');
  expect(findings.map(({ match }) => match)).toEqual(mixed ? ['@mcpfn/core: 0.0.5, 0.0.7'] : []);
});

it('keeps a mixed-version error when an earlier contributor declines the function', async () => {
  await write({
    'package.json': { workspaces: ['apps/*'] },
    'apps/first/superfunctions.config.json': { lint: { decline: { mcpfn: { reason: 'Local experiment' } } } },
    ...Object.fromEntries(['first', 'second', 'third'].flatMap(app => [
      [`apps/${app}/package.json`, { dependencies: { '@mcpfn/core': '^0.0' } }],
      [`apps/${app}/node_modules/@mcpfn/core/package.json`, { version: app === 'third' ? '0.0.7' : '0.0.5' }],
    ])),
  });
  const mixed = async () => (await lint()).filter(({ rule }) => rule === 'superfunctions/mixed-versions');
  expect(await mixed()).toEqual([expect.objectContaining({ fn: 'mcpfn', severity: 'error' })]);
  await rm(join(cwd, 'apps/second/node_modules/@mcpfn/core/package.json'));
  expect(await mixed()).toEqual([expect.objectContaining({ fn: 'mcpfn', severity: 'off' })]);
});

it('recognizes an implicit function pack ID and keeps informational notes optional for generic packs', async () => {
  await write({
    'package.json': { dependencies: { authfn: '^0.13.0' } },
    'src/index.ts': 'oldCall();',
  });
  const registered = pack('authfn');
  const project = await loadProject({ cwd });
  const inferred = await runLint({ project, packs: [{ ...registered, fn: undefined }] });
  expect(inferred.map(({ severity }) => severity)).toEqual(['info', 'error']);
  const generic = await runLint({ project, packs: [{ ...pack('example'), fn: undefined }], includeAdoptionNotes: true });
  expect(generic.map(({ severity }) => severity)).toEqual(['info', undefined]);
});

it('checks installations in the adopting workspace and the workspace that owns a configured library', async () => {
  await write({
    'package.json': { workspaces: ['apps/*'] },
    'superfunctions.config.json': { libraries: ['apps/web/src/server.ts'], lint: { adopt: ['mcpfn', 'filefn'] } },
    'apps/web/package.json': { dependencies: { authfn: '^0.13.0', '@mcpfn/core': '^0.0.7', '@filefn/core': '^0.1.0' } },
    'apps/web/src/server.ts': "import { authfn } from 'authfn'; authfn({});",
    'apps/web/node_modules/authfn/package.json': { version: '0.13.2' },
    'apps/web/node_modules/@mcpfn/core/package.json': { version: '0.0.7' },
    'apps/other/package.json': { dependencies: { authfn: '^0.13.0' } },
    'apps/other/node_modules/authfn/package.json': { version: '0.13.2' },
  });
  const missing = async () => (await lint()).filter(({ rule }) => rule === 'superfunctions/declared-not-installed');
  expect((await missing()).map(({ match }) => match)).toEqual(['filefn']);
  await rm(join(cwd, 'apps/web/node_modules/authfn/package.json'));
  expect((await missing()).map(({ match }) => match)).toEqual(['authfn', 'filefn']);
  expect((await lint()).filter(({ rule, match }) => rule.endsWith('adopted-by-dependency-only') && match === 'mcpfn')).toEqual([]);
});

it.each([
  { adopt: [{ fn: 'mcpfn', paths: ['apps/{web,admin}/src/**'] }] },
  { adopt: ['mcpfn'], scopes: { mcpfn: ['apps/{web,admin}/src/**'] } },
])('requires an installation available to every workspace covered by %j', async config => {
  const dependencies = { '@mcpfn/core': '^0.0.7' };
  const installed = { version: '0.0.7' };
  await write({
    'package.json': { workspaces: ['apps', 'apps/*'] },
    'superfunctions.config.json': { lint: config },
    'apps/package.json': { name: 'apps' },
    'apps/admin/package.json': {},
    'apps/web/package.json': { dependencies },
    'apps/web/node_modules/@mcpfn/core/package.json': installed,
    'apps/other/package.json': { dependencies },
    'apps/other/node_modules/@mcpfn/core/package.json': installed,
  });
  const missing = async () => (await lint()).filter(({ rule }) => rule === 'superfunctions/declared-not-installed');
  expect(await missing()).toEqual([expect.objectContaining({ file: 'superfunctions.config.json', match: 'mcpfn' })]);
  await write({ 'apps/admin/node_modules/@mcpfn/core/package.json': installed });
  expect(await missing()).toEqual([]);
  await rm(join(cwd, 'apps/admin/node_modules/@mcpfn/core/package.json'));
  await write({ 'node_modules/@mcpfn/core/package.json': installed });
  expect(await missing()).toEqual([]);
});

it.each([
  { libraries: ['apps/web/src/server.ts'] },
  { autoDiscover: { patterns: ['apps/*/src/*.ts'] } },
])('checks the exact installed package for library selection %j', async config => {
  await write({
    'package.json': { workspaces: ['apps/*'] },
    'superfunctions.config.json': config,
    'apps/web/package.json': { dependencies: { '@authfn/password': '*' } },
    'apps/web/node_modules/@authfn/password/package.json': { name: '@authfn/password' },
    'apps/web/src/server.ts': "import { authfn } from 'authfn'; authfn({});",
    'apps/other/package.json': { dependencies: { authfn: '*' } },
    'apps/other/node_modules/authfn/package.json': { name: 'authfn' },
  });
  const missing = async () => (await lint()).filter(({ rule }) => rule === 'superfunctions/declared-not-installed');
  expect(await missing()).toEqual([expect.objectContaining({ match: 'authfn', severity: 'error' })]);

  await write({ 'apps/web/node_modules/authfn/package.json': { name: 'authfn' } });
  expect(await missing()).toEqual([]);
});

it.each([
  ['.pnp.cjs', '', 'info'], ['.pnp.js', '', 'info'],
  ['.pnp.cjs', 'apps/web/', 'info'], ['.pnp.cjs', 'examples/web/', 'error'],
])('applies %s to unresolved installations in %j at severity %s', async (loader, member, severity) => {
  await write({
    ...(member && { 'package.json': { packageManager: 'yarn@4.12.0', workspaces: ['apps/*'] } }),
    ...(severity === 'error' && { [member + 'package-lock.json']: {} }),
    [member + 'package.json']: { dependencies: { authfn: '*', '@mcpfn/core': '*' } },
    [member + 'superfunctions.config.json']: { libraries: ['src/server.ts'], lint: { adopt: ['mcpfn'] } },
    [member + 'src/server.ts']: "import { authfn } from 'authfn'; authfn({});",
    [loader]: 'throw new Error("Lint must not execute the loader");',
  });
  const project = await loadProject({ cwd: join(cwd, member) });
  const missing = (await runLint({ project })).filter(({ rule }) => rule === 'superfunctions/declared-not-installed');
  expect(missing.map(finding => [finding.match, finding.severity]).sort()).toEqual([['authfn', severity], ['mcpfn', severity]]);
});

it.each([{}, { 'apps/web/server/package.yaml': 'name: config-only-server' }])(
  'resolves an initializer alias through a config outside the workspace member set (%j)', async extra => {
    await write({
      'pnpm-workspace.yaml': 'packages: ["apps/*"]',
      'superfunctions.config.json': { libraries: ['apps/web/server/index.ts'] },
      'apps/web/package.json': { dependencies: { 'auth-alias': 'npm:authfn@*' } },
      'apps/web/server/superfunctions.config.json': {},
      'apps/web/server/index.ts': "import { authfn } from 'auth-alias'; authfn({});",
      ...extra,
    });
    expect(await lint()).toContainEqual(expect.objectContaining({
      rule: 'superfunctions/declared-not-installed', match: 'authfn', severity: 'error',
    }));
  });

it.each([
  ['package.json5', "{dependencies: {'authfn': 'file:vendor/authfn.tgz'}}"],
  ['package.yaml', 'dependencies: {authfn: "file:vendor/authfn.tgz"}'],
])('uses a pnpm member manifest %s for supply paths and exemptions', async (manifest, contents) => {
  const file = `apps/web/${manifest}`;
  const rule = 'superfunctions/no-local-source';
  await write({ 'pnpm-workspace.yaml': 'packages: ["apps/*"]', [file]: contents });
  expect(await lint()).toContainEqual(expect.objectContaining({ file, rule, severity: 'error' }));
  await write({ 'superfunctions.config.json': { lint: { allow: { [rule]: [file] } } } });
  expect(await lint()).toContainEqual(expect.objectContaining({ file, rule, severity: 'off' }));
});

it('walks installed dependency edges to find a nested copy behind a generic dependency', async () => {
  await write({
    'package.json': { dependencies: { '@mcpfn/core': '^0.0', 'test-wrapper': '^1.0.0' } },
    'node_modules/@mcpfn/core/package.json': { version: '0.0.7' },
    'node_modules/test-wrapper/package.json': { dependencies: { '@mcpfn/core': '^0.0', 'test-wrapper': '^1.0.0' } },
    'node_modules/test-wrapper/node_modules/@mcpfn/core/package.json': { version: '0.0.5' },
  });
  expect(await lint()).toContainEqual(expect.objectContaining({ rule: 'superfunctions/mixed-versions', match: '@mcpfn/core: 0.0.5, 0.0.7' }));
});

it.each([['authfn', 'error'], ['test-core-wrapper', 'info']])(
  'checks a transitive AuthFn plugin when the app declares %s', async (declaration, severity) => {
    await write({
      'package.json': { dependencies: { [declaration]: '*', 'test-wrapper': '*' } },
      'node_modules/authfn/package.json': { version: '0.13.2' },
      'node_modules/test-core-wrapper/package.json': { dependencies: { authfn: '*' } },
      'node_modules/test-wrapper/package.json': { dependencies: { '@authfn/password': '*' } },
      'node_modules/test-wrapper/node_modules/@authfn/password/package.json': { peerDependencies: { authfn: '^0.12.0' } },
    });
    expect(await lint()).toContainEqual(expect.objectContaining({
      rule: 'superfunctions/mixed-versions', match: '@authfn/password@^0.12.0 vs authfn@0.13.2', severity,
    }));
  });

it('applies adoption scope and decline to function supply findings', async () => {
  await write({
    'superfunctions.config.json': { lint: {
      decline: { authfn: { reason: 'Local experiment' } }, scopes: { mcpfn: ['src/**'] },
    } },
    'package.json': { dependencies: { authfn: 'file:vendor/authfn.tgz', '@mcpfn/core': 'file:vendor/mcpfn.tgz' } },
  });
  const findings = (await lint()).filter(({ rule }) => rule === 'superfunctions/no-local-source');
  expect(findings.map(({ fn, severity }) => [fn, severity])).toEqual([['mcpfn', 'info'], ['authfn', 'off']]);
  expect(JSON.parse(formatJson(findings)).counts.bySeverity).toEqual({ off: 1, info: 1, warn: 0, error: 0 });
});

it('keeps independent workspace adoption outside the parent adoption paths', async () => {
  await write({
    'package.json': { workspaces: ['apps/*'] },
    'superfunctions.config.json': { lint: { adopt: [{ fn: 'mcpfn', paths: ['src/**'] }] } },
    'apps/api/package.json': { dependencies: { '@mcpfn/core': '^0.0.7' } },
    'apps/api/src/index.ts': 'oldCall();',
  });
  expect(await lint(pack('mcpfn'))).toContainEqual(expect.objectContaining({ file: 'apps/api/src/index.ts', severity: 'error' }));
});

it('rejects parent paths and matches brace extensions without invoking the project walker', async () => {
  const rule = 'db/old-call';
  await write({
    'superfunctions.config.json': {
      adapter: { type: 'drizzle' },
      lint: { allow: { [rule]: ['../**', '{src,..}/**', '{bad,.}{,.}/**', 'src/{auth,session}.{ts,tsx}'] } },
    },
  });
  const project = await loadProject({ cwd });
  const walkFiles = vi.fn(async () => []);
  const policy = createPolicy({ ...project, walkFiles }, '2026-12-30');

  expect(policy.forFile(join(cwd, 'src/auth.ts'))(rule, 'db')).toBe('off');
  expect(policy.forFile(join(cwd, 'src/index.ts'))(rule, 'db')).toBe('error');
  expect(policy.forFile(join(cwd, 'bad/index.ts'))(rule, 'db')).toBe('error');
  expect(walkFiles).not.toHaveBeenCalled();
});

it('does not walk a policy glob through a symlink outside the project', async () => {
  const rule = 'db/old-call';
  const outside = await mkdtemp(join(tmpdir(), 'sfs-policy-outside-'));
  try {
    await writeFile(join(outside, 'query.ts'), 'oldCall();');
    await write({
      'superfunctions.config.json': { adapter: { type: 'drizzle' }, lint: { allow: { [rule]: ['alias/**'] } } },
      'src/index.ts': 'oldCall();',
    });
    await symlink(outside, join(cwd, 'alias'), 'dir');
    const project = await loadProject({ cwd });
    const walkFiles = vi.fn(project.walkFiles);
    const findings = await runLint({ project: { ...project, walkFiles }, packs: [pack('db')] });
    expect(findings.map(({ file, severity }) => [file, severity])).toEqual([['src/index.ts', 'error']]);
    expect(walkFiles).toHaveBeenCalledTimes(1);
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

it('applies rule overrides to stale exceptions and invalid directives', async () => {
  await write({
    'superfunctions.config.json': { lint: {
      rules: { 'superfunctions/stale-exception': 'error', 'superfunctions/disable-needs-issue': 'warn' },
      exceptions: [{ rule: 'db/old-call', paths: ['src/index.ts'], issue: 'SFNS-101', expires: '2000-01-01' }],
    } },
    'src/index.ts': '// sfs-lint-disable-next-line db/old-call\noldCall();',
  });
  expect((await lint()).map(({ rule, severity }) => [rule, severity])).toEqual([
    ['superfunctions/disable-needs-issue', 'warn'], ['superfunctions/stale-exception', 'error'],
  ]);
});

it.each([['^0.13.0', true], ['^0.13.2-beta.1', false], ['^0.13.2-beta.3', true], ['^0.12.0 || >=0.13.2-beta.1 <0.13.2', false]])(
  'compares an authfn prerelease against peer range %s', async (range, mismatch) => {
    await write({
      'package.json': { dependencies: { authfn: '*', '@authfn/password': '*' } },
      'node_modules/authfn/package.json': { version: '0.13.2-beta.2' },
      'node_modules/@authfn/password/package.json': { peerDependencies: { authfn: range } },
    });
    expect((await lint()).some(({ rule }) => rule === 'superfunctions/mixed-versions')).toBe(mismatch);
  },
);

it('ignores directive text rendered as JSX and accepts a JSX expression comment', async () => {
  const directive = 'sfs-lint-disable-next-line authfn/old-call -- SFNS-101';
  await write({ 'src/index.tsx': `const element = <div>\n// ${directive}\n{oldCall()}\n{/* ${directive} */}\n{oldCall()}\n</div>;` });
  expect((await lint(pack('authfn'))).map(({ line, severity }) => [line, severity])).toEqual([[3, 'info'], [5, 'off']]);
});

it('keeps ambiguous JSX directives inactive without TypeScript and tolerates parser depth limits', async () => {
  const source = '// sfs-lint-disable-next-line authfn/old-call -- SFNS-101\noldCall();';
  const jsx = readFile('index.tsx', `const x = <div>\n${source}\n</div>;`, {});
  expect(readDirectives(jsx).disabled.size).toBe(0);
  const loaded = await loadSource();
  if (loaded.status !== 'loaded') throw new Error('TypeScript is required for the parser fallback test');
  const parser = { ...loaded.source, parseSourceFile() { throw new RangeError('test parser depth'); } };
  const script = readFile('index.js', source, {});
  expect(readDirectives(script, parser).disabled.get(2)?.has('authfn/old-call')).toBe(true);
});

it.each([
  ['index.js', 'if (count < limit) count++;'],
  ['index.tsx', 'const names: Array<string> = [];'],
  ['index.jsx', 'const element = <>\n/* sfs-lint-disable-next-line authfn/old-call -- SFNS-101\n<span />\n</>;'],
  ['index.jsx', 'const element = <div><span / >\n// sfs-lint-disable-next-line authfn/old-call -- SFNS-101\n{oldCall()}\n</div>;'],
])('honors script directives in lexer-only %s', (path, prefix) => {
  const rule = 'authfn/old-call';
  const source = `${prefix}\n// sfs-lint-disable-next-line ${rule} -- SFNS-101\noldCall();\n// sfs-lint-disable-next-line ${rule}`;
  const result = readDirectives(readFile(path, source, {}));
  expect([...result.disabled]).toEqual([[prefix.split('\n').length + 2, new Set([rule])]]);
  expect(result.invalid).toHaveLength(1);
});

it('honors a directive immediately after a JavaScript label', () => {
  const rule = 'authfn/old-call';
  const file = readFile('index.js', `label:// sfs-lint-disable-next-line ${rule} -- SFNS-101\noldCall();`);
  expect(readDirectives(file).disabled).toEqual(new Map([[2, new Set([rule])]]));
});

it('honors a real JSX expression comment in lexer-only mode', () => {
  const rule = 'authfn/old-call';
  const source = `const element = <div value={count < limit}>\n// sfs-lint-disable-next-line ${rule} -- SFNS-101\n` +
    `{oldCall()}\n{/* sfs-lint-disable-next-line ${rule} -- SFNS-101 */}\n{oldCall()}\n</div>;`;
  const result = readDirectives(readFile('index.tsx', source, {}));
  expect([...result.disabled]).toEqual([[5, new Set([rule])]]);
});

it.each([
  ['line', '// sfs-lint-disable-next-line authfn/old-call -- SFNS-101'],
  ['block', '/* sfs-lint-disable-next-line authfn/old-call -- SFNS-101 */'],
])('honors a %s comment between JSX attributes in lexer-only mode', (_kind, comment) => {
  const file = readFile('index.tsx', ['const view = <Button', comment, 'onClick={() => oldCall()}', '/>;'].join('\n'));
  expect(readDirectives(file).disabled).toEqual(new Map([[3, new Set(['authfn/old-call'])]]));
});

it('scans lexer-only TSX generic arrows in proportion to the file length', () => {
  function scans(count: number) {
    const functions = 'function f() { const g = <Item extends object>(x: Item) => x; return <span />; }\n'.repeat(count);
    const file = readFile('index.tsx', functions + 'const view = <Item>text</Item>;\n' +
      '// sfs-lint-disable-next-line authfn/old-call -- SFNS-101\noldCall();');
    const exec = vi.spyOn(RegExp.prototype, 'exec');
    try {
      const result = readDirectives(file);
      return { result, count: exec.mock.calls.length };
    } finally {
      exec.mockRestore();
    }
  }
  const small = scans(64);
  const large = scans(256);
  expect(large.result.disabled.get(259)?.has('authfn/old-call')).toBe(true);
  expect(large.count).toBeLessThan(small.count * 5);
});

it('keeps real TypeScript directives after JSX text and ignores quoted attributes', async () => {
  const rule = 'authfn/old-call';
  const disable = 'sfs-lint-disable-next-line ' + rule + ' -- SFNS-101';
  await write({ 'src/index.tsx': [
    'const view = <div>', '<code>/api/*</code>', '{/* ' + disable + ' */}', '{oldCall()}',
    '<Item title="', '// ' + disable, '" value={oldCall()} />', '</div>;',
  ].join('\n') });
  expect((await lint(pack('authfn'))).map(({ line, severity }) => [line, severity])).toEqual([[4, 'off'], [7, 'info']]);
});

it.each([
  ['index.tsx', ['const view = <List<string>>', '// %s', '{oldCall()}', '</List>;']],
  ['index.jsx', ['const view = prefix + <span>', '// %s', '{oldCall()}', '</span>;']],
  ['index.vue', ['<div title="<!-- %s -->">', '<script>oldCall()</script>', '</div>']],
  ['index.vue', ['<style>', 'div::before { content: "<!-- %s -->" }', '</style><script>oldCall()</script>']],
])('ignores directive-shaped literal text in %s', (path, lines) => {
  const source = lines.join('\n').replace('%s', 'sfs-lint-disable-next-line authfn/old-call -- SFNS-101');
  expect(readDirectives(readFile(path, source)).disabled.size).toBe(0);
});

it('skips directive-shaped textarea text and still reads the next script', async () => {
  await write({ 'src/index.svelte': [
    '<textarea><!-- sfs-lint-disable-next-line authfn/old-call -- SFNS-101 -->',
    '<script>oldCall()</script>', '</textarea>', '<script>oldCall()</script>',
  ].join('\n') });
  expect((await lint(pack('authfn'))).map(({ line, severity }) => [line, severity])).toEqual([[4, 'info']]);
});

it('finds a script after a markup expression with an apostrophe', async () => {
  await write({ 'src/index.astro': [
    "<Card title={\`What's new\`} />", '<script>', "import { oldCall } from 'legacy';",
    'oldCall();', '</script>', "<Card title={\`It's\`} />",
  ].join('\n') });
  expect(await lint(pack('authfn'))).toEqual([expect.objectContaining({ rule: 'authfn/old-call', line: 4 })]);
});

it('formats zero severity counts for clean classified runs and preserves the generic empty output', async () => {
  const generic = { ...pack('example'), fn: undefined };
  expect(JSON.parse(formatJson(await lint(generic)))).toEqual({ schemaVersion: 1, findings: [] });
  const classified = { findings: [], counts: { bySeverity: { error: 0, warn: 0, info: 0, off: 0 }, byRule: {}, byFunction: {} } };
  expect(JSON.parse(formatJson(await lint(pack('db'))))).toMatchObject(classified);
  expect(JSON.parse(formatJson(await lint()))).toMatchObject(classified);
  expect(JSON.parse(formatJson([], { includeCounts: true }))).toMatchObject(classified);
});
