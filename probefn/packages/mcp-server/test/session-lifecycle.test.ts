import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import type { EventEmitter } from 'node:events';
import path from 'node:path';
import os from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionManager } from '@probefn/core';
import { ArtifactStore } from '@probefn/storage';
import { DevServerManager } from '@probefn/dev-server';
import { openPage, ProbefnRuntime, serveMcpServer, startSessionFromConfig, stopSession } from '../src/server.js';

// A spawned dev server that keeps writing output after it is ready.
const serverScript = `
import { createServer } from 'node:http';
const server = createServer((_req, res) => { res.end('<html><body>ok</body></html>'); });
server.listen(0, '127.0.0.1', () => {
  console.log('  Local:   http://127.0.0.1:' + server.address().port + '/');
  setInterval(() => console.log('tick ' + Date.now()), 20);
});
`;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

async function spawnFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'probefn-lifecycle-'));
  await writeFile(path.join(root, 'server.mjs'), serverScript);
  await writeFile(path.join(root, 'config.mjs'), `export default ${JSON.stringify({
    projectName: 'lifecycle',
    devServers: { web: { mode: 'spawn', name: 'web', command: `${process.execPath} server.mjs`, cwd: '.',
      url: 'http://127.0.0.1:0', readyPattern: 'Local:\\s+(https?:\\/\\/[^\\s]+)', timeoutMs: 10_000, envAllowlist: [] } },
    deterministicDefaults: { networkIdleMs: 10 },
  })}`);
  const runtime = new ProbefnRuntime(root);
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return { root, runtime };
}

async function reachable(url: string): Promise<boolean> {
  try { await fetch(url, { signal: AbortSignal.timeout(1_000) }); return true; } catch { return false; }
}

it('keeps session ownership valid for a spawned dev server that keeps writing output', async () => {
  const { runtime } = await spawnFixture();
  const started = await startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'live', runId: 'live' });
  expect(started.ok).toBe(true);
  // Let the server write output after startup returned.
  await new Promise(resolve => setTimeout(resolve, 200));
  const stopped = await stopSession(runtime, 'live');
  expect(stopped).toMatchObject({ ok: true, data: { status: 'completed' } });
});

it('stops the dev server when session state cannot be recorded after it started', async () => {
  const { runtime } = await spawnFixture();
  let url: string | undefined;
  vi.spyOn(SessionManager.prototype, 'markRunning').mockImplementationOnce(async function (this: SessionManager, _sessionId, patch) {
    url = (patch as { resolvedUrl?: string }).resolvedUrl;
    throw new Error('run cap reached');
  });
  await expect(startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'capped', runId: 'capped' })).rejects.toThrow('run cap reached');
  expect(url).toBeTruthy();
  expect(await reachable(url!)).toBe(false);
});

it('still stops the dev server when closing the browser fails, then reports the failure', async () => {
  const { runtime } = await spawnFixture();
  const started = await startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'stop', runId: 'stop' });
  const url = (started as unknown as { data: { resolvedUrl: string } }).data.resolvedUrl;
  expect(await reachable(url)).toBe(true);
  vi.spyOn(runtime, 'closeSessionBrowser').mockRejectedValueOnce(new Error('trace exceeds the artifact cap'));
  await expect(stopSession(runtime, 'stop')).rejects.toThrow('trace exceeds the artifact cap');
  expect(await reachable(url)).toBe(false);
});

it('records a failed start so the same session id can start again', async () => {
  const { root, runtime } = await spawnFixture();
  vi.spyOn(SessionManager.prototype, 'markRunning').mockRejectedValueOnce(new Error('run cap reached'));
  await expect(startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'retry', runId: 'retry' })).rejects.toThrow('run cap reached');

  const state = JSON.parse(await readFile(path.join(root, '.artifacts/session-state/retry.json'), 'utf8')) as { status: string; artifacts: { manifestPath: string } };
  expect(state.status).toBe('failed');
  const manifest = JSON.parse(await readFile(path.join(root, state.artifacts.manifestPath), 'utf8')) as { status: string };
  expect(manifest.status).toBe('failed');

  const retried = await startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'retry', runId: 'retry' });
  expect(retried.ok).toBe(true);
  expect((await stopSession(runtime, 'retry')).ok).toBe(true);
});

