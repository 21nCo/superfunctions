import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadProject, type RegistryOptions } from '@superfunctions/project';
import { readProjectSourceFile } from '@superfunctions/project/files';
import { loadSource } from '@superfunctions/project/source';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BASELINE, runLintRatchet, type RatchetOptions } from '../baseline.js';
import { formatExceptionCoverage } from '../exceptions.js';
import { ENGINE_VERSION, type Pack } from '../pack.js';

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

vi.mock('@superfunctions/project/files', async importOriginal => {
  const files = await importOriginal<typeof import('@superfunctions/project/files')>();
  return { ...files, readProjectSourceFile: vi.fn(files.readProjectSourceFile) };
});

vi.mock('@superfunctions/project/source', async importOriginal => {
  const source = await importOriginal<typeof import('@superfunctions/project/source')>();
  return { ...source, loadSource: vi.fn(source.loadSource) };
});

const source = 'src/debt.ts';
const rule = 'uifn/legacy';
const issue = 'UIF-62';
const allow = { updateBaseline: true, allowIncrease: true, issue };
const confirm = { updateBaseline: true, confirmDecrease: true } as const;
const pack: Pack = {
  id: 'uifn',
  fn: 'uifn',
  engine: '^0.1',
  rules: [{ id: rule, message: 'Use the shared component.', match: { fileMentions: '\\blegacy(?=\\()' } }],
};

let cwd: string;
let baselinePath: string;

async function write(file: string, content: string) {
  const path = join(cwd, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function lint(flags?: RatchetOptions, packs = [pack], root = cwd, registry?: RegistryOptions) {
  return runLintRatchet({ project: await loadProject({ cwd: root }), packs }, flags, registry);
}

async function installFixture(directory: string) {
  const name = '@uifn/core';
  const version = '0.1.0';
  await write(join(directory, 'package.json'), JSON.stringify({ dependencies: { [name]: version } }));
  await write(join(directory, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));
}

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Lint Test', '-c', 'user.email=lint-test@example.test',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commit(subject: string, body?: string) {
  git('add', '-A');
  git('commit', '--allow-empty', '-m', subject, ...(body ? ['-m', body] : []));
  return git('rev-parse', 'HEAD');
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'sfs-ratchet-'));
  baselinePath = join(cwd, DEFAULT_BASELINE);
  vi.stubEnv('GITHUB_EVENT_PATH', undefined);
  vi.mocked(rename).mockClear();
  await write('.gitignore', 'node_modules/\n');
  await installFixture('.');
  await write('superfunctions.config.json', JSON.stringify({ lint: { adopt: ['uifn'] } }));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(cwd, { force: true, recursive: true });
});

