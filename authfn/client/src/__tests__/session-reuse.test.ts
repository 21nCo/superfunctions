import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAuthFnClient,
  createAuthFnRegionalClient,
  type AuthFnClientOptions,
  type AuthFnClientRequestMetric,
  type AuthFnErrorEnvelope,
  type AuthFnSessionEnvelope
} from '../index.js';

const START = Date.parse('2030-01-01T00:00:00.000Z');
const MAX_AGE_MS = 60_000;
const BASE_URL = 'https://account.example.com/auth';

type Answer = AuthFnSessionEnvelope | AuthFnErrorEnvelope;

function signedIn(actorId: string, expiresAt?: string): AuthFnSessionEnvelope {
  return {
    ok: true,
    data: {
      session: {
        id: `session-of-${actorId}`,
        type: 'session',
        subject: { actorId, actorType: 'user' },
        actorType: 'user',
        actorId,
        resourceIds: [],
        methods: ['password'],
        metadata: { nested: { plan: 'free' } },
        ...(expiresAt ? { expiresAt } : {})
      }
    },
    requestId: `request-of-${actorId}`
  };
}

const signedOut: AuthFnSessionEnvelope = { ok: true, data: { session: null }, requestId: 'request-signed-out' };
const failed: AuthFnErrorEnvelope = {
  ok: false,
  error: { code: 'AUTHFN_INTERNAL_ERROR', message: 'failed', retryable: true },
  requestId: 'request-failed'
};

const actorOf = (answer: Answer) => (answer.ok ? answer.data.session?.actorId ?? null : answer.error.code);

/** Lets everything that needs no further answer from the fake server run. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * A fake server. It answers a session check with `state.answer` as it is when
 * the check arrives and any other request with `state.changeAnswer`. While
 * `state.hold` is set, a request waits for its own `release()`.
 */
function fakeServer(answer: Answer = signedIn('user-a')) {
  const state = { answer, changeAnswer: signedOut as Answer, hold: false };
  const requests: Array<{ url: string; authorization: string | null; release: (body?: unknown) => void }> = [];
  const fetch = (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const body = url.endsWith('/session') ? state.answer : state.changeAnswer;
    return new Promise<Response>((resolve) => {
      const release = (other: unknown = body) => resolve(Response.json(other));
      requests.push({ url, authorization: new Headers(init?.headers).get('authorization'), release });
      if (!state.hold) {
        release();
      }
    });
  };
  return {
    state,
    requests,
    fetch: fetch as typeof globalThis.fetch,
    checks: () => requests.filter((request) => request.url.endsWith('/session'))
  };
}

/** The client uses the global fetch, unless `options` has another. */
function setup(options: AuthFnClientOptions = {}, answer?: Answer) {
  const server = fakeServer(answer);
  vi.stubGlobal('fetch', server.fetch);
  const client = createAuthFnClient({
    baseUrl: BASE_URL,
    sessionReuse: { maxAgeMs: MAX_AGE_MS },
    ...options
  });
  return { server, client };
}

async function expectRetryAfterAbort({ client, server }: ReturnType<typeof setup>) {
  server.state.hold = true;
  const controller = new AbortController();
  const first = client.getSession({ signal: controller.signal });
  await settle();
  expect(server.checks()).toHaveLength(1);
  controller.abort();
  expect(actorOf(await first)).toBe('AUTHFN_NETWORK_ERROR');

  server.state.hold = false;
  server.state.answer = signedIn('user-b');
  const retry = client.getSession();
  await settle();
  expect(server.checks()).toHaveLength(2);
  expect(actorOf(await retry)).toBe('user-b');
}

async function expectSharedRetryAfterJoinerAborts({ client, server }: ReturnType<typeof setup>) {
  server.state.hold = true;
  const starter = client.getSession();
  await settle();
  const controller = new AbortController();
  const joiner = client.getSession({ signal: controller.signal });
  await settle();
  expect(server.checks()).toHaveLength(1);
  controller.abort();
  expect(actorOf(await joiner)).toBe('AUTHFN_NETWORK_ERROR');

  server.state.answer = signedIn('user-b');
  const retries = [client.getSession(), client.getSession()];
  await settle();
  expect(server.checks()).toHaveLength(2);
  server.requests[1]!.release();
  expect((await Promise.all(retries)).map(actorOf)).toEqual(['user-b', 'user-b']);

  server.requests[0]!.release();
  expect(actorOf(await starter)).toBe('user-a');
  await settle();
  expect(actorOf(await client.getSession())).toBe('user-b');
  expect(server.checks()).toHaveLength(2);
}

