import { inspect } from 'node:util';
import { ForbiddenError } from '@superfunctions/http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EmailProvider } from '../src/email/provider';
import { sendfn } from '../src/sendfn';
import type { SendfnConfig } from '../src/server-types';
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

  it.each(['json', 'text'] as const)('sends an email whose body middleware read with ctx.%s()', async (method) => {
    const { create, sendEmail } = setup();
    const { router } = create();
    router.use(async (_req: Request, ctx: any, next: () => Promise<Response>) => {
      await ctx[method]();
      return next();
    });

    expect((await post(router, emailBody(4096).body)).status).toBe(201);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['json', 'declared'],
    ['json', 'stream'],
    ['text', 'declared'],
    ['text', 'stream'],
    ['formData', 'declared'],
    ['formData', 'stream'],
  ] as const)('answers 413 in the envelope when middleware reads a body over the limit with ctx.%s() (%s)', async (method, transfer) => {
    const { create, sendEmail } = setup(4096);
    const { router } = create();
    router.use(async (_req: Request, ctx: any, next: () => Promise<Response>) => {
      await ctx[method]();
      return next();
    });

    const response = await post(router, emailBody(4097).body, transfer);

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      data: null,
      error: {
        code: 'SENDFN_PAYLOAD_TOO_LARGE',
        message: 'Request body exceeds the maximum allowed size of 4096 bytes',
        retryable: false,
      },
      meta: { requestId: 'req_body_limit', version: 'v0' },
    });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('keeps request credentials out of the 413 error that middleware catches', async () => {
    const { create, sendEmail } = setup(4096);
    const { router } = create();
    let caught: unknown;
    router.use(async (_req: Request, ctx: any, next: () => Promise<Response>) => {
      try {
        await ctx.json();
      } catch (error) {
        caught = error;
        throw error;
      }
      return next();
    });

    const response = await post(router, emailBody(4097).body);

    expect(caught).toBeInstanceOf(Error);
    expect(inspect(caught, { depth: 4 })).not.toContain('test-admin-key');
    expect(Object.values(caught as object)).not.toContainEqual(expect.any(Request));
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      ok: false, data: null,
      error: { code: 'SENDFN_PAYLOAD_TOO_LARGE', message: 'Request body exceeds the maximum allowed size of 4096 bytes', retryable: false },
      meta: { requestId: 'req_body_limit', version: 'v0' },
    });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('keeps the answers of the router for other errors', async () => {
    const { router } = setup().create();
    router.use(async () => {
      throw new ForbiddenError('Not from here', 'HOST_FORBIDDEN');
    });

    const forbidden = await post(router, emailBody(4096).body);
    expect(forbidden.status).toBe(403);
    await expect(forbidden.json()).resolves.toEqual({ error: 'Not from here', code: 'HOST_FORBIDDEN' });
    expect((await router.handle(request('', 'declared', 'POST', '/missing'))).status).toBe(404);
    expect((await router.handle(request('', 'declared', 'PUT', '/email'))).status).toBe(405);
  });

  it('answers 400 for a body that router middleware has partly read outside the context', async () => {
    const { create, sendEmail } = setup();
    const { router } = create();
    router.use(async (req: Request, _ctx: any, next: () => Promise<Response>) => {
      const reader = req.body!.getReader();
      await reader.read();
      reader.releaseLock();
      return next();
    });

    const response = await post(router, ' '.repeat(64 * 1024) + emailBody(4096).body, 'stream');

    expect(response.status).toBe(400);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it.each([
    ['/devices?userId=user-1', 'getDevices'],
    ['/events', 'queryEvents'],
  ] as const)('answers 413 for GET %s with a declared body over the limit', async (path, query) => {
    const client = setup(4096).create();
    const run = vi.spyOn(client, query).mockResolvedValue([]);
    const get = (size: number): Promise<Response> => client.router.handle(new Request(`http://localhost${path}`, {
      headers: {
        authorization: 'Bearer test-admin-key',
        'content-length': String(size),
        'x-request-id': 'req_body_limit',
      },
    }));

    const tooLarge = await get(4097);

    expect(tooLarge.status).toBe(413);
    await expect(tooLarge.json()).resolves.toMatchObject({
      error: { code: 'SENDFN_PAYLOAD_TOO_LARGE', retryable: false },
      meta: { requestId: 'req_body_limit' },
    });
    expect(run).not.toHaveBeenCalled();
    expect((await get(4096)).status).toBe(200);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each(['locked', 'partly read'])('keeps the device when the body of the delete is %s', async (state) => {
    const client = setup(4096).create();
    const deactivate = vi.spyOn(client, 'deactivateDevice').mockResolvedValue(undefined);
    const remove = request('x'.repeat(4097), 'stream', 'DELETE', '/devices?token=test-device-token');
    const reader = remove.body!.getReader();
    if (state === 'partly read') {
      await reader.read();
      reader.releaseLock();
    }

    const response = await client.router.handle(remove);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'SENDFN_VALIDATION_ERROR', details: { reason: 'Request body could not be read' } },
      meta: { requestId: 'req_body_limit' },
    });
    expect(deactivate).not.toHaveBeenCalled();
  });

  it.each([
    ['json', 'locked'],
    ['json', 'partly read'],
    ['text', 'locked'],
    ['text', 'partly read'],
    ['formData', 'locked'],
    ['formData', 'partly read'],
  ] as const)('answers 400 in the envelope when middleware calls ctx.%s() on a body that is %s', async (method, state) => {
    const { create, sendEmail } = setup();
    const { router } = create();
    let caught: unknown;
    router.use(async (_req: Request, ctx: any, next: () => Promise<Response>) => {
      await ctx[method]().catch((error: unknown) => {
        caught = error;
        throw error;
      });
      return next();
    });
    const email = request(emailBody(4096).body, 'stream');
    const reader = email.body!.getReader();
    if (state === 'partly read') {
      await reader.read();
      reader.releaseLock();
    }

    const response = await router.handle(email);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      data: null,
      error: {
        code: 'SENDFN_VALIDATION_ERROR',
        message: 'Request body failed validation',
        retryable: false,
        details: { reason: 'Request body could not be read' },
      },
      meta: { requestId: 'req_body_limit', version: 'v0' },
    });
    expect(inspect(caught, { depth: 4 })).not.toContain('test-admin-key');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it.each(['json', 'text', 'formData'] as const)('answers 400 in the envelope when the stream fails while middleware reads it with ctx.%s()', async (method) => {
    const { create, sendEmail } = setup();
    const { router } = create();
    router.use(async (_req: Request, ctx: any, next: () => Promise<Response>) => {
      await ctx[method]();
      return next();
    });
    const broken = new Request('http://localhost/email', {
      method: 'POST',
      headers: request('').headers,
      body: new ReadableStream({ pull: (controller) => controller.error(new Error('test stream failure')) }),
      duplex: 'half',
    } as RequestInit);

    const response = await router.handle(broken);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'SENDFN_VALIDATION_ERROR', details: { reason: 'Request body could not be read' } },
      meta: { requestId: 'req_body_limit' },
    });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('hands middleware the parse error of a body that was read but is not JSON', async () => {
    const { router } = setup().create();
    let caught: unknown;
    router.use(async (_req: Request, ctx: any, next: () => Promise<Response>) => {
      await ctx.json().catch((error: unknown) => { caught = error; });
      return next();
    });

    expect((await post(router, '{"userId":')).status).toBe(400);
    expect(caught).toBeInstanceOf(SyntaxError);
  });

  it('names the body, not the query, when the body of a device delete cannot be read', async () => {
    const { router } = setup().create();
    const remove = (body: string, path: string) => request(body, 'stream', 'DELETE', path);
    const unreadable = remove('x', '/devices?token=test-device-token');
    unreadable.body!.getReader();

    await expect((await router.handle(unreadable)).json()).resolves.toMatchObject({
      error: { message: 'Request body failed validation' },
    });
    await expect((await router.handle(remove('x', '/devices'))).json()).resolves.toMatchObject({
      error: { message: 'Request query failed validation' },
    });
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('refuses a limit of %s at creation', (limit) => {
    const { create, initialize } = setup(limit);

    expect(create).toThrow('`apiConfig.maxBodyBytes` must be a positive whole number of bytes');
    expect(initialize).not.toHaveBeenCalled();
  });
});