it('keeps serving TCP clients when one connection fails to clean up', async () => {
  const { root } = await spawnFixture();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  const events = process as unknown as EventEmitter;
  events.on('unhandledRejection', onUnhandled);
  cleanups.push(async () => { events.off('unhandledRejection', onUnhandled); });
  vi.spyOn(ProbefnRuntime.prototype, 'closeTransport').mockRejectedValueOnce(new Error('trace exceeds the artifact cap'));
  const written: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
    written.push(String(chunk));
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write);

  const controller = new AbortController();
  const serving = serveMcpServer({ repoRoot: root, transport: 'tcp', tcpPort: 0, signal: controller.signal });
  cleanups.push(async () => { controller.abort(); await serving; });
  await vi.waitFor(() => expect(written.join('')).toMatch(/tcp ready on 127\.0\.0\.1:\d+/));
  const port = Number(written.join('').match(/tcp ready on 127\.0\.0\.1:(\d+)/)![1]);

  const openAndClose = () => new Promise<void>((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => { socket.end(); });
    socket.once('error', reject);
    socket.once('close', () => resolve());
  });
  await openAndClose();
  await vi.waitFor(() => expect(written.join('')).toContain('connection cleanup failed'));
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(unhandled).toEqual([]);
  await openAndClose();
});

it('does not signal a failed start again when its transport closes, and frees the session id', async () => {
  const { runtime } = await spawnFixture();
  const transport = { closed: false };
  vi.spyOn(SessionManager.prototype, 'markRunning').mockRejectedValueOnce(new Error('run cap reached'));
  await expect(runtime.withTransport(transport, () => startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'owned', runId: 'owned' })))
    .rejects.toThrow('run cap reached');

  const kill = vi.spyOn(process, 'kill');
  await runtime.closeTransport(transport);
  expect(kill).not.toHaveBeenCalled();
  kill.mockRestore();

  const again = await startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'owned', runId: 'owned' });
  expect(again.ok).toBe(true);
  expect((await stopSession(runtime, 'owned')).ok).toBe(true);
});

it('keeps ownership when the rollback cannot stop the dev server, and lets a later stop retry', async () => {
  const { root, runtime } = await spawnFixture();
  let url: string | undefined;
  vi.spyOn(SessionManager.prototype, 'markRunning').mockImplementationOnce(async function (this: SessionManager, _sessionId, patch) {
    url = (patch as { resolvedUrl?: string }).resolvedUrl;
    throw new Error('run cap reached');
  });
  vi.spyOn(DevServerManager.prototype, 'stopSession').mockRejectedValueOnce(Object.assign(new Error('kill EPERM'), { code: 'EPERM' }));

  const failure = await startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'stuck', runId: 'stuck' }).catch((error: unknown) => error);
  expect(String((failure as Error).message)).toContain('run cap reached');
  expect(String((failure as Error).message)).toContain('kill EPERM');
  expect(await reachable(url!)).toBe(true);
  await expect(stopSession(new ProbefnRuntime(root), 'stuck')).rejects.toMatchObject({ code: 'E_SESSION_ALREADY_RUNNING' });

  expect((await stopSession(runtime, 'stuck')).ok).toBe(true);
  expect(await reachable(url!)).toBe(false);
  const state = JSON.parse(await readFile(path.join(root, '.artifacts/session-state/stuck.json'), 'utf8')) as { status: string; artifacts: { manifestPath: string } };
  expect(state.status).toBe('failed');
  const manifest = JSON.parse(await readFile(path.join(root, state.artifacts.manifestPath), 'utf8')) as { status: string };
  expect(manifest.status).toBe('failed');
  const again = await startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'stuck', runId: 'stuck' });
  expect(again.ok).toBe(true);
  expect((await stopSession(runtime, 'stuck')).ok).toBe(true);
});

