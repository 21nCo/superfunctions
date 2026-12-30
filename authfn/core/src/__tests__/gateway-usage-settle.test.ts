import { getEventListeners } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiKeyQuotaAdmission, type ApiKeyQuotaAdmissionOptions } from '../core/api-key-quota-admission.js';
import { commitApiKeyUsage, verifyApiKey, type ApiKeyAdmission } from '../core/api-keys.js';
import { createAuthFnGatewayKeyAdmission, type AuthFnGatewayKeyAdmissionOptions } from '../core/gateway-key-admission.js';
import {
  AUTHFN_GATEWAY_OUTCOME_TIMEOUT_MS,
  type AuthFnGatewayAdmission,
  type AuthFnGatewayOutcome
} from '../core/gateway-protected-routes.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { now } from './api-key-limit-helpers.js';
import { billing, resource, serve, sqliteBillingDatabase } from './api-key-quota-helpers.js';
import { createHarness } from './gateway-harness.js';

type Settle = NonNullable<ApiKeyAdmission['settle']>;

const OPERATION: [string, string] = ['idempotency-key', 'test-operation-1'];
const START = Date.parse('2026-11-15T12:00:00.000Z');
const UNAVAILABLE = 'AUTHFN_BACKEND_UNAVAILABLE';

let server: Server;
let origin: string;
let received: IncomingMessage[];
let events: { type: string; outcome?: string; metadata?: Record<string, unknown> }[];
/** What the backend does with a request; by default it answers with the status in the path. */
let work: (request: IncomingMessage, response: ServerResponse) => void;

beforeEach(async () => {
  [received, events] = [[], []];
  work = (request, response) => {
    const status = Number(/\d+$/.exec(request.url!)![0]);
    response.writeHead(status, { 'x-kept': 'kept', ...(status === 301 && { location: '/work/new' }) });
    response.end([204, 304].includes(status) ? undefined : `answer ${status}`);
  };
  server = createServer((request, response) => {
    received.push(request);
    request.resume().on('end', () => work(request, response));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
});

function gatewayOf(admit: AuthFnGatewayAdmission) {
  return createHarness(undefined, {
    onEvent: (event) => { events.push(event as never); },
    protectedRoutes: { backends: { work: { baseUrl: origin } }, routes: [{ path: '/work/**', backend: 'work' }], admit }
  });
}

/** A gateway in front of the backend, with keys whose owners have a quota of 10 each in the real BillFn. */
async function start({ env = billing(), wrap, options, ...quota }: Partial<ApiKeyQuotaAdmissionOptions> & {
  env?: ReturnType<typeof billing>;
  wrap?: (step: ApiKeyAdmission) => ApiKeyAdmission;
  options?: AuthFnGatewayKeyAdmissionOptions;
} = {}) {
  // Before the step is made, which binds them.
  const [commits, releases] = [vi.spyOn(env.billfn, 'commitUsage'), vi.spyOn(env.billfn, 'releaseUsage')];
  const made = createApiKeyQuotaAdmission({ billing: env.billfn, resource, ...quota });
  const context = await serve(wrap ? wrap(made) : made);
  const { ada, bob, config, issue } = context;
  await env.entitle('running', ada.id);
  await env.entitle('running', bob.id);
  const { secret, keyId } = await issue();
  const gateway = gatewayOf(createAuthFnGatewayKeyAdmission(config, options));
  const usage = async (userId = ada.id) => {
    const { used, reserved } = (await env.billfn.getUsageQuota({ subject: { principalId: userId }, resource }))!;
    return { used, reserved };
  };
  return {
    ...context, env, secret, keyId, usage, commits, releases,
    send: (path = '/work/200', headers: [string, string][] = [], init?: RequestInit, key = secret) =>
      gateway.send(path, [['authorization', `Bearer ${key}`], ...headers], init)
  };
}

/** The status, code and state of an answer. */
async function read(response: Response) {
  const text = await response.text();
  const { error } = text.startsWith('{') ? JSON.parse(text) : { error: undefined };
  return [response.status, ...(error ? [error.code, ...(error.details?.state ? [error.details.state] : [])] : [])];
}

const failures = () => events.filter(({ type }) => type === 'authfn.routing.outcome_failed');
const failed = (errorType: string) => expect.objectContaining({ outcome: 'failed', metadata: { backendId: 'work', errorType } });
const headersOf = ({ headers }: Response) => Object.fromEntries([...headers as never as [string, string][]].filter(([name]) => !['date', 'x-request-id'].includes(name)));

/** Backends that give no usable answer. */
const BROKEN: Record<string, () => void> = {
  'closes the connection': () => { work = (request) => { request.socket.destroy(); }; },
  'answers in an encoding that nobody asked for': () => {
    work = (_request, response) => { response.writeHead(200, { 'content-encoding': 'br' }).end('x'); };
  },
  'switches protocols': () => { work = (request) => { request.socket.end('HTTP/1.1 101 Switching Protocols\r\nupgrade: test\r\nconnection: upgrade\r\n\r\n'); }; },
  // As Node's fetch ends after 300 seconds without response headers.
  'times out': () => {
    vi.stubGlobal('fetch', async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(), { code: 'UND_ERR_HEADERS_TIMEOUT' }) });
    });
  }
};

