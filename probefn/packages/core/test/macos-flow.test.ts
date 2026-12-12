import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { isProbefnError, type ErrorCode } from '@probefn/contracts/errors';
import { isMacosFlow, parseMacosFlow, type MacosFlow } from '@probefn/contracts/flow';
import { ArtifactStore } from '@probefn/storage';

import { runMacosFlow, type MacosFlowResult } from '../src/macos-flow.js';
import { createFixtureRepository } from '../../../test/repository.js';

const projectRoot = await createFixtureRepository();
const helperScript = fileURLToPath(new URL('./fixtures/fake-macos-helper.mjs', import.meta.url));
let counter = 0;

function flow(steps: MacosFlow['steps'], target: Partial<MacosFlow['target']> = {}): MacosFlow {
  return { version: 1, target: { kind: 'macos-app', bundleId: 'dev.probefn.fixture', ...target }, steps };
}

async function run(document: unknown, helperArgs: string[] = [], requestTimeoutMs?: number) {
  const id = `macos${++counter}`;
  const artifactStore = new ArtifactStore({ repoRoot: projectRoot });
  return {
    id, artifactStore,
    promise: runMacosFlow({
      repoRoot: projectRoot, artifactStore, flow: document, sessionId: `sess_${id}`, runId: `run_${id}`,
      helperPath: process.execPath, helperArgs: [helperScript, ...helperArgs],
      ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
    }),
  };
}

async function failure(promise: Promise<MacosFlowResult>) {
  try { await promise; } catch (error) { return error; }
  throw new Error('expected the flow to fail');
}

async function readJson(relative: string) {
  return JSON.parse(await readFile(path.resolve(projectRoot, relative), 'utf8')) as Record<string, any>;
}

