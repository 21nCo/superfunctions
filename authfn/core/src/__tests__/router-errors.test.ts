import { memoryAdapter } from '@superfunctions/db/testing';
import { NotFoundError, type Route } from '@superfunctions/http';
import { toExpress } from '@superfunctions/http-express';
import express from 'express';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { authfn } from '../index.js';

const authApp = authfn({ namespace: 'authfn', plugins: [] });

function makeServer(options: Partial<Parameters<typeof authApp.createServer>[0]> = {}) {
  return authApp.createServer({ database: memoryAdapter({ debug: false }), ...options });
}

describe('AuthFn router errors', () => {
  it.each([
    ['GET', '/auth/nope', 404, 'AUTHFN_NOT_FOUND', 'Route not found', []],
    ['GET', '/nope', 404, 'AUTHFN_NOT_FOUND', 'Route not found', []],
    ['DELETE', '/auth/session', 405, 'AUTHFN_METHOD_NOT_ALLOWED', 'Method not allowed', ['GET']],
    ['POST', '/auth/account', 405, 'AUTHFN_METHOD_NOT_ALLOWED', 'Method not allowed', ['DELETE', 'GET']]
  ])('returns a non-retryable response to %s %s', async (method, path, status, code, message, allowed) => {
    const emit = vi.fn();
    const auth = makeServer({ observability: { events: { emit } } });
    const requestId = 'test-route-request';
    const response = await auth.router.handler(new Request(`https://example.com${path}`, {
      method,
      headers: { 'x-request-id': requestId }
    }));

    expect(response.status).toBe(status);
    expect(response.headers.get('x-request-id')).toBe(requestId);
    expect(response.headers.get('allow')?.split(/,\s*/).sort() ?? []).toEqual(allowed);
    expect(await response.json()).toEqual({
      ok: false,
      error: { code, message, retryable: false },
      requestId
    });
    expect(emit).not.toHaveBeenCalled();
  });

  it.each([new Error('Test handler failed'), new NotFoundError('Test handler resource missing')])(
    'returns the internal error envelope when a matched handler throws %s',
    async (error) => {
      const auth = makeServer();
      auth.router.addRoute({
        method: 'GET',
        path: '/test-failure',
        handler() { throw error; }
      });

      const response = await auth.router.handler(new Request('https://example.com/auth/test-failure'));

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        ok: false,
        error: { code: 'AUTHFN_INTERNAL_ERROR', message: 'Internal authfn error', retryable: true },
        requestId: response.headers.get('x-request-id')
      });
    }
  );

  it('preserves the 500 response and event when matched route setup throws', async () => {
    const emit = vi.fn();
    const auth = makeServer({ observability: { events: { emit } } });
    auth.router.addRoute({
      method: 'GET',
      path: '/test-setup-failure',
      get middleware(): never { throw new NotFoundError('Test middleware setup failed'); },
      handler: () => new Response()
    });

    const response = await auth.router.handler(new Request('https://example.com/auth/test-setup-failure'));

    expect(response.status).toBe(500);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'authfn.request.failed', outcome: 'error' }));
  });

  it('preserves an in-flight handler failure when the route method changes', async () => {
    const auth = makeServer();
    const route: Route = {
      method: 'GET',
      path: '/test-failure',
      async handler() {
        await Promise.resolve();
        throw new NotFoundError('Test handler resource missing');
      }
    };
    auth.router.addRoute(route);

    const request = new Request('https://example.com/auth/test-failure');
    const inFlight = auth.router.handle(request);
    route.method = 'POST';
    const miss = await auth.router.handler(request);
    const response = await inFlight;

    expect(miss.status).toBe(405);
    expect(miss.headers.get('allow')).toBe('POST');
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: { code: 'AUTHFN_INTERNAL_ERROR' } });
  });

  it.each([
    { mount: '/', basePath: undefined, url: '/auth/session' },
    { mount: '/api/auth', basePath: '/', url: '/api/auth/session' }
  ])('serves $url from the documented Express mount', async ({ mount, basePath, url }) => {
    const app = express();
    const auth = authfn({ ...authApp.config, basePath })
      .createServer({ database: memoryAdapter({ debug: false }) });
    const authBody = express.raw({ type: ['application/json', 'application/x-www-form-urlencoded'] });
    app.use(mount, authBody, toExpress(auth.router));

    const response = await supertest(app).get(url).expect(200);

    expect(response.body).toEqual({
      ok: true,
      data: { session: null },
      requestId: response.headers['x-request-id']
    });
  });
});