describe.each(['memory', 'sqlite'])('usage behind the gateway, with BillFn on %s', (kind) => {
  const begin = (input: Parameters<typeof start>[0] = {}) =>
    start({ env: billing(undefined, kind === 'sqlite' ? { db: sqliteBillingDatabase() } : {}), ...input });

  it.each([200, 204, 301, 304])('is counted once when the backend answers %i', async (status) => {
    const { send, usage, env, commits, releases } = await begin();
    expect(await read(await send(`/work/${status}`))).toEqual([status]);
    expect(await usage()).toEqual({ used: 1, reserved: 0 });
    expect(await env.holds()).toEqual(['committed']);
    expect([commits.mock.calls.length, releases.mock.calls.length]).toEqual([1, 0]);
    expect(failures()).toEqual([]);
  });

  it.each([400, 404, 429, 500, 503])('is given back when the backend answers %i', async (status) => {
    const { send, usage, env, commits, releases } = await begin();
    expect(await read(await send(`/work/${status}`))).toEqual([status]);
    expect(await usage()).toEqual({ used: 0, reserved: 0 });
    expect(await env.holds()).toEqual(['released']);
    expect([commits.mock.calls.length, releases.mock.calls.length]).toEqual([0, 1]);
    expect(failures()).toEqual([]);
  });

  it.each(Object.keys(BROKEN))('is given back when the backend %s', async (name) => {
    const { send, usage, commits, releases } = await begin();
    BROKEN[name]!();
    expect(await read(await send())).toEqual([502, UNAVAILABLE]);
    expect(await usage()).toEqual({ used: 0, reserved: 0 });
    expect([commits.mock.calls.length, releases.mock.calls.length]).toEqual([0, 1]);
  });

  it('is given back when the gateway refuses the body', async () => {
    const { send, usage, commits, releases } = await begin();
    expect(await read(await send('/work/200', [], { method: 'POST', body: 'x'.repeat(65_537) }))).toEqual([413, 'AUTHFN_VALIDATION_ERROR']);
    expect(received).toEqual([]);
    expect(await usage()).toEqual({ used: 0, reserved: 0 });
    expect([commits.mock.calls.length, releases.mock.calls.length]).toEqual([0, 1]);
  });

  it('is charged once for an operation that is sent again', async () => {
    const { send, usage, commits } = await begin();
    expect(await read(await send('/work/200', [OPERATION]))).toEqual([200]);
    for (const path of ['/work/200', '/work/other/200']) {
      expect(await read(await send(path, [OPERATION]))).toEqual([409, 'AUTHFN_CONFLICT', 'committed']);
    }
    expect(received).toHaveLength(1);
    expect(await usage()).toEqual({ used: 1, reserved: 0 });
    expect(commits).toHaveBeenCalledTimes(1);
  });

  it('admits an operation again after its work failed, and charges the attempt that succeeds', async () => {
    const { send, usage, env } = await begin();
    for (const status of [500, 404, 200]) expect(await read(await send(`/work/${status}`, [OPERATION]))).toEqual([status]);
    expect(await read(await send('/work/200', [OPERATION]))).toEqual([409, 'AUTHFN_CONFLICT', 'committed']);
    expect(await usage()).toEqual({ used: 1, reserved: 0 });
    expect(await env.holds()).toEqual(['released', 'released', 'committed']);
  });

  it('admits one of ten requests with the same operation key at once', async () => {
    const { send, usage, commits } = await begin();
    const answers = await Promise.all(Array.from({ length: 10 }, async () => (await read(await send('/work/200', [OPERATION])))[0]));
    expect(answers.sort()).toEqual([200, ...Array(9).fill(409)]);
    expect(received).toHaveLength(1);
    expect(commits).toHaveBeenCalledTimes(1);
    expect(await usage()).toEqual({ used: 1, reserved: 0 });
  });
});

