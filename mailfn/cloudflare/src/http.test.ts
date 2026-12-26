import { describe, expect, it } from 'vitest';

import { MailFn, MemoryMailFnObjectStore, MemoryMailFnStore, noOpSecretProtector, type ParsedMessage } from '@mailfn/core';
import { BadRequestError, ForbiddenError, ServiceUnavailableError, TooManyRequestsError, UnauthorizedError } from '@superfunctions/http';
import { createMailFnHttpHandler, createMailFnRouter } from './http.js';

function createTestMailFn(): MailFn {
  return new MailFn({
    store: new MemoryMailFnStore(),
    objects: new MemoryMailFnObjectStore(),
    defaultDomain: 'inbound.example.com',
  });
}

describe('MailFn Cloudflare HTTP API', () => {
  it('serves lifecycle APIs with envelopes, scoped authorization, binary evidence, and CORS', async () => {
    const mailfn = new MailFn({
      store: new MemoryMailFnStore(), objects: new MemoryMailFnObjectStore(), defaultDomain: 'inbound.example.com',
      secretProtector: noOpSecretProtector,
      publicPlatform: { supportEnabled: true, billingEnabled: true },
      mimeParser: { async parse(): Promise<ParsedMessage> {
        return {
          from: [{ address: 'sender@example.com' }], to: [{ address: 'one@inbound.example.com' }], subject: 'Code',
          text: 'Code is 123456', headers: {}, attachments: [{ filename: 'proof.txt', contentType: 'text/plain', content: new TextEncoder().encode('proof') }],
        };
      } },
    });
    const bootstrap = await mailfn.bootstrapProject({ slug: 'api', displayName: 'API' });
    const handler = createMailFnHttpHandler({ mailfn, corsOrigins: ['https://app.example.com'] });
    const request = (path: string, init: RequestInit = {}, token = bootstrap.credential.token) => handler(new Request(`https://mailfn.test${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, Origin: 'https://app.example.com', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
    }));
    const createdResponse = await request('/v1/inboxes', {
      method: 'POST', body: JSON.stringify({ kind: 'expiring', requestedLocalPart: 'one', expirySeconds: 3600, idempotencyKey: 'api-one' }),
    });
    expect(createdResponse.status).toBe(201);
    expect(createdResponse.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example.com');
    const created = (await createdResponse.json() as { data: { inbox: { id: string; address: string }; credential: { token: string } } }).data;
    const actor = await mailfn.authenticate(bootstrap.credential.token);
    const second = await mailfn.createInbox(actor, { projectId: bootstrap.project.id, kind: 'expiring', requestedLocalPart: 'two', expirySeconds: 3600 });
    const secondToken = second.credential.token;
    expect((await request(`/v1/inboxes/${created.inbox.id}`, {}, secondToken)).status).toBe(403);

    const raw = new TextEncoder().encode('Subject: Code\r\n\r\nCode is 123456');
    const message = await mailfn.receiveInbound({ providerDeliveryId: 'api-delivery', envelopeFrom: 'sender@example.com', envelopeTo: created.inbox.address, raw, rawSize: raw.byteLength });
    const scopedToken = created.credential.token;
    const list = await request(`/v1/inboxes/${created.inbox.id}/messages`, {}, scopedToken);
    expect((await list.json() as { data: { items: Array<{ id: string }> } }).data.items[0]?.id).toBe(message.id);
    const evidence = await request(`/v1/inboxes/${created.inbox.id}/messages/${message.id}/raw`, {}, scopedToken);
    expect(evidence.headers.get('Cache-Control')).toBe('private, no-store');
    expect(new TextDecoder().decode(await evidence.arrayBuffer())).toContain('123456');
    const attachmentList = await request(`/v1/inboxes/${created.inbox.id}/messages/${message.id}/attachments`, {}, scopedToken);
    const descriptors = (await attachmentList.json() as { data: Array<{ id: string; filename: string; objectKey?: string }> }).data;
    expect(descriptors).toHaveLength(1);
    expect(descriptors[0]).toMatchObject({ filename: 'proof.txt' });
    expect(descriptors[0]).not.toHaveProperty('objectKey');
    const extraction = await request(`/v1/inboxes/${created.inbox.id}/messages/${message.id}/extract`, {
      method: 'POST', body: JSON.stringify({ type: 'otp' }),
    }, scopedToken);
    expect((await extraction.json() as { data: { value: string; sourceMessageId: string } }).data).toEqual({
      type: 'otp', value: '123456', sourceMessageId: message.id, receivedAt: message.receivedAt, matchedField: 'text',
    });

    expect((await request('/v1/compliance', {
      method: 'PUT',
      body: JSON.stringify({ dataRegion: 'global', retentionLocked: false, exportEnabled: true, deletionSlaHours: 24 }),
    })).status).toBe(200);
    const exported = await request('/v1/compliance/export');
    expect(await exported.json()).toMatchObject({ data: { project: { id: bootstrap.project.id }, messages: [{ id: message.id }] } });

    const supportResponse = await request('/v1/support/cases', {
      method: 'POST', body: JSON.stringify({ subject: 'Help', severity: 'normal', description: 'Review delivery' }),
    });
    const support = (await supportResponse.json() as { data: { id: string } }).data;
    expect((await request(`/v1/support/cases/${support.id}`, {
      method: 'PATCH', body: JSON.stringify({ status: 'resolved' }),
    })).status).toBe(200);
    const abuseResponse = await request('/v1/abuse', {
      method: 'POST', body: JSON.stringify({ kind: 'spam', resourceType: 'message', resourceId: message.id, reason: 'complaint' }),
    });
    const abuse = (await abuseResponse.json() as { data: { id: string } }).data;
    expect((await request(`/v1/abuse/${abuse.id}`, {
      method: 'PATCH', body: JSON.stringify({ status: 'investigating' }),
    })).status).toBe(200);
    expect(await (await request('/v1/abuse')).json()).toMatchObject({ data: [{ id: abuse.id, status: 'investigating' }] });
    expect(await (await request('/v1/reputation')).json()).toMatchObject({
      data: [{ sender: 'sender@example.com', status: 'monitor', score: 70 }],
    });
    expect((await request('/v1/reputation/sender%40example.com', {
      method: 'PUT', body: JSON.stringify({ status: 'block', score: 0, reason: 'operator block' }),
    })).status).toBe(200);
  });

  it('returns typed errors and never reflects credentials', async () => {
    const mailfn = createTestMailFn();
    const router = createMailFnRouter({ mailfn });
    expect(router.getRoutes()).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'GET', path: '/health', meta: { auth: { mode: 'none' } } }),
      expect.objectContaining({ method: 'GET', path: '/v1/inboxes', meta: { auth: { mode: 'bearer' } } }),
    ]));
    const handler = createMailFnHttpHandler({ mailfn });
    const secret = 'not-a-valid-token';
    const response = await handler(new Request('https://mailfn.test/v1/inboxes', { headers: { Authorization: `Bearer ${secret}` } }));
    const body = await response.text();
    expect(response.status).toBe(401);
    expect(body).toContain('MAILFN_UNAUTHORIZED');
    expect(body).not.toContain(secret);
  });

  it.each([
    {
      name: 'unknown route', path: '/v1/not-a-route', status: 404,
      code: 'MAILFN_NOT_FOUND', message: 'Route not found',
    },
    {
      name: 'unsupported method', method: 'PUT', path: '/v1/inboxes/abc', status: 405,
      code: 'MAILFN_VALIDATION_FAILED', message: 'Method not allowed', headerValue: 'GET, PATCH, DELETE',
    },
    {
      name: 'malformed path', method: 'PUT', path: '/v1/inboxes/%', status: 400,
      code: 'MAILFN_VALIDATION_FAILED', message: 'Invalid URL path encoding',
    },
    {
      name: 'bad request', raised: new BadRequestError('private middleware details'), status: 400,
      code: 'MAILFN_VALIDATION_FAILED', message: 'Request rejected',
    },
    {
      name: 'unauthorized', raised: new UnauthorizedError(), status: 401,
      code: 'MAILFN_UNAUTHORIZED', message: 'Authentication required', header: 'WWW-Authenticate',
      headerValue: 'Bearer realm="mailfn"',
    },
    {
      name: 'forbidden', raised: new ForbiddenError(), status: 403,
      code: 'MAILFN_FORBIDDEN', message: 'Forbidden',
    },
    {
      name: 'rate limited', raised: new TooManyRequestsError(), status: 429,
      code: 'MAILFN_RATE_LIMITED', message: 'Too many requests', header: 'Retry-After', headerValue: '1',
    },
    {
      name: 'explicit server error', raised: new ServiceUnavailableError(), status: 503,
      code: 'MAILFN_STORAGE_FAILED', message: 'MailFn request failed',
    },
    {
      name: 'unauthorized from a legacy router copy', status: 401,
      raised: Object.assign(new Error('private middleware details'), { name: 'UnauthorizedError', statusCode: 401 }),
      code: 'MAILFN_UNAUTHORIZED', message: 'Authentication required', header: 'WWW-Authenticate',
      headerValue: 'Bearer realm="mailfn"',
    },
    {
      name: 'forbidden from marked HTTP middleware', status: 403,
      raised: Object.assign(new Error('private middleware details'), { isHttpError: true, statusCode: 403 }),
      code: 'MAILFN_FORBIDDEN', message: 'Forbidden',
    },
    {
      name: 'not found from another router copy', status: 404,
      raised: Object.assign(new Error('private middleware details'), { name: 'NotFoundError', statusCode: 404 }),
      code: 'MAILFN_NOT_FOUND', message: 'Route not found',
    },
    {
      name: 'method not allowed from another router copy', status: 405,
      raised: Object.assign(new Error('private middleware details'), {
        name: 'MethodNotAllowedError', statusCode: 405, allowedMethods: ['GET', 'PATCH'],
      }),
      code: 'MAILFN_VALIDATION_FAILED', message: 'Method not allowed', headerValue: 'GET, PATCH',
    },
    {
      name: 'invalid method metadata from another router copy', status: 405,
      raised: Object.assign(new Error('private middleware details'), {
        name: 'MethodNotAllowedError', statusCode: 405, allowedMethods: ['invalid method'],
      }),
      code: 'MAILFN_VALIDATION_FAILED', message: 'Method not allowed',
    },
    {
      name: 'unreadable method metadata from another router copy', status: 405,
      raised: Object.defineProperty(
        Object.assign(new Error('private middleware details'), { name: 'MethodNotAllowedError', statusCode: 405 }),
        'allowedMethods', { get() { throw new Error('allowed methods unavailable'); } },
      ),
      code: 'MAILFN_VALIDATION_FAILED', message: 'Method not allowed',
    },
    {
      name: 'rate limited from another router copy', status: 429,
      raised: Object.assign(new Error('private middleware details'), { name: 'TooManyRequestsError', statusCode: 429 }),
      code: 'MAILFN_RATE_LIMITED', message: 'Too many requests', header: 'Retry-After', headerValue: '1',
    },
    {
      name: 'unexpected failure', raised: new Error('private middleware details'), status: 500,
      code: 'MAILFN_STORAGE_FAILED', message: 'MailFn request failed', retryable: true,
    },
    {
      name: 'unrecognized error with an HTTP status', status: 500,
      raised: Object.assign(new Error('private middleware details'), { statusCode: 401 }),
      code: 'MAILFN_STORAGE_FAILED', message: 'MailFn request failed', header: 'WWW-Authenticate', retryable: true,
    },
    {
      name: 'marked error with a fractional status', status: 500,
      raised: Object.assign(new Error('private middleware details'), { isHttpError: true, statusCode: 403.5 }),
      code: 'MAILFN_STORAGE_FAILED', message: 'MailFn request failed', retryable: true,
    },
    {
      name: 'unreadable HTTP error metadata', status: 500,
      raised: Object.defineProperty(new Error('private middleware details'), 'isHttpError', {
        get() { throw new Error('metadata unavailable'); },
      }),
      code: 'MAILFN_STORAGE_FAILED', message: 'MailFn request failed', retryable: true,
    },
  ])('returns a MailFn error envelope for $name', async ({
    path = '/health', method = 'GET', raised, status, code, message, header = 'Allow', headerValue = null, retryable = false,
  }) => {
    const router = createMailFnRouter({ mailfn: createTestMailFn() });
    if (raised) router.use(() => { throw raised; });
    const response = await router.handle(new Request(`https://mailfn.test${path}`, { method }));

    expect(response.status).toBe(status);
    expect(response.headers.get(header)).toBe(headerValue);
    await expect(response.json()).resolves.toMatchObject({
      ok: false, data: null, error: { code, message, retryable }, meta: { requestId: expect.any(String) },
    });
  });

  it('keeps the request ID and CORS headers when a path is malformed', async () => {
    const config = { mailfn: createTestMailFn(), corsOrigins: ['https://app.example.com'] };
    const headers = { 'X-Request-Id': 'test-request-id', Origin: 'https://app.example.com' };
    const malformed = () => new Request('https://mailfn.test/v1/inboxes/%E0%A4%A', { headers });
    const responses = [
      await createMailFnRouter(config).handler(malformed()),
      await createMailFnHttpHandler(config)(malformed()),
    ];

    for (const response of responses) {
      expect(response.status).toBe(400);
      expect(response.headers.get('X-Request-Id')).toBe('test-request-id');
      expect(await response.json()).toMatchObject({
        ok: false, error: { code: 'MAILFN_VALIDATION_FAILED', message: 'Invalid URL path encoding' },
        meta: { requestId: 'test-request-id' },
      });
    }
    expect(responses[1].headers.get('Access-Control-Allow-Origin')).toBe('https://app.example.com');
  });

  it('keeps the MailFn envelope when a reused request matches a newly registered route', async () => {
    const router = createMailFnRouter({ mailfn: createTestMailFn() });
    const request = new Request('https://mailfn.test/custom/%E0%A4%A', {
      headers: { 'X-Request-Id': 'test-request-id' },
    });
    expect((await router.handle(request)).status).toBe(404);

    router.addRoute({ method: 'GET', path: '/custom/:id', handler: () => new Response() });
    const response = await router.handle(request);

    expect(response.status).toBe(400);
    expect(response.headers.get('X-Request-Id')).toBe('test-request-id');
    await expect(response.json()).resolves.toMatchObject({
      ok: false, error: { code: 'MAILFN_VALIDATION_FAILED', message: 'Invalid URL path encoding' },
      meta: { requestId: 'test-request-id' },
    });
  });

  it('returns a custom streaming 400 without waiting for its body', async () => {
    const router = createMailFnRouter({ mailfn: createTestMailFn() });
    let finish = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        finish = () => {
          controller.enqueue(new TextEncoder().encode('{"code":"INVALID_PATH_ENCODING"}'));
          controller.close();
        };
      },
    });
    const custom = new Response(body, { status: 400 });
    router.addRoute({ method: 'GET', path: '/custom', handler: () => custom });

    // The body is still open here, so reading it before returning would never settle.
    const response = await router.handle(new Request('https://mailfn.test/custom'));
    expect(response).toBe(custom);
    finish();
    await expect(response.json()).resolves.toEqual({ code: 'INVALID_PATH_ENCODING' });
  });

  it('returns 413 in the MailFn envelope for a body over the router limit', async () => {
    const mailfn = createTestMailFn();
    const { credential } = await mailfn.bootstrapProject({ slug: 'body-limit', displayName: 'Body Limit' });
    const response = await createMailFnRouter({ mailfn }).handle(new Request('https://mailfn.test/v1/inboxes', {
      method: 'POST',
      headers: { Authorization: `Bearer ${credential.token}`, 'Content-Type': 'application/json', 'X-Request-Id': 'test-request-id' },
      body: JSON.stringify({ padding: 'x'.repeat(1024 * 1024) }),
    }));

    expect(response.status).toBe(413);
    expect(response.headers.get('X-Request-Id')).toBe('test-request-id');
    await expect(response.json()).resolves.toMatchObject({
      ok: false, error: { code: 'MAILFN_VALIDATION_FAILED', message: 'Request rejected' },
    });
  });

  it('lets token-manage-only credentials revoke inbox tokens without inbox-read scope', async () => {
    const mailfn = createTestMailFn();
    const bootstrap = await mailfn.bootstrapProject({ slug: 'token-manager', displayName: 'Token Manager' });
    const admin = await mailfn.authenticate(bootstrap.credential.token);
    const first = await mailfn.createInbox(admin, {
      projectId: bootstrap.project.id, kind: 'expiring', requestedLocalPart: 'managed', expirySeconds: 3_600,
    });
    const second = await mailfn.createInbox(admin, {
      projectId: bootstrap.project.id, kind: 'expiring', requestedLocalPart: 'other', expirySeconds: 3_600,
    });
    const manager = await mailfn.createCredential(admin, {
      projectId: bootstrap.project.id, permissions: ['token:manage'],
    });
    const handler = createMailFnHttpHandler({ mailfn });
    const request = (path: string, init: RequestInit = {}) => handler(new Request(`https://mailfn.test${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${manager.token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
    }));
    const createResponse = await request(`/v1/inboxes/${first.inbox.id}/tokens`, {
      method: 'POST', body: JSON.stringify({ permissions: ['token:manage'] }),
    });
    expect(createResponse.status).toBe(201);
    const created = (await createResponse.json() as { data: { credential: { id: string } } }).data;

    expect((await request(`/v1/inboxes/${second.inbox.id}/tokens/${created.credential.id}`, { method: 'DELETE' })).status).toBe(404);
    const revokeResponse = await request(`/v1/inboxes/${first.inbox.id}/tokens/${created.credential.id}`, { method: 'DELETE' });
    expect(revokeResponse.status).toBe(200);
    await expect(revokeResponse.json()).resolves.toMatchObject({ data: { id: created.credential.id, status: 'revoked' } });
  });
});
