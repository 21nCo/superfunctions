import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProject, type LintConfig, type RegistryOptions } from '@superfunctions/project';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { formatJson, runLint, type Pack } from '../index.js';
import { runLintWithVersionLag, type Finding } from '../run.js';

const lagRule = 'superfunctions/version-lag';
const unknownRule = 'superfunctions/version-lag-unknown';
let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'sfs-version-lag-'));
  vi.stubEnv('SFS_LINT_CACHE', join(cwd, 'registry-cache'));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
});

async function fixture(dependencies: Record<string, string>, lint?: LintConfig) {
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ dependencies }));
  if (lint) await writeFile(join(cwd, 'superfunctions.config.json'), JSON.stringify({ lint }));
}

function registry(latest: string) {
  return vi.fn<typeof fetch>(async () => Response.json({ latest, next: '99.0.0' }));
}

function lagFindings(findings: Finding[]) {
  return findings.filter(({ rule }) => rule === lagRule || rule === unknownRule);
}

async function check(registryOptions: RegistryOptions) {
  const project = await loadProject({ cwd });
  return lagFindings(await runLintWithVersionLag({ project }, registryOptions));
}

it.each([
  ['authfn', '0.4.0', '0.10.0', true],
  ['@superfunctions/db', '0.2.1', '0.3.4', false],
  ['@mcpfn/core', '0.0.5', '0.3.0', true],
  ['authfn', '1.9.0', '2.0.0', true],
  ['@mcpfn/core', '0.0.2-pagerrr.1', '0.2.0', false],
  ['@mcpfn/core', '0.0.2-pagerrr.1', '0.3.0', true],
  ['@mcpfn/core', '0.0.2', '0.3.0-ALPHA.0', true],
  ['authfn', '0.8.0', '0.7.9', false],
  ['authfn', '2.0.0', '1.99.0', false],
] as const)('checks %s %s against latest %s (lag: %s)', async (name, pin, latest, behind) => {
  await fixture({ [name]: pin });
  const fetch = registry(latest);
  const findings = await check({ fetch });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(findings).toEqual(behind ? [expect.objectContaining({
    rule: lagRule, file: 'package.json', match: `${name}@${pin}`, severity: 'warn',
    message: expect.stringContaining(`npm latest (${latest})`),
  })] : []);
});

it('uses the configured threshold and matches ignores against registry package names', async () => {
  await fixture({ authfn: '0.2.1', oldMcp: 'npm:@mcpfn/core@0.0.2', example: '1.0.0' },
    { versionLag: { maxMinorsBehind: 0, ignore: ['@mcpfn/*'] } });
  const fetch = registry('0.3.0');
  vi.stubGlobal('fetch', fetch);
  const findings = lagFindings(await runLint({ project: await loadProject({ cwd }) }));
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/-/package/authfn/dist-tags']);
  expect(findings).toEqual([expect.objectContaining({ rule: lagRule, fn: 'authfn', severity: 'warn' })]);
});

