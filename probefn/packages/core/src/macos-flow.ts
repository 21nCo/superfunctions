import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';

import type { DeterministicSettings } from '@probefn/contracts/config';
import { createProbefnError, isProbefnError, type ProbefnError } from '@probefn/contracts/errors';
import { parseMacosFlow, persistedMacosTarget, type MacosFlow, type MacosFlowStep } from '@probefn/contracts/flow';
import { createRunManifest } from '@probefn/contracts/manifests';
import type { JsonObject } from '@probefn/contracts/envelopes';
import { ArtifactStore, assertArtifactIdentifier } from '@probefn/storage';

import { MacosHelperClient } from './macos-helper-client.js';
import { SessionManager } from './session-manager.js';

export interface RunMacosFlowOptions {
  repoRoot: string;
  artifactStore: ArtifactStore;
  /** A parsed flow, or the raw document of a flow file. */
  flow: unknown;
  sessionId: string;
  runId: string;
  /** Path of the `probefn-macos-helper` executable (packaging is a separate concern). */
  helperPath: string;
  helperArgs?: string[];
  requestTimeoutMs?: number;
  now?: () => string;
}

export interface MacosFlowStepResult {
  command: MacosFlowStep['command'];
  status: 'ok';
  durationMs: number;
  value?: string | number | boolean | null;
  artifactPath?: string;
}

export interface MacosFlowResult {
  sessionId: string;
  runId: string;
  steps: MacosFlowStepResult[];
  reportPath: string | null;
  actionSinkPath: string;
}

/** A failed flow: the run is finalized and its report written before this is thrown. */
export interface MacosFlowFailureDetails {
  runId: string;
  sessionId: string;
  failedStep: number;
  reportPath: string | null;
}

/** Manifests carry a browser engine; a macOS run records the default one and names its application in `target`. */
const DEFAULT_ENGINE = 'chromium' as const;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const PNG_IEND = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

const DETERMINISTIC_PLACEHOLDER: DeterministicSettings = {
  enabled: false,
  viewport: { width: 1, height: 1 },
  locale: 'en-US',
  timezone: 'UTC',
  colorScheme: 'light',
  reducedMotion: 'no-preference',
  animationPolicy: 'allow',
  networkIdleMs: 500,
};

/**
 * Runs a `target: { kind: macos-app }` flow through the helper and writes the same session
 * state, run manifest, action event log and report as a browser run.
 */
export async function runMacosFlow(options: RunMacosFlowOptions): Promise<MacosFlowResult> {
  const flow = parseMacosFlow(options.flow);
  assertArtifactIdentifier(options.runId, 'Run id');
  assertArtifactIdentifier(options.sessionId, 'Session id');
  // Claim the run id before checking the manifest, so two concurrent callers cannot both pass the check and share one run.
  // The canonical root, so differently cased paths to one checkout on a case-insensitive volume share a claim.
  const root = resolveRepoRoot(options.repoRoot);
  const claimKey = path.resolve(root, options.artifactStore.getRunPaths(options.runId).runRoot);
  if (claimedRuns.has(claimKey)) throw runExists(options.runId);
  // A session id names one state file; a second flow on it would overwrite the first run's state.
  const sessionKey = `session:${path.resolve(root, options.artifactStore.getArtifactRoot())}:${options.sessionId}`;
  if (claimedRuns.has(sessionKey)) throw createProbefnError({ code: 'E_SESSION_ALREADY_RUNNING', message: `Session ${options.sessionId} is already running a flow.`, retryable: false, details: { sessionId: options.sessionId } });
  claimedRuns.add(claimKey);
  claimedRuns.add(sessionKey);
  try {
    return await executeMacosFlow(options, flow);
  } finally {
    claimedRuns.delete(claimKey);
    claimedRuns.delete(sessionKey);
  }
}

