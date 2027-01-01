import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProject, type LintConfig } from '@superfunctions/project';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runLintRatchet } from '../baseline.js';
import { runLint, type Pack } from '../index.js';

const rule = 'uifn/no-raw-color';
const source = "const classes = 'bg-red-500 p-3 text-blue-500';";
const pack: Pack = {
  id: 'uifn',
  fn: 'uifn',
  engine: '^0.1',
  rules: [{
    id: rule,
    message: 'Use a theme utility.',
    check(file, { report }) {
      for (const match of file.text.matchAll(/bg-red-500|p-3|text-blue-500/g)) {
        const defaultSeverity = match[0] === 'bg-red-500' ? 'error' : match[0] === 'text-blue-500' ? 'warn' : undefined;
        report({ match: match[0], index: match.index, defaultSeverity });
      }
    },
  }],
};

let root: string;
let cwd: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sfs-lint-default-'));
  cwd = join(root, 'apps', 'web');
  await mkdir(cwd, { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({
    workspaces: ['apps/*'],
    devDependencies: { '@uifn/lint': '0.0.1' },
  }));
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'web' }));
  await writeFile(join(cwd, 'page.ts'), source);
});
afterEach(() => rm(root, { recursive: true, force: true }));

const options = async () => ({ project: await loadProject({ cwd }), packs: [pack], includeAdoptionNotes: false });

it('applies each finding default when lint tooling is declared by the workspace root', async () => {
  const findings = await runLint(await options());
  expect(findings.map(({ file, match, severity }) => [file, match, severity])).toEqual([
    ['page.ts', 'bg-red-500', 'error'], ['page.ts', 'p-3', 'info'], ['page.ts', 'text-blue-500', 'warn'],
  ]);
});

it.each<{ name: string; config: LintConfig; severities: string[] }>([
  { name: 'rule override', config: { rules: { [rule]: 'warn' } }, severities: ['warn', 'warn', 'warn'] },
  { name: 'decline', config: { decline: { uifn: { reason: 'Local theme' } } }, severities: ['off', 'off', 'off'] },
  { name: 'allow', config: { allow: { [rule]: ['page.ts'] } }, severities: ['off', 'off', 'off'] },
  { name: 'exception', config: { exceptions: [{ rule, paths: ['page.ts'], issue: 'UIF-60' }] }, severities: ['off', 'off', 'off'] },
  { name: 'adopt', config: { adopt: ['uifn'] }, severities: ['error', 'error', 'error'] },
  { name: 'scoped adoption', config: { adopt: [{ fn: 'uifn', paths: ['src/**'] }] }, severities: ['info', 'info', 'info'] },
  { name: 'adoption scope', config: { scopes: { uifn: ['src/**'] } }, severities: ['info', 'info', 'info'] },
])('lets $name take precedence over finding defaults', async ({ config, severities }) => {
  await writeFile(join(cwd, 'superfunctions.config.json'), JSON.stringify({ lint: config }));
  const findings = await runLint(await options());
  expect(findings.filter(finding => finding.rule === rule).map(finding => finding.severity)).toEqual(severities);
});

it.each(['off', 'unknown'])('ignores the JavaScript pack default %s', async defaultSeverity => {
  const [original] = pack.rules;
  const runtimeRule: Pack['rules'][number] = {
    ...original,
    check(file, { report }) {
      Reflect.apply(report, undefined, [{ match: file.text, index: 0, defaultSeverity }]);
    },
  };
  const findings = await runLint({ ...await options(), packs: [{ ...pack, rules: [runtimeRule] }] });
  expect(findings.map(finding => finding.severity)).toEqual(['info']);
});

it.each([
  { name: 'a configured adapter', config: { adapter: { type: 'drizzle' } }, severities: ['error', 'error', 'error'] },
  { name: 'dependency inference alone', config: {}, severities: ['error', 'error', 'warn'] },
])('resolves finding defaults with $name', async ({ config, severities }) => {
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'web', dependencies: { '@superfunctions/db': '0.0.1' } }));
  await writeFile(join(cwd, 'superfunctions.config.json'), JSON.stringify(config));
  const findings = await runLint({ ...await options(), packs: [{ ...pack, fn: 'db' }] });
  expect(findings.filter(finding => finding.rule === rule).map(finding => finding.severity)).toEqual(severities);
});

it('keeps findings at error for a configured library', async () => {
  await writeFile(join(cwd, 'superfunctions.config.json'), JSON.stringify({ libraries: ['server.ts'] }));
  await writeFile(join(cwd, 'server.ts'), "import { authfn } from 'authfn'; authfn({});");
  const findings = await runLint({ ...await options(), packs: [{ ...pack, fn: 'authfn' }] });
  expect(findings.filter(finding => finding.rule === rule).map(finding => finding.severity)).toEqual(['error', 'error', 'error']);
});

it('honors inline disables before rendering or saving findings', async () => {
  await writeFile(join(cwd, 'page.ts'), `// sfs-lint-disable-next-line ${rule} -- UIF-60\n${source}`);
  const result = await runLintRatchet(await options(), { ratchet: 'all' });
  expect(result.findings.map(finding => finding.severity)).toEqual(['off', 'off', 'off']);
  expect(result.increases).toEqual([]);
});

it('counts default-severity errors against the saved baseline', async () => {
  await writeFile(join(cwd, 'page.ts'), "'bg-red-500';");
  const ratchet = { ratchet: 'all' } as const;
  const run = async (flags = ratchet) => runLintRatchet(await options(), flags);
  expect(await run()).toMatchObject({ exitCode: 1, findings: [{ severity: 'error' }] });
  expect(await runLintRatchet(await options(), {
    ...ratchet, updateBaseline: true, allowIncrease: true, issue: 'UIF-60',
  })).toMatchObject({ didUpdate: true, exitCode: 0 });
  expect(await run()).toMatchObject({ exitCode: 0, findings: [{ severity: 'error' }] });
  await writeFile(join(cwd, 'page.ts'), "'bg-red-500 bg-red-500';");
  expect(await run()).toMatchObject({ exitCode: 1, uncovered: [{ before: 1, after: 2 }] });
});