it('uses workspace settings and the resolved install for a range, sharing one lookup per package', async () => {
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ workspaces: ['apps/*'], dependencies: { authfn: '^0.4.0' } }));
  const workspace = join(cwd, 'apps', 'member');
  const installed = join(cwd, 'node_modules', 'authfn');
  await mkdir(workspace, { recursive: true });
  await mkdir(installed, { recursive: true });
  await writeFile(join(workspace, 'package.json'), JSON.stringify({ dependencies: { authfn: '^0.4.0' } }));
  await writeFile(join(workspace, 'superfunctions.config.json'), JSON.stringify({ lint: {
    versionLag: { maxMinorsBehind: 0 }, rules: { [lagRule]: 'info' },
  } }));
  await writeFile(join(installed, 'package.json'), JSON.stringify({ name: 'authfn', version: '0.4.3' }));
  const fetch = registry('0.6.0');
  expect(await check({ fetch })).toEqual([expect.objectContaining({
    rule: lagRule, file: 'apps/member/package.json', match: 'authfn@0.4.3', severity: 'info',
  })]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('uses the aliased package identity for lookup and skips non-registry declarations', async () => {
  await fixture({ oldMcp: 'npm:@mcpfn/core@0.0.2', authfn: 'file:../authfn', '@authfn/password': 'workspace:*' });
  const fetch = registry('0.3.0');
  expect(await check({ fetch })).toEqual([expect.objectContaining({ rule: lagRule, match: '@mcpfn/core@0.0.2' })]);
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/-/package/@mcpfn%2Fcore/dist-tags']);
});

it.each([{ next: '2.0.0' }, { latest: 'forged-tag' }, { latest: '1.2.3+bad..metadata' }, { latest: '1.2.3-01' }])(
  'warns when dist-tags has no usable latest version (%j)', async tags => {
    await fixture({ authfn: '0.4.0' });
    expect(await check({ fetch: async () => Response.json(tags) })).toEqual([
      expect.objectContaining({ rule: unknownRule, severity: 'warn', message: expect.stringContaining('missing or invalid') }),
    ]);
  },
);

it('returns an unknown warning on a registry timeout', async () => {
  await fixture({ authfn: '0.4.0' });
  const fetch: typeof globalThis.fetch = async (_url, options) => {
    const signal = options!.signal!;
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    throw signal.reason;
  };
  expect(await check({ fetch, timeoutMs: 10 })).toEqual([
    expect.objectContaining({ rule: unknownRule, severity: 'warn', message: expect.stringContaining('timed out') }),
  ]);
});

it('returns an unknown warning when npm rejects the lookup', async () => {
  await fixture({ authfn: '0.4.0' });
  expect(await check({ fetch: async () => new Response(null, { status: 503 }) })).toEqual([
    expect.objectContaining({ rule: unknownRule, severity: 'warn', message: expect.stringContaining('HTTP 503') }),
  ]);
});

it('returns an unknown warning for an uninstalled range without guessing its version', async () => {
  await fixture({ authfn: '^0.4.0' });
  const fetch = registry('0.10.0');
  expect(await check({ fetch })).toEqual([
    expect.objectContaining({ rule: unknownRule, severity: 'warn', message: expect.stringContaining('no resolved npm version') }),
  ]);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['authfn', '^0.4.0', 'authfn', '0.10.0', unknownRule],
  ['authfn', '0.4.0 - 0.4.9', 'authfn', '0.4.3', lagRule],
  ['authfn', '>= 0.4.0\t0.4.1 - 0.4.9', 'authfn', '0.4.3', lagRule],
  ['authfn', '0.4.0 - 0.4.9', 'authfn', '0.5.0', unknownRule],
  ['authfn', 'next', 'authfn', '0.10.0', unknownRule],
  ['oldMcp', 'npm:@mcpfn/core@^0.3.0', 'authfn', '0.3.0', unknownRule],
  ['authfn', '>=0.4 >=0.4.0-beta.1', 'authfn', '0.4.0-beta.2', unknownRule],
  ['authfn', '>0.4 >=0.5.0-beta.1', 'authfn', '0.5.0-beta.2', unknownRule],
  ['authfn', '>=0.4.0-beta.1 <0.5', 'authfn', '0.4.0-beta.2', lagRule],
  ['authfn', '0.4.0+bad..metadata', 'authfn', '0.4.0', unknownRule],
  ['authfn', '>=V0.4.0 <0.5', 'authfn', '0.4.0', unknownRule],
  ['authfn', '^0.4.0', 'authfn', '0.4.0+bad..metadata', unknownRule],
  ['authfn', '^0.4.0', 'authfn', '0.4.0+valid.01', lagRule],
] as const)('checks version evidence for %s at %s with %s %s (%s)', async (name, spec, installedName, version, rule) => {
  await fixture({ [name]: spec });
  const installed = join(cwd, 'node_modules', name);
  await mkdir(installed, { recursive: true });
  await writeFile(join(installed, 'package.json'), JSON.stringify({ name: installedName, version }));
  const fetch = registry('0.10.0');
  expect(await check({ fetch })).toEqual([
    expect.objectContaining({ rule, severity: 'warn',
      message: expect.stringContaining(rule === unknownRule ? 'no resolved npm version' : 'behind npm latest') }),
  ]);
  expect(fetch).toHaveBeenCalledTimes(rule === unknownRule ? 0 : 1);
});

it.each([false, true])('warns for an unresolved Superfunctions catalog (offline: %s)', async offline => {
  await fixture({ authfn: 'catalog:', example: 'catalog:' });
  const fetch = registry('0.10.0');
  expect(await check({ offline, fetch })).toEqual([
    expect.objectContaining({ rule: unknownRule, severity: 'warn', match: 'authfn',
      message: expect.stringContaining(offline ? 'offline mode' : 'no resolved npm version') }),
  ]);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  [false, undefined, lagRule, 'warn'],
  [true, undefined, unknownRule, 'warn'],
  [true, { [unknownRule]: 'error' }, unknownRule, 'error'],
] as const)('uses dependency severity with source-scoped adoption (offline: %s, rules: %j)',
  async (offline, rules, rule, severity) => {
    await fixture({ authfn: '0.4.0' }, { adopt: [{ fn: 'authfn', paths: ['src/**'] }], rules });
    expect(await check({ offline, fetch: registry('0.10.0') })).toEqual([
      expect.objectContaining({ rule, severity, file: 'package.json', fn: 'authfn' }),
    ]);
  });

it('includes zero counts when a generic pack run checks a current dependency', async () => {
  await fixture({ authfn: '0.4.0' });
  const project = await loadProject({ cwd });
  const packs: Pack[] = [{ id: 'example', engine: '^0.1', rules: [] }];
  const findings = await runLintWithVersionLag({ project, packs }, { fetch: registry('0.4.0') });
  expect(findings).toEqual([]);
  expect(JSON.parse(formatJson(findings)).counts.bySeverity).toEqual({ error: 0, warn: 0, info: 0, off: 0 });
});

it('returns an unknown warning offline without using the registry or a fresh cache entry', async () => {
  await fixture({ authfn: '0.4.0' });
  const fetch = registry('0.4.1');
  expect(await check({ fetch })).toEqual([]);
  fetch.mockClear();
  expect(await check({ offline: true, fetch })).toEqual([
    expect.objectContaining({ rule: unknownRule, severity: 'warn', message: expect.stringContaining('offline mode') }),
  ]);
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps existing static lint calls network-free without a version-lag setting', async () => {
  await fixture({ authfn: '0.4.0' });
  const fetch = registry('0.10.0');
  vi.stubGlobal('fetch', fetch);
  expect(lagFindings(await runLint({ project: await loadProject({ cwd }) }))).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});
