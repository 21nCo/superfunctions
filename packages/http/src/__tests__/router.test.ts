import { describe, it, expect, vi } from 'vitest';
import { createRouter } from '../router.js';
import { MethodNotAllowedError, NotFoundError, RouterError, UnauthorizedError } from '../errors.js';
import type { RouterOptions } from '../index.js';

describe('createRouter', () => {
  it('should handle GET request', async () => {
    const router = createRouter({
      routes: [
        {
          method: 'GET',
          path: '/hello',
          handler: async () => Response.json({ message: 'Hello' }),
        },
      ],
    });

    const req = new Request('http://localhost/hello');
    const res = await router.handle(req);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ message: 'Hello' });
  });

  it('should extract path params', async () => {
    const router = createRouter({
      routes: [
        {
          method: 'GET',
          path: '/users/:id',
          handler: async (req, ctx) => {
            return Response.json({ id: ctx.params.id });
          },
        },
      ],
    });

    const req = new Request('http://localhost/users/123');
    const res = await router.handle(req);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: '123' });
  });

  it('should handle multiple path params', async () => {
    const router = createRouter({
      routes: [
        {
          method: 'GET',
          path: '/posts/:postId/comments/:commentId',
          handler: async (req, ctx) => {
            return Response.json({
              postId: ctx.params.postId,
              commentId: ctx.params.commentId,
            });
          },
        },
      ],
    });

    const req = new Request('http://localhost/posts/456/comments/789');
    const res = await router.handle(req);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ postId: '456', commentId: '789' });
  });

  it.each([
    ['GET', false],
    ['GET', true],
    ['POST', false],
  ] as const)('returns 400 for malformed path parameters (%s, custom error handler: %s)', async (method, customErrorHandler) => {
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onError = vi.fn(() => Response.json({ error: 'Internal Server Error' }, { status: 500 }));
    const onRouteMiss = vi.fn(() => new Response(null, { status: 404 }));
    const handler = vi.fn(() => new Response());
    const router = createRouter({
      onError: customErrorHandler ? onError : undefined,
      onRouteMiss,
      routes: [{ method: 'GET', path: '/users/:id', handler }],
    });

    try {
      const res = await router.handle(new Request('http://localhost/users/%E0%A4%A', { method }));

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toEqual({
        error: 'Invalid path encoding',
        code: 'INVALID_PATH_ENCODING',
      });
      expect(logError).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(onRouteMiss).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
    } finally {
      logError.mockRestore();
    }
  });

  it.each([
    { segment: 'Ada%20Lovelace', decodeParams: undefined, expected: 'Ada Lovelace' },
    { segment: 'caf%C3%A9', decodeParams: undefined, expected: 'café' },
    { segment: '%E0%A4%A', decodeParams: false, expected: '%E0%A4%A' },
  ])('dispatches a route with path segment $segment', async ({ segment, decodeParams, expected }) => {
    const router = createRouter({
      routes: [{
        method: 'GET',
        path: '/users/:id',
        decodeParams,
        handler: (_req, ctx) => Response.json({ id: ctx.params.id }),
      }],
    });

    const res = await router.handle(new Request(`http://localhost/users/${segment}`));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ id: expected });
  });

  it('passes a URIError from a handler through the normal error path', async () => {
    const error = new URIError('Test handler error');
    const onError = vi.fn(() => new Response(null, { status: 500 }));
    const router = createRouter({
      onError,
      routes: [{ method: 'GET', path: '/', handler: () => { throw error; } }],
    });
    const request = new Request('http://localhost/');

    expect((await router.handle(request)).status).toBe(500);
    expect(onError).toHaveBeenCalledWith(error, request);
  });

  it('passes a URIError from route configuration through the normal error path', async () => {
    const error = new URIError('Test route configuration error');
    const onError = vi.fn(() => new Response(null, { status: 500 }));
    const router = createRouter({
      onError,
      routes: [{
        method: 'GET',
        path: '/users/:id',
        get decodeParams(): boolean { throw error; },
        handler: () => new Response(),
      }],
    });
    const request = new Request('http://localhost/users/123');

    expect((await router.handle(request)).status).toBe(500);
    expect(onError).toHaveBeenCalledWith(error, request);
  });

  it('should return 404 for unmatched routes', async () => {
    const router = createRouter({
      routes: [
        {
          method: 'GET',
          path: '/hello',
          handler: async () => Response.json({ message: 'Hello' }),
        },
      ],
    });

    const req = new Request('http://localhost/goodbye');
    const res = await router.handle(req);

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toContain('Route not found');
  });

  it('should execute middleware chain', async () => {
    const calls: string[] = [];

    const mw1 = async (req: Request, ctx: any, next: () => Promise<Response>) => {
      calls.push('mw1-before');
      const res = await next();
      calls.push('mw1-after');
      return res;
    };

    const mw2 = async (req: Request, ctx: any, next: () => Promise<Response>) => {
      calls.push('mw2-before');
      const res = await next();
      calls.push('mw2-after');
      return res;
    };

    const router = createRouter({
      middleware: [mw1, mw2],
      routes: [
        {
          method: 'GET',
          path: '/',
          handler: async () => {
            calls.push('handler');
            return Response.json({});
          },
        },
      ],
    });

    await router.handle(new Request('http://localhost/'));

    expect(calls).toEqual(['mw1-before', 'mw2-before', 'handler', 'mw2-after', 'mw1-after']);
  });

  it('should allow middleware to short-circuit', async () => {
    const authMiddleware = async (req: Request, ctx: any, next: () => Promise<Response>) => {
      const token = req.headers.get('Authorization');
      if (!token) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      return next();
    };

    const router = createRouter({
      middleware: [authMiddleware],
      routes: [
        {
          method: 'GET',
          path: '/protected',
          handler: async () => Response.json({ data: 'secret' }),
        },
      ],
    });

    const req = new Request('http://localhost/protected');
    const res = await router.handle(req);

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('should handle custom context', async () => {
    interface MyContext {
      user: { id: string; name: string };
    }

    const router = createRouter<MyContext>({
      context: { user: { id: '1', name: 'Alice' } },
      routes: [
        {
          method: 'GET',
          path: '/me',
          handler: async (req, ctx) => {
            return Response.json({ user: ctx.user });
          },
        },
      ],
    });

    const req = new Request('http://localhost/me');
    const res = await router.handle(req);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user: { id: '1', name: 'Alice' } });
  });

  it('should handle context factory', async () => {
    const router = createRouter({
      context: async (req) => {
        return { timestamp: Date.now() };
      },
      routes: [
        {
          method: 'GET',
          path: '/time',
          handler: async (req, ctx) => {
            return Response.json({ timestamp: ctx.timestamp });
          },
        },
      ],
    });

    const req = new Request('http://localhost/time');
    const res = await router.handle(req);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.timestamp).toBeGreaterThan(0);
  });

  it('should handle custom error handler', async () => {
    const router = createRouter({
      routes: [
        {
          method: 'GET',
          path: '/error',
          handler: async () => {
            throw new Error('Something went wrong');
          },
        },
      ],
      onError: (error, req) => {
        return Response.json({ customError: error.message }, { status: 500 });
      },
    });

    const req = new Request('http://localhost/error');
    const res = await router.handle(req);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ customError: 'Something went wrong' });
  });

  it('should handle RouterError with status code', async () => {
    const router = createRouter({
      routes: [
        {
          method: 'GET',
          path: '/unauthorized',
          handler: async () => {
            throw new UnauthorizedError('Invalid token');
          },
        },
      ],
    });

    const req = new Request('http://localhost/unauthorized');
    const res = await router.handle(req);

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBe('Invalid token');
  });

  it('should support base path', async () => {
    const router = createRouter({
      basePath: '/api/v1',
      routes: [
        {
          method: 'GET',
          path: '/users',
          handler: async () => Response.json({ users: [] }),
        },
      ],
    });

    const req = new Request('http://localhost/api/v1/users');
    const res = await router.handle(req);

    expect(res.status).toBe(200);
  });

  it('should parse query parameters', async () => {
    const router = createRouter({
      routes: [
        {
          method: 'GET',
          path: '/search',
          handler: async (req, ctx) => {
            return Response.json({
              q: ctx.query.get('q'),
              page: ctx.query.get('page'),
            });
          },
        },
      ],
    });

    const req = new Request('http://localhost/search?q=test&page=2');
    const res = await router.handle(req);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ q: 'test', page: '2' });
  });

  it('should handle POST with JSON body', async () => {
    const router = createRouter({
      routes: [
        {
          method: 'POST',
          path: '/users',
          handler: async (req, ctx) => {
            const data = await ctx.json();
            return Response.json({ created: data }, { status: 201 });
          },
        },
      ],
    });

    const req = new Request('http://localhost/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Bob', email: 'bob@example.com' }),
    });

    const res = await router.handle(req);

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      created: { name: 'Bob', email: 'bob@example.com' },
    });
  });

  it('should allow dynamic route addition', () => {
    const router = createRouter({
      routes: [],
    });

    router.addRoute({
      method: 'GET',
      path: '/dynamic',
      handler: async () => Response.json({ dynamic: true }),
    });

    expect(router.getRoutes()).toHaveLength(1);
    expect(router.getRoutes()[0].path).toBe('/dynamic');
  });

  it('should allow dynamic middleware addition', () => {
    const router = createRouter({
      routes: [
        {
          method: 'GET',
          path: '/',
          handler: async () => Response.json({}),
        },
      ],
    });

    const calls: string[] = [];
    router.use(async (req, ctx, next) => {
      calls.push('dynamic-mw');
      return next();
    });

    // Note: This test just verifies the API works, actual execution would need a request
  });

  it('should handle route-specific middleware', async () => {
    const calls: string[] = [];

    const routeMw = async (req: Request, ctx: any, next: () => Promise<Response>) => {
      calls.push('route-mw');
      return next();
    };

    const router = createRouter({
      routes: [
        {
          method: 'GET',
          path: '/protected',
          middleware: [routeMw],
          handler: async () => {
            calls.push('handler');
            return Response.json({});
          },
        },
      ],
    });

    await router.handle(new Request('http://localhost/protected'));

    expect(calls).toContain('route-mw');
    expect(calls).toContain('handler');
  });

  it('returns 405 with an Allow header when the path exists under another method', async () => {
    const router = createRouter({
      routes: [
        { method: 'GET', path: '/users/:id', handler: async () => Response.json({}) },
        { method: 'DELETE', path: '/users/:id', handler: async () => new Response(null, { status: 204 }) },
      ],
    });

    const res = await router.handle(
      new Request('http://localhost/users/1', { method: 'POST' })
    );

    expect(res.status).toBe(405);
    const allow = res.headers.get('Allow') ?? '';
    expect(allow.split(', ').sort()).toEqual(['DELETE', 'GET']);
  });

  it('routes 405 errors through onError while preserving the Allow header', async () => {
    const onError = vi.fn(async (error: Error) =>
      Response.json({ name: error.name }, { status: 405 })
    );
    const router = createRouter({
      routes: [{ method: 'GET', path: '/users', handler: async () => Response.json({}) }],
      onError,
    });

    const res = await router.handle(
      new Request('http://localhost/users', { method: 'POST' })
    );

    expect(onError).toHaveBeenCalledOnce();
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('GET');
  });

  it('preserves immutable onError responses when adding the Allow header', async () => {
    const router = createRouter({
      routes: [{ method: 'GET', path: '/users', handler: async () => Response.json({}) }],
      onError: async () => Response.redirect('https://example.com/method-error', 302),
    });

    const res = await router.handle(
      new Request('http://localhost/users', { method: 'POST' })
    );

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://example.com/method-error');
    expect(res.headers.get('Allow')).toBe('GET');
  });

  it('reports dispatch misses separately from errors thrown during lookup', async () => {
    const missing = new Request('http://localhost/missing');
    const unsupported = new Request('http://localhost/users', { method: 'POST' });
    const lookupError = new NotFoundError('Route not found: GET /missing');
    let failLookup = false;
    const onError = vi.fn(() => new Response(null, { status: 500 }));
    const onRouteMiss = vi.fn<NonNullable<RouterOptions['onRouteMiss']>>((error) =>
      new Response(null, { status: error instanceof RouterError ? error.statusCode : 500 })
    );
    const router = createRouter({
      routes: [{
        get method(): 'GET' {
          if (failLookup) throw lookupError;
          return 'GET';
        },
        path: '/users',
        handler: () => Response.json({}),
      }],
      onError,
      onRouteMiss,
    });

    expect((await router.handle(missing)).status).toBe(404);
    expect(onRouteMiss).toHaveBeenNthCalledWith(1, expect.any(NotFoundError), missing, 'not-found');
    expect(onRouteMiss.mock.calls[0]?.[0].message).toBe(lookupError.message);

    const response = await router.handle(unsupported);
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET');
    expect(onRouteMiss).toHaveBeenNthCalledWith(2, expect.any(MethodNotAllowedError), unsupported, 'method-not-allowed');
    expect(onError).not.toHaveBeenCalled();

    failLookup = true;
    expect((await router.handle(missing)).status).toBe(500);
    expect(onError).toHaveBeenCalledExactlyOnceWith(lookupError, missing);
    expect(onRouteMiss).toHaveBeenCalledTimes(2);
  });

  it('keeps the two-argument onError contract for misses when onRouteMiss is absent', async () => {
    const onError = vi.fn((error: Error, _request: Request, status = 404) =>
      Response.json({ error: error.message }, { status })
    );
    const router = createRouter({ routes: [], onError });
    const request = new Request('http://localhost/missing');

    const response = await router.handle(request);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'Route not found: GET /missing' });
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(NotFoundError), request);
  });

  it('maps HTTP-shaped handler errors without exposing unknown exceptions', async () => {
    const router = createRouter({
      routes: [{
        method: 'GET',
        path: '/protected',
        handler: async () => {
          throw Object.assign(new Error('Authentication required'), {
            isHttpError: true,
            code: 'AUTHENTICATION_FAILED',
            statusCode: 401,
          });
        },
      }],
    });

    const res = await router.handle(new Request('http://localhost/protected'));
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({
      error: 'Authentication required',
      code: 'AUTHENTICATION_FAILED',
    });
  });

  it('redacts arbitrary errors even when they contain HTTP-shaped metadata', async () => {
    const router = createRouter({
      routes: [{
        method: 'GET',
        path: '/upstream',
        handler: async () => {
          throw Object.assign(new Error('private upstream details'), {
            code: 'UPSTREAM_FAILURE',
            statusCode: 500,
          });
        },
      }],
    });

    const res = await router.handle(new Request('http://localhost/upstream'));
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ error: 'Internal Server Error' });
  });

  it('still returns 404 for a genuinely unknown path', async () => {
    const router = createRouter({
      routes: [{ method: 'GET', path: '/users', handler: async () => Response.json({}) }],
    });

    const res = await router.handle(
      new Request('http://localhost/nope', { method: 'POST' })
    );
    expect(res.status).toBe(404);
  });

  it('rejects request bodies exceeding maxBodyBytes via Content-Length', async () => {
    const router = createRouter({
      maxBodyBytes: 10,
      routes: [
        {
          method: 'POST',
          path: '/echo',
          handler: async (_req, ctx) => Response.json(await ctx.json()),
        },
      ],
    });

    const res = await router.handle(
      new Request('http://localhost/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value: 'this is definitely more than ten bytes' }),
      })
    );

    expect(res.status).toBe(413);
  });

  it.each([
    { size: 1024 * 1024, maxBodyBytes: undefined, status: 200 },
    { size: 1024 * 1024 + 1, maxBodyBytes: undefined, status: 413 },
    { size: 2 * 1024 * 1024, maxBodyBytes: 5_000_000, status: 200 },
  ])('handles a $size-byte JSON body with maxBodyBytes $maxBodyBytes', async ({ size, maxBodyBytes, status }) => {
    const router = createRouter({
      maxBodyBytes,
      routes: [{
        method: 'POST',
        path: '/echo',
        handler: async (_req, ctx) => {
          const { value } = await ctx.json<{ value: string }>();
          return Response.json({ length: value.length });
        },
      }],
    });
    const valueLength = size - '{"value":""}'.length;
    const request = new Request('http://localhost/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: 'a'.repeat(valueLength) }),
    });

    const res = await router.handle(request);

    expect(res.status).toBe(status);
    if (status === 200) {
      await expect(res.json()).resolves.toEqual({ length: valueLength });
    } else {
      await expect(res.json()).resolves.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
    }
  });

  it('keeps the native body rejection when a request has already been read', async () => {
    const onError = vi.fn(() => new Response(null, { status: 500 }));
    const router = createRouter({
      onError,
      routes: [{ method: 'POST', path: '/', handler: async (_req, ctx) => new Response(await ctx.text()) }],
    });
    const request = new Request('http://localhost/', { method: 'POST', body: 'test body' });
    const reader = request.body!.getReader();
    try {
      expect((await reader.read()).done).toBe(false);
    } finally {
      reader.releaseLock();
    }
    expect(request.bodyUsed).toBe(true);

    expect((await router.handle(request)).status).toBe(500);
    expect(onError).toHaveBeenCalledWith(expect.any(TypeError), request);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5])(
    'rejects invalid maxBodyBytes configuration: %s',
    (maxBodyBytes) => {
      expect(() => createRouter({ maxBodyBytes, routes: [] })).toThrow(
        'maxBodyBytes must be a non-negative integer'
      );
    }
  );

  it('preserves Request.json rejection semantics for an empty bounded body', async () => {
    const onError = vi.fn(async () => Response.json({ invalid: true }, { status: 400 }));
    const router = createRouter({
      maxBodyBytes: 1024,
      onError,
      routes: [{
        method: 'POST',
        path: '/json',
        handler: async (_request, ctx) => Response.json(await ctx.json()),
      }],
    });

    const res = await router.handle(new Request('http://localhost/json', { method: 'POST' }));

    expect(res.status).toBe(400);
    expect(onError).toHaveBeenCalledOnce();
  });

  it('accepts request bodies within maxBodyBytes', async () => {
    const router = createRouter({
      maxBodyBytes: 1024,
      routes: [
        {
          method: 'POST',
          path: '/echo',
          handler: async (_req, ctx) => Response.json(await ctx.json()),
        },
      ],
    });

    const res = await router.handle(
      new Request('http://localhost/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      })
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('cancels a streaming body as soon as maxBodyBytes is exceeded', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"value":"too large"}'));
      },
      cancel,
    });
    const router = createRouter({
      maxBodyBytes: 10,
      routes: [
        {
          method: 'POST',
          path: '/echo',
          handler: async (_req, ctx) => Response.json(await ctx.json()),
        },
      ],
    });

    const res = await router.handle(
      new Request('http://localhost/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        duplex: 'half',
      } as RequestInit & { duplex: 'half' })
    );

    expect(res.status).toBe(413);
    expect(cancel).toHaveBeenCalledWith('PAYLOAD_TOO_LARGE');
  });

  it('enforces maxBodyBytes for streamed multipart form data', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            '--boundary\r\nContent-Disposition: form-data; name="value"\r\n\r\ntoo large\r\n'
          )
        );
      },
      cancel,
    });
    const router = createRouter({
      maxBodyBytes: 16,
      routes: [
        {
          method: 'POST',
          path: '/form',
          handler: async (_req, ctx) => {
            const form = await ctx.formData();
            return Response.json({ value: form.get('value') });
          },
        },
      ],
    });

    const res = await router.handle(
      new Request('http://localhost/form', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=boundary' },
        body,
        duplex: 'half',
      } as RequestInit & { duplex: 'half' })
    );

    expect(res.status).toBe(413);
    expect(cancel).toHaveBeenCalledWith('PAYLOAD_TOO_LARGE');
  });

  it('preserves binary multipart fields while enforcing maxBodyBytes', async () => {
    const form = new FormData();
    form.set('note', 'hello');
    form.set('file', new Blob([new Uint8Array([0, 255, 1, 128])]), 'bytes.bin');
    const router = createRouter({
      maxBodyBytes: 4096,
      routes: [
        {
          method: 'POST',
          path: '/form',
          handler: async (_req, ctx) => {
            const parsed = await ctx.formData();
            const file = parsed.get('file');
            return Response.json({
              note: parsed.get('note'),
              bytes: file instanceof Blob ? [...new Uint8Array(await file.arrayBuffer())] : null,
            });
          },
        },
      ],
    });

    const res = await router.handle(
      new Request('http://localhost/form', { method: 'POST', body: form })
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ note: 'hello', bytes: [0, 255, 1, 128] });
  });
});