it('treats an exited dev server as stopped when its final manifest cannot be written', async () => {
  const { root, runtime } = await spawnFixture();
  let url: string | undefined;
  vi.spyOn(SessionManager.prototype, 'markRunning').mockImplementationOnce(async function (this: SessionManager, _sessionId, patch) {
    url = (patch as { resolvedUrl?: string }).resolvedUrl;
    throw new Error('run cap reached');
  });
  const persist = (DevServerManager.prototype as unknown as { persistManifest: (session: unknown) => Promise<void> }).persistManifest;
  vi.spyOn(DevServerManager.prototype as unknown as { persistManifest: (session: unknown) => Promise<void> }, 'persistManifest').mockImplementation(async function (this: unknown, session: unknown) {
    // Startup's manifest writes succeed; the stop's final manifest hits the cap.
    if ((session as { manifest: { endedAt?: string } }).manifest.endedAt) throw Object.assign(new Error('Artifact cap exceeded'), { code: 'E_STORAGE_CAP_EXCEEDED' });
    return persist.call(this, session);
  });

  await expect(startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'capped-stop', runId: 'capped-stop' })).rejects.toThrow(/^run cap reached$/);
  expect(await reachable(url!)).toBe(false);
  const state = JSON.parse(await readFile(path.join(root, '.artifacts/session-state/capped-stop.json'), 'utf8')) as { status: string };
  expect(state.status).toBe('failed');

  // The owner was released, and a stop from another runtime does not signal the
  // exited (possibly reused) process group recorded in the unfinished manifest.
  const kill = vi.spyOn(process, 'kill');
  expect((await stopSession(new ProbefnRuntime(root), 'capped-stop')).ok).toBe(true);
  expect(kill).not.toHaveBeenCalled();
  kill.mockRestore();
  vi.restoreAllMocks();

  const again = await startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'capped-stop', runId: 'capped-stop' });
  expect(again.ok).toBe(true);
  expect((await stopSession(runtime, 'capped-stop')).ok).toBe(true);
});

it('retries stopping a dev server whose start failed before any session state was written', async () => {
  const { root, runtime } = await spawnFixture();
  vi.spyOn(SessionManager.prototype, 'initialize').mockRejectedValueOnce(new Error('session state cap reached'));
  vi.spyOn(DevServerManager.prototype, 'stopSession').mockRejectedValueOnce(Object.assign(new Error('kill EPERM'), { code: 'EPERM' }));

  const failure = await startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'stateless', runId: 'stateless' }).catch((error: unknown) => error);
  expect(String((failure as Error).message)).toContain('session state cap reached');
  expect(String((failure as Error).message)).toContain('kill EPERM');
  const manifestPath = path.join(root, '.artifacts/runs/stateless/session.json');
  const url = (JSON.parse(await readFile(manifestPath, 'utf8')) as { devServer?: { resolvedUrl?: string } }).devServer?.resolvedUrl;
  if (url) expect(await reachable(url)).toBe(true);
  // Still owned: another runtime cannot take the session.
  await expect(startSessionFromConfig(new ProbefnRuntime(root), { configPath: 'config.mjs', sessionId: 'stateless', runId: 'stateless' })).rejects.toMatchObject({ code: 'E_SESSION_ALREADY_RUNNING' });

  expect((await stopSession(runtime, 'stateless')).ok).toBe(true);
  if (url) expect(await reachable(url)).toBe(false);
  const again = await startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'stateless', runId: 'stateless' });
  expect(again.ok).toBe(true);
  expect((await stopSession(runtime, 'stateless')).ok).toBe(true);
});

const cappedFiller = "console.log('x'.repeat(2000))";
const cappedServerSource = (linesBeforeReady: number, keepFilling = true) => `
import { createServer } from 'node:http';
const server = createServer((_req, res) => { res.end('ok'); });
server.listen(0, '127.0.0.1', () => {
  ${linesBeforeReady > 0 ? `for (let i = 0; i < ${linesBeforeReady}; i += 1) ${cappedFiller};` : ''}
  console.log('  Local:   http://127.0.0.1:' + server.address().port + '/');
  ${keepFilling ? `setInterval(() => ${cappedFiller}, 5);` : 'setInterval(() => {}, 1000);'}
});`;

async function cappedFixture(fillBeforeReady: boolean) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'probefn-lifecycle-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'server.mjs'), cappedServerSource(fillBeforeReady ? 60 : 0));
  await writeFile(path.join(root, 'config.mjs'), `export default ${JSON.stringify({
    projectName: 'capped', storageCaps: { maxArtifactBytes: 65536 },
    devServers: { web: { mode: 'spawn', name: 'web', command: `${process.execPath} server.mjs`, cwd: '.',
      url: 'http://127.0.0.1:0', readyPattern: 'Local:\\s+(https?:\\/\\/[^\\s]+)', timeoutMs: 10_000, envAllowlist: [] } },
  })}`);
  return { root, runtime: new ProbefnRuntime(root) };
}

async function readStatus(root: string, relative: string): Promise<{ status: string; endedAt?: string }> {
  return JSON.parse(await readFile(path.join(root, relative), 'utf8')) as { status: string; endedAt?: string };
}

