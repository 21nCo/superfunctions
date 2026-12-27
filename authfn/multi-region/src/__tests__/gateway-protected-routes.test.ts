import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthFnConfigError, AuthFnError } from 'authfn';
import {
  createAuthFnCanonicalGateway,
  createInMemoryAuthFnPlacementDirectory,
  type AuthFnGatewayProtectedRoutesOptions
} from '../index.js';

const AUTHORITY = 'https://account.example.com';
const UNAVAILABLE = { code: 'AUTHFN_BACKEND_UNAVAILABLE', message: 'The backend did not return a usable response' };
const CREDENTIAL = ['Bearer', 'test-api-token'].join(' ');
const NOTES = { path: '/v1/notes/**', backend: 'notes' };
const BILLING = { path: '/v1/billing/*', methods: ['GET', 'POST'], backend: 'billing' };

interface Received { backend: string; method: string; url: string; headers: IncomingHttpHeaders; body: string }

let received: Received[];
let cells: string[];
let events: { type: string; metadata?: Record<string, unknown> }[];
let origins: Record<'notes' | 'billing', string>;
let servers: (Server | TcpServer)[];

/** Listens on a free local port the system picks. */
async function listen(server: Server | TcpServer): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A backend that records what it receives. */
function startBackend(backend: string): Promise<string> {
  return listen(createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    received.push({ backend, method: request.method!, url: request.url!, headers: request.headers, body });
    if (request.url === '/v1/notes/moved') {
      response.writeHead(302, { location: '/v1/notes/new', 'set-cookie': ['a=1', 'b=2'] }).end();
    } else if (request.url === '/v1/notes/gzip') {
      response.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync('plain text'));
    } else {
      response.writeHead(200, {
        connection: 'x-hop', 'x-hop': 'hop', 'x-authfn-routing-mismatch': 'internal', 'x-kept': 'kept'
      }).end(`from ${backend}`);
    }
  }));
}

/** A backend that answers every connection with these bytes and closes it. */
function startRawBackend(bytes: string): Promise<string> {
  return listen(createTcpServer((socket) => {
    socket.on('error', () => undefined);
    socket.once('data', () => socket.end(bytes, 'latin1'));
  }));
}

const admitAll = () => ({ admitted: true });

function createGateway(protectedRoutes?: Partial<AuthFnGatewayProtectedRoutesOptions>) {
  return createAuthFnCanonicalGateway<string>({
    publicAuthority: AUTHORITY,
    placementDirectory: createInMemoryAuthFnPlacementDirectory([
      { identityKey: 'person:ada', regionId: 'us', epoch: 1, state: 'active', updatedAt: '2026-12-27T00:00:00.000Z' }
    ]),
    keyring: { active: { keyId: 'routing-test', secret: 'test-routing-secret-with-enough-entropy' } },
    resolveIdentity: () => ({ identityKey: 'person:ada' }),
    selectInitialRegion: () => 'us',
    resolveCell: (regionId) => ({ regionId, audience: `cell:${regionId}`, target: regionId }),
    dispatch: async (_target, request) => {
      cells.push(new URL(request.url).pathname);
      return new Response('from cell');
    },
    handleGlobal: () => new Response('from global'),
    onEvent: ({ type, metadata }) => { events.push({ type, metadata }); },
    ...(protectedRoutes && {
      protectedRoutes: {
        backends: { notes: { baseUrl: origins.notes }, billing: { baseUrl: origins.billing } },
        routes: [NOTES, BILLING],
        admit: admitAll,
        ...protectedRoutes
      }
    })
  });
}

const send = (gateway: ReturnType<typeof createGateway>, path: string, init?: RequestInit) =>
  gateway.handle(new Request(`${AUTHORITY}${path}`, init));

async function expectRefusal(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ ok: false, error: { code } });
  expect([received, cells]).toEqual([[], []]);
}

beforeEach(async () => {
  [received, cells, events, servers] = [[], [], [], []];
  origins = { notes: await startBackend('notes'), billing: await startBackend('billing') };
});

afterEach(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => {
    server.close(resolve);
    if ('closeAllConnections' in server) server.closeAllConnections();
  })));
});