/** The canonical project folder. Synchronous, so nothing can run between this check and the claim. */
function resolveRepoRoot(repoRoot: string): string {
  let cause: unknown;
  try {
    const root = realpathSync.native(repoRoot);
    if (statSync(root).isDirectory()) {
      accessSync(root, constants.R_OK | constants.X_OK);
      return root;
    }
  } catch (error) {
    cause = error;
  }
  throw createProbefnError({ code: 'E_CONFIG_INVALID', message: 'repoRoot must be an existing folder.', retryable: false, details: { repoRoot }, cause });
}

/** Run folders being written by a call in this process. */
const claimedRuns = new Set<string>();

function runExists(runId: string): ProbefnError {
  return createProbefnError({ code: 'E_CONFIG_INVALID', message: `Run ${runId} already exists.`, retryable: false, details: { runId } });
}

async function executeMacosFlow(options: RunMacosFlowOptions, flow: MacosFlow): Promise<MacosFlowResult> {
  const now = options.now ?? (() => new Date().toISOString());
  const { artifactStore, runId, sessionId } = options;
  const runPaths = artifactStore.getRunPaths(runId);
  const sessions = new SessionManager({ repoRoot: options.repoRoot, artifactStore, now });
  const startedAt = now();

  // A reused run id would overwrite the earlier run's manifest and append to its action log.
  const occupied = await access(path.resolve(options.repoRoot, runPaths.sessionManifestPath)).then(() => true, () => false);
  if (occupied) throw runExists(runId);
  // Launch arguments may carry secrets: they go to the helper only, never into the stored target.
  const target = persistedMacosTarget(flow.target);

  await artifactStore.initializeRunPolicy(runId);
  const manifest = createRunManifest({
    sessionId, runId, mode: 'debug', browser: DEFAULT_ENGINE, target,
    artifactRoot: runPaths.runRoot, startedAt, status: 'running', deterministic: DETERMINISTIC_PLACEHOLDER,
  });
  const actionSink = artifactStore.createEventSink(runId, 'actions', 'events');
  const actionSinkPath = actionSink.getCurrentRelativePath();
  await sessions.initialize({
    sessionId, runId, mode: 'debug', browser: DEFAULT_ENGINE, target,
    deterministic: DETERMINISTIC_PLACEHOLDER, artifactRoot: runPaths.runRoot, startedAt,
    manifestPath: runPaths.sessionManifestPath,
    artifacts: { tracePath: null },
  });
  try {
    await artifactStore.writeRunManifest(runId, manifest);
    await sessions.markRunning(sessionId);
  } catch (error) {
    // Do not leave a session pointing at a run that never started.
    const endedAt = now();
    await sessions.markFailed(sessionId, { endedAt }).catch(() => undefined);
    await artifactStore.writeRunManifest(runId, { ...manifest, status: 'failed', endedAt }).catch(() => undefined);
    throw error;
  }

  const helper = new MacosHelperClient({
    helperPath: options.helperPath,
    ...(options.helperArgs ? { helperArgs: options.helperArgs } : {}),
    ...(options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
  });
  const results: MacosFlowStepResult[] = [];
  const exportSteps: Array<{ index: number; format: 'json' | 'markdown' }> = [];
  let failure: { error: unknown; step: number } | undefined;
  // Once typed text, a wait expectation or launch arguments went to the helper, it may echo them in any later diagnostic.
  let sensitiveSent = Boolean(flow.target.arguments?.length);

  const record = (event: Record<string, unknown>) => actionSink.append({
    ts: now(), source: 'framework', type: 'action', target: flow.target.bundleId, ...event,
  });

  try {
    await helper.start();
    const startedAtMs = Date.now();
    const launchRequest = flow.target.attach
      ? { type: 'attach', bundleId: flow.target.bundleId }
      : { type: 'launch', bundleId: flow.target.bundleId, ...(flow.target.arguments ? { arguments: flow.target.arguments } : {}) };
    try {
      await helper.request(launchRequest);
      await record({ action: launchRequest.type, durationMs: Date.now() - startedAtMs, status: 'ok' });
    } catch (error) {
      // Launch arguments may be secrets a helper echoes back; keep the diagnostic fixed when there are any.
      const failed = failedAction(launchRequest.type, error, Date.now() - startedAtMs, Boolean(flow.target.arguments?.length));
      await record(failed).catch(() => undefined);
      throw flow.target.arguments?.length ? scrub(launchRequest.type, error) : error;
    }

    for (const [index, step] of flow.steps.entries()) {
      if (step.command === 'report.export') {
        // Reports describe the finished run, so they are written after the helper is released.
        exportSteps.push({ index, format: step.format ?? 'json' });
        results.push({ command: step.command, status: 'ok', durationMs: 0 });
        continue;
      }
      const stepStart = Date.now();
      // The helper may fail while handling this very request, so mark it before sending.
      if (step.command === 'app.type' || (step.command === 'app.wait' && step.expected !== undefined)) sensitiveSent = true;
      try {
        const outcome = await executeStep(helper, artifactStore, runId, runPaths.runRoot, step);
        const durationMs = Date.now() - stepStart;
        results.push({ command: step.command, status: 'ok', durationMs, ...outcome });
        await record({ action: step.command.slice('app.'.length), ...stepFields(step), ...(outcome.artifactPath ? { artifactPath: outcome.artifactPath } : {}), durationMs, status: 'ok' });
      } catch (error) {
        const hidesMessage = sensitiveSent;
        await record({ ...stepFields(step), ...failedAction(step.command.slice('app.'.length), error, Date.now() - stepStart, hidesMessage) }).catch(() => undefined);
        failure = { error: sensitiveSent ? scrub(step.command.slice('app.'.length), error) : error, step: index };
        break;
      }
    }
  } catch (error) {
    failure = { error, step: -1 };
  }

  // The helper ends; the application keeps running unless the flow quit it.
  await helper.close();
  let reportPath: string | null = null;
  const endedAt = now();
  const finalize = async (status: 'completed' | 'failed') => {
    await (status === 'failed' ? sessions.markFailed(sessionId, { endedAt }) : sessions.markCompleted(sessionId, { endedAt }));
    await artifactStore.writeRunManifest(runId, { ...manifest, status, endedAt });
  };
  let exporting = flow.steps.length;
  try {
    await finalize(failure ? 'failed' : 'completed');
    const exports = failure && exportSteps.length === 0 ? [{ index: flow.steps.length, format: 'json' as const }] : exportSteps;
    for (const { index, format } of exports) {
      exporting = index;
      reportPath = (await sessions.exportReportArtifact({ sessionId, format })).reportPath;
    }
  } catch (error) {
    failure ??= { error, step: exporting };
    // A report exported before the failure may still say the run completed.
    reportPath = null;
    // The run must not read as completed when the call throws.
    await finalize('failed').catch(() => undefined);
  }

  if (failure) throw withFailureDetails(failure.error, { runId, sessionId, failedStep: failure.step, reportPath });
  return { sessionId, runId, steps: results, reportPath, actionSinkPath };
}

async function executeStep(
  helper: MacosHelperClient,
  store: ArtifactStore,
  runId: string,
  runRoot: string,
  step: Exclude<MacosFlowStep, { command: 'report.export' }>,
): Promise<{ value?: string | number | boolean | null; artifactPath?: string }> {
  switch (step.command) {
    case 'app.click':
      await helper.request({ type: 'click', identifier: step.identifier });
      return {};
    case 'app.type':
      await helper.request({ type: 'type', text: step.text, ...(step.identifier ? { identifier: step.identifier } : {}) });
      return {};
    case 'app.press':
      await helper.request({ type: 'press', key: step.key, ...(step.modifiers ? { modifiers: step.modifiers } : {}) });
      return {};
    case 'app.read': {
      const result = await helper.request({ type: 'read', identifier: step.identifier });
      if (!('value' in result)) throw malformedResult('read', 'value');
      const value = result.value;
      if (value !== null && typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') throw malformedResult('read', 'value');
      return { value };
    }
    case 'app.wait':
      await helper.request({
        type: 'wait', identifier: step.identifier,
        ...(step.condition ? { condition: step.condition } : {}),
        ...(step.expected !== undefined ? { expected: step.expected } : {}),
        ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
      });
      return {};
    case 'app.screenshot': {
      const result = await helper.request({ type: 'screenshot' });
      if (typeof result.png !== 'string') throw malformedResult('screenshot', 'png');
      const artifactPath = path.posix.join(runRoot, 'screenshots', `${step.name}.png`);
      const bytes = Buffer.from(result.png, 'base64');
      if (bytes.length < 20 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE) || !bytes.subarray(-12).equals(PNG_IEND)) throw malformedResult('screenshot', 'png data');
      await store.writeArtifact(artifactPath, bytes, { runId });
      return { artifactPath };
    }
    case 'app.tree': {
      const result = await helper.request({
        type: 'tree',
        ...(step.identifier ? { identifier: step.identifier } : {}),
        ...(step.maxDepth !== undefined ? { maxDepth: step.maxDepth } : {}),
      });
      const node = result.tree as { role?: unknown; enabled?: unknown; children?: unknown } | null;
      if (typeof node !== 'object' || node === null || Array.isArray(node) || typeof node.role !== 'string' || typeof node.enabled !== 'boolean' || !Array.isArray(node.children)) throw malformedResult('tree', 'tree');
      const artifactPath = path.posix.join(runRoot, 'trees', `${step.name}.json`);
      await store.writeArtifact(artifactPath, `${JSON.stringify(result.tree, null, 2)}\n`, { runId });
      return { artifactPath };
    }
    case 'app.quit':
      await helper.request({ type: 'quit' });
      return {};
  }
}

function stepFields(step: MacosFlowStep): Record<string, unknown> {
  switch (step.command) {
    case 'app.click': case 'app.read': case 'app.wait':
      return { targetElementId: step.identifier };
    case 'app.type':
      // The typed text may be a secret; the log keeps only its length.
      return { ...(step.identifier ? { targetElementId: step.identifier } : {}), textLength: step.text.length };
    case 'app.press':
      return { key: step.key, ...(step.modifiers ? { modifiers: step.modifiers } : {}) };
    case 'app.screenshot': case 'app.tree':
      return { name: step.name };
    default:
      return {};
  }
}

function failedAction(action: string, error: unknown, durationMs: number, fixedMessage = false): Record<string, unknown> {
  const code = isProbefnError(error) ? error.code : 'E_INTERNAL';
  // A helper may echo rejected input in its message; typed text and expected wait values must not reach the log.
  const message = action === 'type' || fixedMessage ? `${action} failed (${code})` : error instanceof Error ? error.message : String(error);
  return { action, durationMs, status: 'failed', errorCode: code, message };
}

/** A helper may echo typed text or launch arguments in its message; the thrown error keeps only the code. */
function scrub(action: string, error: unknown): unknown {
  if (!isProbefnError(error)) return error;
  return createProbefnError({
    code: error.code, message: `${action} failed (${error.code})`, retryable: error.retryable,
    // Helper stderr may hold the same text.
    ...(error.details ? { details: Object.fromEntries(Object.entries(error.details).filter(([key]) => key !== 'stderr')) } : {}),
  });
}

function malformedResult(request: string, field: string): ProbefnError {
  return createProbefnError({
    code: 'E_MACOS_HELPER_CRASHED',
    message: `The macOS helper answered ${request} without ${field}.`,
    retryable: false,
    details: { request, field },
  });
}

function withFailureDetails(error: unknown, details: MacosFlowFailureDetails): unknown {
  if (!isProbefnError(error)) return error;
  // Helper stderr spans the helper's whole life and may hold typed text or launch arguments from any earlier step.
  const { stderr: _stderr, ...safeDetails } = error.details ?? {};
  const merged: JsonObject = { ...safeDetails, runId: details.runId, sessionId: details.sessionId, failedStep: details.failedStep, reportPath: details.reportPath };
  return createProbefnError({ code: error.code, message: error.message, retryable: error.retryable, details: merged });
}
