import { createFixtureRepository } from '../../../test/repository.js';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium } from 'playwright';

import { createRunManifest, networkRequestEventSchema } from '@probefn/contracts';
import type { DeterministicSettings } from '@probefn/contracts/config';
import { isProbefnError } from '@probefn/contracts/errors';
import { SessionManager } from '@probefn/core';
import { DevServerManager } from '@probefn/dev-server';
import { buildReportJson } from '@probefn/session-reporter';
import { ArtifactStore, readEventSinkFamily } from '@probefn/storage';

import { BrowserRunner } from '../src/browser-runner.js';

const projectRoot = await createFixtureRepository();

const tempDirectories: string[] = [];
const deterministic: DeterministicSettings = {
  enabled: true,
  viewport: { width: 1440, height: 900 },
  locale: 'en-US',
  timezone: 'UTC',
  colorScheme: 'light',
  reducedMotion: 'reduce',
  animationPolicy: 'freeze',
  networkIdleMs: 500,
};

describe.sequential('BrowserRunner', () => {
  beforeAll(async () => {
    await rm(path.resolve(projectRoot, '.artifacts', 'runs', 'run_trace'), {
      recursive: true,
      force: true,
    });
    await rm(path.resolve(projectRoot, '.artifacts', 'session-state', 'sess_trace.json'), {
      recursive: true,
      force: true,
    });
  });

  afterEach(async () => {
    await Promise.all(
      tempDirectories.splice(0).map((directory) =>
        rm(path.resolve(projectRoot, '.artifacts-tests', path.basename(directory)), {
          recursive: true,
          force: true,
        }),
      ),
    );
  });

  afterAll(async () => {
    await rm(path.resolve(projectRoot, '.artifacts', 'runs', 'run_console_error'), {
      recursive: true,
      force: true,
    });
    await rm(path.resolve(projectRoot, '.artifacts', 'session-state', 'sess_console_error.json'), {
      recursive: true,
      force: true,
    });
  });

  it('launches chromium, persists trace state, and exports a report linked to the trace', async () => {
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
      sessionId: 'sess_trace',
      runId: 'run_trace',
      mode: 'debug',
      browser: 'chromium',
      deterministic,
      devServer: {
        mode: 'spawn',
        name: 'web',
        command: `${process.execPath} test/fixtures/vite-healthy/server.mjs --port 0`,
        cwd: '.',
        url: 'http://127.0.0.1:0',
        readyPattern: 'Local:\\s+(https?:\\/\\/[^\\s]+)',
        timeoutMs: 5000,
        envAllowlist: [],
      },
    });

    await sessionManager.initialize({
      sessionId: 'sess_trace',
      runId: 'run_trace',
      mode: 'debug',
      browser: 'chromium',
      deterministic,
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
      sessionId: 'sess_trace',
      runId: 'run_trace',
      browser: 'chromium',
      deterministic,
      initialUrl: startedServer.resolvedUrl,
      trace: {
        enabled: true,
      },
    });

    await sessionManager.markRunning('sess_trace', {
      artifacts: {
        consoleSinkPath: startedBrowser.sinkPaths.consoleSinkPath,
        pageErrorSinkPath: startedBrowser.sinkPaths.pageErrorSinkPath,
        networkSinkPath: startedBrowser.sinkPaths.networkSinkPath,
      },
    });

    const closedBrowser = await browserRunner.stopSession('sess_trace');
    await sessionManager.markCompleted('sess_trace', {
      artifacts: {
        tracePath: closedBrowser.tracePath,
      },
    });
    await devServerManager.stopSession('sess_trace');

    const exportedReport = await sessionManager.exportReport({
      sessionId: 'sess_trace',
      format: 'json',
    });

    expect(exportedReport.tracePath).toBe('.artifacts/runs/run_trace/browser.trace.zip');
    expect(exportedReport.reportPath).toBe('.artifacts/runs/run_trace/report.json');
    await access(path.resolve(projectRoot, '.artifacts/runs/run_trace/browser.trace.zip'));

    const runManifest = JSON.parse(
      await readFile(path.resolve(projectRoot, '.artifacts/runs/run_trace/session.json'), 'utf8'),
    );
    const reportJson = JSON.parse(
      await readFile(path.resolve(projectRoot, '.artifacts/runs/run_trace/report.json'), 'utf8'),
    );

    expect(runManifest.browser).toBe('chromium');
    expect(reportJson.artifactReferences.tracePath).toBe('.artifacts/runs/run_trace/browser.trace.zip');
  });

  it('captures console, page-error, request-failed, and response-failure events as separate browser sinks', async () => {
    const tempDirectory = await mkdtemp(path.join(projectRoot, 'probefn-browser-runner-'));
    tempDirectories.push(tempDirectory);
    const port = await getAvailablePort();

    const artifactStore = new ArtifactStore({
      repoRoot: projectRoot,
      artifactRoot: `.artifacts-tests/${path.basename(tempDirectory)}`,
    });
    const devServerManager = new DevServerManager({
      repoRoot: projectRoot,
      artifactStore,
    });
    const browserRunner = new BrowserRunner({
      repoRoot: projectRoot,
      artifactStore,
    });

    const startedServer = await devServerManager.startSession({
      sessionId: 'sess_console_error',
      runId: 'run_console_error',
      mode: 'debug',
      browser: 'chromium',
      deterministic,
      devServer: {
        mode: 'spawn',
        name: 'web',
        command: `${process.execPath} test/fixtures/vite-console-error/server.mjs --port ${port}`,
        cwd: '.',
        url: `http://127.0.0.1:${port}`,
        readyPattern: 'Local:\\s+(https?:\\/\\/[^\\s]+)',
        timeoutMs: 5000,
        envAllowlist: [],
      },
    });

    const startedBrowser = await browserRunner.startSession({
      sessionId: 'sess_console_error',
      runId: 'run_console_error',
      browser: 'chromium',
      deterministic,
      initialUrl: startedServer.resolvedUrl,
      trace: {
        enabled: true,
      },
    });

    await startedBrowser.page.waitForTimeout(750);
    const closedBrowser = await browserRunner.stopSession('sess_console_error');
    await devServerManager.stopSession('sess_console_error');

    const consoleEvents = await readNdjson(
      path.resolve(projectRoot, startedBrowser.sinkPaths.consoleSinkPath),
    );
    const pageErrorEvents = await readNdjson(
      path.resolve(projectRoot, startedBrowser.sinkPaths.pageErrorSinkPath),
    );
    const networkEvents = await readNdjson(
      path.resolve(projectRoot, startedBrowser.sinkPaths.networkSinkPath),
    );

    expect(closedBrowser.tracePath).toBe(
      `${artifactStore.getArtifactRoot()}/runs/run_console_error/browser.trace.zip`,
    );
    expect(consoleEvents.some((event) => event.type === 'console' && event.level === 'error')).toBe(true);
    expect(pageErrorEvents.some((event) => event.type === 'page-error')).toBe(true);
    expect(networkEvents.some((event) => event.type === 'request-failed')).toBe(true);
    expect(networkEvents.some((event) => event.type === 'response-failure' && event.status === 500)).toBe(true);
  });

  it('records each Chromium request through rollover, including redirects and interruption', async () => {
    const faviconBody = 'fixture icon';
    const openSocket = `
      function openSocket(route) {
        return new Promise((resolve, reject) => {
          const socket = new WebSocket('ws://' + location.host + route);
          socket.onopen = () => { socket.close(); resolve('open'); };
          socket.onerror = reject;
        });
      }
    `;
    const fetchIcon = `const fetchIcon = async url => (await fetch(url)).text();`;
    const frameBody = '<link rel="icon" href="data:,"><p>fixture document</p>';
    const routes = {
      '/': { status: 200, body: '<link rel="icon" href="data:,"><script>window.fixtureIcon = fetch("/favicon.ico").then(response => response.text());</script>' },
      '/get': { status: 200, body: 'fixture GET' },
      '/created': { status: 201, body: 'fixture POST' },
      '/missing': { status: 404, body: 'fixture missing' },
      '/redirect': { status: 302, body: '', location: '/redirected' },
      '/redirected': { status: 200, body: 'fixture redirected' },
      '/favicon.ico': { status: 200, body: faviconBody },
      '/query/favicon.ico': { status: 200, body: faviconBody },
      '/from/favicon.ico': { status: 302, body: '', location: '/favicon-hop?token=abc' },
      '/favicon-hop': { status: 302, body: '', location: '/favicon-end' },
      '/favicon-end': { status: 200, body: faviconBody },
      '/into-favicon': { status: 302, body: '', location: '/to/favicon.ico' },
      '/to/favicon.ico': { status: 418, body: 'fixture icon error' },
      '/cors-blocked/favicon.ico': { status: 403, body: 'fixture blocked icon' },
      '/child': { status: 200, body: `
        <link rel="icon" href="data:,">
        <script>
          ${openSocket}
          ${fetchIcon}
          const workerTraffic = new Promise((resolve, reject) => {
            const worker = new Worker('/worker.js');
            worker.onmessage = event => resolve(event.data);
            window.fixtureWorker = worker;
            worker.onerror = reject;
          });
          window.childTraffic = Promise.all([
            fetchIcon('/child/favicon.ico'), fetchIcon('/child/redirect/favicon.ico'),
            openSocket('/child-socket?token=abc'), workerTraffic,
          ]);
        </script>
      ` },
      '/child/favicon.ico': { status: 200, body: faviconBody },
      '/child/redirect/favicon.ico': { status: 302, body: '', location: '/child-icon?token=abc' },
      '/child-icon': { status: 200, body: faviconBody },
      '/frame/favicon.ico': { status: 200, body: frameBody },
      '/frame/redirect/favicon.ico': { status: 302, body: '', location: '/frame/destination?token=abc' },
      '/frame/destination': { status: 200, body: frameBody },
      '/nested': { status: 200, body: `
        <link rel="icon" href="data:,">
        <script>window.nestedIcon = fetch('/nested/favicon.ico').then(response => response.text());</script>
      ` },
      '/nested/favicon.ico': { status: 200, body: faviconBody },
      '/worker.js': { status: 200, body: `
        ${openSocket}
        ${fetchIcon}
        Promise.all([fetchIcon('/worker/favicon.ico'), openSocket('/worker-socket?token=abc')]).then(result => postMessage(result));
      ` },
      '/worker/favicon.ico': { status: 200, body: faviconBody },
    } satisfies Record<string, { status: number; body: string; location?: string }>;
    let notifyPendingChildRequest!: () => void;
    const pendingChildRequest = new Promise<void>(resolve => { notifyPendingChildRequest = resolve; });
    const app = createHttpServer((request, response) => {
      const pathname = new URL(request.url!, 'http://localhost').pathname;
      if (pathname === '/child/pending/favicon.ico') {
        notifyPendingChildRequest();
        return;
      }
      if (pathname === '/pending' || pathname === '/body-failed' || pathname === '/pending/favicon.ico') {
        response.writeHead(404, { 'Content-Type': 'text/plain' });
        response.write('unfinished body');
        return;
      }
      const route = routes[pathname as keyof typeof routes];
      if (!route) { response.writeHead(404).end(); return; }
      response.setHeader('Content-Length', Buffer.byteLength(route.body));
      if (['/', '/child', '/nested'].includes(pathname) || pathname.startsWith('/frame/')) {
        response.setHeader('Content-Type', 'text/html');
      }
      if (pathname === '/worker.js') response.setHeader('Content-Type', 'application/javascript');
      if (pathname === '/created' && request.method !== 'POST') { response.writeHead(405).end(route.body); return; }
      if ('location' in route) response.setHeader('Location', route.location);
      response.writeHead(route.status).end(route.body);
    });
    const sockets = new Set<Duplex>();
    let notifyPendingUpgrade!: () => void;
    const pendingUpgrade = new Promise<void>(resolve => { notifyPendingUpgrade = resolve; });
    app.on('upgrade', (request, socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
      const { pathname } = new URL(request.url!, 'http://localhost');
      if (pathname === '/socket-pending') {
        notifyPendingUpgrade();
      } else if (pathname === '/socket-rejected') {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      } else {
        // RFC 6455 section 4.2.2. Chromium supplies the request key at runtime.
        const protocolGuid = ['258EAFA5', 'E914', '47DA', '95CA', 'C5AB0DC85B11'].join('-');
        const accept = createHash('sha1')
          .update(request.headers['sec-websocket-key'] + protocolGuid)
          .digest('base64');
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      }
    });
    const artifactStore = new ArtifactStore({ repoRoot: projectRoot, caps: { maxEventsPerSink: 2 } });
    const runner = new BrowserRunner({ repoRoot: projectRoot, artifactStore });
    const runId = 'run_network_requests';
    const launchChromium = chromium.launch.bind(chromium);
    const launch = vi.spyOn(chromium, 'launch').mockImplementationOnce(options =>
      launchChromium({ ...options, args: [
        ...(options?.args ?? []), '--site-per-process',
        '--host-resolver-rules=MAP probe-nested.test 127.0.0.1', '--no-proxy-server',
      ] }));
    try {
      await new Promise<void>((resolve, reject) => {
        app.once('error', reject);
        app.listen(0, '127.0.0.1', resolve);
      });
      const origin = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
      const closedUrl = `http://127.0.0.1:${await getAvailablePort()}/closed`;
      const { page, sinkPaths } = await runner.startSession({
        sessionId: runId,
        runId,
        browser: 'chromium',
        deterministic: { ...deterministic, networkIdleMs: 0 },
        initialUrl: origin,
        trace: { enabled: false },
      });
      expect(await page.evaluate<string>('window.fixtureIcon')).toBe(faviconBody);

      const redirectUrl = `${origin}/redirect?token=abc`;
      const requestedUrls = [
        '/get?token=abc', '/created', '/missing', '/redirected',
        '/query/favicon.ico?token=abc', '/into-favicon?token=abc',
      ].map(route => origin + route);
      await Promise.all([
        ...[...requestedUrls, redirectUrl].map(url => page.waitForEvent('requestfinished', request => request.url() === url)),
        page.waitForEvent('requestfailed', request => request.url() === closedUrl),
        page.evaluate(async ({ closedUrl, redirectUrl }) => {
          const fetchBody = async (url: string, options?: RequestInit) => (await fetch(url, options)).text();
          await Promise.all([
            fetchBody('/get?token=abc'),
            fetchBody('/created', { method: 'POST', body: 'fixture request body' }),
            fetchBody('/missing'),
            fetchBody(redirectUrl),
            fetchBody('/query/favicon.ico?token=abc'),
            fetchBody('/from/favicon.ico'),
            fetchBody('/into-favicon?token=abc'),
            fetch(closedUrl).catch(() => undefined),
          ]);
        }, { closedUrl, redirectUrl }),
      ]);
      await Promise.all([
        page.waitForEvent('requestfailed', request => request.url() === `${origin}/body-failed`),
        page.evaluate(async () => {
          const controller = new AbortController();
          await fetch('/body-failed', { signal: controller.signal });
          controller.abort();
        }),
      ]);
      const wsOrigin = origin.replace('http:', 'ws:');
      const socketOutcomes = await page.evaluate(async wsOrigin => {
        const connect = (route: string) => new Promise<string>(resolve => {
          const socket = new WebSocket(wsOrigin + route);
          socket.addEventListener('open', () => resolve('open'), { once: true });
          socket.addEventListener('error', () => resolve('error'), { once: true });
        });
        return Promise.all([connect('/socket?token=abc'), connect('/socket-rejected?token=abc')]);
      }, wsOrigin);
      expect(socketOutcomes).toEqual(['open', 'error']);
      const childOrigin = origin.replace('127.0.0.1', 'localhost');
      const nestedOrigin = origin.replace('127.0.0.1', 'probe-nested.test');
      const childWebSocketOrigin = childOrigin.replace('http:', 'ws:');
      const blockedIconUrl = `${childOrigin}/cors-blocked/favicon.ico`;
      expect(await page.evaluate(url => fetch(url).then(() => 'received', () => 'blocked'), blockedIconUrl)).toBe('blocked');
      const insertFrame = async (parent: typeof page | import('playwright').Frame, url: string, finalUrl = url) => {
        await parent.evaluate(src => new Promise<void>(resolve => {
          const frame = document.createElement('iframe');
          frame.src = src;
          frame.addEventListener('load', () => resolve(), { once: true });
          document.body.append(frame);
        }), url);
        return page.frame({ url: finalUrl })!;
      };
      const child = await insertFrame(page, `${childOrigin}/child`);
      await child.waitForFunction('Boolean(window.childTraffic)');
      expect(await child.evaluate('window.childTraffic')).toEqual([faviconBody, faviconBody, 'open', [faviconBody, 'open']]);
      const nested = await insertFrame(child, `${nestedOrigin}/nested`);
      await nested.waitForFunction('Boolean(window.nestedIcon)');
      expect(await nested.evaluate('window.nestedIcon')).toBe(faviconBody);
      for (const [path, destination] of [
        ['/frame/favicon.ico', '/frame/favicon.ico'],
        ['/frame/redirect/favicon.ico', '/frame/destination?token=abc'],
      ] as const) {
        const frame = await insertFrame(page, childOrigin + path, childOrigin + destination);
        expect(await frame.locator('p').textContent()).toBe('fixture document');
      }
      await Promise.all([
        page.evaluate(url => {
          const socket = new WebSocket(url);
          socket.addEventListener('open', () => socket.close(), { once: true });
        }, `${wsOrigin}/socket-pending`),
        child.evaluate(() => { void fetch('/child/pending/favicon.ico'); }),
        pendingUpgrade,
        pendingChildRequest,
      ]);
      // Wait for the Chromium response event as well as fetch's headers before stopping capture.
      const observer = await page.context().newCDPSession(page);
      await observer.send('Network.enable');
      const pendingIconResponse = new Promise<number>(resolve => {
        observer.on('Network.responseReceived', ({ response }) => {
          if (response.url === `${origin}/pending/favicon.ico`) resolve(response.status);
        });
      });
      const [pendingStatuses, pendingIconStatus] = await Promise.all([
        page.evaluate(async () => Promise.all(
          ['/pending', '/pending/favicon.ico'].map(async url => (await fetch(url)).status),
        )),
        pendingIconResponse,
      ]);
      await observer.detach();
      expect(pendingStatuses).toEqual([404, 404]);
      expect(pendingIconStatus).toBe(404);
      await Promise.all([
        page.waitForEvent('close', { timeout: 15_000 }),
        runner.stopSession(runId),
      ]);

      const records = await readEventSinkFamily(projectRoot, sinkPaths.networkSinkPath);
      const requests = records.filter(({ payload }) => payload.type === 'network-request')
        .map(({ payload }) => networkRequestEventSchema.parse(payload));
      expect(records.filter(({ payload }) => payload.type === 'network-capture-partial')).toEqual([]);
      expect(records.map(({ payload }) => payload.type).filter(type => type === 'request-failed' || type === 'response-failure').sort())
        .toEqual(['request-failed', 'request-failed', 'response-failure', 'response-failure', 'response-failure']);
      const expected = [
        { url: `${origin}/`, method: 'GET', resourceType: 'document', status: 200, responseBodySize: Buffer.byteLength(routes['/'].body) },
        { url: `${origin}/get?token=[REDACTED]`, method: 'GET', resourceType: 'fetch', status: 200, responseBodySize: Buffer.byteLength(routes['/get'].body) },
        { url: `${origin}/created`, method: 'POST', resourceType: 'fetch', status: 201, responseBodySize: Buffer.byteLength(routes['/created'].body) },
        { url: `${origin}/missing`, method: 'GET', resourceType: 'fetch', status: 404, responseBodySize: Buffer.byteLength(routes['/missing'].body) },
        { url: `${origin}/redirect?token=[REDACTED]`, method: 'GET', resourceType: 'fetch', status: 302, responseBodySize: 0 },
        { url: `${origin}/redirected`, method: 'GET', resourceType: 'fetch', status: 200, responseBodySize: Buffer.byteLength(routes['/redirected'].body),
          redirectedFromUrl: `${origin}/redirect?token=[REDACTED]` },
        { url: closedUrl, method: 'GET', resourceType: 'fetch', failureText: expect.stringContaining('ERR_CONNECTION_REFUSED') },
        { url: `${origin}/body-failed`, method: 'GET', resourceType: 'fetch', status: 404, failureText: expect.stringContaining('ERR_ABORTED') },
        { url: `${origin}/pending`, method: 'GET', resourceType: 'fetch', status: 404, interrupted: true,
          failureText: 'Page capture ended before the request completed' },
        { url: `${origin}/query/favicon.ico?token=[REDACTED]`, method: 'GET', resourceType: 'fetch', status: 200, responseBodySize: Buffer.byteLength(faviconBody) },
        { url: `${origin}/into-favicon?token=[REDACTED]`, method: 'GET', resourceType: 'fetch', status: 302, responseBodySize: 0 },
        { url: `${childOrigin}/child`, method: 'GET', resourceType: 'document', status: 200, responseBodySize: Buffer.byteLength(routes['/child'].body) },
        { url: `${nestedOrigin}/nested`, method: 'GET', resourceType: 'document', status: 200, responseBodySize: Buffer.byteLength(routes['/nested'].body) },
        { url: `${childOrigin}/worker.js`, method: 'GET', resourceType: 'script', status: 200 },
      ];
      const chromiumRequests = [
        { url: `${origin}/favicon.ico`, resourceType: 'fetch', status: 200, responseBodySize: Buffer.byteLength(faviconBody) },
        { url: `${origin}/from/favicon.ico`, resourceType: 'fetch', status: 302 },
        { url: `${origin}/favicon-hop?token=[REDACTED]`, resourceType: 'fetch', status: 302,
          redirectedFromUrl: `${origin}/from/favicon.ico` },
        { url: `${origin}/favicon-end`, resourceType: 'fetch', status: 200, responseBodySize: Buffer.byteLength(faviconBody),
          redirectedFromUrl: `${origin}/favicon-hop?token=[REDACTED]` },
        { url: `${origin}/to/favicon.ico`, resourceType: 'fetch', status: 418, responseBodySize: Buffer.byteLength(routes['/to/favicon.ico'].body),
          redirectedFromUrl: `${origin}/into-favicon?token=[REDACTED]` },
        { url: blockedIconUrl, resourceType: 'fetch', status: 403, failureText: expect.stringContaining('ERR_FAILED') },
        { url: `${origin}/pending/favicon.ico`, resourceType: 'fetch', status: 404, interrupted: true,
          failureText: 'Page capture ended before the request completed' },
        { url: `${wsOrigin}/socket?token=[REDACTED]`, resourceType: 'websocket', status: 101 },
        { url: `${wsOrigin}/socket-rejected?token=[REDACTED]`, resourceType: 'websocket', status: 403, failureText: expect.any(String) },
        { url: `${wsOrigin}/socket-pending`, resourceType: 'websocket', interrupted: true,
          failureText: 'Page capture ended before the WebSocket handshake completed' },
        { url: `${childOrigin}/child/favicon.ico`, resourceType: 'fetch', status: 200, responseBodySize: Buffer.byteLength(faviconBody) },
        { url: `${childOrigin}/child/redirect/favicon.ico`, resourceType: 'fetch', status: 302 },
        { url: `${childOrigin}/child-icon?token=[REDACTED]`, resourceType: 'fetch', status: 200, responseBodySize: Buffer.byteLength(faviconBody),
          redirectedFromUrl: `${childOrigin}/child/redirect/favicon.ico` },
        { url: `${childOrigin}/frame/favicon.ico`, resourceType: 'document', status: 200, responseBodySize: Buffer.byteLength(frameBody) },
        { url: `${childOrigin}/frame/redirect/favicon.ico`, resourceType: 'document', status: 302 },
        { url: `${childOrigin}/frame/destination?token=[REDACTED]`, resourceType: 'document', status: 200,
          responseBodySize: Buffer.byteLength(frameBody), redirectedFromUrl: `${childOrigin}/frame/redirect/favicon.ico` },
        { url: `${childWebSocketOrigin}/child-socket?token=[REDACTED]`, resourceType: 'websocket', status: 101 },
        { url: `${childOrigin}/child/pending/favicon.ico`, resourceType: 'fetch', interrupted: true,
          failureText: 'Page capture ended before the request completed' },
        { url: `${nestedOrigin}/nested/favicon.ico`, resourceType: 'fetch', status: 200, responseBodySize: Buffer.byteLength(faviconBody) },
        { url: `${childOrigin}/worker/favicon.ico`, resourceType: 'fetch', status: 200, responseBodySize: Buffer.byteLength(faviconBody) },
        { url: `${childWebSocketOrigin}/worker-socket?token=[REDACTED]`, resourceType: 'websocket', status: 101 },
      ];
      expect(requests.map(row => row.url).sort())
        .toEqual([...expected, ...chromiumRequests].map(row => row.url).sort());
      for (const request of expected) {
        expect(requests.find(row => row.url === request.url)).toMatchObject(request);
      }
      for (const request of chromiumRequests) {
        expect(requests.find(row => row.url === request.url)).toEqual({
          ts: expect.any(String), source: 'browser', type: 'network-request', captureSource: 'chromium-cdp',
          method: 'GET', pageUrl: `${origin}/`, startedAt: expect.any(String), durationMs: expect.any(Number),
          ...request,
        });
      }
      for (const request of requests) {
        expect(Date.parse(request.startedAt)).toBeGreaterThan(0);
        expect(Date.parse(request.startedAt)).toBeLessThanOrEqual(Date.parse(request.ts));
        if ('failureText' in request || request.resourceType === 'websocket') expect(request).not.toHaveProperty('responseBodySize');
      }
      expect(new Set(records.map(record => record.relativePath)).size).toBe(Math.ceil(records.length / 2));
      expect(JSON.stringify(records)).not.toContain('token=abc');

      const paths = artifactStore.getRunPaths(runId);
      const manifest = createRunManifest({
        sessionId: runId, runId, mode: 'debug', browser: 'chromium', deterministic,
        artifactRoot: paths.runRoot, startedAt: requests[0]!.startedAt, status: 'completed',
      });
      await artifactStore.writeRunManifest(runId, manifest);
      const { report } = await buildReportJson({
        repoRoot: projectRoot,
        session: { ...manifest, artifacts: { ...sinkPaths, manifestPath: paths.sessionManifestPath } },
      });
      expect(report.networkSummary).toEqual({
        total: expected.length + chromiumRequests.length,
        failed: 4, interrupted: 4, httpErrors: 7, sinkPath: sinkPaths.networkSinkPath,
      });
    } finally {
      launch.mockRestore();
      for (const socket of sockets) socket.destroy();
      app.closeAllConnections();
      if (runner.hasSession(runId)) await runner.stopSession(runId).catch(() => undefined);
      await new Promise<void>(resolve => app.close(() => resolve()));
    }
  });

  it('reports missing trace artifacts explicitly instead of linking a non-existent file', async () => {
    const tempDirectory = await mkdtemp(path.join(projectRoot, 'probefn-browser-runner-'));
    tempDirectories.push(tempDirectory);
    const artifactStore = new ArtifactStore({
      repoRoot: projectRoot,
      artifactRoot: `.artifacts-tests/${path.basename(tempDirectory)}`,
    });
    const sessionManager = new SessionManager({
      repoRoot: projectRoot,
      artifactStore,
    });
    const runPaths = artifactStore.getRunPaths('run_trace_missing');

    await artifactStore.writeRunManifest(
      'run_trace_missing',
      createRunManifest({
        sessionId: 'sess_trace_missing',
        runId: 'run_trace_missing',
        mode: 'debug',
        browser: 'chromium',
        artifactRoot: runPaths.runRoot,
        startedAt: '2026-04-15T12:43:55Z',
        endedAt: '2026-04-15T12:43:55Z',
        status: 'completed',
        deterministic,
        devServer: {
          mode: 'attach',
          name: 'trace-missing',
          url: 'http://127.0.0.1:4183/',
          resolvedUrl: 'http://127.0.0.1:4183/',
        },
      }),
    );

    await sessionManager.initialize({
      sessionId: 'sess_trace_missing',
      runId: 'run_trace_missing',
      mode: 'debug',
      browser: 'chromium',
      deterministic,
      artifactRoot: runPaths.runRoot,
      startedAt: '2026-04-15T12:43:55Z',
      manifestPath: runPaths.sessionManifestPath,
      resolvedUrl: 'http://127.0.0.1:4183/',
    });

    const exportedReport = await sessionManager.exportReport({
      sessionId: 'sess_trace_missing',
      format: 'json',
    });

    expect(exportedReport).toMatchObject({
      tracePath: null,
      reportPath: `${artifactStore.getArtifactRoot()}/runs/run_trace_missing/report.json`,
      warnings: ['Trace artifact was not recorded for this run.'],
    });
  });

  it('rejects unsupported browser engines before launch', async () => {
    const tempDirectory = await mkdtemp(path.join(projectRoot, 'probefn-browser-runner-'));
    tempDirectories.push(tempDirectory);
    const artifactStore = new ArtifactStore({
      repoRoot: projectRoot,
      artifactRoot: `.artifacts-tests/${path.basename(tempDirectory)}`,
    });
    const browserRunner = new BrowserRunner({
      repoRoot: projectRoot,
      artifactStore,
    });

    try {
      await browserRunner.startSession({
        sessionId: 'sess_invalid_browser',
        runId: 'run_invalid_browser',
        browser: 'netscape' as never,
        deterministic,
      });
      throw new Error('Expected invalid browser engine to fail.');
    } catch (error) {
      expect(isProbefnError(error)).toBe(true);
      expect(error).toMatchObject({
        code: 'E_CONFIG_INVALID',
        message: 'Invalid browser engine "netscape".',
      });
    }
  });
});

async function readNdjson(absolutePath: string): Promise<Array<Record<string, unknown>>> {
  const contents = await readFile(absolutePath, 'utf8');
  return JSON.parse(`[${contents.trim().split('\n').join(',')}]`) as Array<Record<string, unknown>>;
}

async function getAvailablePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(address.port);
      });
    });
  });
}
