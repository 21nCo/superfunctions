import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EmailProvider } from '../src/email/provider';
import { sendfn } from '../src/sendfn';
import type { SendfnConfig } from '../src/types';
import { StrongMockAdapter } from './mock-adapter';

const MIB = 1024 * 1024;
const clients: Array<{ close(): Promise<void> }> = [];

function setup(maxBodyBytes?: number) {
  const sendEmail = vi.fn<EmailProvider['sendEmail']>(async () => ({
    success: true,
    providerMessageId: 'test-message-id',
    timestamp: new Date('2026-04-05T00:00:00Z'),
  }));
  const initialize = vi.fn(async () => undefined);
  const emailProvider: EmailProvider = {
    name: 'fake-email',
    capabilities: {
      supportsTemplates: true,
      supportsAttachments: true,
      supportsBulkSend: false,
      supportsScheduling: false,
      maxRecipientsPerEmail: 50,
      maxAttachmentSize: 10 * MIB,
    },
    initialize,
    sendEmail,
    sendBulkEmail: async () => [],
    validateEmail: () => true,
    isHealthy: async () => true,
    close: async () => undefined,
  };
  const create = () => {
    const client = sendfn({
      database: new StrongMockAdapter() as any,
      emailProvider,
      email: { fromEmail: 'noreply@example.com' },
      enableApi: true,
      apiConfig: { adminKey: 'test-admin-key', maxBodyBytes },
    } satisfies SendfnConfig);
    clients.push(client);
    return client;
  };
  return { create, initialize, sendEmail };
}

/** An email request body of exactly `size` bytes: a base64 attachment of up to 10 MiB, filled up by the text. */
function emailBody(size: number) {
  const build = (content: string, text: string) => JSON.stringify({
    userId: 'user-1',
    to: 'user@example.com',
    subject: 'Report',
    text,
    attachments: [{ filename: 'report.txt', content, encoding: 'base64' }],
  });
  const free = size - build('', '').length;
  const content = Buffer.alloc(Math.min(10 * MIB, Math.floor(free / 4) * 3)).toString('base64');
  return { body: build(content, 'x'.repeat(free - content.length)), content };
}

function request(
  body: string,
  transfer: 'declared' | 'stream' = 'declared',
  method = 'POST',
  path = '/email',
): Request {
  const bytes = new TextEncoder().encode(body);
  const headers: Record<string, string> = {
    authorization: 'Bearer test-admin-key',
    'content-type': 'application/json',
    'x-request-id': 'req_body_limit',
  };
  if (transfer === 'declared') headers['content-length'] = String(bytes.byteLength);
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) return controller.close();
      controller.enqueue(bytes.slice(offset, offset += 64 * 1024));
    },
  });
  return new Request(`http://localhost${path}`, {
    method,
    headers,
    body: transfer === 'declared' ? bytes : stream,
    duplex: 'half',
  } as RequestInit);
}

function post(router: any, body: string, transfer?: 'declared' | 'stream'): Promise<Response> {
  return router.handle(request(body, transfer));
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

describe('HTTP request body limit', () => {
  it.each([
    ['2 MiB under the default', undefined, 2 * MIB],
    ['exactly the default', undefined, 16 * MIB],
    ['exactly the limit of the host', 4096, 4096],
  ])('sends an email with an attachment and a body of %s', async (_name, limit, size) => {
    const { create, sendEmail } = setup(limit);
    const { body, content } = emailBody(size);

    const response = await post(create().router, body);

    expect(response.status).toBe(201);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    // A plain comparison: a failed deep-equal would print megabytes.
    expect(sendEmail.mock.calls[0]![0].attachments?.[0]?.content === content).toBe(true);
  });

  it.each([
    ['the default', undefined, 16 * MIB, 'declared'],
    ['the default', undefined, 16 * MIB, 'stream'],
    ['the limit of the host', 4096, 4096, 'declared'],
    ['the limit of the host', 4096, 4096, 'stream'],
  ] as const)('answers 413 for a body over %s (%s, %i bytes, %s)', async (_name, configured, limit, transfer) => {
    const { create, sendEmail } = setup(configured);

    const response = await post(create().router, emailBody(limit + 1).body, transfer);

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      data: null,
      error: {
        code: 'SENDFN_PAYLOAD_TOO_LARGE',
        message: `Request body exceeds the maximum allowed size of ${limit} bytes`,
        retryable: false,
      },
      meta: { requestId: 'req_body_limit', version: 'v0' },
    });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('keeps the 400 for malformed JSON', async () => {
    const { create, sendEmail } = setup();

    const response = await post(create().router, '{"userId":');

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      data: null,
      error: { code: 'SENDFN_VALIDATION_ERROR', message: 'Request body failed validation', retryable: false },
      meta: { requestId: 'req_body_limit', version: 'v0' },
    });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('answers 400 for a body that the host has read from, even when the rest is valid JSON', async () => {
    const { create, sendEmail } = setup();
    // The stream hands out 64 KiB at a time, so the rest is the whole email.
    const partlyRead = request(' '.repeat(64 * 1024) + emailBody(4096).body, 'stream');
    const reader = partlyRead.body!.getReader();
    await reader.read();
    reader.releaseLock();

    const response = await create().router.handle(partlyRead);

    expect(response.status).toBe(400);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it.each(['declared', 'stream'] as const)('limits the body of a device delete (%s)', async (transfer) => {
    const client = setup(4096).create();
    const deactivate = vi.spyOn(client, 'deactivateDevice').mockResolvedValue(undefined);
    const remove = (size: number): Promise<Response> =>
      client.router.handle(request('x'.repeat(size), transfer, 'DELETE', '/devices?token=test-device-token'));

    const tooLarge = await remove(4097);

    expect(tooLarge.status).toBe(413);
    await expect(tooLarge.json()).resolves.toMatchObject({
      error: { code: 'SENDFN_PAYLOAD_TOO_LARGE', retryable: false },
      meta: { requestId: 'req_body_limit' },
    });
    expect(deactivate).not.toHaveBeenCalled();

    expect((await remove(4096)).status).toBe(200);
    expect(deactivate).toHaveBeenCalledTimes(1);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('refuses a limit of %s at creation', (limit) => {
    const { create, initialize } = setup(limit);

    expect(create).toThrow('`apiConfig.maxBodyBytes` must be a positive whole number of bytes');
    expect(initialize).not.toHaveBeenCalled();
  });
});