describe('AuthFn gateway protected routes', () => {
  it('refuses a capital sharp S that stands for ss in a declared path', async () => {
    const gateway = createGateway({ routes: [{ path: '/v1/access', backend: 'notes' }] });
    for (const letter of ['%E1%BA%9E', '%C3%9F']) {
      await expectRefusal(await send(gateway, `/v1/acce${letter}`), 400, 'AUTHFN_VALIDATION_ERROR');
    }
  });

  it('sends each backend only its own routes, with the path as it came', async () => {
    const gateway = createGateway({});
    const paths = ['/v1/notes', '/v1/notes/', '/v1/notes/a%20b/c?x=1&x=%2F', '/V1/Notes/7', '/v1/notes/stra%C3%9Fe%EF%BC%9A1', '/v1/%6eotes/7', '/v1/notes;v=1/7'];
    for (const path of paths) expect(await (await send(gateway, path)).text()).toBe('from notes');
    const response = await send(gateway, '/v1/billing/42', { method: 'POST', body: 'amount=1' });
    expect(await response.text()).toBe('from billing');

    expect(received.map(({ backend, url }) => [backend, url])).toEqual([
      ...paths.map((path) => ['notes', path]), ['billing', '/v1/billing/42']
    ]);
    expect(received.at(-1)).toMatchObject({ method: 'POST', body: 'amount=1' });
    expect(cells).toEqual([]);
    expect(events.at(-1)).toEqual({ type: 'authfn.routing.forwarded', metadata: { backendId: 'billing' } });
  });

  it('lets the most specific path decide, whatever the order of declaration', async () => {
    const gateway = createGateway({
      routes: [
        { path: '/**', backend: 'notes' },
        { path: '/v1/*/admin', backend: 'notes' },
        { path: '/v1/billing/**', backend: 'notes' },
        { path: '/v1/billing/admin', methods: ['GET'], backend: 'billing' },
        { path: '/v1/billing/admin', methods: ['PUT'], backend: 'notes' }
      ]
    });
    for (const [path, method, backend] of [
      ['/v1/billing/admin', 'GET', 'billing'], ['/v1/billing/admin', 'PUT', 'notes'], ['/', 'GET', 'notes'],
      ['/v1/BILLING/admin', 'GET', 'billing'], ['/v1/billing/admin/x', 'GET', 'notes']
    ] as const) {
      expect(await (await send(gateway, path, { method })).text(), path).toBe(`from ${backend}`);
    }
    received = [];
    const response = await send(gateway, '/v1/billing/admin', { method: 'DELETE' });
    expect(response.headers.get('allow')).toBe('GET, PUT');
    await expectRefusal(response, 405, 'AUTHFN_METHOD_NOT_ALLOWED');
  });

  it.each([
    '/v1/notes/..%2fbilling/1', '/v1/notes/..%5cbilling/1', '/v1/notes/%2e%2e%2fbilling/1',
    '/v1/notes/%252e%252e/billing/1', '/v1/notes/..;/billing/1', '/v1//notes/1', '//v1/notes/1',
    '/v1/notes//1', '/v1%2fnotes/1', '/v1/%256eotes/1', '/public/..%2fv1/notes/1', '/v1/notes/a%00',
    '/v1/x//..%2f..%2fnotes/1', '/v1;%2Fx/notes/1', '/v1/notes%3Fx', '/v1/notes%23x', '/v1/billing/1%3F/x',
    '/v1/note%C5%BF/1', '/v1/%25E2%2584%25AAx%2f..%2fnotes/1', '/v1%EF%BC%8Fnotes/1', '/v1;a%EF%BC%8Fb/notes/1', '/v1%C0%AFnotes/1', '/v1/b%C4%B0lling/1', '/v1/bI%CC%87lling/1', '/files/%FF', '/files/%25C1%2581', '/v1/billing/1;a=b%2Fc', '/v1/notes;%5Cx/1', '/v1/%252525256eotes/1'
  ])('refuses %s, which backends read in different ways', async (path) => {
    await expectRefusal(await send(createGateway({}), path), 400, 'AUTHFN_VALIDATION_ERROR');
  });

  it('resolves plain dot segments before it matches', async () => {
    const gateway = createGateway({});
    await send(gateway, '/v1/notes/%2e%2e/billing/1');
    await send(gateway, '/v1/billing\\..\\notes/1');
    expect(received.map(({ backend, url }) => [backend, url])).toEqual([['billing', '/v1/billing/1'], ['notes', '/v1/notes/1']]);
  });

  it('serves every other path as a gateway without protected routes', async () => {
    const paths = [
      '/auth/session', '/auth/..%2fv1/notes', '/auth//v1/notes', '/environment', '/.well-known/x', '/v1/other',
      '/v2//x', '/a%2fb', '/files/what%3F.txt'
    ];
    const answers = async (gateway: ReturnType<typeof createGateway>) => {
      cells = [];
      const texts = [];
      for (const path of paths) texts.push(await (await send(gateway, path)).text());
      return { texts, cells };
    };
    const protectedGateway = createGateway({});
    expect(await answers(protectedGateway)).toEqual(await answers(createGateway()));
    expect(cells).toHaveLength(7);
    expect(received).toEqual([]);
  });

  it('replaces the headers only the gateway or the runtime may set', async () => {
    let judged: Headers | undefined;
    const gateway = createGateway({ admit: ({ request }) => { judged = request.headers; return { admitted: true }; } });
    await send(gateway, '/v1/notes/1', {
      headers: {
        'x-authfn-routing-assertion': 'forged', 'x-authfn-caller-identity': 'forged', x_authfn_caller_scopes: 'forged',
        host: 'evil.example', 'x-forwarded-host': 'evil.example', x_forwarded_host: 'evil.example',
        'x-original-url': '/v1/billing/1', 'x-http-method-override': 'DELETE', expect: '100-continue',
        connection: 'keep-alive, x-named', 'x-named': 'dropped', upgrade: 'websocket', 'accept-encoding': 'br',
        authorization: CREDENTIAL, cookie: 'a=1'
      }
    });
    const { headers } = received[0]!;
    expect(headers).toMatchObject({
      host: new URL(origins.notes).host, 'x-forwarded-host': 'account.example.com', 'x-forwarded-proto': 'https',
      'accept-encoding': 'identity', authorization: CREDENTIAL, cookie: 'a=1',
      'x-request-id': expect.stringMatching(/^req_/)
    });
    expect(JSON.stringify(headers)).not.toMatch(/forged|evil|billing|DELETE|100-continue|dropped|websocket/);
    judged!.forEach((value, name) => expect(headers[name], name).toBe(value));
  });

  it('lets a conditional request be answered from the validator', async () => {
    const gateway = createGateway({});
    await send(gateway, '/v1/notes/1', { headers: { 'if-none-match': '"a"', 'sec-fetch-mode': 'navigate' } });
    await send(gateway, '/v1/notes/1', { headers: { 'if-none-match': '"a"', 'cache-control': 'no-cache' } });
    expect(received.map(({ headers }) => headers['cache-control'])).toEqual(['max-age=0', 'no-cache']);
  });

  it('leaves a path with an encoded slash alone when no reading fits a declaration', async () => {
    const gateway = createGateway({ routes: [{ path: '/*', backend: 'notes' }, { path: '/v1/*/admin', backend: 'notes' }, NOTES] });
    for (const path of ['/assets/acme%2Flogo.svg', '/v1/admin%2Fx', '/archive/v1%2Fnotes', '/%E2%84%AA/x', '/%2F%2F127.0.0.1/v1/notes', '/v1/old/notes%2F1']) expect(await (await send(gateway, path)).text()).toBe('from cell');
    expect(received).toEqual([]);
    cells = [];
    for (const path of ['/acme%2Flogo.svg', '/x/..%2flogo.svg', '/v1//admin', '/v1/x%2Fadmin%2Fy/admin', '/x/..%2fv1/notes']) {
      await expectRefusal(await send(gateway, path), 400, 'AUTHFN_VALIDATION_ERROR');
    }
  });

  it('passes redirects and cookies through and drops internal response headers', async () => {
    const gateway = createGateway({});
    const moved = await send(gateway, '/v1/notes/moved');
    expect([moved.status, moved.headers.get('location'), moved.headers.getSetCookie()]).toEqual([302, '/v1/notes/new', ['a=1', 'b=2']]);
    expect(received).toHaveLength(1);
    const { headers } = await send(gateway, '/v1/notes/1');
    expect([headers.get('x-kept'), headers.get('x-hop'), headers.get('x-authfn-routing-mismatch')]).toEqual(['kept', null, null]);
  });

  it('hands on a body the runtime has decoded without its encoding header', async () => {
    const response = await send(createGateway({}), '/v1/notes/gzip');
    expect([response.headers.get('content-encoding'), await response.text()]).toEqual([null, 'plain text']);
  });

  it('reports no failure when the client stops reading', async () => {
    const notes = await listen(createServer((_request, response) => { response.write('first'); }));
    const response = await send(createGateway({ backends: { notes: { baseUrl: notes } }, routes: [NOTES] }), '/v1/notes');
    const reader = response.body!.getReader();
    await reader.read();
    const pending = reader.read();
    await reader.cancel();
    expect((await pending).done).toBe(true);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(events.map(({ type }) => type)).toEqual(['authfn.routing.forwarded']);
  });

  it('reports no failure when the client leaves before the backend answers', async () => {
    const client = new AbortController();
    const notes = await listen(createServer(() => client.abort()));
    const gateway = createGateway({ backends: { notes: { baseUrl: notes } }, routes: [NOTES] });
    expect((await send(gateway, '/v1/notes', { signal: client.signal })).status).toBe(502);
    expect(events).toEqual([]);
  });

  it('streams the response body', async () => {
    let finish: (() => void) | undefined;
    const notes = await listen(createServer((_request, response) => {
      response.write('first');
      finish = () => response.end('last');
    }));
    const response = await send(createGateway({ backends: { notes: { baseUrl: notes } }, routes: [NOTES] }), '/v1/notes');
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
    finish!();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('last');
    expect((await reader.read()).done).toBe(true);
  });

  describe('admission', () => {
    it.each([
      ['false', () => ({ admitted: false })],
      ['nothing', () => undefined],
      ['a truthy value', () => ({ admitted: 'yes' })]
    ])('refuses a request when the hook answers %s', async (_label, answer) => {
      const admit = vi.fn(answer as never);
      await expectRefusal(await send(createGateway({ admit }), '/v1/notes/1'), 401, 'AUTHFN_UNAUTHENTICATED');
      expect(admit).toHaveBeenCalledTimes(1);
    });

    it('answers with the AuthFn error the hook throws, and hides any other', async () => {
      const limited = createGateway({ admit: () => { throw new AuthFnError('AUTHFN_RATE_LIMITED', 'Slow down', { status: 429 }); } });
      await expectRefusal(await send(limited, '/v1/notes/1'), 429, 'AUTHFN_RATE_LIMITED');
      const broken = await send(createGateway({ admit: () => { throw new Error('store at 10.0.0.7'); } }), '/v1/notes/1');
      expect(await broken.clone().text()).not.toContain('10.0.0.7');
      await expectRefusal(broken, 500, 'AUTHFN_INTERNAL_ERROR');
    });

    it('asks once, with the route and before it reads the body', async () => {
      const admit = vi.fn(admitAll);
      const gateway = createGateway({ admit, maxBodyBytes: 4 });
      await expectRefusal(await send(gateway, '/v1/billing/1', { method: 'POST', body: 'too long' }), 413, 'AUTHFN_VALIDATION_ERROR');
      expect(admit).toHaveBeenCalledTimes(1);
      expect(admit).toHaveBeenCalledWith({ request: expect.objectContaining({ body: null }), route: BILLING });
    });
  });

  describe('backend failures', () => {
    async function expectUnavailable(baseUrl: string, errorType: unknown): Promise<void> {
      const response = await send(createGateway({ backends: { notes: { baseUrl } }, routes: [NOTES] }), '/v1/notes/1');
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        ok: false, error: { ...UNAVAILABLE, retryable: false }, requestId: expect.any(String)
      });
      expect(JSON.stringify([...response.headers])).not.toMatch(/internal|127\.0\.0\.1|backend/);
      expect(events).toEqual([{ type: 'authfn.routing.backend_unavailable', metadata: { backendId: 'notes', errorType } }]);
    }

    it.each([
      ['closes without an answer', '', 'UND_ERR_SOCKET'],
      ['ends inside the headers', 'HTTP/1.1 200 OK\r\nx-internal: 1', expect.any(String)],
      ['does not speak HTTP', 'internal text\r\n\r\n', expect.stringMatching(/^HPE_/)],
      ['sends a status outside HTTP', 'HTTP/1.1 999 internal\r\ncontent-length: 0\r\n\r\n', 'UNKNOWN'],
      ['hides its encoding', 'HTTP/1.1 200 OK\r\nconnection: content-encoding\r\ncontent-encoding: compress\r\ncontent-length: 1\r\n\r\nx', 'UNKNOWN'],
      ['sends an encoding nobody asked for', 'HTTP/1.1 200 OK\r\ncontent-encoding: br\r\ncontent-length: 1\r\n\r\nx', 'UNKNOWN']
    ])('answers 502 when the backend %s', async (_label, bytes, errorType) => {
      await expectUnavailable(await startRawBackend(bytes), errorType);
    });

    it('answers 502 when the backend resets the connection', async () => {
      const reset = createTcpServer((socket) => { socket.once('data', () => socket.resetAndDestroy()); });
      await expectUnavailable(await listen(reset), expect.any(String));
    });

    it('answers 502 when the connection is refused or the name does not resolve', async () => {
      const closed = createTcpServer();
      const baseUrl = await listen(closed);
      await new Promise((resolve) => { closed.close(resolve); });
      await expectUnavailable(baseUrl, 'ECONNREFUSED');
      events = [];
      await expectUnavailable('http://backend.invalid', expect.stringMatching(/^(ENOTFOUND|EAI_AGAIN)$/));
    });

    it.each([
      ['plain', '', 'part'],
      ['gzip', 'content-encoding: gzip\r\n', gzipSync('part').toString('latin1').slice(0, 14)]
    ])('fails a %s body with the same error when the backend breaks off inside it', async (_label, header, part) => {
      const baseUrl = await startRawBackend(`HTTP/1.1 200 OK\r\n${header}content-length: 50\r\n\r\n${part}`);
      const response = await send(createGateway({ backends: { notes: { baseUrl } }, routes: [NOTES] }), '/v1/notes/1');
      expect(response.status).toBe(200);
      const error = await response.text().catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(AuthFnError);
      expect(error).toMatchObject({ ...UNAVAILABLE, status: 502 });
      expect((error as Error).cause).toBeUndefined();
      expect(events.at(-1)).toMatchObject({ type: 'authfn.routing.backend_unavailable' });
    });
  });

  it.each([
    ['no admission', { admit: undefined }],
    ['an unknown field', { timeout: 1 }],
    ['a body limit of 0', { maxBodyBytes: 0 }],
    ['routes that are not a list', { routes: NOTES }],
    ['a backend that is not configured', { routes: [{ path: '/v1', backend: 'other' }] }],
    ['an inherited backend name', { routes: [{ path: '/v1', backend: 'constructor' }] }],
    ['an unknown route field', { routes: [{ ...NOTES, public: true }] }],
    ...['v1', '/v1/', '//v1', '/v1/../x', '/v1/**/x', '/v1/a*', '/v1/%61', '/v1?x', undefined].map(
      (path) => [`the path ${path}`, { routes: [{ path, backend: 'notes' }] }] as const
    ),
    ...['/auth', '/Auth/x', '/auth/**', '/environment', '/.well-known/x', '/regions/lookup'].map(
      (path) => [`AuthFn's path ${path}`, { routes: [{ path, backend: 'notes' }] }] as const
    ),
    ...[[], ['get'], ['TRACE'], [''], 'GET', null].map(
      (methods) => [`the methods ${JSON.stringify(methods)}`, { routes: [{ ...NOTES, methods }] }] as const
    ),
    ['a route declared twice', { routes: [BILLING, { ...BILLING, path: '/V1/billing/*', methods: ['POST'] }] }],
    ['a method declared beside every method', { routes: [NOTES, { ...NOTES, methods: ['GET'] }] }],
    ...['notes', 'ftp://notes', 'http://notes/v1', `http://${'user'}@notes`, 'http://notes?x', undefined].map(
      (baseUrl) => [`the base URL ${baseUrl}`, { backends: { notes: { baseUrl } }, routes: [NOTES] }] as const
    )
  ])('refuses %s when the gateway is created', (_label, options) => {
    expect(() => createGateway(options as never)).toThrow(AuthFnConfigError);
  });
});
