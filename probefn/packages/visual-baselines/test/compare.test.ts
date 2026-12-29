import { createFixtureRepository } from '../../../test/repository.js';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

import { beforeAll, describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';

import { BrowserRunner, captureLayoutMetadata, captureStylesMetadata } from '@probefn/browser-runner';
import type { DeterministicSettings } from '@probefn/contracts/config';
import { isProbefnError } from '@probefn/contracts/errors';
import { CapturedCheckpointAccessibility, captureEventDeltaBaseline, createCheckpoint, diffEventDeltaSummary, recordCheckpointMetadataRedactions, SessionManager } from '@probefn/core';
import { DevServerManager } from '@probefn/dev-server';
import { ArtifactStore } from '@probefn/storage';

import { compareBaseline, recordBaseline } from '../src/index.js';

const projectRoot = await createFixtureRepository();

const desktopDeterministic: DeterministicSettings = {
  enabled: true,
  viewport: { width: 1440, height: 900 },
  locale: 'en-US',
  timezone: 'UTC',
  colorScheme: 'light',
  reducedMotion: 'reduce',
  animationPolicy: 'freeze',
  networkIdleMs: 250,
};

const mobileDeterministic: DeterministicSettings = {
  ...desktopDeterministic,
  viewport: { width: 390, height: 844 },
};

beforeAll(async () => {
  await Promise.all([
    rm(path.resolve(projectRoot, '.artifacts', 'baselines'), { recursive: true, force: true }),
    removeRun('run_baseline_healthy', 'sess_baseline_healthy'),
    removeRun('run_mobile_reference', 'sess_mobile_reference'),
    removeRun('run_regression', 'sess_regression'),
  ]);

  await seedRun({
    sessionId: 'sess_baseline_healthy',
    runId: 'run_baseline_healthy',
    command: `${process.execPath} test/fixtures/vite-healthy/server.mjs --port 0`,
    url: 'http://127.0.0.1:0',
    deterministic: desktopDeterministic,
    checkpointName: 'landing',
  });

  const mobileReference = await seedRun({
    sessionId: 'sess_mobile_reference',
    runId: 'run_mobile_reference',
    command: `${process.execPath} test/fixtures/vite-regression/server.mjs --port 0 --variant baseline`,
    url: 'http://127.0.0.1:0',
    deterministic: mobileDeterministic,
    checkpointName: 'mobile',
  });

  await recordBaseline({
    repoRoot: projectRoot,
    artifactRoot: mobileReference.artifactRoot,
    checkpointId: 'chk_mobile',
    baselineKey: 'home.mobile.chromium.light.390x844.utc',
    sessionId: 'sess_mobile_reference',
    runId: 'run_mobile_reference',
    deterministic: mobileDeterministic,
    now: () => '2026-04-16T04:30:00Z',
  });

  await seedRun({
    sessionId: 'sess_regression',
    runId: 'run_regression',
    command: `${process.execPath} test/fixtures/vite-regression/server.mjs --port 0 --variant regression`,
    url: 'http://127.0.0.1:0',
    deterministic: mobileDeterministic,
    checkpointName: 'mobile',
  });
});

describe.sequential('baseline comparison', () => {
  it('compares a masked checkout control without copying legacy credentials into findings', async () => {
    const copiedValue = 'test-copied-checkout-value';
    const screenshot = PNG.sync.write(new PNG({ width: 1, height: 1 }));
    const store = new ArtifactStore({ repoRoot: projectRoot });
    const sessionId = 'sess_masked_checkout';
    const baselineKey = 'checkout.desktop.chromium.light.1440x900.utc';
    const capture = (runId: string, x: number, masked: boolean, name: string | null = 'Checkout') =>
      createCheckpoint({
        repoRoot: projectRoot, artifactStore: store, sessionId, runId, name: 'checkout', browser: 'chromium',
        delta: { newConsoleErrors: 0, newPageErrors: 0, newNetworkFailures: 0 },
        source: {
          url: () => 'about:blank',
          viewportSize: () => desktopDeterministic.viewport,
          screenshot: async () => screenshot,
          domSnapshot: async () => masked ? `<input type="password" value="${copiedValue}">` : '<p>Checkout</p>',
          accessibilitySnapshot: async () => new CapturedCheckpointAccessibility('', [], 0),
          layoutSnapshot: async () => recordCheckpointMetadataRedactions({
            elements: [
              {
                elementId: 'el_help', role: 'button', name: copiedValue, text: '', visible: true, disabled: false,
                selectorHints: { id: 'help' }, bounds: { x, y: 80, width: 100, height: 20 },
              },
              ...(name === null ? [] : [{
                elementId: copiedValue, role: 'button', name, text: name, visible: true, disabled: false,
                selectorHints: { id: copiedValue }, bounds: { x, y: 40, width: 100, height: 20 },
              }]),
            ],
          }, 0),
        },
      });

    const baselineRun = 'run_checkout_reference';
    await capture(baselineRun, 40, false);
    await store.writeArtifact(`.artifacts/runs/${baselineRun}/session.json`, JSON.stringify({ unstable: false }));
    await recordBaseline({
      repoRoot: projectRoot, artifactRoot: `.artifacts/runs/${baselineRun}`, checkpointId: 'chk_checkout',
      baselineKey, sessionId, runId: baselineRun, deterministic: desktopDeterministic,
    });

    const cases = [
      { runId: 'run_checkout_same', x: 40, name: 'Checkout', category: undefined },
      { runId: 'run_checkout_moved', x: 80, name: 'Checkout', category: 'moved-element' },
      { runId: 'run_checkout_replaced', x: 40, name: 'Cancel', category: 'missing-element' },
      { runId: 'run_checkout_removed', x: 40, name: null, category: 'missing-element' },
    ];
    for (const { runId, x, name, category } of cases) {
      await capture(runId, x, true, name);
      const { findings } = await compareBaseline({
        repoRoot: projectRoot, artifactRoot: `.artifacts/runs/${runId}`,
        checkpointId: 'chk_checkout', baselineKey, runId,
      });
      if (category === 'moved-element') {
        expect(findings[0]).toMatchObject({
          findingId: 'rf_moved_help', summary: 'Help moved by 40px relative to the baseline.',
        });
      }
      const checkoutFindings = findings.filter(finding => finding.findingId !== 'rf_moved_help');
      expect(checkoutFindings.map(finding => finding.category)).toEqual(category ? [category] : []);
      expect(JSON.stringify(findings)).not.toMatch(/test[-_ ]copied[-_ ]checkout[-_ ]value/i);
    }
  });

  it('records and compares a matching desktop baseline without regressions', async () => {
    const result = await recordBaseline({
      repoRoot: projectRoot,
      artifactRoot: '.artifacts/runs/run_baseline_healthy',
      checkpointId: 'chk_landing',
      baselineKey: 'home.desktop.chromium.light.1440x900.utc',
      sessionId: 'sess_baseline_healthy',
      runId: 'run_baseline_healthy',
      deterministic: desktopDeterministic,
      now: () => '2026-04-16T04:31:00Z',
    });

    expect(result).toEqual({
      baselineKey: 'home.desktop.chromium.light.1440x900.utc',
      registryPath: '.artifacts/baselines/registry.json',
      sourceCheckpointId: 'chk_landing',
      warnings: [],
    });

    const comparison = await compareBaseline({
      repoRoot: projectRoot,
      artifactRoot: '.artifacts/runs/run_baseline_healthy',
      checkpointId: 'chk_landing',
      baselineKey: 'home.desktop.chromium.light.1440x900.utc',
      runId: 'run_baseline_healthy',
    });

    expect(comparison).toEqual({
      baselineKey: 'home.desktop.chromium.light.1440x900.utc',
      status: 'pass',
      pixelDiffPercent: 0,
      findings: [],
    });
  });

  it('reports a critical missing-element regression for the broken mobile checkpoint', async () => {
    const comparison = await compareBaseline({
      repoRoot: projectRoot,
      artifactRoot: '.artifacts/runs/run_regression',
      checkpointId: 'chk_mobile',
      baselineKey: 'home.mobile.chromium.light.390x844.utc',
      runId: 'run_regression',
    });

    expect(comparison.status).toBe('fail');
    expect(comparison.pixelDiffPercent).toBeGreaterThan(0);
    expect(comparison.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        findingId: 'rf_missing_cta',
        severity: 'critical',
        category: 'missing-element',
        summary: 'Primary CTA is absent in the current checkpoint but present in the baseline.',
      }),
    ]));

    const diffManifest = JSON.parse(
      await readFile(
        path.resolve(
          projectRoot,
          '.artifacts/runs/run_regression/diffs/home.mobile.chromium.light.390x844.utc/diff.json',
        ),
        'utf8',
      ),
    );
    expect(diffManifest.pixelDiffPercent).toBeGreaterThan(0);
  });

  it('enforces the persisted run cap when producing visual diff artifacts', async () => {
    const isolated = await mkdtemp(path.join(tmpdir(), 'probe-visual-quota-'));
    try {
      await cp(path.join(projectRoot, '.artifacts/baselines'), path.join(isolated, '.artifacts/baselines'), { recursive: true });
      await cp(path.join(projectRoot, '.artifacts/runs/run_regression'), path.join(isolated, '.artifacts/runs/run_regression'), { recursive: true });
      await rm(path.join(isolated, '.artifacts/runs/run_regression/diffs'), { recursive: true, force: true });
      const limited = new ArtifactStore({ repoRoot: isolated, caps: { maxArtifactBytes: 1 } });
      await expect(limited.writeArtifact('.artifacts/runs/run_regression/extra', '')).rejects.toMatchObject({ code: 'E_STORAGE_CAP_EXCEEDED' });
      await expect(compareBaseline({
        repoRoot: isolated,
        artifactRoot: '.artifacts/runs/run_regression',
        checkpointId: 'chk_mobile',
        baselineKey: 'home.mobile.chromium.light.390x844.utc',
        runId: 'run_regression',
      })).rejects.toMatchObject({ code: 'E_STORAGE_CAP_EXCEEDED' });
      await expect(readFile(path.join(isolated, '.artifacts/runs/run_regression/diffs/home.mobile.chromium.light.390x844.utc/diff.png'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await rm(isolated, { recursive: true, force: true }); }
  });

  it('returns a missing-baseline error for unknown keys', async () => {
    try {
      await compareBaseline({
        repoRoot: projectRoot,
        artifactRoot: '.artifacts/runs/run_regression',
        checkpointId: 'chk_mobile',
        baselineKey: 'missing.mobile.chromium.light.390x844.utc',
        runId: 'run_regression',
      });
      throw new Error('Expected missing baseline to fail.');
    } catch (error) {
      expect(isProbefnError(error)).toBe(true);
      expect(error).toMatchObject({
        code: 'E_BASELINE_NOT_FOUND',
        message: 'Baseline missing.mobile.chromium.light.390x844.utc was not found.',
      });
    }
  });

  it('returns a mismatch error when the baseline dimensions do not match the checkpoint', async () => {
    try {
      await compareBaseline({
        repoRoot: projectRoot,
        artifactRoot: '.artifacts/runs/run_regression',
        checkpointId: 'chk_mobile',
        baselineKey: 'home.desktop.chromium.light.1440x900.utc',
        runId: 'run_regression',
      });
      throw new Error('Expected mismatched dimensions to fail.');
    } catch (error) {
      expect(isProbefnError(error)).toBe(true);
      expect(error).toMatchObject({
        code: 'E_BASELINE_MISMATCH',
        message: 'Baseline dimensions do not match the checkpoint dimensions.',
      });
    }
  });
});

async function seedRun(input: {
  sessionId: string;
  runId: string;
  command: string;
  url: string;
  deterministic: DeterministicSettings;
  checkpointName: string;
}): Promise<{ artifactRoot: string }> {
  const artifactStore = new ArtifactStore({
    repoRoot: projectRoot,
  });
  const devServerManager = new DevServerManager({
    repoRoot: projectRoot,
    artifactStore,
  });
  const browserRunner = new BrowserRunner({
    repoRoot: projectRoot,
    artifactStore,
  });
  const sessionManager = new SessionManager({
    repoRoot: projectRoot,
    artifactStore,
  });

  const startedServer = await devServerManager.startSession({
    sessionId: input.sessionId,
    runId: input.runId,
    mode: 'visual-regression',
    browser: 'chromium',
    deterministic: input.deterministic,
    devServer: {
      mode: 'spawn',
      name: 'web',
      command: input.command,
      cwd: '.',
      url: input.url,
      readyPattern: 'Local:\\s+(https?:\\/\\/[^\\s]+)',
      timeoutMs: 5000,
      envAllowlist: [],
    },
  });

  await sessionManager.initialize({
    sessionId: input.sessionId,
    runId: input.runId,
    mode: 'visual-regression',
    browser: 'chromium',
    deterministic: input.deterministic,
    artifactRoot: startedServer.artifactRoot,
    startedAt: startedServer.startedAt,
    manifestPath: startedServer.manifestPath,
    resolvedUrl: startedServer.resolvedUrl,
    artifacts: {
      ...(startedServer.stdoutSinkPath ? { devServerStdoutSinkPath: startedServer.stdoutSinkPath } : {}),
      ...(startedServer.stderrSinkPath ? { devServerStderrSinkPath: startedServer.stderrSinkPath } : {}),
    },
  });

  const startedBrowser = await browserRunner.startSession({
    sessionId: input.sessionId,
    runId: input.runId,
    browser: 'chromium',
    deterministic: input.deterministic,
    initialUrl: startedServer.resolvedUrl,
    trace: {
      enabled: false,
    },
  });

  await sessionManager.markRunning(input.sessionId, {
    artifacts: {
      consoleSinkPath: startedBrowser.sinkPaths.consoleSinkPath,
      pageErrorSinkPath: startedBrowser.sinkPaths.pageErrorSinkPath,
      networkSinkPath: startedBrowser.sinkPaths.networkSinkPath,
    },
  });

  const before = await captureEventDeltaBaseline(projectRoot, startedBrowser.sinkPaths);
  await createCheckpoint({
    repoRoot: projectRoot,
    artifactStore,
    sessionId: input.sessionId,
    runId: input.runId,
    browser: 'chromium',
    name: input.checkpointName,
    includeStyles: true,
    includeTrace: false,
    tracePath: null,
    delta: diffEventDeltaSummary(
      before,
      await captureEventDeltaBaseline(projectRoot, startedBrowser.sinkPaths),
    ),
    source: {
      url: () => startedBrowser.page.url(),
      viewportSize: () => startedBrowser.page.viewportSize() ?? { width: 0, height: 0 },
      screenshot: async () => startedBrowser.page.screenshot({ fullPage: true }),
      domSnapshot: async () => ({ html: await startedBrowser.page.content() }),
      accessibilitySnapshot: async () => ({
        snapshot: await startedBrowser.page.locator('body').ariaSnapshot(),
      }),
      layoutSnapshot: async () => captureLayoutMetadata(startedBrowser.page),
      stylesSnapshot: async () => captureStylesMetadata(startedBrowser.page),
    },
  });

  const closedBrowser = await browserRunner.stopSession(input.sessionId);
  await sessionManager.markCompleted(input.sessionId, {
    artifacts: {
      tracePath: closedBrowser.tracePath,
    },
  });
  await devServerManager.stopSession(input.sessionId);

  return {
    artifactRoot: startedServer.artifactRoot,
  };
}

async function removeRun(runId: string, sessionId: string): Promise<void> {
  await Promise.all([
    rm(path.resolve(projectRoot, '.artifacts', 'runs', runId), {
      recursive: true,
      force: true,
    }),
    rm(path.resolve(projectRoot, '.artifacts', 'session-state', `${sessionId}.json`), {
      recursive: true,
      force: true,
    }),
  ]);
}