describe('an outcome that is not known at once', () => {
  it('stays counted when the answer breaks off, and is settled before the client reads it', async () => {
    const { send, usage, commits, releases } = await start();
    let body!: ServerResponse;
    work = (_request, response) => { body = response; response.writeHead(200); response.write('first'); };
    const response = await send();
    expect(await usage()).toEqual({ used: 1, reserved: 0 });
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
    body.destroy();
    await expect(reader.read()).rejects.toMatchObject({ code: UNAVAILABLE });
    expect(await usage()).toEqual({ used: 1, reserved: 0 });
    expect([commits.mock.calls.length, releases.mock.calls.length]).toEqual([1, 0]);
  });

  /** Sends a request whose client leaves when the backend has it, and waits until the gateway is done. */
  async function hangUp(send: Awaited<ReturnType<typeof start>>['send'], headers: [string, string][] = [], reason?: unknown) {
    const client = new AbortController();
    const reached = new Promise<void>((resolve) => { work = () => resolve(); });
    const sent = send('/work/200', headers, { signal: client.signal });
    await reached;
    client.abort(reason);
    await sent;
  }

  it('is counted once when the client leaves after the backend was called, and a retry is a repeat', async () => {
    const { send, usage, env, commits, releases } = await start();
    await hangUp(send, [OPERATION]);
    expect([commits.mock.calls.length, releases.mock.calls.length]).toEqual([1, 0]);
    expect(await usage()).toEqual({ used: 1, reserved: 0 });
    expect(await env.holds()).toEqual(['committed']);
    expect(await read(await send('/work/200', [OPERATION]))).toEqual([409, 'AUTHFN_CONFLICT', 'committed']);
    expect(received).toHaveLength(1);
    expect(events.map(({ type }) => type)).not.toContain('authfn.routing.backend_unavailable');
    expect(failures()).toEqual([]);
  });

  it.each([
    ['null', null],
    ['an object without a text', Object.create(null)],
    ['a named error', Object.assign(new Error(), { name: 'ResponseAborted' })],
    ['the text of a failed call', new TypeError('fetch failed')]
  ])('is counted whatever reason the host gives for the abort: %s', async (_name, reason) => {
    const { send, usage } = await start();
    await hangUp(send, [], reason);
    expect(await usage()).toEqual({ used: 1, reserved: 0 });
  });

  it('lets a client that hangs up again and again have no more work than its quota', async () => {
    const { send, usage, commits } = await start();
    for (let count = 1; count <= 10; count += 1) {
      await hangUp(send);
      expect(await usage()).toEqual({ used: count, reserved: 0 });
    }
    expect(await read(await send())).toEqual([429, 'AUTHFN_USAGE_EXCEEDED']);
    expect(received).toHaveLength(10);
    expect(commits).toHaveBeenCalledTimes(10);
  });

  it.each([[200, 1], [500, 0]])('keeps the outcome %i of a backend that answered before the client left', async (status, used) => {
    const client = new AbortController();
    // The client leaves while the gateway settles.
    const { send, usage, commits, releases } = await start({ wrap: (step) => Object.assign((check: Parameters<ApiKeyAdmission>[0]) => step(check), {
      settle: ((...input) => { client.abort(); return step.settle!(...input); }) as Settle
    }) });
    await send(`/work/${status}`, [], { signal: client.signal });
    expect(client.signal.aborted).toBe(true);
    expect([commits.mock.calls.length, releases.mock.calls.length]).toEqual([used, 1 - used]);
    expect(await usage()).toEqual({ used, reserved: 0 });
  });

  it.each(['while the answer is streamed', 'after the whole answer'])('is counted once when the client leaves %s', async (when) => {
    const { send, usage, commits, releases } = await start();
    const client = new AbortController();
    let closed = false;
    work = (_request, response) => {
      response.on('close', () => { closed = true; });
      response.writeHead(200).write('first');
      if (when === 'after the whole answer') response.end();
    };
    const reader = (await send('/work/200', [], { signal: client.signal })).body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
    if (when === 'after the whole answer') expect((await reader.read()).done).toBe(true);
    client.abort();
    if (when === 'while the answer is streamed') await expect(reader.read()).rejects.toThrow();
    // The backend is not left working for nobody.
    await vi.waitFor(() => { expect(closed).toBe(true); });
    expect([commits.mock.calls.length, releases.mock.calls.length]).toEqual([1, 0]);
    expect(await usage()).toEqual({ used: 1, reserved: 0 });
    expect(events.map(({ type }) => type)).not.toContain('authfn.routing.backend_unavailable');
    expect(failures()).toEqual([]);
  });

  it.each<[string, (send: (init?: RequestInit) => Promise<Response>) => Promise<unknown>]>([
    ['whose answer was read', async (send) => (await send()).text()],
    ['answered without a body', (send) => { work = (_request, response) => { response.writeHead(204).end(); }; return send(); }],
    ['whose answer was cancelled', async (send) => (await send()).body!.cancel()],
    ['whose answer broke off', async (send) => {
      work = (_request, response) => { response.writeHead(200).write('first', () => response.destroy()); };
      // Not `rejects`, which keeps the error, and with it the call.
      expect(await (await send()).text().then(() => 'whole', () => 'broken')).toBe('broken');
    }],
    ['that failed', (send) => { BROKEN['closes the connection']!(); return send(); }],
    ['whose client left', (send) => {
      const client = new AbortController();
      work = () => client.abort();
      return send({ signal: client.signal });
    }]
  ])('leaves nothing attached to a request %s, also when the host keeps it', async (_name, finish) => {
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;
    // The signal of the backend call, which the listener on the client's signal holds.
    const calls: WeakRef<AbortSignal>[] = [];
    let first: AbortSignal | undefined;
    const call = fetch;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      first ??= init.signal!;
      calls.push(new WeakRef(init.signal!));
      return call(url, init);
    });
    const kept: Request[] = [];
    vi.stubGlobal('Request', class extends Request {
      constructor(input: RequestInfo | URL, init?: RequestInit) { super(input, init); if (String(input).endsWith('/kept/200')) kept.push(this); }
    });
    const { send } = gatewayOf(() => ({ admitted: true }));
    for (let count = 0; count < 20; count += 1) await finish((init) => send('/work/kept/200', [], init));
    // The one that the test holds shows that the others are gone.
    await vi.waitFor(() => { collect(); expect(calls.filter((ref) => ref.deref())).toHaveLength(1); }, 4_000);
    expect(calls[0]!.deref()).toBe(first);
    expect(calls).toHaveLength(20);
    expect(kept.length).toBeGreaterThanOrEqual(20);
    expect(kept.flatMap(({ signal }) => getEventListeners(signal, 'abort'))).toEqual([]);
  });

  describe.each<[string, (leave: () => void, fail: () => void) => void]>([
    ['the client leaves and the call fails', (leave, fail) => { leave(); fail(); }],
    ['the call fails and the client leaves', (leave, fail) => { fail(); leave(); }]
  ])('when in one instant %s', (_order, together) => {
    it.each<[string, unknown, unknown]>([
      ['as on Node', new TypeError('fetch failed'), undefined],
      ['as on Workers', new Error('Network connection lost.'), undefined],
      ['with the text of the abort', new TypeError('fetch failed'), new Error('fetch failed')],
      ['with the abort reason itself', null, null],
      ['with an abort error', new DOMException('This operation was aborted', 'AbortError'), undefined]
    ])('is given back, %s', async (_name, error, reason) => {
      const { send, usage, commits, releases } = await start();
      const client = new AbortController();
      vi.stubGlobal('fetch', () => new Promise((_resolve, reject) => { together(() => client.abort(reason), () => reject(error)); }));
      await send('/work/200', [], { signal: client.signal });
      expect([commits.mock.calls.length, releases.mock.calls.length]).toEqual([0, 1]);
      expect(await usage()).toEqual({ used: 0, reserved: 0 });
    });

    it.each([[200, 1], [500, 0]])('keeps the outcome of an answer %i that comes instead', async (status, used) => {
      const { send, usage, commits, releases } = await start();
      const client = new AbortController();
      vi.stubGlobal('fetch', () => new Promise((resolve) => { together(() => client.abort(), () => resolve(new Response('x', { status }))); }));
      await send('/work/200', [], { signal: client.signal });
      expect([commits.mock.calls.length, releases.mock.calls.length]).toEqual([used, 1 - used]);
      expect(await usage()).toEqual({ used, reserved: 0 });
    });
  });

  it('is given back when the answer cannot be passed on, also when the client leaves with it', async () => {
    const { send, usage } = await start();
    const client = new AbortController();
    vi.stubGlobal('fetch', async () => { client.abort(); return new Response('x', { headers: { 'content-encoding': 'br' } }); });
    await send('/work/200', [], { signal: client.signal });
    expect(await usage()).toEqual({ used: 0, reserved: 0 });
  });

  it('is counted once when the call ignores that the client left, and answers or fails later', async () => {
    const { send, usage, commits, releases } = await start();
    for (const late of ['answer', 'failure']) {
      let end = () => {};
      const client = new AbortController();
      vi.stubGlobal('fetch', () => {
        setTimeout(() => client.abort(), 5);
        return new Promise((resolve, reject) => {
          end = () => (late === 'answer' ? resolve(new Response('late', { status: 500 })) : reject(new Error('late')));
        });
      });
      await send('/work/200', [], { signal: client.signal });
      end();
      await new Promise((resolve) => { setTimeout(resolve, 5); });
    }
    expect([commits.mock.calls.length, releases.mock.calls.length]).toEqual([2, 0]);
    expect(await usage()).toEqual({ used: 2, reserved: 0 });
  });

  it.each([
    ['the client whose signal ends the call', [0], 1], ['the client whose signal the call does not have', [1], 1], ['both at once', [0, 1], 2]
  ])('with one call for two requests, charges only a client that left: %s', async (_name, leaving, used) => {
    const { send, usage, commits, releases } = await start();
    const call = fetch;
    let shared: Promise<Response> | undefined;
    const reached = new Promise<void>((resolve) => { work = () => resolve(); });
    let calls = 0;
    const both = new Promise<void>((resolve) => {
      vi.stubGlobal('fetch', (url: string, init: RequestInit) => { if (++calls === 2) resolve(); return shared ??= call(url, init); });
    });
    const clients = [new AbortController(), new AbortController()];
    const sent = [send('/work/200', [], { signal: clients[0]!.signal })];
    await reached;
    sent.push(send('/work/200', [], { signal: clients[1]!.signal }));
    await both;
    for (const index of leaving) clients[index]!.abort();
    // The first to leave does not wait for the other one.
    await sent[leaving[0]!];
    if (leaving[0] === 1) server.closeAllConnections();
    expect(await read(await sent[1 - leaving[0]!]!)).toEqual([502, UNAVAILABLE]);
    expect([commits.mock.calls.length, releases.mock.calls.length]).toEqual([used, 2 - used]);
    expect(await usage()).toEqual({ used, reserved: 0 });
  });

  /** Sends requests whose backend calls the test ends itself; `calls` has them in order. */
  async function pending(count: number) {
    const seen: AuthFnGatewayOutcome[][] = [];
    const calls: { resolve(response: Response): void; reject(error: Error): void; signal: AbortSignal }[] = [];
    vi.stubGlobal('fetch', (_url: string, { signal }: RequestInit) => new Promise((resolve, reject) => { calls.push({ resolve, reject, signal: signal! }); }));
    const clients = Array.from({ length: count }, () => new AbortController());
    const requests: Request[] = [];
    vi.stubGlobal('Request', class extends Request {
      constructor(input: RequestInfo | URL, init?: RequestInit) { super(input, init); if (init?.signal) requests.push(this); }
    });
    const sent = clients.map(({ signal }, index) => gatewayOf(() => ({
      admitted: true, onOutcome: (outcome) => { (seen[index] ??= []).push(outcome); return new Promise((resolve) => { setTimeout(resolve, 20); }); }
    })).send('/work/200', [], { signal }));
    await vi.waitFor(() => { expect(calls).toHaveLength(count); });
    return { seen, calls, clients, requests, sent };
  }

  it.each(['has failed', 'was answered'])('does not take a call that %s for one that the gateway ended', async (how) => {
    const { seen, calls, clients, sent } = await pending(2);
    if (how === 'has failed') calls[0]!.reject(new Error('own'));
    else calls[0]!.resolve(new Response(new ReadableStream()));
    // The other call fails by itself between the two timers of the gateway.
    clients[0]!.abort();
    setTimeout(() => calls[1]!.reject(new Error('own')), 0);
    clients[1]!.abort();
    await Promise.all(sent);
    expect(seen).toEqual([[how === 'has failed' ? { type: 'failed' } : { type: 'answered', status: 200 }], [{ type: 'failed' }]]);
  });

  it('does not count a call that a fetch of the host never started', async () => {
    const { seen, calls, clients, sent } = await pending(1);
    vi.stubGlobal('fetch', () => { throw new Error('no call'); });
    const client = new AbortController();
    const thrown: AuthFnGatewayOutcome[] = [];
    let settling = () => {};
    const reached = new Promise<void>((resolve) => { settling = resolve; });
    sent.push(gatewayOf(() => ({
      admitted: true, onOutcome: (outcome) => { thrown.push(outcome); settling(); return new Promise((resolve) => { setTimeout(resolve, 20); }); }
    })).send('/work/200', [], { signal: client.signal }));
    await reached;
    expect(thrown).toEqual([{ type: 'failed' }]);
    client.abort();
    setTimeout(() => calls[0]!.reject(new Error('own')), 0);
    clients[0]!.abort();
    await Promise.all(sent);
    expect(seen).toEqual([[{ type: 'failed' }]]);
  });

  it('does not take the failure of one backend for a call to another that it ended', async () => {
    const own = origin;
    const first = await pending(1);
    origin = 'http://127.0.0.1:9';
    const second = await pending(1);
    origin = own;
    first.clients[0]!.abort();
    setTimeout(() => second.calls[0]!.reject(new Error('own')), 0);
    second.clients[0]!.abort();
    await Promise.all([...first.sent, ...second.sent]);
    expect([first.seen, second.seen]).toEqual([[[{ type: 'abandoned' }]], [[{ type: 'failed' }]]]);
  });

  it('counts a shared call that it ended once, not again for each client that left', async () => {
    const { seen, calls, clients, sent } = await pending(3);
    calls[0]!.signal.addEventListener('abort', () => { for (const { reject } of calls.slice(0, 2)) reject(new Error('ended')); });
    // The timers run in this order: the third client leaves after the shared call has ended, and before the timer of the second.
    clients[0]!.abort();
    setTimeout(() => clients[2]!.abort(), 0);
    clients[1]!.abort();
    setTimeout(() => calls[2]!.reject(new Error('own')), 0);
    await Promise.all(sent);
    expect(seen).toEqual([[{ type: 'abandoned' }], [{ type: 'abandoned' }], [{ type: 'failed' }]]);
  });

  it('charges a client that leaves because the gateway ends the call it shares', async () => {
    const { seen, calls, clients, sent } = await pending(2);
    calls[0]!.signal.addEventListener('abort', () => {
      clients[1]!.abort();
      for (const { reject } of calls) reject(new Error('ended'));
    });
    clients[0]!.abort();
    await Promise.all(sent);
    expect(seen).toEqual([[{ type: 'abandoned' }], [{ type: 'abandoned' }]]);
  });

  it('hears only a client that did leave, not an event that the host dispatches', async () => {
    const { seen, calls, clients, requests, sent } = await pending(2);
    for (const { signal } of requests) signal.dispatchEvent(new Event('abort'));
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    expect(seen).toEqual([]);
    calls[0]!.resolve(new Response('x'));
    clients[1]!.abort();
    expect((await Promise.all(sent)).map(({ status }) => status)).toEqual([200, 502]);
    expect(seen).toEqual([[{ type: 'answered', status: 200 }], [{ type: 'abandoned' }]]);
  });

  it('counts every request of one signal when it ends, a time limit of the host too', async () => {
    const { send, usage, commits, releases } = await start();
    work = () => undefined;
    const signal = AbortSignal.timeout(300);
    await Promise.all([1, 2, 3].map(() => send('/work/200', [], { signal })));
    expect(received).toHaveLength(3);
    expect([commits.mock.calls.length, releases.mock.calls.length]).toEqual([3, 0]);
    expect(await usage()).toEqual({ used: 3, reserved: 0 });
  });

  it('is given back when the client has left just before the backend would be called', async () => {
    const { send, usage, commits, releases } = await start();
    const client = new AbortController();
    const body = new ReadableStream({
      start: (controller) => { controller.enqueue(new TextEncoder().encode('x')); controller.close(); }
    });
    const arrayBuffer = vi.spyOn(Request.prototype, 'arrayBuffer').mockImplementation(async () => { client.abort(); return new ArrayBuffer(1); });
    await send('/work/200', [], { method: 'POST', body, signal: client.signal, duplex: 'half' } as RequestInit);
    arrayBuffer.mockRestore();
    expect(received).toEqual([]);
    expect([commits.mock.calls.length, releases.mock.calls.length]).toEqual([0, 1]);
    expect(await usage()).toEqual({ used: 0, reserved: 0 });
  });

  it('gives the hold back when the client leaves before its body has arrived', async () => {
    const { send, usage, env, commits, releases } = await start();
    const client = new AbortController();
    const body = new ReadableStream({ pull: () => { client.abort(); } }, { highWaterMark: 0 });
    expect((await send('/work/200', [], { method: 'POST', body, signal: client.signal, duplex: 'half' } as RequestInit)).status).toBe(408);
    expect(received).toEqual([]);
    expect(await usage()).toEqual({ used: 0, reserved: 0 });
    expect(await env.holds()).toEqual(['released']);
    expect([commits.mock.calls.length, releases.mock.calls.length]).toEqual([0, 1]);
  });
});

