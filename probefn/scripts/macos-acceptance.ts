// Owner acceptance run for the macOS backend (PROBE-33): drives a real app by accessibility identifier through the
// packaged helper and keeps the evidence (report, action log, screenshots, helper version and architecture).
//
//   sh macos-helper/fixture/build-app.sh && sh macos-helper/scripts/build.sh
//   npm run test:macos-acceptance -- [--helper <path>] [--fixture-app <path>] [--flow <file.json>] [--out <dir>]
//
// The process that runs this needs the macOS Accessibility permission (Screen Recording for screenshots). Without it
// the helper answers `permission_denied` and the script says so and exits 2 instead of reporting a failure.
// With --flow it also runs that flow file (JSON, same shape as the YAML flows; for example the Subset Breaks flow)
// against the app it names.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { ArtifactStore } from '../packages/storage/src/index.js';
import { isProbefnError } from '../packages/contracts/src/index.js';
import { runMacosFlow, MACOS_HELPER_PROTOCOL_VERSION } from '../packages/core/src/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({ options: {
  helper: { type: 'string' }, 'fixture-app': { type: 'string' }, flow: { type: 'string' }, out: { type: 'string' },
} });

const arch = process.arch;
const helperPath = path.resolve(values.helper ?? path.join(root, 'bare', 'macos-helper', arch, 'probefn-macos-helper'));
const fixtureApp = path.resolve(values['fixture-app'] ?? path.join(root, 'macos-helper', 'fixture', 'ProbeFnFixture.app'));
const outDir = path.resolve(values.out ?? path.join(os.tmpdir(), `probefn-macos-acceptance-${Date.now()}`));
for (const [label, file] of [['helper', helperPath]] as const) {
  if (!existsSync(file)) { console.error(`acceptance: no ${label} at ${file}; build it first (see the header of this script)`); process.exit(1); }
}

const fixtureFlow = (expected: string, extra: object[] = []) => ({
  version: 1,
  target: { kind: 'macos-app', bundleId: 'dev.probefn.fixture' },
  steps: [
    { command: 'app.type', identifier: 'name-field', text: 'Ada' },
    { command: 'app.click', identifier: 'greet-button' },
    { command: 'app.wait', identifier: 'greeting-label', condition: 'valueEquals', expected, timeoutMs: 1500 },
    { command: 'app.screenshot', name: 'greeted' },
    ...extra,
    { command: 'app.quit' },
    { command: 'report.export', format: 'markdown' },
  ],
});

const repoRoot = await mkdtemp(path.join(os.tmpdir(), 'probefn-acceptance-repo-'));
const artifactStore = new ArtifactStore({ repoRoot });
const evidence: Record<string, unknown> = {
  helperPath, arch,
  helperArchitectures: execFileSync('lipo', ['-archs', helperPath], { encoding: 'utf8' }).trim(),
  helperProtocol: MACOS_HELPER_PROTOCOL_VERSION,
  macos: execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim(),
  runs: [] as unknown[],
};

type Outcome = 'passed' | 'failed' | 'permission_denied';
async function run(name: string, flow: unknown, expect: 'passed' | 'failed'): Promise<Outcome> {
  const stamp = `${name}-${Date.now()}`;
  const ids = { sessionId: `sess_${stamp}`, runId: `run_${stamp}` };
  let outcome: Outcome = 'passed';
  let details: unknown;
  try {
    const result = await runMacosFlow({ repoRoot, artifactStore, flow, helperPath, ...ids });
    details = { reportPath: result.reportPath, actionSinkPath: result.actionSinkPath, steps: result.steps.length };
  } catch (error) {
    if (!isProbefnError(error)) throw error;
    outcome = error.code === 'E_MACOS_PERMISSION_DENIED' ? 'permission_denied' : 'failed';
    details = { code: error.code, ...(error.details as object) };
  }
  (evidence.runs as unknown[]).push({ name, expected: expect, outcome, ...ids, details });
  console.log(`acceptance: ${name}: ${outcome}${outcome === expect ? '' : ' (UNEXPECTED)'}`);
  return outcome;
}

let exitCode = 0;
try {
  if (existsSync(fixtureApp)) {
    // Make the bundle id resolvable without installing the fixture.
    execFileSync('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-f', fixtureApp]);
  }
  const passing = await run('fixture-pass', fixtureFlow('Hello, Ada!'), 'passed');
  if (passing === 'permission_denied') {
    console.error('acceptance: Accessibility permission is not granted to this process; grant it and run again');
    exitCode = 2;
  } else {
    const failing = await run('fixture-fail', fixtureFlow('Goodbye', []), 'failed');
    // The failing flow stops before app.quit: close what it left running.
    await run('fixture-cleanup', { version: 1, target: { kind: 'macos-app', bundleId: 'dev.probefn.fixture', attach: true }, steps: [{ command: 'app.quit' }] }, 'passed').catch(() => undefined);
    if (passing !== 'passed' || failing !== 'failed') exitCode = 1;
  }
  if (values.flow && exitCode === 0) {
    const document = JSON.parse(await readFile(values.flow, 'utf8'));
    if ((await run(`flow-${path.basename(values.flow)}`, document, 'passed')) !== 'passed') exitCode = 1;
  }
} finally {
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, 'acceptance.json'), `${JSON.stringify(evidence, null, 2)}\n`);
  // Keep the run artifacts (reports, event logs, screenshots) with the summary.
  await import('node:fs/promises').then(fs => fs.cp(path.resolve(repoRoot, artifactStore.getArtifactRoot()), path.join(outDir, 'artifacts'), { recursive: true }).catch(() => undefined));
  await rm(repoRoot, { recursive: true, force: true });
  console.log(`acceptance: evidence in ${outDir}`);
}
process.exit(exitCode);