describe('macOS flow adapter', () => {
  it('maps every step type to helper requests and writes the report and action log', async () => {
    const { id, artifactStore, promise } = await run(flow([
      { command: 'app.type', identifier: 'name-field', text: 'Ada' },
      { command: 'app.click', identifier: 'greet-button' },
      { command: 'app.press', key: 'a', modifiers: ['command'] },
      { command: 'app.read', identifier: 'greeting-label' },
      { command: 'app.wait', identifier: 'greeting-label', condition: 'valueEquals', expected: 'Hello, Ada!', timeoutMs: 1000 },
      { command: 'app.screenshot', name: 'window' },
      { command: 'app.tree', name: 'tree', maxDepth: 2 },
      { command: 'app.quit' },
      { command: 'report.export', format: 'json' },
    ]));
    const result = await promise;
    const runPaths = artifactStore.getRunPaths(`run_${id}`);

    expect(result.steps.map(step => step.command)).toEqual([
      'app.type', 'app.click', 'app.press', 'app.read', 'app.wait', 'app.screenshot', 'app.tree', 'app.quit', 'report.export',
    ]);
    expect(result.steps[3]?.value).toBe('Hello, Ada!');
    expect(await readFile(path.resolve(projectRoot, result.steps[5]!.artifactPath!), 'utf8')).toContain('fake-png-bytes');
    expect((await readJson(result.steps[6]!.artifactPath!)).role).toBe('AXApplication');

    const report = await readJson(result.reportPath!);
    expect(result.reportPath).toBe(runPaths.reportJsonPath);
    expect(report.runMetadata.target).toEqual({ kind: 'macos-app', bundleId: 'dev.probefn.fixture' });
    expect(report.eventIndex.actions.map((event: any) => event.payload.action)).toEqual([
      'launch', 'type', 'click', 'press', 'read', 'wait', 'screenshot', 'tree', 'quit',
    ]);
    // Typed text never reaches the log.
    const log = await readFile(path.resolve(projectRoot, result.actionSinkPath), 'utf8');
    expect(log).not.toContain('Ada');
    expect(await readJson(runPaths.sessionManifestPath)).toMatchObject({ status: 'completed', target: { bundleId: 'dev.probefn.fixture' } });
    expect(await readJson(artifactStore.getArtifactRoot() + `/session-state/sess_${id}.json`)).toMatchObject({ status: 'completed' });
  });

  it('keeps launch arguments out of stored metadata and refuses a reused run id', async () => {
    const { id, artifactStore, promise } = await run(flow([{ command: 'app.quit' }, { command: 'report.export' }], { arguments: ['--token', 'test-launch-argument'] }));
    const result = await promise;
    const runPaths = artifactStore.getRunPaths(`run_${id}`);
    expect(await readFile(path.resolve(projectRoot, runPaths.sessionManifestPath), 'utf8')).not.toContain('test-launch-argument');
    expect(await readFile(path.resolve(projectRoot, result.reportPath!), 'utf8')).not.toContain('test-launch-argument');
    const again = failure(runMacosFlow({
      repoRoot: projectRoot, artifactStore, flow: flow([{ command: 'app.quit' }]), sessionId: 'sess_other', runId: `run_${id}`,
      helperPath: process.execPath, helperArgs: [helperScript],
    }));
    expect(isProbefnError(await again) && (await again as any).code).toBe('E_CONFIG_INVALID');
  });

  it('admits only one of two concurrent calls for the same run id', async () => {
    const id = `macos${++counter}`;
    const artifactStore = new ArtifactStore({ repoRoot: projectRoot });
    const start = (sessionId: string) => runMacosFlow({
      repoRoot: projectRoot, artifactStore, flow: flow([{ command: 'app.quit' }]), sessionId, runId: `run_${id}`,
      helperPath: process.execPath, helperArgs: [helperScript],
    });
    const settled = await Promise.allSettled([start('sess_first'), start('sess_second')]);
    expect(settled.map(item => item.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = settled.find(item => item.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'E_CONFIG_INVALID' });
  });

  it('keeps the expected wait value out of the log and the error', async () => {
    const { promise } = await run(flow([
      { command: 'app.wait', identifier: 'greeting-label', condition: 'valueEquals', expected: 'test-expected-secret', timeoutMs: 50 },
      { command: 'report.export' },
    ]));
    const error = await failure(promise) as any;
    expect(error.message).not.toContain('test-expected-secret');
    expect(await readFile(path.resolve(projectRoot, error.details.reportPath), 'utf8')).not.toContain('test-expected-secret');
  });

  it('keeps typed text out of the diagnostics of a later step and keeps the attach flag', async () => {
    const { promise, artifactStore, id } = await run(flow([
      { command: 'app.type', text: 'test-typed-secret' }, { command: 'app.click', identifier: 'echo-button' }, { command: 'report.export' },
    ], { attach: true }));
    const error = await failure(promise) as any;
    expect(error.message).not.toContain('test-typed-secret');
    expect(await readFile(path.resolve(projectRoot, error.details.reportPath), 'utf8')).not.toContain('test-typed-secret');
    expect(await readJson(artifactStore.getRunPaths(`run_${id}`).sessionManifestPath)).toMatchObject({ target: { attach: true } });
  });

  it('records artifact paths and names the native target in the Markdown report', async () => {
    const { promise } = await run(flow([
      { command: 'app.screenshot', name: 'shot' }, { command: 'report.export', format: 'markdown' },
    ]));
    const result = await promise;
    const log = await readFile(path.resolve(projectRoot, result.actionSinkPath), 'utf8');
    expect(log).toContain(result.steps[0]!.artifactPath!);
    const markdown = await readFile(path.resolve(projectRoot, result.reportPath!), 'utf8');
    expect(markdown).toContain('- Target: `dev.probefn.fixture` (macos-app)');
    expect(markdown).not.toContain('Browser:');
  });

  it('rejects an unsupported key or modifier and names the failing field', async () => {
    for (const step of [{ command: 'app.press', key: 'hyper' }, { command: 'app.press', key: 'a', modifiers: ['meta'] }]) {
      const error = await failure(run(flow([step as any])).then(({ promise }) => promise)) as any;
      expect(error.code).toBe('E_CONFIG_INVALID');
      expect(error.message).toMatch(/steps\.0\.(key|modifiers\.0)/);
    }
  });

  it('attaches instead of launching when the target asks for it', async () => {
    const { promise } = await run(flow([{ command: 'app.click', identifier: 'greet-button' }], { attach: true }));
    const result = await promise;
    const actions = (await readFile(path.resolve(projectRoot, result.actionSinkPath), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(actions[0]).toMatchObject({ action: 'attach', status: 'ok' });
  });

  it('fails a wait that runs out of time with the settle-timeout code and a failed report', async () => {
    const { promise, artifactStore, id } = await run(flow([
      { command: 'app.wait', identifier: 'greeting-label', condition: 'valueEquals', expected: 'never', timeoutMs: 50 },
      { command: 'report.export' },
    ]));
    const error = await failure(promise);
    expect(isProbefnError(error) && error.code).toBe<ErrorCode>('E_ACTION_SETTLE_TIMEOUT');
    expect((error as any).details).toMatchObject({ failedStep: 0, helperCode: 'timeout' });
    expect(await readJson(artifactStore.getRunPaths(`run_${id}`).sessionManifestPath)).toMatchObject({ status: 'failed' });
    const report = await readJson((error as any).details.reportPath);
    expect(report.eventIndex.actions.at(-1).payload).toMatchObject({ action: 'wait', status: 'failed', errorCode: 'E_ACTION_SETTLE_TIMEOUT' });
  });

  it('reports a helper that crashes mid-run and still finalizes the run', async () => {
    const { promise, artifactStore, id } = await run(flow([
      { command: 'app.click', identifier: 'greet-button' },
      { command: 'app.read', identifier: 'greeting-label' },
    ]), ['--crash-on', 'read']);
    const error = await failure(promise);
    expect(isProbefnError(error) && error.code).toBe<ErrorCode>('E_MACOS_HELPER_CRASHED');
    expect((error as any).details).toMatchObject({ failedStep: 1, request: 'read', exitCode: 3 });
    expect((error as any).details.stderr).toBeUndefined();
    expect(await readJson(artifactStore.getRunPaths(`run_${id}`).sessionManifestPath)).toMatchObject({ status: 'failed' });
    expect((error as any).details.reportPath).toBe(artifactStore.getRunPaths(`run_${id}`).reportJsonPath);
  });

  it('fails the run with a named error for an unknown identifier', async () => {
    const { promise } = await run(flow([{ command: 'app.click', identifier: 'missing-button' }]));
    const error = await failure(promise);
    expect(isProbefnError(error) && error.code).toBe<ErrorCode>('E_ACTION_TARGET_NOT_FOUND');
    expect((error as any).message).toContain("AXIdentifier 'missing-button'");
    expect((error as any).details).toMatchObject({ helperCode: 'element_not_found', failedStep: 0 });
  });

  it('never logs typed text, even when the helper echoes it in an error', async () => {
    const { promise } = await run(flow([{ command: 'app.type', identifier: 'leaky-field', text: 'test-typed-secret' }]));
    const error = await failure(promise);
    expect((error as any).message).not.toContain('test-typed-secret');
    expect(JSON.stringify((error as any).details)).not.toContain('test-typed-secret');
    const details = (error as any).details;
    const log = await readFile(path.resolve(projectRoot, `.artifacts/runs/${details.runId}/events/actions.ndjson`), 'utf8');
    expect(log).not.toContain('test-typed-secret');
    expect(await readFile(path.resolve(projectRoot, details.reportPath), 'utf8')).not.toContain('test-typed-secret');
  });

  it('keeps typed text out of a crash error that carries helper stderr', async () => {
    const { promise } = await run(flow([{ command: 'app.type', identifier: 'crashy-field', text: 'test-typed-secret' }]));
    const error = await failure(promise);
    expect(isProbefnError(error) && error.code).toBe<ErrorCode>('E_MACOS_HELPER_CRASHED');
    expect(JSON.stringify({ message: (error as any).message, details: (error as any).details })).not.toContain('test-typed-secret');
    expect((error as any).cause).toBeUndefined();
  });

  it('times out a helper that stops answering', async () => {
    const { promise } = await run(flow([{ command: 'app.click', identifier: 'greet-button' }]), ['--hang-on', 'click'], 300);
    const error = await failure(promise);
    expect(isProbefnError(error) && error.code).toBe<ErrorCode>('E_MACOS_HELPER_TIMEOUT');
    expect((error as any).details).toMatchObject({ request: 'click', timeoutMs: 300 });
  });

  it('rejects a helper that breaks the line protocol or speaks another version', async () => {
    const garbage = await failure((await run(flow([{ command: 'app.click', identifier: 'greet-button' }]), ['--garbage-on', 'click'])).promise);
    expect(isProbefnError(garbage) && garbage.code).toBe<ErrorCode>('E_MACOS_HELPER_CRASHED');
    const version = await failure((await run(flow([{ command: 'app.click', identifier: 'greet-button' }]), ['--protocol', '2'])).promise);
    expect(isProbefnError(version) && version.code).toBe<ErrorCode>('E_MACOS_HELPER_UNAVAILABLE');
  });

  it('reports a helper that cannot start and an application that is not installed', async () => {
    const id = `macos${++counter}`;
    const unavailable = await failure(runMacosFlow({
      repoRoot: projectRoot, artifactStore: new ArtifactStore({ repoRoot: projectRoot }), flow: flow([{ command: 'app.quit' }]),
      sessionId: `sess_${id}`, runId: `run_${id}`, helperPath: path.join(projectRoot, 'no-such-helper'),
    }));
    expect(isProbefnError(unavailable) && unavailable.code).toBe<ErrorCode>('E_MACOS_HELPER_UNAVAILABLE');

    const missing = await failure((await run(flow([{ command: 'app.quit' }], { bundleId: 'dev.probefn.missing' }))).promise);
    expect(isProbefnError(missing) && missing.code).toBe<ErrorCode>('E_MACOS_ACTION_FAILED');
    expect((missing as any).details).toMatchObject({ helperCode: 'app_not_found', failedStep: -1 });
  });
});

describe('macOS flow schema', () => {
  it('accepts a macos-app target and recognizes the flow kind', () => {
    const document = flow([{ command: 'app.click', identifier: 'greet-button' }]);
    expect(parseMacosFlow(document)).toEqual(document);
    expect(isMacosFlow(document)).toBe(true);
    expect(isMacosFlow({ version: 1, steps: [] })).toBe(false);
  });

  it.each([
    ['an empty step list', { version: 1, target: { kind: 'macos-app', bundleId: 'a.b' }, steps: [] }],
    ['an empty bundle id', { version: 1, target: { kind: 'macos-app', bundleId: ' ' }, steps: [{ command: 'app.quit' }] }],
    ['an unknown step', { version: 1, target: { kind: 'macos-app', bundleId: 'a.b' }, steps: [{ command: 'page.open', url: 'x' }] }],
    ['valueEquals without expected', { version: 1, target: { kind: 'macos-app', bundleId: 'a.b' }, steps: [{ command: 'app.wait', identifier: 'x', condition: 'valueEquals' }] }],
    ['a path-like screenshot name', { version: 1, target: { kind: 'macos-app', bundleId: 'a.b' }, steps: [{ command: 'app.screenshot', name: '../escape' }] }],
    ['empty typed text', { version: 1, target: { kind: 'macos-app', bundleId: 'a.b' }, steps: [{ command: 'app.type', text: '' }] }],
    ['a repeated screenshot name', { version: 1, target: { kind: 'macos-app', bundleId: 'a.b' }, steps: [{ command: 'app.screenshot', name: 'Shot' }, { command: 'app.screenshot', name: 'shot' }] }],
    ['a wait over the helper limit', { version: 1, target: { kind: 'macos-app', bundleId: 'a.b' }, steps: [{ command: 'app.wait', identifier: 'x', timeoutMs: 120001 }] }],
  ])('rejects %s with a config error', (_label, document) => {
    try { parseMacosFlow(document); } catch (error) {
      expect(isProbefnError(error) && error.code).toBe('E_CONFIG_INVALID');
      return;
    }
    throw new Error('expected a config error');
  });
});
