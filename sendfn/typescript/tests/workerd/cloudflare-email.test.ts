/**
 * workerd test: a Worker bundled from the `sendfn/edge` entry source sends
 * through a `send_email` binding served by a local stand-in Worker. The binding
 * implements the structured `send()` API and records what it receives. Nothing
 * leaves the machine.
 */
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';

const fromHere = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const EMAIL_BINDING_SOURCE = `
import { WorkerEntrypoint } from 'cloudflare:workers';
const received = [];
export class EmailBinding extends WorkerEntrypoint {
  async send(message) {
    received.push(message);
    return { messageId: 'local-message-' + received.length };
  }
}
export default {
  async fetch() {
    return Response.json(received);
  },
};
`;

let mf: Miniflare;

beforeAll(async () => {
  const result = await build({
    entryPoints: [fromHere('./worker.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    mainFields: ['module', 'main'],
  });
  mf = new Miniflare({
    workers: [
      {
        name: 'app',
        modules: [{ type: 'ESModule', path: 'worker.mjs', contents: result.outputFiles[0]!.text }],
        compatibilityDate: '2025-11-13',
        serviceBindings: { EMAIL: { name: 'email-binding', entrypoint: 'EmailBinding' } },
      },
      {
        name: 'email-binding',
        modules: [{ type: 'ESModule', path: 'binding.mjs', contents: EMAIL_BINDING_SOURCE }],
        compatibilityDate: '2025-11-13',
      },
    ],
  });
  await mf.ready;
});

afterAll(async () => {
  await mf?.dispose();
});

describe('cloudflareEmailAdapter in workerd', () => {
  it('sends through the local binding from a Worker using the sendfn/edge entry', async () => {
    const response = await mf.dispatchFetch('https://sendfn.workerd.test/', {
      method: 'POST',
      body: JSON.stringify({
        to: 'ada@example.com',
        subject: 'Your code',
        html: '<p>123456</p>',
        text: '123456',
        replyTo: 'support@example.com',
      }),
    });
    expect(await response.json()).toEqual({
      ok: true,
      provider: 'cloudflare-email',
      providerMessageId: 'local-message-1',
    });

    const binding = await mf.getWorker('email-binding');
    const received = (await (await binding.fetch('https://binding.test/')).json()) as unknown[];
    expect(received).toEqual([
      {
        from: { email: 'no-reply@example.com', name: 'Sender' },
        to: ['ada@example.com'],
        subject: 'Your code',
        html: '<p>123456</p>',
        text: '123456',
        replyTo: 'support@example.com',
      },
    ]);
  });
});