describe('the operation key of a request', () => {
  it.each<[string, [string, string][]]>([
    ['empty', [['idempotency-key', '']]], ['too long', [['idempotency-key', 'x'.repeat(257)]]],
    ['two words', [['idempotency-key', 'test operation']]], ['not ASCII', [['idempotency-key', 'tést']]],
    ['sent twice', [OPERATION, OPERATION]], ['sent twice, once empty', [OPERATION, ['idempotency-key', '']]], ['with a comma', [['idempotency-key', 'a,b']]]
  ])('is refused before anything is read or held when it is %s', async (_name, headers) => {
    const { send, config, env } = await start();
    const read1 = vi.spyOn(config.database, 'findOne');
    expect(await read(await send('/work/200', headers))).toEqual([400, 'AUTHFN_VALIDATION_ERROR']);
    expect([read1.mock.calls, env.reserves.mock.calls, received]).toEqual([[], [], []]);
  });

  it('reaches the backend as it came, and neither an event nor BillFn', async () => {
    const { send, env } = await start();
    await send('/work/200', [OPERATION, ['idempotency_key', 'test-operation-1'], ['x-kept', 'kept']]);
    expect(received[0]!.headers).toMatchObject({ 'x-kept': 'kept', 'idempotency-key': 'test-operation-1', 'idempotency_key': 'test-operation-1' });
    expect(JSON.stringify([events, env.reserves.mock.calls])).not.toContain('test-operation-1');
  });

  it('changes nothing but which operation it is', async () => {
    const { send, env, ada } = await start({ units: () => 2 });
    await send();
    await send('/work/200', [OPERATION]);
    const [{ idempotencyKey: one, ...without }, { idempotencyKey: two, ...named }] = env.reserves.mock.calls.map(([input]) => input) as [any, any];
    expect(named).toEqual(without);
    expect(named).toMatchObject({ subject: { principalId: ada.id }, resource, amount: 2 });
    expect(one).not.toBe(two);
  });

  it('is another operation for another key or tenant, and each settles its own hold', async () => {
    const { send, usage, issue, ada, bob, env } = await start();
    const keys = [await issue(ada.id, 'org_one'), await issue(ada.id, 'org_two'), await issue(bob.id)];
    work = (request, response) => { response.writeHead(request.url!.endsWith('500') ? 500 : 200).end(); };
    const answers = await Promise.all([
      send('/work/200', [OPERATION]), send('/work/500', [OPERATION], {}, keys[0]!.secret),
      send('/work/200', [OPERATION], {}, keys[1]!.secret), send('/work/500', [OPERATION], {}, keys[2]!.secret)
    ]);
    expect(answers.map(({ status }) => status)).toEqual([200, 500, 200, 500]);
    expect([await usage(), await usage(bob.id)]).toEqual([{ used: 2, reserved: 0 }, { used: 0, reserved: 0 }]);
    expect((await env.holds()).sort()).toEqual(['committed', 'committed', 'released', 'released']);
    expect(failures()).toEqual([]);
  });

  it('settles with the scope of one tenant when the gateway accepts only that one', async () => {
    const env = billing();
    const context = await serve(createApiKeyQuotaAdmission({ billing: env.billfn, resource }));
    await env.entitle('running', context.ada.id);
    const { secret } = await context.issue(context.ada.id, 'org_one');
    const admit = createAuthFnGatewayKeyAdmission(
      context.config, { rootScope: { type: 'tenant', userId: context.ada.id, externalIdentity: 'org_one' } }
    );
    expect((await gatewayOf(admit).send('/work/200', [['authorization', `Bearer ${secret}`]])).status).toBe(200);
    expect(await env.holds()).toEqual(['committed']);
  });

  it('can be read from another header, or from none', async () => {
    const renamed = await start({ options: { operationKeyHeader: 'X-Operation' } });
    expect(await read(await renamed.send('/work/200', [['x-operation', 'test-1'], OPERATION]))).toEqual([200]);
    expect(await read(await renamed.send('/work/200', [['x-operation', 'test-1']]))).toEqual([409, 'AUTHFN_CONFLICT', 'committed']);
    expect(received[0]!.headers).toMatchObject({ 'idempotency-key': 'test-operation-1', 'x-operation': 'test-1' });

    const off = await start({ options: { operationKeyHeader: false } });
    for (const value of ['test-operation-1', 'test-operation-1', 'two words']) {
      expect(await read(await off.send('/work/200', [['idempotency-key', value]]))).toEqual([200]);
      expect(received.at(-1)!.headers['idempotency-key']).toBe(value);
    }
    expect(await off.usage()).toEqual({ used: 3, reserved: 0 });
  });

  it.each(['', 'two words', 'authorization', 'x-request-id', 'connection', 'x-authfn-caller-identity', null, true, 7.5])(
    'cannot be read from the header %s', async (operationKeyHeader) => {
      const { config } = await serve(createApiKeyQuotaAdmission({ billing: billing().billfn, resource }));
      expect(() => createAuthFnGatewayKeyAdmission(config, { operationKeyHeader: operationKeyHeader as never }))
        .toThrow(expect.objectContaining({ code: 'AUTHFN_CONFIG_INVALID' }));
    }
  );
});

