/**
 * workerd test: a refused connection reaches a Worker as an error without a
 * code, the same as a connection lost after sending, so the ordered provider
 * list treats it as uncertain. Nothing leaves the machine.
 */
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';

let mf: Miniflare;
let refusedEndpoint: string;

/** A loopback port that was free a moment ago, so nothing listens on it. */
async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

beforeAll(async () => {
  refusedEndpoint = `http://127.0.0.1:${await unusedPort()}/emails`;
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('./failover-worker.ts', import.meta.url))],
    bundle: true, write: false, format: 'esm', platform: 'neutral', target: 'es2022', mainFields: ['module', 'main'],
  });
  mf = new Miniflare({ modules: true, script: outputFiles[0]!.text, compatibilityDate: '2025-11-13' });
  await mf.ready;
});

afterAll(async () => {
  await mf?.dispose();
});

const refused = { provider: 'resend', outcome: 'uncertain', errorCode: 'RESEND_REQUEST_FAILED' };

async function send(endpoint: string, failoverOnUncertain: boolean): Promise<unknown> {
  const response = await mf.dispatchFetch('https://sendfn.workerd.test/', {
    method: 'POST',
    body: JSON.stringify({ endpoint, failoverOnUncertain }),
  });
  return response.json();
}

it('a redirect after the message was taken is uncertain and not followed', async () => {
  const paths: (string | undefined)[] = [];
  const server = createHttpServer((incoming, answer) => {
    paths.push(incoming.url);
    answer.writeHead(incoming.url === '/emails' ? 303 : 429, { location: '/status' }).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as { port: number };
    expect(await send(`http://127.0.0.1:${port}/emails`, false))
      .toEqual({ ok: false, attempts: [{ provider: 'resend', outcome: 'uncertain', errorCode: 'RESEND_303' }] });
    expect(paths).toEqual(['/emails']);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

it.each([
  [false, { ok: false, attempts: [refused] }],
  [true, { ok: true, attempts: [refused, { provider: 'cloudflare-email', outcome: 'sent' }] }],
])('a refused connection with failoverOnUncertain %s', async (failoverOnUncertain, expected) => {
  expect(await send(refusedEndpoint, failoverOnUncertain)).toEqual(expected);
});