it('stops a session whose dev-server output filled the run cap and records that it ended', async () => {
  const { root, runtime } = await cappedFixture(false);
  let capRejected = false;
  const createEventSink = ArtifactStore.prototype.createEventSink;
  vi.spyOn(ArtifactStore.prototype, 'createEventSink').mockImplementation(function (this: ArtifactStore, ...args: Parameters<ArtifactStore['createEventSink']>) {
    const sink = createEventSink.apply(this, args);
    const append = sink.append.bind(sink);
    vi.spyOn(sink, 'append').mockImplementation(async event => {
      try { return await append(event); }
      catch (error) { if ((error as { code?: string }).code === 'E_STORAGE_CAP_EXCEEDED') capRejected = true; throw error; }
    });
    return sink;
  });
  expect((await startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'full', runId: 'full' })).ok).toBe(true);
  // Stop the dev server even if the wait below fails (cleanups run last-in first-out, before the folder is removed).
  cleanups.push(async () => { await stopSession(runtime, 'full'); });
  // Wait until the quota has rejected a line of the dev server's output (the run cap is used up), instead of sleeping
  // for a fixed time.
  await vi.waitFor(() => expect(capRejected).toBe(true), { timeout: 30_000, interval: 25 });

  const stopped = await stopSession(runtime, 'full');
  expect(stopped).toMatchObject({ ok: true, data: { status: 'failed' } });
  const state = await readStatus(root, '.artifacts/session-state/full.json');
  expect(state.status).toBe('failed');
  expect(state.endedAt).toBeTruthy();
  const manifest = await readStatus(root, '.artifacts/runs/full/session.json');
  expect(manifest.status).toBe('failed');
  expect(manifest.endedAt).toBeTruthy();
  // The owner was released: a restart is refused only because the run's cap is used up. The restarted server prints
  // 5 lines (about 10 KB) before it is ready: more than the few KB the first session left, but far under a fresh cap,
  // so the refusal comes from the used-up cap and does not depend on how fast the server fills it. It prints nothing
  // after that, so a reset quota could not be refused by later output.
  await writeFile(path.join(root, 'server.mjs'), cappedServerSource(5, false));
  await expect(startSessionFromConfig(new ProbefnRuntime(root), { configPath: 'config.mjs', sessionId: 'full', runId: 'full' }))
    .rejects.toMatchObject({ code: 'E_STORAGE_CAP_EXCEEDED' });
});

it('leaves no stranded session when a start fails under a full run cap', async () => {
  const { root, runtime } = await cappedFixture(true);
  await expect(startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'full-start', runId: 'full-start' }))
    .rejects.toMatchObject({ code: 'E_STORAGE_CAP_EXCEEDED' });
  const manifest = await readStatus(root, '.artifacts/runs/full-start/session.json');
  expect(manifest.status).toBe('failed');
  expect(manifest.endedAt).toBeTruthy();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await expect(startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'full-start', runId: 'full-start' }))
      .rejects.toMatchObject({ code: 'E_STORAGE_CAP_EXCEEDED' });
  }
});

it('keeps derived and explicit run ids within the shared identifier limit', async () => {
  const { root, runtime } = await spawnFixture();
  const config = await readFile(path.join(root, 'config.mjs'), 'utf8');
  await writeFile(path.join(root, 'long.mjs'), config.replace('"projectName":"lifecycle"', `"projectName":"${'very-long-project-name-'.repeat(9)}"`));

  const started = await startSessionFromConfig(runtime, { configPath: 'long.mjs' });
  expect(started.ok).toBe(true);
  const { sessionId, runId } = (started as unknown as { data: { sessionId: string; runId: string } }).data;
  expect(sessionId.length).toBeLessThanOrEqual(128);
  expect(runId.length).toBeLessThanOrEqual(128);
  expect((await stopSession(runtime, sessionId)).ok).toBe(true);

  await expect(startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId: 'short', runId: 'r'.repeat(129) }))
    .rejects.toThrow(/at most 128 characters/);
  const viaMcp = await runtime.callTool('probefn_session_start', { configPath: 'config.mjs', sessionId: 'short', runId: 'r'.repeat(129) });
  expect(viaMcp.isError).toBe(true);
});

it('runs browser operations for a session id at the identifier limit', async () => {
  const { runtime } = await spawnFixture();
  const sessionId = 's'.repeat(128);
  expect((await startSessionFromConfig(runtime, { configPath: 'config.mjs', sessionId, runId: 'r'.repeat(128) })).ok).toBe(true);
  try {
    const opened = await openPage(runtime, { sessionId, url: '/' });
    expect(opened.ok).toBe(true);
  } finally {
    await stopSession(runtime, sessionId);
  }
}, 60_000);