describe('settling that fails', () => {
  /** The answer of a gateway whose step has no quota, for the same backend. */
  async function plainAnswer(path = '/work/200') {
    const { config, issue } = await serve(() => ({ code: 'admitted' }));
    const response = await gatewayOf(createAuthFnGatewayKeyAdmission(config)).send(path, [['authorization', `Bearer ${(await issue()).secret}`]]);
    return [response.status, headersOf(response), await response.text()];
  }
  const answerOf = async (response: Response) => [response.status, headersOf(response), await response.text()];

  it.each(['/work/200', '/work/500'])('leaves the answer of %s as it is, and is tried once', async (path) => {
    const { send, commits, releases, usage } = await start();
    for (const call of [commits, releases]) call.mockRejectedValue(new Error('internal text of 10.0.0.7'));
    const response = await send(path);
    const expected = await plainAnswer(path);
    expect(await answerOf(response)).toEqual(expected);
    expect(commits.mock.calls.length + releases.mock.calls.length).toBe(1);
    expect(failures()).toEqual([failed('AUTHFN_INTERNAL_ERROR')]);
    expect(JSON.stringify(events)).not.toContain('10.0.0.7');
    expect(await usage()).toEqual({ used: 0, reserved: 1 });
  });

  it('counts nothing when the hold expired before the backend answered', async () => {
    const { send, env, usage } = await start();
    work = (_request, response) => { env.to(new Date(START + 60_000).toISOString()); response.end('answer 200'); };
    expect(await (await send()).text()).toBe('answer 200');
    expect(failures()).toEqual([failed('AUTHFN_USAGE_EXPIRED')]);
    expect(await usage()).toEqual({ used: 0, reserved: 0 });
  });

  it('counts nothing for a key that was moved to another tenant meanwhile', async () => {
    const { send, config, keyId, usage, commits } = await start();
    work = (_request, response) => {
      void config.database.update({
        model: 'api_keys', where: [{ field: 'id', operator: 'eq', value: keyId }], data: { externalIdentity: 'org_two' }, namespace: 'authfn'
      }).then(() => response.end());
    };
    expect((await send()).status).toBe(200);
    expect(failures()).toEqual([failed('AUTHFN_USAGE_NOT_FOUND')]);
    expect(commits).not.toHaveBeenCalled();
    expect(await usage()).toEqual({ used: 0, reserved: 1 });
  });

  it.each<[string, (step: ApiKeyAdmission) => ApiKeyAdmission, string]>([
    ['has no settle', (step) => (check) => step(check), 'AUTHFN_CONFIG_INVALID'],
    ['does not pass the deadline on', (step) => Object.assign((check: Parameters<ApiKeyAdmission>[0]) => step(check), {
      settle: ((action, key, id) => (step.settle as Function)(action, key, id)) as Settle
    }), 'AUTHFN_INTERNAL_ERROR'],
    ['makes a reservation of its own', () => () => ({ code: 'admitted', reservation: { id: 'test-hold', expiresAt: '2099-12-01T00:00:00.000Z' } }), 'AUTHFN_USAGE_NOT_FOUND']
  ])('is reported when a step of the host %s', async (_name, wrap, errorType) => {
    const { send, commits } = await start({ wrap });
    expect((await send()).status).toBe(200);
    expect(failures()).toEqual([failed(errorType)]);
    expect(commits).not.toHaveBeenCalled();
  });

  /** Runs `act` until it waits for `reached`, then lets the time limit pass. The clock stays there for what comes late. */
  async function outlast<T>(act: () => Promise<T>, reached: Promise<void>): Promise<T> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const answer = act();
    await reached;
    await vi.advanceTimersByTimeAsync(AUTHFN_GATEWAY_OUTCOME_TIMEOUT_MS);
    return answer;
  }
  /** Lets everything run that waits for no timer. */
  const settled = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => { setImmediate(resolve); }); };

  it('holds the answer up for no more than the time limit', async () => {
    const { send, commits } = await start();
    const asked = new Promise<void>((resolve) => { commits.mockImplementation(() => { resolve(); return new Promise(() => undefined); }); });
    expect((await outlast(() => send(), asked)).status).toBe(200);
    expect(failures()).toHaveLength(1);
  });

  /** A settle of the host that waits before it calls the one it wraps. */
  function slowWrapper() {
    let [reach, go] = [() => {}, () => {}];
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    const waiting = new Promise<void>((resolve) => { go = resolve; });
    let ended: Promise<unknown>;
    const wrap = (step: ApiKeyAdmission) => Object.assign((check: Parameters<ApiKeyAdmission>[0]) => step(check), {
      settle: (async (...input) => { reach(); await waiting; ended = step.settle!(...input); return ended; }) as Settle
    });
    const finish = async () => { go(); await settled(); await expect(ended).rejects.toThrow('The check took too long'); };
    return { reached, wrap, finish };
  }

  it.each(['/work/200', '/work/500'])('asks BillFn nothing once the client has its answer to %s, however slow a wrapper is', async (path) => {
    const { reached, wrap, finish } = slowWrapper();
    const { send, usage, commits, releases } = await start({ wrap });
    await outlast(() => send(path), reached);
    await finish();
    expect([commits.mock.calls.length, releases.mock.calls.length]).toEqual([0, 0]);
    expect(await usage()).toEqual({ used: 0, reserved: 1 });
    expect(failures()).toHaveLength(1);
  });

  it('asks BillFn nothing after a direct call has failed for a slow wrapper', async () => {
    const { reached, wrap, finish } = slowWrapper();
    const { config, root, secret, keyId, usage, commits } = await start({ wrap });
    const answer = await verifyApiKey(config, root, secret, { now });
    const { id: reservationId } = (answer as Extract<typeof answer, { code: 'allowed' }>).reservation!;
    const error = await outlast(() => commitApiKeyUsage(config, root, { keyId, reservationId }).catch((cause) => cause), reached);
    expect(error).toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR', retryable: true });
    await finish();
    expect(commits).not.toHaveBeenCalled();
    expect(await usage()).toEqual({ used: 0, reserved: 1 });
  });

  it.each([true, false])('asks BillFn nothing when a wrapper of the outcome step is late or drops the deadline: %s', async (late) => {
    const { config, secret, usage, commits } = await start();
    const admit = createAuthFnGatewayKeyAdmission(config);
    let [reach, go] = [() => {}, () => {}];
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    const waiting = new Promise<void>((resolve) => { go = resolve; });
    let ended!: Promise<void>;
    const gateway = gatewayOf(async (input) => {
      const { onOutcome, ...admitted } = await admit(input);
      return {
        ...admitted,
        onOutcome: async (outcome, deadline) => {
          reach();
          if (late) await waiting;
          ended = onOutcome!(outcome, late ? deadline : undefined as never) as Promise<void>;
          return ended;
        }
      };
    });
    const send = () => gateway.send('/work/200', [['authorization', `Bearer ${secret}`]]);
    expect((await (late ? outlast(send, reached) : send())).status).toBe(200);
    go();
    await settled();
    await expect(ended).rejects.toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR' });
    expect(commits).not.toHaveBeenCalled();
    expect(failures()).toHaveLength(1);
    expect(await usage()).toEqual({ used: 0, reserved: 1 });
  });

  it('gives the units back before the event about a failed backend is delivered', async () => {
    const env = billing();
    const releases = vi.spyOn(env.billfn, 'releaseUsage');
    const seen: number[] = [];
    const { config, ada, issue } = await serve(createApiKeyQuotaAdmission({ billing: env.billfn, resource }));
    await env.entitle('running', ada.id);
    const { send } = createHarness(undefined, {
      onEvent: ({ type }) => { if (type === 'authfn.routing.backend_unavailable') seen.push(releases.mock.calls.length); },
      protectedRoutes: {
        backends: { work: { baseUrl: origin } }, routes: [{ path: '/work/**', backend: 'work' }], admit: createAuthFnGatewayKeyAdmission(config)
      }
    });
    BROKEN['closes the connection']!();
    expect((await send('/work/200', [['authorization', `Bearer ${(await issue()).secret}`]])).status).toBe(502);
    expect(seen).toEqual([1]);
    expect(await env.holds()).toEqual(['released']);
  });

  it('asks BillFn nothing when reading the key took the time', async () => {
    const { send, config, commits, usage } = await start();
    const findOne = config.database.findOne.bind(config.database);
    let go = () => {};
    let late: Promise<unknown> | undefined;
    const reached = new Promise<void>((resolve) => {
      work = (_request, response) => {
        config.database.findOne = (async (params: never) => {
          resolve();
          await (late ??= new Promise<void>((next) => { go = next; }));
          return findOne(params);
        }) as never;
        response.end();
      };
    });
    expect((await outlast(() => send(), reached)).status).toBe(200);
    go();
    await settled();
    expect(commits).not.toHaveBeenCalled();
    config.database.findOne = findOne as never;
    expect(await usage()).toEqual({ used: 0, reserved: 1 });
  });
});