beforeEach(() => {
  // setSystemTime moves only the date; advanceTimersByTime lets time pass on both clocks.
  vi.useFakeTimers({ toFake: ['Date', 'performance'], now: START });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('session reuse', () => {
  it('sends one request for two calls at once and one after, and one more after maxAgeMs', async () => {
    const { server, client } = setup();
    const answers = await Promise.all([client.getSession(), client.getSession()]);
    answers.push(await client.getSession());
    expect(answers).toEqual([signedIn('user-a'), signedIn('user-a'), signedIn('user-a')]);
    expect(server.requests).toHaveLength(1);

    vi.setSystemTime(START + MAX_AGE_MS - 1);
    await client.getSession();
    expect(server.requests).toHaveLength(1);

    vi.setSystemTime(START + MAX_AGE_MS);
    await client.getSession();
    expect(server.requests).toHaveLength(2);
  });

  it('counts the time from the start of the request', async () => {
    const { server, client } = setup();
    server.state.hold = true;
    const first = client.getSession();
    await settle();
    vi.setSystemTime(START + MAX_AGE_MS);
    server.state.hold = false;
    server.requests[0]!.release();
    await first;
    await client.getSession();
    expect(server.requests).toHaveLength(2);
  });

  it.each([
    ['the session expires', { expiresAt: START + 1_000, steps: [START + 1_000] }],
    ['its expiry is not a date', { expiresAt: Number.NaN, steps: [START] }],
    ['the clock moves back before the request', { steps: [START - 1] }],
    ['the clock moves back after a later use', { steps: [START + 5_000, START + 3_000] }]
  ] as Array<[string, { expiresAt?: number; steps: number[] }]>)('does not use an answer again when %s', async (_name, { expiresAt, steps }) => {
    const end = expiresAt === undefined
      ? undefined
      : Number.isNaN(expiresAt) ? 'not-a-date' : new Date(expiresAt).toISOString();
    const { server, client } = setup({}, signedIn('user-a', end));
    await client.getSession();
    for (const [index, at] of steps.entries()) {
      expect(server.requests).toHaveLength(1);
      vi.setSystemTime(at);
      await client.getSession();
      expect(server.requests).toHaveLength(index === steps.length - 1 ? 2 : 1);
    }
  });

  it('does not use an answer again after the clock was set back, also when it still reads later than before', async () => {
    const { server, client } = setup();
    await client.getSession();
    vi.advanceTimersByTime(20_000);
    vi.setSystemTime(START + 10_000);
    await client.getSession();
    expect(server.requests).toHaveLength(2);
  });

  it('does not use an answer again after the clock was set back by a few milliseconds', async () => {
    const { server, client } = setup();
    await client.getSession();
    vi.advanceTimersByTime(1_000);
    vi.setSystemTime(START + 990);
    await client.getSession();
    expect(server.requests).toHaveLength(2);
  });

  it('counts the time that passed when the clock runs slightly slow', async () => {
    const { server, client } = setup();
    await client.getSession();
    vi.advanceTimersByTime(MAX_AGE_MS - 1);
    vi.setSystemTime(START + MAX_AGE_MS - 6);
    await client.getSession();
    expect(server.requests).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await client.getSession();
    expect(server.requests).toHaveLength(2);
  });

  it('with maxAgeMs 0 shares only checks in flight', async () => {
    const { server, client } = setup({ sessionReuse: { maxAgeMs: 0 } });
    await Promise.all([client.getSession(), client.getSession()]);
    expect(server.requests).toHaveLength(1);
    await client.getSession();
    expect(server.requests).toHaveLength(2);
  });

  it('without the option sends a request per call, and invalidateSession does nothing', async () => {
    const { server, client } = setup({ sessionReuse: undefined });
    await Promise.all([client.getSession(), client.getSession({ fresh: true })]);
    client.invalidateSession();
    await client.getSession();
    expect(server.requests).toHaveLength(3);
  });

  it.each([
    ['signed-out', signedOut],
    ['error', failed]
  ])('shares a %s answer with the callers waiting for it, then forgets it', async (_name, answer) => {
    const { server, client } = setup({}, answer);
    expect(await Promise.all([client.getSession(), client.getSession()])).toEqual([answer, answer]);
    expect(server.requests).toHaveLength(1);
    server.state.answer = signedIn('user-a');
    expect(actorOf(await client.getSession())).toBe('user-a');
  });

  it('gives each caller its own copy', async () => {
    const { client } = setup();
    const [first, second] = await Promise.all([client.getSession(), client.getSession()]);
    for (const answer of [first, await client.getSession()]) {
      if (answer.ok && answer.data.session) {
        answer.data.session.actorId = 'changed';
        (answer.data.session.metadata!.nested as { plan: string }).plan = 'changed';
      }
    }
    expect(second).toEqual(signedIn('user-a'));
    expect(await client.getSession()).toEqual(signedIn('user-a'));
  });

  it.each([
    ['holds a function', { nested: { note: 'offline' }, retry: () => undefined }, { nested: { note: 'offline' } }],
    ['is a function', () => undefined, undefined]
  ])('gives waiting callers separate errors when the cause %s', async (_name, cause, copied) => {
    const { client } = setup({ fetch: () => Promise.reject(cause) });
    const answers = await Promise.all([client.getSession(), client.getSession()]);
    const [first, second] = answers.map((answer) => (answer as AuthFnErrorEnvelope).error);
    expect(first).toMatchObject({ code: 'AUTHFN_NETWORK_ERROR', retryable: true });
    expect(first!.details!.cause).toEqual(copied);
    expect(second).toEqual(first);
    if (copied) {
      (first!.details!.cause as { nested: { note: string } }).nested.note = 'changed';
      expect(second!.details!.cause).toEqual(copied);
    }
  });

  it.each(['bearer token function', 'abort signal'])('gives callers separate errors when one object comes from their %s', async (origin) => {
    const reason = { note: 'offline' };
    const { client } = setup(origin === 'abort signal' ? {} : { bearerToken: () => Promise.reject(reason) });
    const input = origin === 'abort signal' ? { signal: AbortSignal.abort(reason) } : undefined;
    const answers = await Promise.all([client.getSession(input), client.getSession(input)]);
    const [first, second] = answers.map((answer) => (answer as AuthFnErrorEnvelope).error.details!.cause as typeof reason);
    expect(first).toEqual(reason);
    first!.note = 'changed';
    expect([second, reason]).toEqual([{ note: 'offline' }, { note: 'offline' }]);
  });

  it.each([undefined, null, -1, Number.NaN, Number.POSITIVE_INFINITY, '60000'])('refuses maxAgeMs %s', (maxAgeMs) => {
    const sessionReuse = { maxAgeMs: maxAgeMs as number };
    expect(() => createAuthFnClient({ sessionReuse })).toThrow(TypeError);
    expect(() => createAuthFnRegionalClient({
      defaultRegionId: 'region-a',
      resolveBaseUrl: () => BASE_URL,
      clientOptions: { sessionReuse }
    })).toThrow(TypeError);
  });
});

describe('fresh checks', () => {
  it('sends a request with an answer kept, and keeps the new answer', async () => {
    const { server, client } = setup();
    await client.getSession();
    server.state.answer = signedIn('user-b');
    expect(actorOf(await client.getSession({ fresh: true }))).toBe('user-b');
    expect(actorOf(await client.getSession())).toBe('user-b');
    expect(server.requests).toHaveLength(2);
  });

  it('does not join an older check, lets later calls join, and the older answer replaces nothing', async () => {
    const { server, client } = setup();
    server.state.hold = true;
    const older = client.getSession();
    await settle();
    server.state.answer = signedIn('user-b');
    const fresh = client.getSession({ fresh: true });
    const later = client.getSession();
    await settle();
    expect(server.requests).toHaveLength(2);
    server.requests[1]!.release();
    expect([await fresh, await later].map(actorOf)).toEqual(['user-b', 'user-b']);
    server.requests[0]!.release();
    expect(actorOf(await older)).toBe('user-a');
    expect(actorOf(await client.getSession())).toBe('user-b');
    expect(server.requests).toHaveLength(2);
  });
});

describe('two accounts', () => {
  /** Each case changes the account from A to B in its own way. */
  const changes: Array<[string, (world: ReturnType<typeof accountWorld>) => unknown]> = [
    ['sign-out and sign-in', async ({ client }) => {
      await client.signOut();
      await client.signInWithPassword({ email: 'b@example.com', password: 'test-password' });
    }],
    ['a bearer token change', ({ credentials }) => { credentials.token = 'test-token-b'; }],
    ['a CSRF cookie change', ({ credentials }) => { credentials.cookie = 'authfn.csrf=test-csrf-b'; }],
    ['invalidateSession()', ({ client }) => client.invalidateSession()]
  ];

  function accountWorld() {
    const credentials = { token: 'test-token-a', cookie: 'authfn.csrf=test-csrf-a' };
    return {
      credentials,
      ...setup({ bearerToken: async () => credentials.token, cookieAccessor: () => credentials.cookie })
    };
  }

  it.each(changes)('never reuses the answer of A after %s', async (_name, change) => {
    const world = accountWorld();
    expect(actorOf(await world.client.getSession())).toBe('user-a');
    world.server.state.answer = signedIn('user-b');
    await change(world);
    expect(actorOf(await world.client.getSession())).toBe('user-b');
    expect(actorOf(await world.client.getSession())).toBe('user-b');
    expect(world.server.checks()).toHaveLength(2);
  });

  it.each(changes)('never uses a check of A still in flight after %s, also when it answers last', async (_name, change) => {
    const world = accountWorld();
    const { client, server } = world;
    server.state.hold = true;
    const waiting = client.getSession();
    await settle();
    server.state.hold = false;
    server.state.answer = signedIn('user-b');
    await change(world);
    expect(actorOf(await client.getSession())).toBe('user-b');
    server.requests[0]!.release();
    expect(actorOf(await waiting)).toBe('user-a');
    await settle();
    expect(actorOf(await client.getSession())).toBe('user-b');
    expect(server.checks()).toHaveLength(2);
  });

  it.each([
    ['bearer token', { token: 'test-token-b' }],
    ['CSRF cookie', { cookie: 'authfn.csrf=test-csrf-b' }]
  ])('does not keep an answer when the %s differs as it arrives, even if it changes back', async (_name, other) => {
    const { client, server, credentials } = accountWorld();
    const before = { ...credentials };
    server.state.hold = true;
    const waiting = client.getSession();
    await settle();
    Object.assign(credentials, other);
    server.state.hold = false;
    server.requests[0]!.release();
    await waiting;
    await settle();
    Object.assign(credentials, before);
    await client.getSession();
    expect(server.checks()).toHaveLength(2);
  });

  it('does not use an answer again when the CSRF cookie differed as the request left', async () => {
    // Read as the caller asks, as the request leaves, and then by everyone after.
    const cookies = ['authfn.csrf=test-csrf-a', 'authfn.csrf=test-csrf-b'];
    const { client, server } = setup({ cookieAccessor: () => cookies.shift() ?? 'authfn.csrf=test-csrf-a' }, signedIn('user-b'));
    server.state.hold = true;
    const waiting = client.getSession();
    await settle();
    server.state.hold = false;
    server.state.answer = signedIn('user-a');
    // Neither while that check is in flight nor after it answered.
    expect(actorOf(await client.getSession())).toBe('user-a');
    server.requests[0]!.release();
    expect(actorOf(await waiting)).toBe('user-b');
    await settle();
    expect(actorOf(await client.getSession())).toBe('user-a');
    expect(server.checks()).toHaveLength(2);
  });

  it.each(['kept', 'in flight'])('does not use an answer %s at another page whose relative base URL is another server path', async (when) => {
    vi.stubGlobal('location', { href: 'https://app.example.com/a/home' });
    const { client, server } = setup({ baseUrl: './auth' });
    server.state.hold = when === 'in flight';
    const first = client.getSession();
    await settle();
    server.state.hold = false;
    vi.stubGlobal('location', { href: 'https://app.example.com/a/settings' });
    const samePath = client.getSession();
    await settle();
    expect(server.checks()).toHaveLength(1);
    server.state.answer = signedIn('user-b');
    vi.stubGlobal('location', { href: 'https://app.example.com/b/home' });
    expect(actorOf(await client.getSession())).toBe('user-b');
    server.requests[0]!.release();
    expect([await first, await samePath].map(actorOf)).toEqual(['user-a', 'user-a']);
    expect(server.checks()).toHaveLength(2);
  });

  /** A server behind a wrapper of fetch that forwards each request only after `forward()`. */
  function waitingFetch(answer: Answer) {
    const server = fakeServer(answer);
    let forward!: () => void;
    const turn = new Promise<void>((resolve) => { forward = resolve; });
    const wait = async (target: typeof globalThis.fetch, args: Parameters<typeof globalThis.fetch>) => {
      await turn;
      return target(...args);
    };
    return { server, forward, wait };
  }

  type Fetch = typeof globalThis.fetch;
  const wrappers: Array<[string, (server: Fetch, wait: ReturnType<typeof waitingFetch>['wait']) => AuthFnClientOptions]> = [
    ['an own fetch', (server) => ({ fetch: (...args) => server(...args) })],
    ['an own fetch that waits', (server, wait) => ({ fetch: (...args) => wait(server, args) })],
    ['a wrapped global fetch', (server) => {
      vi.stubGlobal('fetch', function wrapper(...args: Parameters<Fetch>) { return server(...args); });
      return {};
    }],
    ['a wrapped global fetch that waits', (server, wait) => {
      vi.stubGlobal('fetch', (...args: Parameters<Fetch>) => wait(server, args));
      return {};
    }]
  ];

  it.each(wrappers)('shares and uses an answer again with a readable CSRF cookie and %s', async (_name, install) => {
    const { server, forward, wait } = waitingFetch(signedIn('user-a'));
    const client = createAuthFnClient({
      baseUrl: BASE_URL,
      cookieAccessor: () => 'authfn.csrf=test-csrf-a',
      sessionReuse: { maxAgeMs: MAX_AGE_MS },
      ...install(server.fetch, wait)
    });
    const both = Promise.all([client.getSession(), client.getSession()]);
    await settle();
    forward();
    expect((await both).map(actorOf)).toEqual(['user-a', 'user-a']);
    expect(actorOf(await client.getSession())).toBe('user-a');
    expect(server.checks()).toHaveLength(1);
  });

  it.each(wrappers)('does not use an answer of A for B when the CSRF cookie changes during a check with %s', async (_name, install) => {
    const credentials = { cookie: 'authfn.csrf=test-csrf-a' };
    const { server, forward, wait } = waitingFetch(signedIn('user-a'));
    const client = createAuthFnClient({
      baseUrl: BASE_URL,
      cookieAccessor: () => credentials.cookie,
      sessionReuse: { maxAgeMs: MAX_AGE_MS },
      ...install(server.fetch, wait)
    });
    server.state.hold = true;
    const first = client.getSession();
    await settle();
    credentials.cookie = 'authfn.csrf=test-csrf-b';
    forward();
    await settle();
    server.requests[0]!.release();
    expect(actorOf(await first)).toBe('user-a');
    await settle();
    server.state.hold = false;
    server.state.answer = signedIn('user-b');
    expect(actorOf(await client.getSession())).toBe('user-b');
    // Nor is it there for A again.
    credentials.cookie = 'authfn.csrf=test-csrf-a';
    server.state.answer = signedIn('user-a');
    await client.getSession();
    expect(server.checks()).toHaveLength(3);
  });

  describe('when the CSRF cookie changes to the one of B while a check that two callers share is held', () => {
    /** Both ask as A. The request leaves, with the cookies of the moment, only after `forward()`. */
    async function sharedCheck(input?: { signal?: AbortSignal }) {
      const credentials = { cookie: 'authfn.csrf=test-csrf-a' };
      const { server, forward, wait } = waitingFetch(signedIn('user-b'));
      const { client } = setup({
        fetch: (...args) => wait(server.fetch, args),
        cookieAccessor: () => credentials.cookie
      });
      server.state.hold = true;
      const starter = client.getSession();
      const joined = client.getSession(input);
      await settle();
      credentials.cookie = 'authfn.csrf=test-csrf-b';
      return { client, credentials, server, forward, starter, joined };
    }

    it('gives the answer only to the caller that started it, and the other asks again', async () => {
      const { server, forward, starter, joined } = await sharedCheck();
      forward();
      await settle();
      expect(server.checks()).toHaveLength(1);
      server.requests[0]!.release();
      expect(actorOf(await starter)).toBe('user-b');
      await settle();
      expect(server.checks()).toHaveLength(2);
      server.requests[1]!.release(signedIn('user-b2'));
      expect(actorOf(await joined)).toBe('user-b2');
    });

    it('does so too when a caller as B has started a new check before the answer', async () => {
      const { client, server, forward, starter, joined } = await sharedCheck();
      const third = client.getSession();
      await settle();
      forward();
      await settle();
      server.requests[0]!.release();
      expect(actorOf(await starter)).toBe('user-b');
      await settle();
      server.requests[1]!.release(signedIn('user-b2'));
      expect([await joined, await third].map(actorOf)).toEqual(['user-b2', 'user-b2']);
      expect(server.checks()).toHaveLength(2);
    });

    it.each([
      ['a signed-out answer', signedOut, () => undefined],
      ['an error answer', failed, () => undefined],
      ['a signed-in answer after invalidateSession()', signedIn('user-b'),
        (client: ReturnType<typeof createAuthFnClient>) => client.invalidateSession()]
    ])('still gives both %s', async (_name, answer, change) => {
      const { client, server, forward, starter, joined } = await sharedCheck();
      change(client);
      forward();
      await settle();
      server.requests[0]!.release(answer);
      expect(await Promise.all([starter, joined])).toEqual([answer, answer]);
      expect(server.checks()).toHaveLength(1);
    });

    it('settles the other at once when it aborts while it asks again', async () => {
      const controller = new AbortController();
      const { server, forward, starter, joined } = await sharedCheck({ signal: controller.signal });
      forward();
      await settle();
      server.requests[0]!.release();
      await starter;
      await settle();
      expect(server.checks()).toHaveLength(2);
      controller.abort();
      expect(actorOf(await joined)).toBe('AUTHFN_NETWORK_ERROR');
    });

    it('lets the other join one more check, and then sends a request for it alone', async () => {
      const { client, credentials, server, forward, starter, joined } = await sharedCheck();
      const second = client.getSession();
      await settle();
      forward();
      await settle();
      server.requests[0]!.release();
      await starter;
      await settle();
      // The other has joined the second check. The cookie changes again, with a third check started.
      expect(server.checks()).toHaveLength(2);
      credentials.cookie = 'authfn.csrf=test-csrf-c';
      const third = client.getSession();
      await settle();
      server.requests[1]!.release();
      await second;
      await settle();
      expect(server.checks()).toHaveLength(4);
      credentials.cookie = 'authfn.csrf=test-csrf-d';
      server.requests[3]!.release(signedIn('user-d'));
      expect(actorOf(await joined)).toBe('user-d');
      server.requests[2]!.release();
      await third;
      expect(server.checks()).toHaveLength(4);
    });
  });

  it('gives an answer only to the caller that started the check when the CSRF cookie differed as the request left', async () => {
    // Read as each of the two callers asks, as the request leaves, and then by everyone after.
    const cookies = ['authfn.csrf=test-csrf-a', 'authfn.csrf=test-csrf-a', 'authfn.csrf=test-csrf-b'];
    const { client, server } = setup({ cookieAccessor: () => cookies.shift() ?? 'authfn.csrf=test-csrf-a' }, signedIn('user-b'));
    server.state.hold = true;
    const both = Promise.all([client.getSession(), client.getSession()]);
    await settle();
    expect(cookies).toHaveLength(0);
    expect(server.checks()).toHaveLength(1);
    server.state.hold = false;
    server.state.answer = signedIn('user-a');
    server.requests[0]!.release();
    expect((await both).map(actorOf)).toEqual(['user-b', 'user-a']);
    expect(server.checks()).toHaveLength(2);
  });

  it('sends a shared check to the URL it is kept for, also when a wrapped global fetch waits while the page moves', async () => {
    vi.stubGlobal('location', { href: 'https://app.example.com/a/home' });
    const { server, forward, wait } = waitingFetch(signedIn('user-a'));
    // As a browser does, resolves the URL only when the request leaves.
    vi.stubGlobal('fetch', (...args: Parameters<Fetch>) => wait((input, init) =>
      server.fetch(new URL(String(input), globalThis.location.href).href, init), args));
    const client = createAuthFnClient({ baseUrl: './auth', sessionReuse: { maxAgeMs: MAX_AGE_MS } });
    server.state.hold = true;
    const first = client.getSession();
    await settle();
    // The request leaves at another page, and the first page is back before the answer.
    vi.stubGlobal('location', { href: 'https://app.example.com/b/home' });
    forward();
    await settle();
    vi.stubGlobal('location', { href: 'https://app.example.com/a/home' });
    server.requests[0]!.release();
    await first;
    await settle();
    server.state.hold = false;
    await client.getSession();
    expect(server.requests.map((request) => request.url)).toEqual(['https://app.example.com/a/auth/session']);
  });

  it('gives an answer only to its own caller when only the own fetch can resolve a relative base URL', async () => {
    const server = fakeServer();
    const origins = ['https://a.example.com', 'https://b.example.com', 'https://a.example.com'];
    const client = createAuthFnClient({
      baseUrl: '/auth',
      fetch: (input, init) => {
        const origin = origins.shift()!;
        server.state.answer = signedIn(origin.includes('//a.') ? 'user-a' : 'user-b');
        return server.fetch(new URL(String(input), origin).href, init);
      },
      sessionReuse: { maxAgeMs: MAX_AGE_MS }
    });
    const answers = await Promise.all([client.getSession(), client.getSession()]);
    answers.push(await client.getSession());
    expect(answers.map(actorOf)).toEqual(['user-a', 'user-b', 'user-a']);
    expect(server.checks()).toHaveLength(3);
  });

  it.each(['bearer token', 'cookie'])('keeps nothing when reading the %s as the answer arrives invalidates', async (read) => {
    let arrived = false;
    const invalidateOnce = () => {
      if (arrived) {
        arrived = false;
        client.invalidateSession();
      }
    };
    const { client, server } = setup(read === 'cookie'
      ? { cookieAccessor: () => { invalidateOnce(); return undefined; } }
      : { bearerToken: () => { invalidateOnce(); return 'test-token-a'; } });
    server.state.hold = true;
    const first = client.getSession();
    await settle();
    arrived = true;
    server.state.hold = false;
    server.requests[0]!.release();
    expect(actorOf(await first)).toBe('user-a');
    await settle();
    expect(arrived).toBe(false);
    server.state.answer = signedIn('user-b');
    expect(actorOf(await client.getSession())).toBe('user-b');
    expect(server.checks()).toHaveLength(2);
  });

  it('shares and uses an answer again with an own fetch and a readable CSRF cookie when no cookies are sent', async () => {
    const credentials = { token: 'test-token-a' };
    const server = fakeServer();
    const client = createAuthFnClient({
      baseUrl: BASE_URL,
      fetch: server.fetch,
      credentials: 'omit',
      bearerToken: () => credentials.token,
      cookieAccessor: () => 'authfn.csrf=test-csrf-a',
      sessionReuse: { maxAgeMs: MAX_AGE_MS }
    });
    await Promise.all([client.getSession(), client.getSession()]);
    await client.getSession();
    expect(server.checks()).toHaveLength(1);
    credentials.token = 'test-token-b';
    server.state.answer = signedIn('user-b');
    expect(actorOf(await client.getSession())).toBe('user-b');
    expect(server.checks()).toHaveLength(2);
  });

  it('uses an answer again with an own fetch when no CSRF cookie can be read', async () => {
    const server = fakeServer();
    const client = createAuthFnClient({ baseUrl: BASE_URL, fetch: server.fetch, sessionReuse: { maxAgeMs: MAX_AGE_MS } });
    await Promise.all([client.getSession(), client.getSession()]);
    await client.getSession();
    expect(server.checks()).toHaveLength(1);
  });

  describe('while the token of an answer is read again', () => {
    /** Tokens are read as the first caller asks, slowly as the answer arrives, and then by everyone after. */
    async function unconfirmed() {
      let confirm!: (token: string) => void;
      const slow = new Promise<string>((resolve) => { confirm = resolve; });
      const reads: Array<string | Promise<string>> = ['test-token-a', slow];
      const credentials = { cookie: 'authfn.csrf=test-csrf-a' };
      const world = setup({
        bearerToken: () => reads.shift() ?? 'test-token-a',
        cookieAccessor: () => credentials.cookie
      });
      // The first caller does not wait for the slow read.
      expect(actorOf(await world.client.getSession())).toBe('user-a');
      world.server.state.answer = signedIn('user-a2');
      return { ...world, confirm, credentials };
    }

    it.each([
      ['uses the answer once the token is confirmed', 'test-token-a', 'user-a', 1],
      ['sends a request when the token is another one', 'test-token-b', 'user-a2', 2]
    ])('a caller waits, and %s', async (_name, token, actor, checks) => {
      const { client, server, confirm } = await unconfirmed();
      const waiting = client.getSession();
      await settle();
      expect(server.checks()).toHaveLength(1);
      confirm(token);
      expect(actorOf(await waiting)).toBe(actor);
      expect(server.checks()).toHaveLength(checks);
    });

    it.each([
      ['invalidateSession()', ({ client }: Awaited<ReturnType<typeof unconfirmed>>) => client.invalidateSession()],
      ['a CSRF cookie change', ({ credentials }: Awaited<ReturnType<typeof unconfirmed>>) => {
        credentials.cookie = 'authfn.csrf=test-csrf-b';
      }]
    ])('a waiting caller does not get the answer after %s', async (_name, change) => {
      const world = await unconfirmed();
      const waiting = world.client.getSession();
      await settle();
      change(world);
      world.confirm('test-token-a');
      expect(actorOf(await waiting)).toBe('user-a2');
      expect(world.server.checks()).toHaveLength(2);
    });

    it('a waiting caller that aborts settles at once, and a fresh check does not wait', async () => {
      const { client, server } = await unconfirmed();
      const controller = new AbortController();
      const waiting = client.getSession({ signal: controller.signal });
      await settle();
      controller.abort();
      expect(actorOf(await waiting)).toBe('AUTHFN_NETWORK_ERROR');
      expect(server.checks()).toHaveLength(1);
      expect(actorOf(await client.getSession({ fresh: true }))).toBe('user-a2');
    });
  });

  it('calls the bearer token function on the options, as other requests do', async () => {
    const options = {
      token: 'test-token-a',
      bearerToken() { return this.token; }
    };
    const server = fakeServer();
    const client = createAuthFnClient(Object.assign(options, {
      baseUrl: BASE_URL,
      fetch: server.fetch,
      sessionReuse: { maxAgeMs: MAX_AGE_MS }
    }));
    expect(actorOf(await client.getSession())).toBe('user-a');
    expect(server.requests[0]!.authorization).toBe('Bearer test-token-a');
  });

  it('sends the check with the token the answer is kept for', async () => {
    let reads = 0;
    const { client, server } = setup({ bearerToken: () => `test-token-${(reads += 1)}` });
    await client.getSession();
    expect(reads).toBe(2);
    expect(server.requests[0]!.authorization).toBe('Bearer test-token-1');
  });

  it('answers as without the option when the bearer token fails, and keeps nothing', async () => {
    let fails = true;
    const { client, server } = setup({
      bearerToken: () => {
        if (fails) {
          throw new Error('no token');
        }
        return 'test-token-a';
      }
    });
    expect(await client.getSession()).toMatchObject({
      ok: false,
      error: { code: 'AUTHFN_NETWORK_ERROR', message: 'no token', retryable: true }
    });
    expect(server.requests).toHaveLength(0);
    fails = false;
    expect(actorOf(await client.getSession())).toBe('user-a');
  });

  it('still checks the session when the cookie cannot be read', async () => {
    const { client, server } = setup({ cookieAccessor: () => { throw new Error('no cookies'); } });
    await client.getSession();
    expect(actorOf(await client.getSession())).toBe('user-a');
    expect(server.requests).toHaveLength(1);
  });
});

describe('requests that can change the session', () => {
  const signIn = { email: 'b@example.com', password: 'test-password' };

  it.each(['before', 'after'])('does not keep a check started during a sign-in that answers %s it settles', async (order) => {
    const { client, server } = setup();
    server.state.hold = true;
    const change = client.signInWithPassword(signIn);
    const check = client.getSession();
    await settle();
    expect(server.requests).toHaveLength(2);
    const [changeRequest, checkRequest] = server.requests;
    server.state.hold = false;
    server.state.answer = signedIn('user-b');
    if (order === 'before') {
      checkRequest!.release();
      expect(actorOf(await check)).toBe('user-a');
      // The sign-in is still in flight, and even now the answer is not kept.
      expect(actorOf(await client.getSession())).toBe('user-b');
      changeRequest!.release();
      await change;
    } else {
      changeRequest!.release();
      await change;
      checkRequest!.release();
      expect(actorOf(await check)).toBe('user-a');
    }
    const sent = server.checks().length;
    expect(actorOf(await client.getSession())).toBe('user-b');
    expect(server.checks()).toHaveLength(sent + 1);
  });

  it.each([
    ['a failed sign-in', 2, (client: ReturnType<typeof createAuthFnClient>) => client.signInWithPassword(signIn)],
    ['an account deletion', 2, (client: ReturnType<typeof createAuthFnClient>) => client.deleteAccount()],
    ['a social handoff', 2, (client: ReturnType<typeof createAuthFnClient>) =>
      client.exchangeSocialHandoff({ code: 'test-code', verifier: 'test-verifier' })],
    ['a region lookup', 1, (client: ReturnType<typeof createAuthFnClient>) =>
      client.lookupRegion({ identifier: 'b@example.com' })],
    ['a read', 1, (client: ReturnType<typeof createAuthFnClient>) => client.listSessions()]
  ] as const)('after %s, two calls have sent %i checks', async (_name, checks, request) => {
    const { client, server } = setup();
    server.state.changeAnswer = failed;
    await client.getSession();
    expect(await request(client)).toMatchObject({ ok: false });
    await client.getSession();
    expect(server.checks()).toHaveLength(checks);
  });
});

describe('aborted callers', () => {
  it('sends a new check when the only caller of a hanging check aborts', async () => {
    await expectRetryAfterAbort(setup());
  });

  it('sends a new check when reading the retry cookie aborts the waiting caller', async () => {
    const controller = new AbortController();
    let abortOnRead = false;
    const { client, server } = setup({
      cookieAccessor: () => {
        if (abortOnRead) {
          controller.abort();
        }
        return undefined;
      }
    });
    server.state.hold = true;
    const first = client.getSession({ signal: controller.signal });
    await settle();
    expect(server.checks()).toHaveLength(1);

    server.state.hold = false;
    server.state.answer = signedIn('user-b');
    abortOnRead = true;
    const retry = client.getSession();
    expect(actorOf(await first)).toBe('AUTHFN_NETWORK_ERROR');
    await settle();
    expect(server.checks()).toHaveLength(2);
    expect(actorOf(await retry)).toBe('user-b');
  });

  it('leaves a check of another caller shared when reading the cookie aborts a caller before it joins', async () => {
    const controller = new AbortController();
    let abortOnRead = false;
    const { client, server } = setup({
      cookieAccessor: () => {
        if (abortOnRead) {
          controller.abort();
        }
        return undefined;
      }
    });
    server.state.hold = true;
    const starter = client.getSession();
    await settle();
    expect(server.checks()).toHaveLength(1);

    abortOnRead = true;
    expect(actorOf(await client.getSession({ signal: controller.signal }))).toBe('AUTHFN_NETWORK_ERROR');
    abortOnRead = false;
    const later = client.getSession();
    await settle();
    expect(server.checks()).toHaveLength(1);
    server.requests[0]!.release();
    expect((await Promise.all([starter, later])).map(actorOf)).toEqual(['user-a', 'user-a']);
  });

  it('still sends a new check after an abort with reuse disabled', async () => {
    await expectRetryAfterAbort(setup({ sessionReuse: undefined }));
  });

  it('lets an earlier abort listener retry before the check sees the event', async () => {
    const { client, server } = setup();
    server.state.hold = true;
    const starter = client.getSession();
    const controller = new AbortController();
    let retry: ReturnType<typeof client.getSession> | undefined;
    controller.signal.addEventListener('abort', (event) => {
      // Hold open the gap between browser listeners, where the retry can run.
      event.stopImmediatePropagation();
      retry = client.getSession();
    }, { once: true });
    const joiner = client.getSession({ signal: controller.signal });
    await settle();
    expect(server.checks()).toHaveLength(1);

    server.state.answer = signedIn('user-b');
    controller.abort();
    await settle();
    controller.signal.dispatchEvent(new Event('abort'));
    expect(server.checks()).toHaveLength(2);
    server.requests[1]!.release();
    expect(actorOf((await retry)!)).toBe('user-b');
    expect(actorOf(await joiner)).toBe('AUTHFN_NETWORK_ERROR');
    server.requests[0]!.release();
    expect(actorOf(await starter)).toBe('user-a');
  });

  it('starts one shared retry after a joiner aborts and gives the starter its original answer', async () => {
    await expectSharedRetryAfterJoinerAborts(setup());
  });

  it('settles the aborted caller at once and answers the other from the one request', async () => {
    const metrics: AuthFnClientRequestMetric[] = [];
    const { client, server } = setup({ onRequestMetric: (metric) => metrics.push(metric) });
    server.state.hold = true;
    const controller = new AbortController();
    const aborted = client.getSession({ signal: controller.signal });
    const other = client.getSession({ signal: new AbortController().signal });
    await settle();
    controller.abort();
    expect(await aborted).toMatchObject({
      ok: false,
      error: { code: 'AUTHFN_NETWORK_ERROR', retryable: true, details: { name: 'AbortError' } },
      requestId: 'authfn-transport-error'
    });
    server.requests[0]!.release();
    expect(actorOf(await other)).toBe('user-a');
    expect(server.requests).toHaveLength(1);
    expect(metrics).toMatchObject([{ path: '/session', ok: true }]);
  });

  it('keeps the answer of a check whose only caller aborted', async () => {
    const { client, server } = setup();
    server.state.hold = true;
    const controller = new AbortController();
    const aborted = client.getSession({ signal: controller.signal });
    await settle();
    controller.abort();
    expect(actorOf(await aborted)).toBe('AUTHFN_NETWORK_ERROR');
    server.requests[0]!.release();
    await settle();
    expect(actorOf(await client.getSession())).toBe('user-a');
    expect(server.requests).toHaveLength(1);
  });

  it.each(['before the call', 'while the token resolves'])('sends nothing when the signal aborts %s', async (when) => {
    const { client, server } = setup({ bearerToken: () => new Promise(() => undefined) });
    const controller = new AbortController();
    if (when === 'before the call') {
      controller.abort();
    }
    const answer = client.getSession({ signal: controller.signal });
    await settle();
    controller.abort();
    expect(actorOf(await answer)).toBe('AUTHFN_NETWORK_ERROR');
    expect(server.requests).toHaveLength(0);
  });
});

describe('a signal aborted by the bearer token function', () => {
  it('settles the caller at once and sends nothing', async () => {
    const controller = new AbortController();
    const { client, server } = setup({
      bearerToken: () => {
        controller.abort();
        return new Promise(() => undefined);
      }
    });
    expect(actorOf(await client.getSession({ signal: controller.signal }))).toBe('AUTHFN_NETWORK_ERROR');
    expect(server.requests).toHaveLength(0);
  });
});

describe('a relative base URL with an own fetch', () => {
  /** A page, and an app whose fetch sends relative addresses to its API. */
  function setupMapped(create: (options: AuthFnClientOptions) => ReturnType<typeof createAuthFnClient>) {
    vi.stubGlobal('location', { href: 'https://app.example.com/home' });
    const server = fakeServer();
    const addresses: unknown[] = [];
    const client = create({
      fetch: (input, init) => {
        addresses.push(input);
        return server.fetch(new URL(String(input), 'https://api.example.com').href, init);
      },
      sessionReuse: { maxAgeMs: MAX_AGE_MS }
    });
    return { client, server, addresses };
  }

  it.each([
    ['client', (options: AuthFnClientOptions) => createAuthFnClient({ ...options, baseUrl: '/auth' })],
    ['client without a baseUrl', (options: AuthFnClientOptions) => createAuthFnClient(options)],
    ['regional client', (options: AuthFnClientOptions) => createAuthFnRegionalClient({
      defaultRegionId: 'region-a',
      resolveBaseUrl: () => '/auth',
      clientOptions: options
    })]
  ])('sends each check of a %s on its own, with the address unchanged', async (_name, create) => {
    const { client, server, addresses } = setupMapped(create);
    server.state.hold = true;
    const atOnce = [client.getSession(), client.getSession()];
    await settle();
    expect(server.requests).toHaveLength(2);
    server.state.hold = false;
    server.requests.forEach((request) => request.release());
    await Promise.all(atOnce);

    server.state.answer = signedIn('user-b');
    expect(actorOf(await client.getSession())).toBe('user-b');
    server.state.answer = signedIn('user-c');
    expect(actorOf(await client.getSession({ fresh: true }))).toBe('user-c');
    server.state.answer = signedIn('user-d');
    expect(actorOf(await client.getSession())).toBe('user-d');
    client.invalidateSession();
    server.state.answer = signedIn('user-e');
    expect(actorOf(await client.getSession())).toBe('user-e');

    expect(addresses).toEqual(Array(6).fill('/auth/session'));
    expect(server.requests.map((request) => request.url)).toEqual(Array(6).fill('https://api.example.com/auth/session'));
  });

  it('reads no cookie and gives the error cause itself, as without the option', async () => {
    vi.stubGlobal('location', { href: 'https://app.example.com/home' });
    const cause = { retry: () => undefined };
    const cookieAccessor = vi.fn(() => undefined);
    const { client } = setup({ baseUrl: '/auth', fetch: () => Promise.reject(cause), cookieAccessor });
    const answer = await client.getSession() as AuthFnErrorEnvelope;
    expect(answer.error.details!.cause).toBe(cause);
    expect(cookieAccessor).not.toHaveBeenCalled();
  });

  it('drops the answer of another region with a full base URL on a fresh check', async () => {
    const server = fakeServer();
    const client = createAuthFnRegionalClient({
      defaultRegionId: 'region-a',
      resolveBaseUrl: (regionId) => (regionId === 'region-a' ? BASE_URL : '/auth'),
      clientOptions: { fetch: server.fetch, sessionReuse: { maxAgeMs: MAX_AGE_MS } }
    });
    await client.getSession();
    client.setCurrentRegionId('region-b');
    await client.getSession({ fresh: true });
    client.setCurrentRegionId('region-a');
    await client.getSession();
    expect(server.checks()).toHaveLength(3);
  });
});

describe('regional client', () => {
  function setupRegional(resolveBaseUrl: (regionId: string) => string) {
    const server = fakeServer();
    const client = createAuthFnRegionalClient({
      defaultRegionId: 'region-a',
      resolveBaseUrl,
      clientOptions: { fetch: server.fetch, sessionReuse: { maxAgeMs: MAX_AGE_MS } }
    });
    return { server, client };
  }

  it('sends a new check in the same region after the caller of a hanging check aborts', async () => {
    await expectRetryAfterAbort(setupRegional(() => BASE_URL));
  });

  it('shares the retry in the same region after a joiner aborts and keeps the newer answer', async () => {
    await expectSharedRetryAfterJoinerAborts(setupRegional(() => BASE_URL));
  });

  it.each([
    ['its own URL', (regionId: string) => `https://${regionId}.example.com/auth`],
    ['the same URL', () => BASE_URL]
  ])('does not return the answer of region A for region B with %s', async (_name, resolveBaseUrl) => {
    const { client, server } = setupRegional(resolveBaseUrl);
    await client.getSession();
    await client.getSession();
    expect(server.requests).toHaveLength(1);
    server.state.answer = signedIn('user-b');
    client.setCurrentRegionId('region-b');
    expect(actorOf(await client.getSession())).toBe('user-b');
  });

  it.each([
    ['a sign-out in region B', async (client: ReturnType<typeof setupRegional>['client']) => {
      client.setCurrentRegionId('region-b');
      await client.signOut();
      client.setCurrentRegionId('region-a');
    }],
    ['invalidateSession()', async (client: ReturnType<typeof setupRegional>['client']) => client.invalidateSession()]
  ])('drops the answer of region A after %s', async (_name, change) => {
    const { client, server } = setupRegional((regionId) => `https://${regionId}.example.com/auth`);
    await client.getSession();
    server.state.answer = signedOut;
    await change(client);
    expect(actorOf(await client.getSession())).toBeNull();
    expect(server.checks()).toHaveLength(2);
  });
});
