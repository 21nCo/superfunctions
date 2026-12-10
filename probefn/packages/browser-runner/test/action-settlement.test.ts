import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { expect, it, vi } from 'vitest';
import { createRunManifest, networkCapturePartialEventSchema, validateConfig } from '@probefn/contracts';
import { buildReportJson } from '@probefn/session-reporter';
import { ArtifactStore, readEventSinkFamily } from '@probefn/storage';
import { attachBrowserEventCapture } from '../src/event-capture.js';
import * as chromiumProtocol from '../src/playwright-chromium-protocol.js';
import { performPageAction } from '../src/actions.js';

async function fixture(run: (input: { page: import('playwright').Page; store: ArtifactStore; root: string }) => Promise<void>, hanging = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'probefn-action-settle-'));
  const server = createServer((request, response) => {
    if (request.url === '/slow') {
      if (!hanging) setTimeout(() => { response.writeHead(500); response.end('failed'); }, 80);
      return;
    }
    response.setHeader('content-type', 'text/html');
    response.end('<button id="trigger" onclick="console.error(\'action failure\'); fetch(\'/slow\')">Submit order</button>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser: import('playwright').Browser | undefined;
  try {
    browser = await chromium.launch({ headless: true, args: ['--site-per-process'] });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${(server.address() as {port: number}).port}`);
    await run({ page, store: new ArtifactStore({ repoRoot: root }), root });
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}

it.each([{ selector: '#trigger' }, { query: 'Submit order' }])('counts delayed network failures after $selector$query and awaited storage', async target => {
  await fixture(async ({ page, store, root }) => {
    const createSink = store.createEventSink.bind(store);
    vi.spyOn(store, 'createEventSink').mockImplementation((...args) => {
      const sink = createSink(...args);
      const append = sink.append.bind(sink);
      vi.spyOn(sink, 'append').mockImplementation(async event => {
        await new Promise(resolve => setTimeout(resolve, 100));
        return append(event);
      });
      return sink;
    });
    const capture = attachBrowserEventCapture({ page, artifactStore: store, runId: 'run' });
    try {
      const result = await performPageAction({ page, repoRoot: root, action: { kind: 'click', target },
        eventPaths: capture.sinkPaths, flushEvents: () => capture.flush(), networkIdleMs: 10, settleTimeoutMs: 2000 });
      expect(result.newConsoleErrors).toBe(1);
      expect(result.newNetworkFailures).toBe(1);
    } finally { capture.dispose(); await capture.flush(); }
  });
});

it('reports settlement uncertainty without retrying a performed action and detaches observers', async () => {
  await fixture(async ({ page, store, root }) => {
    const capture = attachBrowserEventCapture({ page, artifactStore: store, runId: 'run' });
    const emitter = page as unknown as { listenerCount(event: string): number };
    const before = emitter.listenerCount('request');
    try {
      await expect(performPageAction({ page, repoRoot: root, action: { kind: 'click', target: { selector: '#trigger' } },
        eventPaths: capture.sinkPaths, flushEvents: () => capture.flush(), networkIdleMs: 10, settleTimeoutMs: 50 })).rejects.toMatchObject({
          code: 'E_ACTION_SETTLE_TIMEOUT', retryable: false, details: { actionMayHaveExecuted: true },
        });
      expect(emitter.listenerCount('request')).toBe(before);
    } finally { capture.dispose(); await capture.flush(); }
  }, true);
});

it('surfaces a Chromium protocol subscription failure through flush', async () => {
  await fixture(async ({ page, store }) => {
    const error = new Error('Fixture Chromium protocol unavailable');
    const subscribe = vi.spyOn(chromiumProtocol, 'observePlaywrightChromium').mockImplementationOnce(() => {
      throw error;
    });
    const capture = attachBrowserEventCapture({ page, artifactStore: store, runId: 'run' });
    try {
      await expect(capture.flush()).rejects.toMatchObject({ errors: [error] });
    } finally {
      await capture.dispose();
      await capture.flush();
      subscribe.mockRestore();
    }
  });
});

it('reports a child Network.enable failure through flush while the iframe still runs', async () => {
  await fixture(async ({ page, store, root }) => {
    const observe = chromiumProtocol.observePlaywrightChromium;
    let childNetworkEnable: number | undefined;
    const subscribe = vi.spyOn(chromiumProtocol, 'observePlaywrightChromium').mockImplementationOnce((page, listener) =>
      observe(page, (direction, message) => {
        if (direction === 'send' && message.method === 'Network.enable') childNetworkEnable = message.id;
        listener(direction, direction === 'receive' && childNetworkEnable !== undefined && message.id === childNetworkEnable
          ? { ...message, error: { message: 'Fixture Chromium Network unavailable' } }
          : message);
      }));
    const capture = attachBrowserEventCapture({ page, artifactStore: store, runId: 'run' });
    try {
      await capture.flush();
      const childUrl = new URL('/child', page.url());
      childUrl.hostname = 'localhost';
      await page.locator('body').evaluate((body, src) => {
        const child = document.createElement('iframe');
        child.src = src;
        body.append(child);
      }, childUrl.href);
      await page.frameLocator('iframe').getByRole('button', { name: 'Submit order' }).waitFor({ timeout: 10_000 });
      await expect(capture.flush()).rejects.toMatchObject({
        errors: [expect.objectContaining({ message: 'Chromium iframe Network.enable failed' })],
      });
      await capture.flush();
      const records = await readEventSinkFamily(root, capture.sinkPaths.networkSinkPath);
      expect(records.filter(({ payload }) => payload.type === 'network-capture-partial')
        .map(({ payload }) => networkCapturePartialEventSchema.parse(payload))).toEqual([{
        ts: expect.any(String), source: 'browser', type: 'network-capture-partial',
        reason: 'chromium-target-setup-failed', targetType: 'iframe',
      }]);
      const paths = store.getRunPaths('run');
      const manifest = createRunManifest({
        sessionId: 'run', runId: 'run', startedAt: new Date().toISOString(), mode: 'debug', status: 'running',
        browser: 'chromium', deterministic: validateConfig({}).deterministicDefaults, artifactRoot: paths.runRoot,
      });
      await store.writeRunManifest('run', manifest);
      const { report } = await buildReportJson({
        repoRoot: root,
        session: { ...manifest, artifacts: { ...capture.sinkPaths, manifestPath: paths.sessionManifestPath } },
      });
      expect(report.networkSummary).toMatchObject({
        total: null, partial: true, sinkPath: capture.sinkPaths.networkSinkPath,
      });
    } finally {
      await capture.dispose();
      subscribe.mockRestore();
    }
  });
});

it('returns the original target identity when the action removes that target', async () => {
  await fixture(async ({ page, store, root }) => {
    await page.setContent('<button id="remove" onclick="this.remove()">Remove item</button>');
    const capture = attachBrowserEventCapture({ page, artifactStore: store, runId: 'run' });
    try {
      const result = await performPageAction({ page, repoRoot: root, action: { kind: 'click', target: { selector: '#remove' } },
        eventPaths: capture.sinkPaths, flushEvents: () => capture.flush(), networkIdleMs: 0 });
      expect(result.action).toBe('click');
      expect(result.targetElementId).toBeTruthy();
      expect(await page.locator('#remove').count()).toBe(0);
    } finally { capture.dispose(); await capture.flush(); }
  });
});