describe('the outcome step of an admission', () => {
  const outcomes: AuthFnGatewayOutcome[] = [];
  const onOutcome = (outcome: AuthFnGatewayOutcome) => { outcomes.push(outcome); };
  beforeEach(() => { outcomes.length = 0; });

  it('is told once how the request ended, and nothing else', async () => {
    const seen: unknown[][] = [];
    const { send } = gatewayOf(() => ({ admitted: true, onOutcome: (...input: unknown[]) => { seen.push(input); } }));
    for (const status of [200, 304, 429, 500]) await send(`/work/${status}`, []);
    await send('/work/200', [], { method: 'POST', body: 'x'.repeat(65_537) });
    BROKEN['closes the connection']!();
    await send('/work/200', []);
    expect(seen).toEqual([
      ...[200, 304, 429, 500].map((status) => [{ type: 'answered', status }, expect.any(Number)]),
      [{ type: 'refused' }, expect.any(Number)], [{ type: 'failed' }, expect.any(Number)]
    ]);
  });

  it('is not asked for a request that was not admitted', async () => {
    for (const admitted of [false, 'yes', undefined]) {
      expect((await gatewayOf(() => ({ admitted: admitted as boolean, onOutcome })).send('/work/200', [])).status).toBe(401);
    }
    expect(outcomes).toEqual([]);
  });

  it('hears of a malformed dropHeaders, and is refused itself when it is no function', async () => {
    expect((await gatewayOf(() => ({ admitted: true, dropHeaders: 'x' as never, onOutcome })).send('/work/200', [])).status).toBe(500);
    expect(outcomes).toEqual([{ type: 'refused' }]);
    expect((await gatewayOf(() => ({ admitted: true, onOutcome: {} as never })).send('/work/200', [])).status).toBe(500);
    expect(received).toEqual([]);
  });

  it.each<[string, () => unknown]>([
    ['returns something', () => new Response('other', { status: 500 })],
    ['throws', () => { throw Object.assign(new Error('test-secret'), { code: 'TEST_CODE' }); }],
    ['rejects', () => Promise.reject(new Error('test-secret'))],
    ['rejects with an error that cannot be read', () => Promise.reject({ get code() { throw new Error('test-secret'); } })]
  ])('cannot change the answer when it %s', async (name, step) => {
    const response = await gatewayOf(() => ({ admitted: true, onOutcome: step as never })).send('/work/200', []);
    const plain = await gatewayOf(() => ({ admitted: true })).send('/work/200', []);
    expect([response.status, headersOf(response), await response.text()]).toEqual([plain.status, headersOf(plain), await plain.text()]);
    expect(failures()).toEqual(name === 'returns something' ? [] : [failed(name === 'throws' ? 'TEST_CODE' : 'UNKNOWN')]);
    expect(JSON.stringify(events)).not.toContain('test-secret');
  });
});

