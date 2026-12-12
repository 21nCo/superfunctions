// Owner acceptance run for the macOS backend (PROBE-33): drives a real app by accessibility identifier through the
// packaged helper and keeps the evidence (report, action log, screenshots, helper version and architecture).
//
//   npx turbo run build --filter=@probefn/workspace...
//   sh macos-helper/fixture/build-app.sh && sh macos-helper/scripts/build.sh
//   npm run test:macos-acceptance -- [--helper <path>] [--flow <file.json>] [--out <dir>]
//
// The process that runs this needs the macOS Accessibility permission (Screen Recording for screenshots). Without
// one, the helper answers `permission_denied`: the script names the missing permission and exits 2 instead of
// reporting a failure. With --flow it also runs that flow file (JSON, same shape as the YAML flows; for example the
// Subset Breaks flow) against the app it names.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Everything comes from the package entry points, so error classes are the ones `runMacosFlow` throws.
import { isProbefnError } from '@probefn/contracts/errors';
import { MACOS_HELPER_PROTOCOL_VERSION, runMacosFlow } from '@probefn/core';
import { ArtifactStore } from '@probefn/storage';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({ options: {
  helper: { type: 'string' }, flow: { type: 'string' }, out: { type: 'string' },
} });

const FIXTURE = 'dev.probefn.fixture';
const ARTIFACT_ROOT = 'artifacts';
const arch = process.arch;
const helperPath = path.resolve(values.helper ?? path.join(root, 'bare', 'macos-helper', arch, 'probefn-macos-helper'));
const fixtureApp = path.join(root, 'macos-helper', 'fixture', 'ProbeFnFixture.app') // the build from build-app.sh, so the process name is known;
const outDir = path.resolve(values.out ?? path.join(os.tmpdir(), `probefn-macos-acceptance-${Date.now()}`));
for (const [label, file] of [['helper', helperPath], ['fixture app', fixtureApp]] as const) {
  if (!existsSync(file)) { console.error(`acceptance: no ${label} at ${file}; build it first (see the header of this script)`); process.exit(1); }
}

// Reserve the evidence folder now: a second run, or an old one, can never share it.
await mkdir(path.dirname(outDir), { recursive: true });
try { await mkdir(outDir); } catch (error) {
  console.error(`acceptance: cannot create a fresh ${outDir} (${(error as Error).message}); give --out a folder that does not exist`);
  process.exit(1);
}

/** Whether the fixture process runs (exact process name; pgrep exits 1 for none, anything else is a failed lookup). */
function fixtureRunning(): boolean {
  try { execFileSync('/usr/bin/pgrep', ['-x', 'ProbeFnFixture']); return true; } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}
async function waitFixtureGone(ms = 10000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 250))) if (!fixtureRunning()) return true;
  return !fixtureRunning();
}

const fixtureFlow = (expected: string, greetedFirst = false) => ({
  version: 1,
  target: { kind: 'macos-app', bundleId: FIXTURE },
  steps: [
    // The helper returns from launch before the window exists.
    { command: 'app.wait', identifier: 'name-field', condition: 'exists', timeoutMs: 10000 },
    { command: 'app.type', identifier: 'name-field', text: 'Ada' },
    { command: 'app.click', identifier: 'greet-button' },
    // The negative run first proves the greeting is there, so its timeout is about the expected value only.
    ...(greetedFirst ? [{ command: 'app.wait', identifier: 'greeting-label', condition: 'valueEquals', expected: 'Hello, Ada!', timeoutMs: 1500 }] : []),
    { command: 'app.wait', identifier: 'greeting-label', condition: 'valueEquals', expected, timeoutMs: 1500 },
    { command: 'app.screenshot', name: 'greeted' },
    { command: 'app.quit' },
    { command: 'report.export', format: 'markdown' },
  ],
});
const WAIT_STEP = 4; // index of the failing expectation in the negative flow (fixtureFlow with greetedFirst)
const quitFlow = { version: 1, target: { kind: 'macos-app', bundleId: FIXTURE, attach: true }, steps: [{ command: 'app.quit' }] };

type Outcome = 'passed' | 'failed' | 'accessibility_denied' | 'screen_recording_denied';
interface RunRecord { name: string; outcome: Outcome; expected: string; ok: boolean; sessionId: string; runId: string; details: unknown }

let counter = 0;
let exitCode = 0;
let repoRoot: string | undefined;
const records: RunRecord[] = [];
const evidence: Record<string, unknown> = { helperPath, arch, helperProtocolRequired: MACOS_HELPER_PROTOCOL_VERSION, runs: records };