describe('baseline counts', () => {
  it.skipIf(process.platform === 'win32')('checks for Git in the C locale outside a repository', async () => {
    await write(source, 'legacy();');
    await lint(allow);
    await rm(join(cwd, source));
    await write('bin/git', `#!/bin/sh
if { [ "$1" = ls-files ] || [ "$1" = rev-parse ]; } && [ "$LC_ALL" != C ]; then
  echo "Kein Git-Repository" >&2
  exit 128
fi
PATH="$TEST_GIT_PATH" exec git "$@"
`);
    await chmod(join(cwd, 'bin/git'), 0o755);
    vi.stubEnv('TEST_GIT_PATH', process.env.PATH);
    vi.stubEnv('PATH', `${join(cwd, 'bin')}:${process.env.PATH}`);
    vi.stubEnv('LC_ALL', 'de_DE.UTF-8');
    expect(await lint(confirm)).toMatchObject({ didUpdate: true, shrinkBy: 1, exitCode: 0 });
  });

  it.each(['preview', 'all', 'file', 'rule'] as const)('reports the lower counts for %s', async limit => {
    const other = 'src/other.ts';
    const alternative = 'uifn/alternative';
    const packs = [{ ...pack, rules: [...pack.rules, {
      ...pack.rules[0], id: alternative, match: { fileMentions: 'alternative' },
    }] }];
    await write(source, 'legacy(); legacy(); alternative();');
    await write(other, 'legacy();');
    const { increases } = await lint(allow, packs);
    const saved = await readFile(baselinePath, 'utf8');
    await write(source, 'legacy(); modern();');
    await write(other, 'modern();');

    const rows = increases.map(({ file, rule, fingerprint, after }) =>
      `  "${file}"  ${rule}  ${fingerprint}  saved ${after}, found ${after - 1}`).sort();
    if (limit === 'preview') {
      const preview = await lint({ updateBaseline: true }, packs);
      expect(preview).toMatchObject({ didUpdate: false, shrinkBy: 0 });
      expect(preview.updateNotice?.split('\n').slice(1)).toEqual(rows);
      expect(preview.updateNotice).toContain('Install all dependencies and use a complete checkout');
      expect(await readFile(baselinePath, 'utf8')).toBe(saved);
      return;
    }

    const confirmDecrease = limit === 'file' ? { file: source } : limit === 'rule' ? { rule } : true;
    const selected = increases.filter(entry => limit === 'file' ? entry.file === source : limit === 'rule' ? entry.rule === rule : true);
    const result = await lint({ ...confirm, confirmDecrease }, packs);
    expect(result).toMatchObject({ didUpdate: true, shrinkBy: selected.length });
    expect(result.updateNotice?.split('\n').slice(1)).toEqual(rows.filter(row =>
      selected.some(({ fingerprint }) => row.includes(fingerprint))));
    const before = JSON.parse(saved).counts;
    const after = JSON.parse(await readFile(baselinePath, 'utf8')).counts;
    for (const entry of increases) {
      const { file, rule, fingerprint, after: count } = entry;
      const prior = before[file][rule][fingerprint];
      expect(after[file]?.[rule]?.[fingerprint]).toEqual(selected.includes(entry)
        ? count === 1 ? undefined : { ...prior, count: count - 1 } : prior);
    }
    await write(other, 'legacy();');
    expect((await lint({}, packs)).exitCode).toBe(limit === 'file' ? 0 : 1);
  });

  it('preserves the approval for a tracked source linked into node_modules until confirmation', async () => {
    const target = 'node_modules/test-custom/template.ts';
    await write(target, 'legacy();');
    await mkdir(join(cwd, 'src'));
    await symlink(`../${target}`, join(cwd, source));
    git('init', '-q', '-b', 'main');
    await lint(allow);
    commit('Save linked source debt');
    const saved = await readFile(baselinePath, 'utf8');
    await write(target, 'modern();');
    expect(await lint({ updateBaseline: true })).toMatchObject({ didUpdate: false, updateNotice: expect.stringContaining(source) });
    expect(await readFile(baselinePath, 'utf8')).toBe(saved);
  });

  it('omits an appliesWhen rule whose prerequisite is absent even when confirming', async () => {
    const guarded = [{ ...pack, rules: [{ ...pack.rules[0], appliesWhen: { package: '@uifn/core', range: '^0.1.0' } }] }];
    await write(source, 'legacy();');
    await lint(allow, guarded);
    const saved = await readFile(baselinePath, 'utf8');
    await write('package.json', '{"dependencies":{"@uifn/core":"0.2.0"}}');
    await write('node_modules/@uifn/core/package.json', '{"name":"@uifn/core","version":"0.2.0"}');
    expect(await lint(confirm, guarded)).toMatchObject({ findings: [], didUpdate: false, updateNotice: undefined });
    expect(await readFile(baselinePath, 'utf8')).toBe(saved);
  });

  it('fails for a new occurrence and keeps its fingerprint after an inserted line', async () => {
    await write(source, 'legacy();');
    const initial = await lint(allow);
    const [{ fingerprint }] = initial.findings;
    expect(initial).toMatchObject({ didUpdate: true, exitCode: 0 });
    expect(JSON.parse(await readFile(baselinePath, 'utf8'))).toEqual({
      schemaVersion: 1,
      generatedAt: expect.any(String),
      engine: ENGINE_VERSION,
      counts: { [source]: { [rule]: { [fingerprint]: { count: 1, issue, at: expect.any(String) } } } },
    });
    await write(source, '// inserted\nlegacy();');
    expect(await lint()).toMatchObject({ exitCode: 0, increases: [], findings: [{ fingerprint, line: 2 }] });
    await write(source, '// inserted\nlegacy(); legacy();');
    expect(await lint()).toMatchObject({ exitCode: 1, uncovered: [{ fingerprint, before: 1, after: 2 }] });
  });

  it('writes confirmed decreases and refuses to raise counts without a valid issue and explicit approval', async () => {
    const other = 'src/other.ts';
    await write(source, 'legacy(); legacy();');
    await write(other, 'legacy();');
    await lint(allow);
    const initial = JSON.parse(await readFile(baselinePath, 'utf8'));
    await write(source, 'legacy();');
    await write(other, 'legacy(); legacy();');
    expect(await lint({ ...confirm, allowIncrease: true })).toMatchObject({
      didUpdate: true, exitCode: 1, shrinkBy: 1, refused: [{ file: other, before: 1, after: 2 }],
    });
    const shrunk = JSON.parse(await readFile(baselinePath, 'utf8'));
    const [firstCount] = Object.values(shrunk.counts[source][rule]);
    const [initialCount] = Object.values(initial.counts[source][rule]);
    expect(firstCount).toEqual({ ...(initialCount as object), count: 1 });
    expect(shrunk.counts[other]).toEqual(initial.counts[other]);
    for (const flags of [{ updateBaseline: true, issue }, { ...allow, issue: 'invalid' }]) {
      expect(await lint(flags)).toMatchObject({ exitCode: 1, didUpdate: false, refused: [{ file: other }] });
    }
    await lint({ ...allow, issue: 'SFNS-361' });
    const updated = JSON.parse(await readFile(baselinePath, 'utf8'));
    expect(Object.values(updated.counts[other][rule])).toEqual([{ count: 2, issue: 'SFNS-361', at: updated.generatedAt }]);
    expect(await lint()).toMatchObject({ shrinkBy: 0, increases: [], exitCode: 0 });

    await write(source, 'modern();');
    await write(other, 'legacy(); legacy(); legacy();');
    expect(await lint(allow)).toMatchObject({ didUpdate: true, shrinkBy: 0, updateNotice: expect.stringContaining(source) });
    expect(JSON.parse(await readFile(baselinePath, 'utf8')).counts[source]).toEqual(updated.counts[source]);
  });

  it('uses path-scoped adoption for default failure and includes unadopted findings in all mode', async () => {
    await write('superfunctions.config.json', JSON.stringify({ lint: {
      adopt: [{ fn: 'uifn', paths: ['src/adopted/**'] }],
      rules: { [rule]: 'warn' },
      ratchet: { scope: 'all', baseline: 'custom.json' },
    } }));
    await write('src/adopted/view.ts', 'legacy();');
    await write(source, 'legacy();');
    expect(await lint({ ratchet: 'adopted' })).toMatchObject({
      exitCode: 1, uncovered: [{ file: 'src/adopted/view.ts' }], increases: [{}, {}],
    });
    expect((await lint()).uncovered).toHaveLength(2);
    await lint(allow);
    expect(JSON.parse(await readFile(join(cwd, 'custom.json'), 'utf8')).counts).toHaveProperty([source]);
    await expect(readFile(baselinePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('ignores suppressed findings and refuses to overwrite a malformed baseline', async () => {
    await write(source, '// sfs-lint-disable-next-line uifn/legacy -- UIF-62\nlegacy();');
    expect(await lint({ ratchet: 'all' })).toMatchObject({ exitCode: 0, increases: [] });
    const malformed = '{"schemaVersion": 2, "counts": {}}';
    await write(DEFAULT_BASELINE, malformed);
    await expect(lint(allow)).rejects.toThrow('Expected a schema version 1 lint baseline');
    expect(await readFile(baselinePath, 'utf8')).toBe(malformed);
  });

  it.each(['file', 'rule', 'fingerprint'])('refuses a duplicate %s key with either JSON spelling', async level => {
    await write(source, 'legacy();');
    const { findings: [{ fingerprint }] } = await lint(allow);
    const name = level === 'file' ? source : level === 'rule' ? rule : fingerprint;
    const saved = await readFile(baselinePath, 'utf8');
    const entry = new RegExp(`^( +)${JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`, 'm');
    const doubled = saved.replace(entry, (_match, indent: string) =>
      `${indent}"\\u${name.charCodeAt(0).toString(16).padStart(4, '0')}${name.slice(1)}": {},\n${indent}${JSON.stringify(name)}:`);
    expect(doubled).not.toBe(saved);
    await write(DEFAULT_BASELINE, doubled);
    await expect(lint({ updateBaseline: true })).rejects.toThrow('Duplicate keys in lint baseline');
    expect(await readFile(baselinePath, 'utf8')).toBe(doubled);
  });

  it('rejects a baseline outside the project from either configuration or an override', async () => {
    await write(source, 'legacy();');
    await write('superfunctions.config.json', JSON.stringify({ lint: {
      adopt: ['uifn'], ratchet: { baseline: '../outside-baseline.json' },
    } }));
    for (const flags of [allow, { ...allow, baseline: join(cwd, '..', 'outside-baseline.json') }]) {
      await expect(lint(flags)).rejects.toThrow('The lint baseline must be a file within the project directory.');
    }
    expect(vi.mocked(rename)).not.toHaveBeenCalled();
  });

  it('preserves debt from unloaded rules and excluded tests when confirming scanned and deleted debt', async () => {
    const testFile = 'src/view.test.ts';
    const deleted = 'src/deleted.test.ts';
    const otherRule = { ...pack.rules[0], id: 'authfn/legacy' };
    const packs = [pack, { ...pack, id: 'authfn', fn: 'authfn', rules: [otherRule] }];
    for (const file of [source, testFile, deleted]) await write(file, 'legacy();');
    await runLintRatchet({ project: await loadProject({ cwd }), packs, includeTests: true }, allow);
    const before = JSON.parse(await readFile(baselinePath, 'utf8')).counts;
    await write(source, 'modern();');
    await rm(join(cwd, deleted));
    expect(await lint(confirm)).toMatchObject({ shrinkBy: 2, didUpdate: true });
    const after = JSON.parse(await readFile(baselinePath, 'utf8')).counts;
    expect(after).toEqual({
      [source]: { [otherRule.id]: before[source][otherRule.id] },
      [deleted]: { [otherRule.id]: before[deleted][otherRule.id] },
      [testFile]: before[testFile],
    });
  });

  it('checks path-scoped installation debt even when matching tests are outside the source walk', async () => {
    const config = 'superfunctions.config.json';
    const testFile = 'src/view.test.ts';
    await write('package.json', '{"workspaces":["apps/*"]}');
    await rm(join(cwd, 'node_modules'), { recursive: true });
    await installFixture('apps/web');
    await write(config, JSON.stringify({ lint: { adopt: [{ fn: 'uifn', paths: ['**/*.test.ts'] }, 'authfn'] } }));
    await write(testFile, 'export {};');
    const withTests = async (flags: RatchetOptions) =>
      runLintRatchet({ project: await loadProject({ cwd }), packs: [pack], includeTests: true }, flags);

    const missing = { file: config, rule: 'superfunctions/declared-not-installed' };
    const installRule = missing.rule;
    expect(await withTests(allow)).toMatchObject({ didUpdate: true, increases: [missing, missing] });
    const saved = await readFile(baselinePath, 'utf8');
    expect(await lint({ updateBaseline: true })).toMatchObject({
      findings: [{ fn: 'authfn' }, { fn: 'uifn' }], didUpdate: false, shrinkBy: 0,
    });
    expect(await readFile(baselinePath, 'utf8')).toBe(saved);
    await write('package.json', '{"workspaces":["apps/*"],"dependencies":{"authfn":"^0.4.0"}}');
    await write('node_modules/authfn/package.json', '{"name":"authfn","version":"0.4.0"}');
    expect(await lint({ updateBaseline: true })).toMatchObject({
      findings: [{ fn: 'uifn' }], didUpdate: false, shrinkBy: 0, updateNotice: expect.stringContaining(installRule),
    });
    const full = await withTests({});
    expect(full).toMatchObject({ findings: [{ fn: 'uifn' }], increases: [] });
    const debt = JSON.parse(await readFile(baselinePath, 'utf8')).counts[config][installRule];
    expect(debt).toEqual(JSON.parse(saved).counts[config][installRule]);
    await rm(join(cwd, testFile));
    expect(await withTests({ updateBaseline: true })).toMatchObject({ findings: [], didUpdate: false, shrinkBy: 0 });
    expect(await readFile(baselinePath, 'utf8')).toBe(saved);
  });

  it('keeps mixed-version debt during an incomplete install and after aligning versions', async () => {
    const manifest = 'package.json';
    const mixed = 'superfunctions/mixed-versions';
    const wrapper = 'node_modules/test-wrapper';
    const nested = `${wrapper}/node_modules/@mcpfn/core/package.json`;
    const wrapperManifest = '{"name":"test-wrapper","version":"1.0.0","dependencies":{"@mcpfn/core":"^0.0"}}';
    await write(manifest, '{"dependencies":{"@mcpfn/core":"^0.0","test-wrapper":"^1.0.0","@uifn/core":"0.1.0"}}');
    await write('superfunctions.config.json', '{"lint":{"adopt":["uifn","mcpfn"]}}');
    await write('node_modules/@mcpfn/core/package.json', '{"name":"@mcpfn/core","version":"0.0.7"}');
    await write(`${wrapper}/package.json`, wrapperManifest);
    await write(nested, '{"name":"@mcpfn/core","version":"0.0.5"}');
    await write(source, 'legacy();');
    expect(await lint(allow)).toMatchObject({ didUpdate: true, increases: [{ rule: mixed }, { rule }] });
    const previous = JSON.parse(await readFile(baselinePath, 'utf8')).counts;

    await rm(join(cwd, wrapper), { recursive: true });
    await write(source, 'modern();');
    expect(await lint({ updateBaseline: true })).toMatchObject({ didUpdate: false, shrinkBy: 0 });
    expect(JSON.parse(await readFile(baselinePath, 'utf8')).counts).toEqual(previous);

    await write(`${wrapper}/package.json`, wrapperManifest);
    await write(nested, '{"name":"@mcpfn/core","version":"0.0.7"}');
    expect(await lint({ updateBaseline: true })).toMatchObject({ didUpdate: false, shrinkBy: 0, increases: [] });
    expect(JSON.parse(await readFile(baselinePath, 'utf8')).counts).toEqual(previous);
  });

  it('sorts file, rule and fingerprint keys and preserves bytes when counts are unchanged', async () => {
    const custom = {
      ...pack,
      rules: [
        { ...pack.rules[0], id: 'uifn/z-last', match: { stringLiteral: 'debt-.' } },
        { ...pack.rules[0], id: 'uifn/a-first' },
      ],
    };
    await write('src/z.ts', 'legacy();');
    await write('src/a.ts', "legacy(); const a = 'debt-a'; const b = 'debt-b';");
    await lint(allow, [custom]);
    const text = await readFile(baselinePath, 'utf8');
    const { counts } = JSON.parse(text);
    expect(Object.keys(counts)).toEqual(['src/a.ts', 'src/z.ts']);
    expect(Object.keys(counts['src/a.ts'])).toEqual(['uifn/a-first', 'uifn/z-last']);
    const fingerprints = Object.keys(counts['src/a.ts']['uifn/z-last']);
    expect(fingerprints).toHaveLength(2);
    expect(fingerprints).toEqual([...fingerprints].sort());
    expect(await lint(allow, [custom])).toMatchObject({ didUpdate: false, exitCode: 0 });
    expect(await readFile(baselinePath, 'utf8')).toBe(text);
  });
});

describe('version lag in the ratchet', () => {
  const lagRule = 'superfunctions/version-lag';
  const unknownRule = 'superfunctions/version-lag-unknown';
  const registry = { fetch: async () => Response.json({ latest: '0.10.0' }) };

  beforeEach(async () => {
    vi.stubEnv('SFS_LINT_CACHE', join(cwd, 'registry-cache'));
    await write('package.json', JSON.stringify({ dependencies: { authfn: '0.4.0', '@uifn/core': '0.1.0' } }));
    await write('node_modules/authfn/package.json', '{"name":"authfn","version":"0.4.0"}');
    await write('superfunctions.config.json', JSON.stringify({ lint: {
      adopt: [{ fn: 'authfn', paths: ['src/**'] }, 'uifn'],
      versionLag: { ignore: ['@uifn/*'] },
      rules: { [unknownRule]: 'error' },
    } }));
  });

  it('fails for an adopted dependency even when its manifest is outside the adopted source paths', async () => {
    expect(await lint({}, [pack], cwd, registry)).toMatchObject({
      exitCode: 1, uncovered: [{ rule: lagRule, file: 'package.json' }],
    });
  });

  it.each([
    ['offline', { offline: true }],
    ['registry unavailable', { fetch: async () => new Response(null, { status: 503 }) }],
    ['missing latest', { fetch: async () => Response.json({ next: '2.0.0' }) }],
    ['invalid latest', { fetch: async () => Response.json({ latest: 'not-a-version' }) }],
  ] as const)('keeps %s advisory while comparing and updating other debt', async (_name, unavailable) => {
    const advisory = {
      exitCode: 0, increases: [], uncovered: [], refused: [],
      findings: [expect.objectContaining({ rule: unknownRule, file: 'package.json', severity: 'warn' })],
    };
    expect(await lint(allow, [pack], cwd, unavailable)).toMatchObject({ ...advisory, didUpdate: false });
    await expect(readFile(baselinePath)).rejects.toMatchObject({ code: 'ENOENT' });
    await rm(join(cwd, 'registry-cache'), { recursive: true, force: true });

    await write(source, 'legacy();');
    await lint(allow, [pack], cwd, registry);
    const before = JSON.parse(await readFile(baselinePath, 'utf8'));
    expect(before.counts['package.json'][lagRule]).toBeDefined();

    await rm(join(cwd, 'registry-cache'), { recursive: true, force: true });
    await write(source, 'modern();');
    expect(await lint({ ratchet: 'all' }, [pack], cwd, unavailable)).toMatchObject(advisory);
    expect(await lint(confirm, [pack], cwd, unavailable))
      .toMatchObject({ ...advisory, shrinkBy: 1, didUpdate: true, updateNotice: expect.stringContaining(source) });
    expect(JSON.parse(await readFile(baselinePath, 'utf8')).counts).toEqual({
      'package.json': before.counts['package.json'],
    });
    await write(source, 'legacy();');
    expect(await lint({}, [pack], cwd, unavailable)).toMatchObject({
      exitCode: 1, uncovered: [{ rule, file: source }],
    });
  });

  it.each([false, true])('counts a missing project version even with offline mode set to %s', async offline => {
    await write('package.json', JSON.stringify({ dependencies: { authfn: '^0.5.0', '@uifn/core': '0.1.0' } }));
    const fetch = vi.fn(registry.fetch);
    const result = await lint({ updateBaseline: true }, [pack], cwd, { offline, fetch });
    const increase = { rule: unknownRule, file: 'package.json', before: 0, after: 1 };
    expect(result).toMatchObject({ exitCode: 1, refused: [increase], uncovered: [increase] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['warn', 'off'])('preserves debt and approval while an unresolved version is %s', async severity => {
    await write('package.json', JSON.stringify({ dependencies: { authfn: '^0.4.0', '@uifn/core': '0.1.0' } }));
    await write(source, 'legacy();');
    await lint(allow, [pack], cwd, registry);
    const { counts } = JSON.parse(await readFile(baselinePath, 'utf8'));
    expect(counts['package.json'][lagRule]).toBeDefined();

    await rm(join(cwd, 'node_modules/authfn'), { recursive: true });
    await write(source, 'modern();');
    await write('superfunctions.config.json', JSON.stringify({ lint: {
      adopt: ['authfn', 'uifn'], versionLag: { ignore: ['@uifn/*'] }, rules: { [unknownRule]: severity },
    } }));
    const result = await lint(confirm, [pack], cwd, registry);
    expect(result).toMatchObject({ exitCode: 1, shrinkBy: 1, didUpdate: true });
    expect(result.refused.map(({ rule }) => rule)).toEqual([
      ...(severity === 'off' ? [] : [unknownRule]),
      'superfunctions/declared-not-installed',
    ]);
    expect(JSON.parse(await readFile(baselinePath, 'utf8')).counts).toEqual({
      'package.json': counts['package.json'],
    });
    await write('node_modules/authfn/package.json', '{"name":"authfn","version":"0.4.0"}');
    expect(await lint({}, [pack], cwd, registry)).toMatchObject({ increases: [], exitCode: 0 });
  });

  it('keeps lag debt after an offline version change and respects an explicit off override', async () => {
    await lint(allow, [pack], cwd, registry);
    const saved = await readFile(baselinePath, 'utf8');
    await write('package.json', JSON.stringify({ dependencies: { authfn: '0.4.1', '@uifn/core': '0.1.0' } }));
    await write('superfunctions.config.json', JSON.stringify({ lint: {
      adopt: ['authfn', 'uifn'], versionLag: { ignore: ['@uifn/*'] }, rules: { [unknownRule]: 'off' },
    } }));
    expect(await lint({ updateBaseline: true }, [pack], cwd, { offline: true })).toMatchObject({
      exitCode: 0, didUpdate: false, shrinkBy: 0, findings: [{ rule: unknownRule, severity: 'off' }],
    });
    expect(await readFile(baselinePath, 'utf8')).toBe(saved);
  });

  it('does not reduce saved lag debt when the lag check is disabled', async () => {
    await write(source, 'legacy();');
    await lint(allow, [pack], cwd, registry);
    const before = JSON.parse(await readFile(baselinePath, 'utf8')).counts;
    await write('superfunctions.config.json', JSON.stringify({ lint: { adopt: ['authfn', 'uifn'] } }));
    await write(source, 'modern();');
    expect(await lint(confirm)).toMatchObject({
      shrinkBy: 1, didUpdate: true, updateNotice: expect.stringContaining(source),
    });
    expect(JSON.parse(await readFile(baselinePath, 'utf8')).counts).toEqual({
      'package.json': before['package.json'],
    });
  });

  it.each(['^1.0.0', 'npm:@example/custom@^1.0.0'])('keeps lag debt when %s loses its installed function identity', async spec => {
    const manifest = 'package.json';
    const name = spec.startsWith('npm:') ? 'custom-alias' : '@example/custom';
    const uifn = { '@uifn/core': '0.1.0' };
    const dependencies = { ...uifn, [name]: spec, authfn: '0.4.0' };
    await write(manifest, JSON.stringify({ dependencies }));
    await write('superfunctions.config.json', JSON.stringify({ lint: { adopt: ['uifn'],
      versionLag: { ignore: ['@uifn/*'] }, rules: { 'superfunctions/adopted-by-dependency-only': 'off' },
    } }));
    await write(`node_modules/${name}/package.json`, '{"name":"@example/custom","version":"1.0.0","superfunctions":{"fn":"custom"}}');
    const latest = { fetch: async () => Response.json({ latest: '2.0.0' }) };
    expect(await lint(allow, [pack], cwd, latest)).toMatchObject({ didUpdate: true, increases: [{ rule: lagRule }, { rule: lagRule }] });
    const saved = await readFile(baselinePath, 'utf8');

    await rm(join(cwd, 'node_modules', name), { recursive: true });
    await write(manifest, JSON.stringify({ dependencies: { ...uifn, [name]: spec } }));
    expect(await lint(confirm, [pack], cwd, latest)).toMatchObject({
      didUpdate: true, shrinkBy: 1, increases: [], updateNotice: expect.stringContaining('saved 1, found 0'),
    });
    const partial = JSON.parse(await readFile(baselinePath, 'utf8')).counts[manifest][lagRule];
    const original = JSON.parse(saved).counts[manifest][lagRule];
    const custom = Object.entries(original).filter(([, entry]) => (entry as { dependency: string }).dependency === '@example/custom');
    expect(partial).toEqual(Object.fromEntries(custom));

    await write(manifest, JSON.stringify({ dependencies: uifn }));
    expect(await lint({ updateBaseline: true }, [pack], cwd, latest)).toMatchObject({
      didUpdate: false, shrinkBy: 0, increases: [], updateNotice: expect.stringContaining(lagRule),
    });
    expect(JSON.parse(await readFile(baselinePath, 'utf8')).counts[manifest][lagRule]).toEqual(partial);
  });
});

describe('saved package entries', () => {
  const manifest = 'package.json';
  const wrapper = 'node_modules/test-wrapper';
  const workspace = 'apps/web';
  const mixed = 'superfunctions/mixed-versions';
  const adoption = 'superfunctions/adopted-by-dependency-only';
  const local = 'superfunctions/no-local-source';
  const lag = 'superfunctions/version-lag';
  const unknown = 'superfunctions/version-lag-unknown';
  const registry = { fetch: async () => Response.json({ latest: '2.0.0' }) };
  const update = { updateBaseline: true };

  const writeManifest = (directory: string, data: object) =>
    write(join(directory, manifest), JSON.stringify(data));
  const savedCounts = async () => JSON.parse(await readFile(baselinePath, 'utf8')).counts;
  const installCore = (directory: string, version: string) =>
    writeManifest(join(directory, 'node_modules/@mcpfn/core'), { name: '@mcpfn/core', version });

  async function mixedFixture(directory: string, spec: string, extra: object = {}) {
    await writeManifest('.', {
      ...(directory === workspace && { workspaces: ['apps/*'] }),
      dependencies: { '@uifn/core': '0.1.0', '@mcpfn/core': '^0.2.0',
        ...(directory === wrapper && { 'test-wrapper': '^1.0.0' }),
      },
    });
    await write('superfunctions.config.json', '{"lint":{"adopt":["uifn","mcpfn"]}}');
    await writeManifest(directory, {
      name: directory === wrapper ? 'test-wrapper' : 'test-web', version: '1.0.0',
      dependencies: { '@mcpfn/core': spec }, ...extra,
    });
    await installCore('.', '0.2.0');
    await installCore(directory, '0.1.0');
  }

  async function saveMixed() {
    expect(await lint(allow)).toMatchObject({ didUpdate: true, increases: [{ rule: mixed }] });
    return savedCounts();
  }

  it.each([
    ['an alias to a different package', 'npm:@example/custom@^1.0.0', '@example/other', '1.0.0'],
    ['an incompatible ~> range', '~>1.0.0', 'compat', '2.0.0'],
  ])('keeps approved adoption debt when lookup falls back to %s', async (_label, spec, fallback, version) => {
    const name = spec.startsWith('npm:') ? '@example/custom' : 'compat';
    const nested = `${workspace}/node_modules/compat`;
    const file = `${workspace}/package.json`;
    await writeManifest('.', { workspaces: ['apps/*'], dependencies: {
      '@uifn/core': '0.1.0', compat: fallback === 'compat' ? version : `npm:${fallback}@${version}`,
    } });
    await writeManifest(workspace, { dependencies: { compat: spec } });
    await writeManifest('node_modules/compat', { name: fallback, version });
    const installed = { name, version: '1.0.0', superfunctions: { fn: 'custom' } };
    await writeManifest(nested, installed);
    expect(await lint(allow)).toMatchObject({ didUpdate: true, increases: [{ file, rule: adoption }] });
    const saved = await savedCounts();

    await rm(join(cwd, nested), { recursive: true });
    expect(await lint(update)).toMatchObject({ didUpdate: false, shrinkBy: 0 });
    expect(await savedCounts()).toEqual(saved);

    await writeManifest(nested, installed);
    expect(await lint({ ratchet: 'all' })).toMatchObject({ exitCode: 0 });
    const baseline = JSON.parse(await readFile(baselinePath, 'utf8'));
    delete baseline.counts[file][adoption];
    await write(DEFAULT_BASELINE, JSON.stringify(baseline));
    expect(await lint({ ratchet: 'all' })).toMatchObject({
      exitCode: 1, uncovered: [{ file, rule: adoption, before: 0, after: 1 }],
    });
  });

  it('lists every lower package count with the file, rule and fingerprint', async () => {
    await mixedFixture(workspace, '>=0.1.0 <0.3.0');
    const [finding] = (await lint()).findings;
    expect(finding.rule).toBe(mixed);
    const entry = { count: 2, issue, at: '2026-12-01T00:00:00.000Z' };
    const fingerprints = [finding.fingerprint, ...Array.from({ length: 6 }, (_, index) => `test-fingerprint-${index}`)];
    const counts = { [finding.file]: { [mixed]: Object.fromEntries(fingerprints.map(id => [id, entry])) } };
    await write(DEFAULT_BASELINE, JSON.stringify({ schemaVersion: 1, engine: ENGINE_VERSION, generatedAt: entry.at, counts }));
    const result = await lint(update);
    expect(result).toMatchObject({ didUpdate: false, shrinkBy: 0 });
    expect(await savedCounts()).toEqual(counts);
    expect(result.updateNotice?.split('\n')).toEqual([
      'This run found fewer occurrences than saved below. Install all dependencies and use a complete checkout before confirming with confirmDecrease.',
      ...fingerprints.map((id, index) => `  "${finding.file}"  ${mixed}  ${id}  saved 2, found ${index === 0 ? 1 : 0}`),
    ]);
  });

  it('keeps lag debt when a hoisted copy outside the workspace range loses its identity', async () => {
    const name = '@example/custom';
    await writeManifest('.', { workspaces: ['apps/*'], dependencies: { '@uifn/core': '0.1.0' } });
    await writeManifest(workspace, { dependencies: { [name]: '^1.0.0' } });
    await writeManifest(`node_modules/${name}`, { name, version: '2.0.0' });
    await writeManifest(`${workspace}/node_modules/${name}`, { name, version: '1.0.0', superfunctions: { fn: 'custom' } });
    await write('superfunctions.config.json', JSON.stringify({ lint: {
      adopt: ['uifn'], versionLag: { ignore: ['@uifn/*'] }, rules: { [adoption]: 'off' },
    } }));
    vi.stubEnv('SFS_LINT_CACHE', join(cwd, 'registry-cache'));
    expect(await lint(allow, [pack], cwd, registry)).toMatchObject({ didUpdate: true, increases: [{ rule: lag }] });
    const saved = await savedCounts();

    await rm(join(cwd, workspace, 'node_modules'), { recursive: true });
    await lint(update, [pack], cwd, registry);
    expect(await savedCounts()).toEqual(saved);
  });

  it.each([
    ['transitive', wrapper],
    ['direct workspace', workspace],
  ])('keeps mixed-version debt when a %s range cannot use the hoisted copy', async (_label, directory) => {
    await mixedFixture(directory, '^0.1.0');
    const saved = await saveMixed();

    await rm(join(cwd, directory, 'node_modules'), { recursive: true });
    await lint(update);
    expect(await savedCounts()).toEqual(saved);
  });

  it.each([
    ['an installed package optional dependency', wrapper, { optionalDependencies: { 'test-optional': '*' } }],
    ['an installed package optional peer', wrapper, {
      peerDependencies: { 'test-optional': '*' }, peerDependenciesMeta: { 'test-optional': { optional: true } },
    }],
    ['a project workspace optional peer', workspace, {
      peerDependencies: { 'test-optional': '*' }, peerDependenciesMeta: { 'test-optional': { optional: true } },
    }],
  ] as const)('keeps and lists a mixed-version decrease with %s absent', async (_label, directory, extra) => {
    await mixedFixture(directory, '>=0.1.0 <0.3.0', extra);
    const saved = await saveMixed();
    await installCore(directory, '0.2.0');
    expect(await lint(update)).toMatchObject({
      didUpdate: false, shrinkBy: 0, updateNotice: expect.stringContaining('saved 1, found 0'),
    });
    expect(await savedCounts()).toEqual(saved);
  });

  it.each([update, confirm])('omits unchecked lag and local-source rows when installed identities disappear (%j)', async flags => {
    const localName = '@example/local';
    const taggedName = '@example/tagged';
    await writeManifest('.', { dependencies: {
      '@uifn/core': '0.1.0', [localName]: 'file:./local', [taggedName]: 'latest',
    } });
    await writeManifest(`node_modules/${localName}`, {
      name: localName, version: '1.0.0', superfunctions: { fn: 'custom-local' },
    });
    await writeManifest(`node_modules/${taggedName}`, {
      name: taggedName, version: '1.0.0', superfunctions: { fn: 'custom-tagged' },
    });
    await write('superfunctions.config.json', '{"lint":{"adopt":["uifn"],"versionLag":{"ignore":["@uifn/*"]}}}');
    await write(source, 'legacy();');
    const initial = await lint(allow, [pack], cwd, registry);
    expect(initial.didUpdate).toBe(true);
    expect(initial.increases.map(entry => entry.rule)).toEqual([adoption, adoption, local, unknown, rule]);
    const saved = await savedCounts();

    for (const name of [localName, taggedName]) await rm(join(cwd, 'node_modules', name), { recursive: true });
    await write(source, 'modern();');
    const result = await lint(flags, [pack], cwd, registry);
    expect((await savedCounts())[manifest][local]).toEqual(saved[manifest][local]);
    expect((await savedCounts())[manifest][unknown]).toEqual(saved[manifest][unknown]);
    expect(result.updateNotice?.split('\n').slice(1).map(line => line.split('  ')[2])).toEqual([
      adoption, adoption, rule,
    ]);
  });

  it.each(['invalid JSON', 'outside the project', 'unreadable YAML'])('preserves package allowances for a manifest that is %s', async state => {
    const file = join(workspace, state === 'unreadable YAML' ? 'package.yaml' : manifest);
    if (state === 'unreadable YAML') await write('pnpm-workspace.yaml', "packages: ['apps/*']");
    else await writeManifest('.', { workspaces: ['apps/*'] });
    await write('superfunctions.config.json', '{"lint":{"versionLag":{"maxMinorsBehind":0}}}');
    await write(file, '{"dependencies":{"@uifn/core":"0.1.0","authfn":"file:./authfn"}}');
    expect(await lint(allow, [pack], cwd, registry)).toMatchObject({
      didUpdate: true, increases: expect.arrayContaining([
        expect.objectContaining({ file, rule: local }), expect.objectContaining({ file, rule: lag }),
      ]),
    });
    const saved = await readFile(baselinePath, 'utf8');
    if (state === 'outside the project') await writeManifest('.', {});
    else await write(file, 'dependencies: [');
    for (const flags of [update, confirm]) {
      expect(await lint(flags, [pack], cwd, registry)).toMatchObject({ updateNotice: undefined, didUpdate: false });
      expect(await readFile(baselinePath, 'utf8')).toBe(saved);
    }
  });
});

describe('source and config decreases', () => {
  it.each(['json', 'mjs'])('handles a stale-exception decrease under %s config', async kind => {
    const file = `superfunctions.config.${kind}`;
    const stale = 'superfunctions/stale-exception';
    const current = { lint: { adopt: ['uifn'] } };
    const config = { lint: { ...current.lint, exceptions: [{ rule, issue, paths: [source], expires: '2000-01-01' }] } };
    if (kind === 'json') await write(file, JSON.stringify(config));
    else await write(file, `
      import { existsSync } from 'node:fs';
      export default () => existsSync(new URL('./node_modules/test-custom/package.json', import.meta.url))
        ? ${JSON.stringify(current)} : ${JSON.stringify(config)};
    `);
    expect(await lint(allow)).toMatchObject({ didUpdate: true, increases: [{ file, rule: stale }] });
    const saved = await readFile(baselinePath, 'utf8');
    if (kind === 'json') await write(file, JSON.stringify(current));
    else await write('node_modules/test-custom/package.json', '{"name":"test-custom","version":"1.0.0"}');
    const update = await lint({ updateBaseline: true });
    expect(update).toMatchObject({ didUpdate: false, shrinkBy: 0, updateNotice: expect.stringContaining(stale) });
    expect(await readFile(baselinePath, 'utf8')).toBe(saved);
  });

  it('keeps and lists a textual finding in a script with parser-dependent directives', async () => {
    const file = 'src/view.tsx';
    const directive = `// sfs-lint-disable-next-line test/other -- ${issue}`;
    await write(file, `${directive}\nlegacy();`);
    expect(await lint(allow)).toMatchObject({ didUpdate: true, increases: [{ file, rule }] });
    const saved = await readFile(baselinePath, 'utf8');
    await write(file, `${directive}\nmodern();`);
    expect(await lint({ updateBaseline: true })).toMatchObject({
      didUpdate: false, updateNotice: expect.stringContaining(rule),
    });
    expect(await readFile(baselinePath, 'utf8')).toBe(saved);
  });

  it('keeps and lists a lexer finding absent once TypeScript parses the same file', async () => {
    const file = 'src/view.tsx';
    const parserPack = { ...pack, rules: [{ ...pack.rules[0], match: { any: [{ call: 'legacy' }] } }] };
    await write(file, 'const view = <p>legacy()</p>;');
    vi.mocked(loadSource).mockResolvedValueOnce({ status: 'typescript-unavailable', cause: new Error('test missing parser') });
    expect(await lint(allow, [parserPack])).toMatchObject({ didUpdate: true, increases: [{ file, rule }] });
    const saved = await readFile(baselinePath, 'utf8');
    expect(await lint({ updateBaseline: true }, [parserPack])).toMatchObject({
      findings: [], didUpdate: false, updateNotice: expect.stringContaining(rule),
    });
    expect(await readFile(baselinePath, 'utf8')).toBe(saved);
  });

  it('keeps and lists debt suppressed by an implicitly recognized adapter pack', async () => {
    const adapterPack = { ...pack, id: 'db', fn: undefined };
    await write('superfunctions.config.json', '{"lint":{"adopt":["uifn"],"adapterDirs":["src"]}}');
    await write(source, 'legacy();');
    await lint(allow, [adapterPack]);
    const saved = await readFile(baselinePath, 'utf8');
    await write('node_modules/db/package.json', '{"name":"db","version":"1.0.0","superfunctions":{"fn":"db"}}');
    expect(await lint({ updateBaseline: true }, [adapterPack])).toMatchObject({
      findings: [{ rule, severity: 'off' }], didUpdate: false, updateNotice: expect.stringContaining(rule),
    });
    expect(await readFile(baselinePath, 'utf8')).toBe(saved);
  });

  it('keeps and lists debt from a custom check that reads installed adoption', async () => {
    const custom: Pack = { id: 'custom', engine: '^0.1', rules: [{
      id: 'custom/identity', message: 'Uses an installed function.',
      check(file, { project, report }) {
        if (project.scopes.some(scope => Object.hasOwn(scope.adoption, 'custom'))) report({ match: file.source, index: 0 });
      },
    }] };
    await write('package.json', '{"dependencies":{"@uifn/core":"0.1.0","test-custom":"1.0.0"}}');
    await write('node_modules/test-custom/package.json', '{"name":"test-custom","version":"1.0.0","superfunctions":{"fn":"custom"}}');
    await write(source, 'legacy();');
    await lint(allow, [custom]);
    const saved = await readFile(baselinePath, 'utf8');
    await rm(join(cwd, 'node_modules/test-custom'), { recursive: true });
    expect(await lint({ updateBaseline: true }, [custom])).toMatchObject({
      findings: [], didUpdate: false, updateNotice: expect.stringContaining('custom/identity'),
    });
    expect(await readFile(baselinePath, 'utf8')).toBe(saved);
  });
});

describe('changed files and exception evidence', () => {
  beforeEach(() => { git('init', '-q', '-b', 'main'); });

  const incomplete = 'Updating the lint baseline requires a complete Git checkout.';

  it.each(['direct', 'linked parent', 'alternate case', 'nested project', 'literal pathspec environment',
    ...(process.platform === 'darwin' ? ['decomposed path'] : []),
  ])('refuses to recreate a tracked baseline after an unstaged deletion (%s)', async kind => {
    const baseline = kind === 'decomposed path' ? '.superfunctions/savé counts.json'
      : kind === 'linked parent' ? '.superfunctions/settings/saved counts.json' : '.superfunctions/saved counts.json';
    const directory = kind === 'nested project' ? 'app' : '.';
    const root = join(cwd, directory);
    const indexed = join(directory, baseline);
    const path = join(cwd, indexed);
    if (kind === 'nested project') {
      await installFixture(directory);
      await write(join(directory, 'superfunctions.config.json'), await readFile(join(cwd, 'superfunctions.config.json'), 'utf8'));
      await write(source, 'legacy();');
      await lint({ ...allow, baseline });
    }
    if (kind === 'alternate case') git('config', 'core.ignoreCase', 'true');
    if (kind === 'decomposed path') git('config', 'core.precomposeUnicode', 'true');
    await write(join(directory, source), 'legacy();');
    await lint({ ...allow, baseline }, [pack], root);
    const saved = await readFile(path, 'utf8');
    commit('Save tracked lint allowances');
    let rootSaved: string | undefined;
    if (kind === 'nested project') {
      await write(source, 'legacy(); legacy();');
      expect(await lint({ ...allow, baseline })).toMatchObject({ didUpdate: true });
      rootSaved = await readFile(join(cwd, baseline), 'utf8');
    }
    if (kind === 'linked parent') await rm(dirname(path), { recursive: true });
    else await rm(path);
    await write(join(directory, source), 'modern();');
    await write(join(directory, 'src/new.ts'), 'legacy();');
    let selected = baseline;
    if (kind === 'linked parent') {
      await symlink('.superfunctions', join(root, 'linked'), 'dir');
      selected = 'linked/settings/saved counts.json';
    }
    if (kind === 'alternate case') selected = '.superfunctions/Saved counts.json';
    if (kind === 'decomposed path') selected = baseline.normalize('NFD');
    if (kind === 'literal pathspec environment') vi.stubEnv('GIT_LITERAL_PATHSPECS', '1');

    const repo = git('rev-parse', '--show-toplevel');
    const restore = `git -C '${repo.replaceAll("'", "'\\''")}' --literal-pathspecs restore -- '${indexed}'`;
    for (const flags of [allow, confirm, { updateBaseline: true }]) {
      await expect(lint({ ...flags, baseline: selected }, [pack], root)).rejects.toThrow(
        `The saved lint baseline is missing. Run ${restore} to recover it.`);
      await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    execFileSync('sh', ['-c', restore], { cwd });
    expect(await readFile(path, 'utf8')).toBe(saved);
    if (rootSaved !== undefined) expect(await readFile(join(cwd, baseline), 'utf8')).toBe(rootSaved);
  });

  it.each(['source', 'baseline', 'skip-worktree'])('refuses all updates when Git skips the %s', async omitted => {
    await write(source, 'legacy();');
    await lint(allow);
    const saved = await readFile(baselinePath, 'utf8');
    commit('Save tracked source debt');
    if (omitted === 'skip-worktree') git('update-index', '--skip-worktree', source);
    else git('sparse-checkout', 'set', omitted === 'source' ? '.superfunctions' : 'src');
    if (omitted === 'baseline') await write('src/other.ts', 'legacy();');
    for (const flags of [allow, { ...allow, ...confirm }, { updateBaseline: true }, confirm]) {
      await expect(lint(flags)).rejects.toThrow(incomplete);
      if (omitted === 'baseline') await expect(readFile(baselinePath)).rejects.toMatchObject({ code: 'ENOENT' });
      else expect(await readFile(baselinePath, 'utf8')).toBe(saved);
    }
    if (omitted === 'skip-worktree') git('update-index', '--no-skip-worktree', source);
    else git('sparse-checkout', 'disable');
    expect(await readFile(baselinePath, 'utf8')).toBe(saved);
  });

  it.each(['deinitialized', 'missing worktree', 'skipped file'])('refuses all updates when a submodule is incomplete (%s)', async state => {
    const upstream = 'node_modules/test-vendor';
    const submodule = 'src/vendor';
    const file = 'view.ts';
    await write(join(upstream, file), 'legacy();');
    git('-C', upstream, 'init', '-q', '-b', 'main');
    git('-C', upstream, 'add', '.');
    git('-C', upstream, 'commit', '-qm', 'Add a source');
    git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', `./${upstream}`, submodule);
    const initial = await lint(allow);
    expect(initial.increases).toContainEqual(expect.objectContaining({ file: `${submodule}/${file}`, rule }));
    commit('Save submodule debt');
    const saved = await readFile(baselinePath, 'utf8');
    if (state === 'deinitialized') git('submodule', 'deinit', '-q', submodule);
    else if (state === 'missing worktree') await rm(join(cwd, submodule), { recursive: true });
    else git('-C', submodule, 'update-index', '--skip-worktree', file);
    for (const flags of [{ updateBaseline: true }, confirm, allow]) {
      await expect(lint(flags)).rejects.toThrow(incomplete);
      expect(await readFile(baselinePath, 'utf8')).toBe(saved);
    }
  });

  it.each(['checkout', 'merge base'])('refuses an in-tree baseline symlink in the %s', async location => {
    await write(source, 'legacy();');
    await lint(allow);
    const target = join(cwd, 'saved.json');
    await rename(baselinePath, target);
    await symlink('../saved.json', baselinePath);
    const base = commit('Save a baseline link');
    if (location === 'merge base') {
      await rm(baselinePath);
      await rename(target, baselinePath);
    }
    await expect(lint(location === 'checkout' ? { updateBaseline: true } : { changedSince: base }))
      .rejects.toThrow('The lint baseline must resolve to a regular file within the project directory.');
  });

  it('omits cleanup notices for unchanged files and rules that did not run', async () => {
    const manifest = 'package.json';
    await write(manifest, '{"dependencies":{"test-custom":"1.0.0"}}');
    await write('node_modules/test-custom/package.json', '{"name":"test-custom","version":"1.0.0","superfunctions":{"fn":"custom"}}');
    await lint(allow);
    const base = commit('Save an adoption allowance');
    const saved = await readFile(baselinePath, 'utf8');
    await rm(join(cwd, 'node_modules/test-custom'), { recursive: true });
    const update = { updateBaseline: true };
    expect(await lint({ ...confirm, changedSince: base })).toMatchObject({ updateNotice: undefined, didUpdate: false });
    expect(await lint(confirm, [{ ...pack, id: 'generic', fn: undefined }])).toMatchObject({ updateNotice: undefined, didUpdate: false });
    await write(manifest, '{}');
    expect(await lint({ ...update, changedSince: base })).toMatchObject({ updateNotice: expect.stringContaining(manifest) });
    expect(await readFile(baselinePath, 'utf8')).toBe(saved);
  });

  it.each(['.', 'app'])('checks the merge-base baseline before a raised count in %s', async directory => {
    const root = join(cwd, directory);
    await installFixture(directory);
    await write(join(directory, 'superfunctions.config.json'), JSON.stringify({ lint: { adopt: ['uifn'] } }));
    await write(join(directory, source), 'legacy();');
    await lint(allow, [pack], root);
    const base = commit('Base with baseline');
    await write(join(directory, source), 'legacy(); legacy();');
    await lint(allow, [pack], root);
    commit('Raise the baseline');

    expect(await lint({ changedSince: base }, [pack], root)).toMatchObject({
      exitCode: 1, uncovered: [{ before: 1, after: 2 }], coverage: [],
    });
    commit('Record exception', `adoption-exception: ${issue} ${rule}`);
    expect(await lint({ changedSince: base }, [pack], root)).toMatchObject({
      exitCode: 0, coverage: [{ issue, increases: [{ before: 1, after: 2 }] }],
    });
  });

  it('includes unstaged new files while skipping ignored files', async () => {
    await write('.gitignore', 'node_modules/\nignored.ts\n');
    const base = commit('Base');
    await write(source, 'legacy();');
    await write('ignored.ts', 'legacy();');
    expect(await lint({ changedSince: base })).toMatchObject({
      exitCode: 1, findings: [{ file: source }], uncovered: [{ file: source, before: 0, after: 1 }],
    });
  });

  it.runIf(process.platform === 'darwin')('uses the filesystem spelling when Git precomposes a path on macOS', async () => {
    git('config', 'core.precomposeUnicode', 'true');
    const decomposed = 'src/cafe\u0301.ts';
    await write(decomposed, 'legacy(); legacy();');
    const base = commit('Base');
    expect(git('ls-files', '-z').split('\0')).toContain(decomposed.normalize('NFC'));
    await lint(allow);
    await write(decomposed, 'legacy();');
    expect(await lint({ ...confirm, changedSince: base })).toMatchObject({
      shrinkBy: 1, didUpdate: true, findings: [{ file: decomposed }],
    });
    await rm(join(cwd, decomposed));
    git('config', 'core.precomposeUnicode', 'false');
    expect(await lint({ ...confirm, changedSince: base })).toMatchObject({
      shrinkBy: 0, didUpdate: false,
    });
    git('config', 'core.precomposeUnicode', 'true');
    expect(await lint({ ...confirm, changedSince: base })).toMatchObject({
      shrinkBy: 1, didUpdate: true, findings: [],
    });
  });

  it('rejects a baseline leaf that points outside the checkout during a ref comparison', async () => {
    await write(source, 'legacy();');
    await lint(allow);
    const base = commit('Base with a regular baseline');
    const outside = await mkdtemp(join(tmpdir(), 'sfs-ratchet-outside-'));
    try {
      const target = join(outside, 'unrelated.txt');
      await writeFile(target, 'example external contents');
      await rm(baselinePath);
      await symlink(target, baselinePath);
      commit('Change the baseline file type');
      await expect(lint({ changedSince: base })).rejects.toThrow(
        'The lint baseline must resolve to a regular file within the project directory.',
      );
    } finally {
      await rm(outside, { force: true, recursive: true });
    }
  });

  it.each([0, 1])('enforces a checkout allowance lowered to %s against changed source', async remaining => {
    await write(source, 'legacy(); legacy();');
    await lint(allow);
    const base = commit('Base with two allowances');
    if (remaining) {
      await write(source, 'legacy();');
      await lint(confirm);
    } else {
      await rm(baselinePath);
    }
    await write(source, '// changed\nlegacy(); legacy();');
    commit('Restore both occurrences after lowering the allowance');
    const increase = { file: source, rule, before: remaining, after: 2 };
    expect(await lint({ changedSince: base })).toMatchObject({ exitCode: 1, uncovered: [increase] });
    commit('Record exception', `adoption-exception: ${issue} ${rule}`);
    expect(await lint({ changedSince: base })).toMatchObject({ exitCode: 0, coverage: [{ issue, increases: [increase] }] });
  });

  it('requires an exception for a raised allowance even without a changed source file', async () => {
    await write(source, 'legacy();');
    const base = commit('Base without baseline');
    await lint(allow);
    commit('Add an allowance for unchanged code');
    expect(await lint({ changedSince: base })).toMatchObject({
      exitCode: 1, findings: [], uncovered: [{ file: source, before: 0, after: 1 }],
    });
  });

  it('limits findings to the merge-base diff and reports what each commit key covered', async () => {
    const unchanged = 'src/untouched.ts';
    const changed = 'src/with space\tand newline\n.ts';
    await write(unchanged, 'legacy();');
    const base = commit('Base');
    git('checkout', '-qb', 'feature');
    await write(changed, 'legacy(); legacy();');
    commit('Change source');
    expect(await lint({ changedSince: 'main' })).toMatchObject({
      exitCode: 1, findings: [{ file: changed }, { file: changed }], uncovered: [{ file: changed, before: 0, after: 2 }],
    });
    commit('Record exception', 'adoption-exception: UIF-62 uifn/legacy\nadoption-exception: UIF-99 uifn/other');
    const feature = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    await write(unchanged, 'legacy(); legacy();');
    commit('Change only the base branch');
    git('checkout', '-q', feature);
    const result = await lint({ changedSince: 'main' });
    expect(result).toMatchObject({ exitCode: 0, uncovered: [], coverage: [{
      issue, increases: [{ file: changed, rule, before: 0, after: 2 }],
    }] });
    expect(formatExceptionCoverage(result.coverage)).toContain('Adoption exception UIF-62\n');
    expect(formatExceptionCoverage(result.coverage)).toContain(JSON.stringify(changed));
    expect((await lint({ changedSince: base })).findings).toEqual(result.findings);
  });

  it('scopes commit rules exactly and accepts a bare key from a PR body', async () => {
    const base = commit('Base');
    await write(source, 'legacy(); alternative();');
    const otherRule = { ...pack.rules[0], id: 'uifn/alternative', match: { call: 'alternative' } };
    const packs: Pack[] = [{ ...pack, rules: [...pack.rules, otherRule] }];
    commit('Change source', 'adoption-exception: UIF-83 uifn/alternative');
    expect(await lint({ changedSince: base }, packs)).toMatchObject({
      exitCode: 1, uncovered: [{ rule }], coverage: [{ issue: 'UIF-83', increases: [{ rule: otherRule.id }] }],
    });
    await write('event.json', JSON.stringify({ pull_request: { body: 'Details\r\nadoption-exception: UIF-62\r\n' } }));
    vi.stubEnv('GITHUB_EVENT_PATH', join(cwd, 'event.json'));
    expect(await lint({ changedSince: base }, packs)).toMatchObject({
      exitCode: 0, coverage: [{ issue: 'UIF-83' }, { issue, increases: [{ rule }, { rule: otherRule.id }] }],
    });
    await write('exception.txt', 'adoption-exception: UIF-84 uifn/legacy\n');
    expect(await lint({ changedSince: base, exceptionText: 'exception.txt' }, packs)).toMatchObject({
      exitCode: 0, coverage: [{ issue: 'UIF-83' }, { issue: 'UIF-84', increases: [{ rule }] }],
    });
  });

  it('applies exception text only in a change range and contains the explicit text path', async () => {
    const base = commit('Base');
    await write(source, 'legacy();');
    const body = `adoption-exception: ${issue}\n`;
    await write('exception.txt', body);
    const ci = await mkdtemp(join(tmpdir(), 'sfs-ratchet-event-'));
    try {
      const event = join(ci, 'event.json');
      await writeFile(event, JSON.stringify({ pull_request: { body } }));
      vi.stubEnv('GITHUB_EVENT_PATH', event);
      for (const flags of [{}, { exceptionText: 'exception.txt' }]) {
        expect(await lint(flags)).toMatchObject({ exitCode: 1, coverage: [], uncovered: [{ rule }] });
        expect(await lint({ ...flags, changedSince: base })).toMatchObject({ exitCode: 0, coverage: [{ issue }] });
      }
      await expect(lint({ changedSince: base, exceptionText: '../exception.txt' }))
        .rejects.toThrow('The exception text must be a file within the project directory.');
      await symlink(event, join(cwd, 'external-exception.txt'));
      await expect(lint({ changedSince: base, exceptionText: 'external-exception.txt' }))
        .rejects.toThrow('The exception text must resolve to a regular file within the project directory.');
      await expect(lint({ changedSince: base, exceptionText: 'src' }))
        .rejects.toThrow('The exception text must resolve to a regular file within the project directory.');
    } finally {
      await rm(ci, { recursive: true, force: true });
    }
  });

  it('removes deleted-file debt and preserves untouched entries for a subproject', async () => {
    const root = join(cwd, 'app');
    await installFixture('app');
    await write('app/superfunctions.config.json', JSON.stringify({ lint: { adopt: ['uifn'] } }));
    await write(`app/${source}`, 'legacy();');
    await write('app/src/other.ts', 'legacy();');
    await lint(allow, [pack], root);
    const file = join(root, DEFAULT_BASELINE);
    const initial = JSON.parse(await readFile(file, 'utf8'));
    const base = commit('Base with baseline');
    await rm(join(root, source));
    await write('outside.ts', 'legacy();');
    commit('Remove the subproject finding');
    const result = await lint({ ...confirm, changedSince: base }, [pack], root);
    expect(result).toMatchObject({ findings: [], shrinkBy: 1, didUpdate: true, exitCode: 0 });
    expect(JSON.parse(await readFile(file, 'utf8')).counts).toEqual({ 'src/other.ts': initial.counts['src/other.ts'] });
  });

  it('rejects an invalid or option-shaped ref', async () => {
    commit('Base');
    await expect(lint({ changedSince: '--all' })).rejects.toThrow();
  });
});

describe('baseline writes', () => {
  it.each([false, true])('reads the first baseline published during a concurrent update (damaged: %s)', async damaged => {
    await write(source, 'legacy();');
    const sourceRead = vi.mocked(readProjectSourceFile);
    const { readProjectSourceFile: actualRead } = await vi.importActual<typeof import('@superfunctions/project/files')>(
      '@superfunctions/project/files',
    );
    sourceRead.mockImplementationOnce(async (file, root) => {
      const firstRead = await actualRead(file, root);
      expect(file).toBe(baselinePath);
      expect(firstRead).toBeUndefined();
      expect(await lint(allow)).toMatchObject({ didUpdate: true, exitCode: 0 });
      if (damaged) await write(DEFAULT_BASELINE, '{');
      return firstRead;
    });
    const update = lint({ updateBaseline: true });
    if (damaged) {
      await expect(update).rejects.toThrow('Invalid JSON');
      expect(await readFile(baselinePath, 'utf8')).toBe('{');
    } else {
      await expect(update).resolves.toMatchObject({ didUpdate: false, exitCode: 0, increases: [] });
    }
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it('leaves the previous file intact when the rename fails', async () => {
    await write(source, 'legacy(); legacy();');
    await lint(allow);
    const previous = await readFile(baselinePath, 'utf8');
    await write(source, 'legacy();');
    vi.mocked(rename).mockRejectedValueOnce(new Error('test interruption before rename'));
    await expect(lint(confirm)).rejects.toThrow('test interruption before rename');
    expect(await readFile(baselinePath, 'utf8')).toBe(previous);
    expect(await readdir(dirname(baselinePath))).toEqual(['lint-baseline.json']);
  });

  it('uses separate temporary files and leaves one complete result after concurrent updates', async () => {
    await write(source, 'legacy();');
    const { rename: actualRename } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(rename).mockImplementation(async (from, to) => {
      await ready;
      await actualRename(from, to);
    });
    const done = Promise.all([lint(allow), lint({ ...allow, issue: 'SFNS-361' })]);
    const settled = Promise.allSettled([done]);
    // Observe both prepared writes before either rename publishes a file.
    await vi.waitFor(() => expect(rename).toHaveBeenCalledTimes(2)).finally(async () => {
      release();
      vi.mocked(rename).mockImplementation(actualRename);
      await settled;
    });
    const results = await done;
    expect(results.map(result => result.didUpdate)).toEqual([true, true]);
    const paths = vi.mocked(rename).mock.calls.map(([temporary]) => temporary);
    expect(new Set(paths).size).toBe(2);
    const written = JSON.parse(await readFile(baselinePath, 'utf8'));
    expect(written.counts).toEqual({
      [source]: { [rule]: { [results[0].findings[0].fingerprint]: { count: 1, issue: expect.any(String), at: written.generatedAt } } },
    });
    const [count] = Object.values(written.counts[source][rule]) as [{ issue: string }];
    expect([issue, 'SFNS-361']).toContain(count.issue);
    expect(await readdir(dirname(baselinePath))).toEqual(['lint-baseline.json']);
  });
});