it('holds the answer up no longer than the time limit for the step and the event about it together', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  let asked = () => {};
  const reached = new Promise<void>((resolve) => { asked = resolve; });
  const { send } = createHarness(undefined, {
    onEvent: ({ type }) => type === 'authfn.routing.outcome_failed' ? new Promise<void>(() => undefined) : undefined,
    protectedRoutes: {
      backends: { work: { baseUrl: origin } }, routes: [{ path: '/work/**', backend: 'work' }],
      admit: () => ({
        admitted: true,
        onOutcome: () => {
          // As a step that keeps the process busy for 2 seconds and then waits.
          vi.advanceTimersByTime(2_000);
          asked();
          return new Promise((_resolve, reject) => { setTimeout(() => reject(new Error('test')), 500); });
        }
      })
    }
  });
  const start = performance.now();
  const answer = send('/work/200', []);
  await reached;
  await vi.advanceTimersByTimeAsync(1_000);
  expect((await answer).status).toBe(200);
  expect(performance.now() - start).toBe(AUTHFN_GATEWAY_OUTCOME_TIMEOUT_MS);
});

it('reports a step that kept the process busy past the time limit, although it returned', async () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  const { send } = gatewayOf(() => ({ admitted: true, onOutcome: () => { vi.advanceTimersByTime(AUTHFN_GATEWAY_OUTCOME_TIMEOUT_MS); } }));
  expect((await send('/work/200', [])).status).toBe(200);
  expect(failures()).toEqual([failed('ETIMEDOUT')]);
});

it('settles with a config that inherits its settings', async () => {
  const env = billing();
  const context = await serve(createApiKeyQuotaAdmission({ billing: env.billfn, resource }));
  await env.entitle('running', context.ada.id);
  const host: AuthFnRuntimeConfig = Object.create(context.config);
  const { secret } = await context.issue();
  expect((await gatewayOf(createAuthFnGatewayKeyAdmission(host)).send('/work/200', [['authorization', `Bearer ${secret}`]])).status).toBe(200);
  expect(await env.holds()).toEqual(['committed']);
});
