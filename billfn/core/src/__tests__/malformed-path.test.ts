import { beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryAdapter } from '@superfunctions/db/testing';
import type { Route, RouterOptions } from '@superfunctions/http';
import { createBillFn } from '../index.js';

// `onError`: the workspace's shared router as it is, which passes a decoding failure to onError.
// `plain 400`: a stand-in for a shared router that answers the failure itself, before middleware and onError.
const sharedRouter = vi.hoisted(() => ({ answersMalformedPaths: false, plain400s: 0 }));

vi.mock('@superfunctions/http', async (importOriginal) => {
  const http = await importOriginal<typeof import('@superfunctions/http')>();
  return {
    ...http,
    createRouter: (options: RouterOptions) => {
      const router = http.createRouter(options);
      if (!sharedRouter.answersMalformedPaths) {
        return router;
      }
      const route = router.handle;
      const handle = async (request: Request) => {
        try {
          const { pathname } = new URL(request.url);
          // The request's own method first; after a miss every route, as the router does to tell a 404 from a 405.
          // Each route gets a router of its own, because match() stops at the first route that fits.
          if (!router.match(request.method, pathname)) {
            router.getRoutes().forEach((entry) =>
              http.createRouter({ basePath: options.basePath, routes: [entry] }).match(entry.method, pathname)
            );
          }
        } catch {
          sharedRouter.plain400s += 1;
          return Response.json({ error: 'Invalid path encoding', code: 'INVALID_PATH_ENCODING' }, { status: 400 });
        }
        return route(request);
      };
      return Object.assign(router, { handle, handler: handle });
    }
  };
});

const MALFORMED = '%E0%A4%A';

function setup(route?: Partial<Route>) {
  const { router } = createBillFn({ db: memoryAdapter({ debug: false }), catalog: { plans: [] } });
  if (route) {
    router.addRoute({ method: 'GET', path: '/test/:value', handler: () => new Response(), ...route });
  }
  return (method: string, path: string, entry: 'handle' | 'handler' = 'handle') =>
    router[entry](new Request(`https://billfn.example.test/billfn${path}`, { method }));
}

describe.each([
  ['onError', false],
  ['plain 400', true]
])('a path that cannot be decoded (shared router: %s)', (_name, answersMalformedPaths) => {
  beforeEach(() => {
    sharedRouter.answersMalformedPaths = answersMalformedPaths;
    sharedRouter.plain400s = 0;
  });

  it.each([
    ['POST', `/webhooks/${MALFORMED}`, 'handle'],
    ['POST', `/webhooks/${MALFORMED}`, 'handler'],
    ['GET', `/webhooks/${MALFORMED}`, 'handle'],
    ['GET', `/ops/reconciliation/jobs/${MALFORMED}`, 'handle'],
    ['POST', `/ops/reconciliation/jobs/${MALFORMED}/run`, 'handle']
  ] as const)('answers %s %s (%s) with a BillFn 400', async (method, path, entry) => {
    const response = await setup()(method, path, entry);

    expect(sharedRouter.plain400s).toBe(answersMalformedPaths ? 1 : 0);
    expect(response.status).toBe(400);
    expect(response.headers.get('content-type')).toBe('application/json');
    const text = await response.text();
    expect(text).not.toContain(MALFORMED);
    expect(JSON.parse(text)).toEqual({
      ok: false,
      meta: { timestamp: expect.any(String) },
      error: {
        code: 'BILLFN_VALIDATION_ERROR',
        message: 'The request path is not correctly encoded',
        status: 400,
        retryable: false
      }
    });
  });

  // decodeParams: false lets a handler see a path that cannot be decoded.
  it.each([
    ['well-formed', undefined],
    [MALFORMED, false]
  ])('keeps a URIError thrown by a handler a server error (%s)', async (value, decodeParams) => {
    const call = setup({
      decodeParams,
      handler: () => {
        throw new URIError('Test handler error');
      }
    });

    const response = await call('GET', `/test/${value}`);

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: { code: 'BILLFN_INTERNAL_ERROR' } });
  });

  it.each([
    ['well-formed', undefined],
    [MALFORMED, false]
  ])("keeps a handler's own 400 (%s)", async (value, decodeParams) => {
    const call = setup({ decodeParams, handler: () => new Response('test handler body', { status: 400 }) });

    const response = await call('GET', `/test/${value}`);

    expect(response.status).toBe(400);
    expect(await response.text()).toBe('test handler body');
  });

  it('judges a request again each time it is handled', async () => {
    const { router } = createBillFn({ db: memoryAdapter({ debug: false }), catalog: { plans: [] } });
    const route: Route = {
      method: 'GET',
      path: '/test/:value',
      decodeParams: false,
      handler: () => new Response('test handler body', { status: 400 })
    };
    router.addRoute(route);
    const request = new Request(`https://billfn.example.test/billfn/test/${MALFORMED}`);

    const fromHandler = await router.handle(request);
    route.decodeParams = true;
    const fromRouter = await router.handle(request);

    expect(await fromHandler.text()).toBe('test handler body');
    expect(fromRouter.status).toBe(400);
    expect(await fromRouter.json()).toMatchObject({ error: { code: 'BILLFN_VALIDATION_ERROR' } });
  });

  it('reaches a handler that takes the raw path when another method decodes it', async () => {
    const { router } = createBillFn({ db: memoryAdapter({ debug: false }), catalog: { plans: [] } });
    const path = '/test/:value';
    router.addRoute({ method: 'POST', path, handler: () => new Response() });
    router.addRoute({ method: 'GET', path, decodeParams: false, handler: () => new Response('test handler body') });

    const response = await router.handle(new Request(`https://billfn.example.test/billfn/test/${MALFORMED}`));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('test handler body');
  });

  it('answers a method miss with a BillFn 400 when only a later route decodes the path', async () => {
    const { router } = createBillFn({ db: memoryAdapter({ debug: false }), catalog: { plans: [] } });
    const path = '/test/:value';
    router.addRoute({ method: 'GET', path, decodeParams: false, handler: () => new Response() });
    router.addRoute({ method: 'GET', path, handler: () => new Response() });

    const response = await router.handle(
      new Request(`https://billfn.example.test/billfn/test/${MALFORMED}`, { method: 'POST' })
    );

    expect(sharedRouter.plain400s).toBe(answersMalformedPaths ? 1 : 0);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'BILLFN_VALIDATION_ERROR' } });
  });

  it('leaves an unknown route with a malformed path as it was', async () => {
    const call = setup();

    const malformed = await call('GET', `/unknown/${MALFORMED}`);
    const wellFormed = await call('GET', '/unknown/value');

    expect(malformed.status).toBe(wellFormed.status);
    expect((await malformed.json()).error).toEqual((await wellFormed.json()).error);
  });

  it('passes a valid encoded provider name to the handler', async () => {
    const response = await setup()('POST', '/webhooks/test%20provider');

    expect(await response.text()).toContain('test provider');
  });
});