async function main() {
  evidence.helperArchitectures = execFileSync('lipo', ['-archs', helperPath], { encoding: 'utf8' }).trim();
  evidence.macos = execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim();
  repoRoot = await mkdtemp(path.join(os.tmpdir(), 'probefn-acceptance-repo-'));
  const artifactStore = new ArtifactStore({ repoRoot, artifactRoot: ARTIFACT_ROOT });

  // `expect` is what a healthy run does: the flow passes, or fails at the expectation step with a helper timeout.
  async function run(name: string, flow: unknown, expect: 'passed' | 'wait-timeout'): Promise<RunRecord> {
    const id = `acceptance${++counter}`; // ids never come from file names
    const ids = { sessionId: `sess_${id}`, runId: `run_${id}` };
    let outcome: Outcome = 'passed';
    let ok = expect === 'passed';
    let details: unknown = {};
    try {
      const result = await runMacosFlow({ repoRoot: repoRoot!, artifactStore, flow, helperPath, ...ids });
      details = { reportPath: result.reportPath, actionSinkPath: result.actionSinkPath, steps: result.steps.length };
    } catch (error) {
      if (!isProbefnError(error)) throw error;
      const d = (error.details ?? {}) as Record<string, unknown>;
      details = { code: error.code, ...d };
      if (error.code === 'E_MACOS_PERMISSION_DENIED') outcome = d.request === 'screenshot' ? 'screen_recording_denied' : 'accessibility_denied';
      else outcome = 'failed';
      ok = outcome === 'failed' && expect === 'wait-timeout' && error.code === 'E_ACTION_SETTLE_TIMEOUT' && d.failedStep === WAIT_STEP && typeof d.reportPath === 'string';
    }
    const record: RunRecord = { name, outcome, expected: expect, ok, ...ids, details };
    records.push(record);
    console.log(`acceptance: ${name}: ${outcome}${ok ? '' : ' (UNEXPECTED)'}`);
    return record;
  }

  const isDenied = (record: RunRecord) => record.outcome === 'accessibility_denied' || record.outcome === 'screen_recording_denied';
  // Close a fixture an earlier run left running; "nothing to close" (a failed attach) is the normal answer.
  const closeFixture = () => run('close-fixture', quitFlow, 'passed').catch(() => undefined);

  try {
    // Register the fixture build from this checkout with Launch Services.
    execFileSync('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-f', fixtureApp]);
    const stale = await closeFixture();
    if (stale && isDenied(stale)) { exitCode = 2; return reportDenied(stale.outcome); }
    if (!(await waitFixtureGone())) throw new Error('a fixture left running by an earlier run did not exit');
    // The close attempt only matters when it was denied: keep the record then, drop it otherwise.
    records.length = 0;

    for (const [name, expected, flow] of [['fixture-pass', 'passed', fixtureFlow('Hello, Ada!')], ['fixture-fail', 'wait-timeout', fixtureFlow('Goodbye', true)]] as const) {
      const record = await run(name, flow, expected);
      if (isDenied(record)) { exitCode = 2; return reportDenied(record.outcome); }
      if (!record.ok) exitCode ||= 1;
      // The next flow must start from a fresh fixture: a failing flow stops before app.quit.
      const kept = records.length;
      const closed = await closeFixture();
      if (closed && isDenied(closed)) { exitCode = 2; return reportDenied(closed.outcome); } // the record stays as evidence
      records.length = kept;
      if (!(await waitFixtureGone())) throw new Error(`the fixture did not exit after ${name}`);
    }
    if (values.flow) {
      const record = await run(`flow:${path.basename(values.flow)}`, JSON.parse(await readFile(values.flow, 'utf8')), 'passed');
      if (isDenied(record)) { exitCode = 2; reportDenied(record.outcome); } else if (!record.ok) exitCode ||= 1;
    }
  } finally {
    // A throw can leave the fixture running: leave none behind, and fail if one stays.
    if (fixtureRunning()) {
      const before = records.length;
      const closed = await closeFixture();
      if (closed && isDenied(closed)) { exitCode = 2; reportDenied(closed.outcome); } // the record stays as evidence
      else {
        records.splice(before);
        if (!(await waitFixtureGone())) { console.error('acceptance: the fixture is still running after cleanup'); exitCode ||= 1; }
      }
    }
  }
}

function reportDenied(outcome: Outcome) {
  const what = outcome === 'screen_recording_denied' ? 'Screen Recording' : 'Accessibility';
  console.error(`acceptance: ${what} permission is not granted to this process; grant it and run again`);
}

try {
  await main();
} catch (error) {
  console.error(`acceptance: ${error instanceof Error ? error.message : String(error)}`);
  exitCode = 1;
} finally {
  // Keep the run artifacts with the summary; a failed export fails the run. Paths in acceptance.json are relative to --out.
  try {
    await writeFile(path.join(outDir, 'acceptance.json'), `${JSON.stringify(evidence, null, 2)}\n`);
    if (repoRoot && existsSync(path.join(repoRoot, ARTIFACT_ROOT))) await cp(path.join(repoRoot, ARTIFACT_ROOT), path.join(outDir, ARTIFACT_ROOT), { recursive: true });
    console.log(`acceptance: evidence in ${outDir}`);
  } catch (error) {
    console.error(`acceptance: could not write the evidence to ${outDir}: ${error instanceof Error ? error.message : String(error)}`);
    exitCode ||= 1;
  }
  if (repoRoot) await rm(repoRoot, { recursive: true, force: true });
}
process.exit(exitCode);
