/**
 * workerd test: a refused connection reaches a Worker as an error without a
 * code, the same as a connection lost after sending, so the ordered provider
 * list treats it as uncertain. Nothing leaves the machine.
 */
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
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

it.each([
  [false, { ok: false, attempts: [refused] }],
  [true, { ok: true, attempts: [refused, { provider: 'cloudflare-email', outcome: 'sent' }] }],
])('a refused connection with failoverOnUncertain %s', async (failoverOnUncertain, expected) => {
  const response = await mf.dispatchFetch('https://sendfn.workerd.test/', {
    method: 'POST',
    body: JSON.stringify({ endpoint: refusedEndpoint, failoverOnUncertain }),
  });
  expect(await response.json()).toEqual(expected);
});
