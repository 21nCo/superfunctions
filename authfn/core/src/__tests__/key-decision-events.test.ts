import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WITHIN_LIMIT } from '../core/api-key-decision-events.js';
import { createApiKeyRateLimitAdmission } from '../core/api-key-limit-admission.js';
import { createApiKeyQuotaAdmission } from '../core/api-key-quota-admission.js';
import {
  authenticateApiKey,
  authenticateRootApiKey,
  cancelApiKeyUsage,
  commitApiKeyUsage,
  findApiKeyById,
  revokeApiKeyById,
  setApiKeyEnabled,
  updateApiKey,
  verifyApiKey,
  type ApiKeyAdmission,
  type ApiKeyDecisionEvent
} from '../core/api-keys.js';
import { AuthFnValidationError } from '../core/errors.js';
import { createAuthFnGatewayKeyAdmission, type AuthFnGatewayKeyAdmissionOptions } from '../core/gateway-key-admission.js';
import { authfn, type AuthFnRuntimeConfig } from '../index.js';
import { hashSecret } from '../core/sessions.js';
import { NOW, postApiKeyVerification } from './api-key-helpers.js';
import { LIMITS, now, OPERATOR, start } from './api-key-limit-helpers.js';
import { billing, resource } from './api-key-quota-helpers.js';
import { createHarness } from './gateway-harness.js';
import { createTestServer } from './test-server.js';

// LogFn's own contract, so the two cannot drift apart. The path is a variable to keep LogFn out of this package's
// type check and build.
const logFnContract: string = '../../../../logfn/typescript/src/key-decision.js';
const logFn = await import(logFnContract) as {
  validateKeyDecisionEvent(value: unknown): { valid: boolean; event?: unknown; issues: unknown[] };
};

type Config = AuthFnRuntimeConfig;
type Listener = NonNullable<Config['onApiKeyDecision']>;
type Context = Awaited<ReturnType<typeof open>>;

const REQUEST_ID = 'req_0000000000000001';
/** What an event holds for a request ID. */
const hashOf = (id: string) => `req_${createHash('sha256').update(`authfn:request-id:${id}`).digest('hex').slice(0, 32)}`;
const TENANT = 'test-tenant@example.com';
const ERROR_TEXT = 'test failure';

afterEach(() => { vi.useRealTimers(); });

/** A server with a key, a limit of 2 requests and a quota of 10 units, which `step` puts to use. */
async function open(cache = false, step: 'none' | 'limit' | 'quota' | 'both' | ApiKeyAdmission = 'both') {
  const context = await start(cache);
  const env = billing();
  await env.entitle('monthly', context.ada.id);
  const limit = createApiKeyRateLimitAdmission({ ...context.config, apiKeyRateLimit: LIMITS }, { atomicStore: context.atomicStore });
  const quota = createApiKeyQuotaAdmission({
    billing: env.billfn, resource: ({ externalIdentity }) => externalIdentity === 'test-free' ? null : resource
  });
  const both = Object.assign(async (check: Parameters<ApiKeyAdmission>[0]) => {
    const limited = await limit(check);
    return limited.code === 'admitted' ? quota(check) : limited;
  }, { settle: quota.settle });
  const events: ApiKeyDecisionEvent[] = [];
  const listener = vi.fn<Listener>((event) => { events.push(event); });
  const config: Config = {
    ...context.config,
    // The gateway refuses to run with limits that nothing enforces.
    apiKeyRateLimit: step === 'none' ? undefined : LIMITS,
    apiKeyAdmission: typeof step === 'function' ? step : { none: undefined, limit, quota, both }[step],
    onApiKeyDecision: listener
  };
  const key = await context.issue(context.ada.id, TENANT);
  return { ...context, env, config, key, events, listener };
}

type Ask = (secret: string, operationKey?: string, config?: Config, requestId?: string) => Promise<{ status: number; text: string }>;

/** Everything that asks for a verification; each gives what its caller gets. */
const callers: Record<string, (context: Context, options?: AuthFnGatewayKeyAdmissionOptions) => Ask> = {
  'the function': ({ root, config }) => async (secret, operationKey, through = config, requestId = REQUEST_ID) => {
    const answer = await verifyApiKey(through, root, secret, { now, operationKey, requestId });
    return { status: 200, text: JSON.stringify(answer) };
  },
  'the route': ({ rootSecret, config }) => async (secret, operationKey, through = config, requestId = REQUEST_ID) => {
    const { status, text } = await postApiKeyVerification(
      through, { authorization: `Bearer ${rootSecret}`, 'x-request-id': requestId }, JSON.stringify({ secret, operationKey })
    );
    return { status, text };
  },
  'the gateway': ({ config }, options) => async (secret, operationKey, through = config, requestId = REQUEST_ID) => {
    const gateway = createHarness(undefined, {
      protectedRoutes: {
        backends: { work: { baseUrl: 'http://127.0.0.1:9' } }, routes: [{ path: '/work/**', backend: 'work' }],
        admit: async (input) => {
          await createAuthFnGatewayKeyAdmission(through, options)(input);
          // Admitted: the backend is not part of these tests. No refusal or failure of the check has this code.
          throw new AuthFnValidationError('Admitted');
        }
      }
    });
    const response = await gateway.send('/work/200', [
      ['authorization', `Bearer ${secret}`], ['x-request-id', requestId],
      ...(operationKey === undefined ? [] : [['idempotency-key', operationKey] as [string, string]])
    ]);
    return { status: response.status, text: await response.text() };
  }
};

const eventOf = (
  stage: string, category: string, keyId?: string, requestId = REQUEST_ID
) => ({
  version: '1', eventType: 'logfn.key_decision', stage, decision: category === 'allowed' ? 'allow' : 'deny', category,
  timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/), correlation: { requestId: hashOf(requestId) }, identity: keyId === undefined ? {} : { keyId }
});

function expectValid(events: unknown[]) {
  for (const event of events) expect(logFn.validateKeyDecisionEvent(event)).toEqual({ valid: true, event, issues: [] });
}

interface Decision {
  name: string;
  step?: Parameters<typeof open>[1];
  /** What happens before the check, which can choose another key. */
  before?: (context: Context, ask: Ask) => Promise<{ secret: string; keyId?: string } | void>;
  operationKey?: string;
  stage: string;
  category: string;
}

const decisions: Decision[] = [
  { name: 'unknown', before: async () => ({ secret: 'test-unknown-key' }), stage: 'verify', category: 'invalid_key' },
  { name: 'a root key', before: async ({ rootSecret }) => ({ secret: rootSecret }), stage: 'verify', category: 'invalid_key' },
  {
    name: 'disabled', stage: 'verify', category: 'disabled_key',
    before: async ({ config, key }) => { await setApiKeyEnabled(config, OPERATOR, key.keyId, false, { now }); }
  },
  {
    name: 'expired', stage: 'verify', category: 'expired_key',
    before: async ({ config, key }) => {
      await config.database.update({
        model: 'api_keys', where: [{ field: 'id', operator: 'eq', value: key.keyId }], data: { expiresAt: new Date(1_000) }, namespace: 'authfn'
      });
    }
  },
  {
    name: 'revoked', stage: 'verify', category: 'revoked_key',
    before: async ({ config, key }) => { await revokeApiKeyById(config, key.keyId, { now }); }
  },
  { name: 'allowed without a step', step: 'none', stage: 'verify', category: 'allowed' },
  { name: 'admitted by a step of the host', step: () => ({ code: 'admitted' }), stage: 'verify', category: 'allowed' },
  {
    name: 'admitted by a step of the host that holds usage', stage: 'quota', category: 'allowed',
    step: () => ({ code: 'admitted', reservation: { id: 'test-hold', expiresAt: new Date(Date.now() + 60_000).toISOString() } })
  },
  { name: 'admitted by the limit', step: 'limit', stage: 'request_limit', category: 'allowed' },
  {
    name: 'refused by the limit', stage: 'request_limit', category: 'rate_limited',
    before: async ({ key }, ask) => { await ask(key.secret); await ask(key.secret); }
  },
  { name: 'admitted with a hold', stage: 'quota', category: 'allowed' },
  {
    name: 'admitted without a quota', stage: 'quota', category: 'allowed',
    before: ({ ada, issue }) => issue(ada.id, 'test-free')
  },
  {
    name: 'refused by the quota', stage: 'quota', category: 'quota_exceeded',
    before: async ({ env, ada }) => { await env.use(ada.id, 10); }
  },
  {
    name: 'an operation that is sent again', operationKey: 'test-operation-key', stage: 'quota', category: 'operation_repeated',
    before: async ({ key }, ask) => { await ask(key.secret, 'test-operation-key'); }
  }
];

describe.each(Object.keys(callers))('through %s', (caller) => {
  describe.each([false, true])('with the verification cache %s', (cache) => {
    it.each(decisions)('$name gives one event', async ({ step, before, operationKey, stage, category }) => {
      const context = await open(cache, step);
      const ask = callers[caller]!(context);
      const { secret, keyId } = await before?.(context, ask) ?? context.key;
      context.events.length = 0;
      await ask(secret, operationKey);
      expect(context.events).toEqual([eventOf(stage, category, keyId)]);
      expectValid(context.events);
    });
  });

  it('gives each check one event of its own when the cache answers it', async () => {
    const context = await open(true, 'quota');
    const ask = callers[caller]!(context);
    for (let count = 1; count <= 3; count += 1) {
      await ask(context.key.secret);
      expect(context.events).toEqual(Array(count).fill(eventOf('quota', 'allowed', context.key.keyId)));
    }
    await setApiKeyEnabled(context.config, OPERATOR, context.key.keyId, false, { now });
    await ask(context.key.secret);
    expect(context.events.slice(3)).toEqual([eventOf('verify', 'disabled_key', context.key.keyId)]);
  });

  it('gives an event that LogFn accepts whatever ID the client chose', async () => {
    const context = await open();
    const ask = callers[caller]!(context);
    const ids = [
      REQUEST_ID, '00000000-0000-4000-8000-000000000001', '0'.repeat(32), 'a', '--------', 'client:chosen/id', '{"a":1}',
      `sk_${'test'.repeat(4)}`, `ak_${'Test'.repeat(8)}`, 'req_%0a', 'x'.repeat(128)
    ];
    for (const id of ids) await ask('test-unknown-key', ':::', undefined, id);
    expect(context.events.map(({ correlation }) => correlation.requestId)).toEqual(ids.map(hashOf));
    expectValid(context.events);
  });

  it('never repeats the key or the operation key that the client also sent as its request ID', async () => {
    const context = await open();
    const { key, rootSecret, events } = context;
    const ask = callers[caller]!(context);
    const operationKey = '00000000-0000-4000-8000-000000000002';
    await ask(key.secret, operationKey, undefined, operationKey);
    for (const spelled of [`req_${operationKey}`, operationKey.toUpperCase(), operationKey.replaceAll('-', '')]) {
      await ask(key.secret, spelled, undefined, operationKey);
      await ask(key.secret, operationKey, undefined, spelled);
    }
    await ask(key.secret, 'test:operation', undefined, 'test:operation');
    for (const id of [key.secret, rootSecret]) await ask(key.secret, undefined, undefined, id);
    // Without a letter or digit there is nothing but the text itself to compare.
    for (const id of [':::', 'req_:::', 'REQ_:::']) await ask(key.secret, ':::', undefined, id);
    const sent = [
      operationKey, `req_${operationKey}`, operationKey.toUpperCase(), operationKey.replaceAll('-', ''), 'test:operation',
      key.secret, ':::', 'req_:::', 'REQ_:::'
    ].map(hashOf);
    for (const { correlation } of events) expect(sent).not.toContain(correlation.requestId);
    const text = JSON.stringify(events);
    for (const hidden of [operationKey, operationKey.replaceAll('-', ''), 'test:operation', key.secret, rootSecret]) {
      expect(text).not.toContain(hidden);
      expect(text).not.toContain(hashSecret(hidden).slice(0, 32));
    }
    expect(events).toHaveLength(13);
    expectValid(events);
  });

  it('holds no part of the stored hash of a key that is the request ID', async () => {
    const context = await open();
    const { key, rootSecret, events } = context;
    const ask = callers[caller]!(context);
    // The presented key, whose ID is new, and keys that are not the presented one, whose ID is a hash.
    for (const [secret, id] of [[key.secret, key.secret], ['test-unknown-key', key.secret], [key.secret, rootSecret]] as const) {
      await ask(secret, undefined, undefined, id);
    }
    const stored = [(await findApiKeyById(context.config, key.keyId))!.secretHash, hashSecret(key.secret), hashSecret(rootSecret)];
    for (const { correlation } of events) {
      for (const hash of stored) {
        for (let start = 0; start + 16 <= hash.length; start += 1) expect(correlation.requestId).not.toContain(hash.slice(start, start + 16));
      }
    }
    expect(events.map(({ correlation }) => correlation.requestId)).toEqual([
      expect.not.stringMatching(hashOf(key.secret)), hashOf(key.secret), hashOf(rootSecret)
    ]);
  });

  it.each([
    ['with more after it', '0123456789abcdef', '0123456789abcdef-1'],
    ['in the middle and in another letter case', '01234567-89ABCDEF', '1-0123-4567-89ab-cdef-2'],
    ['in part', 'order-0123456789abcdef', '0123456789abcdef-1'],
    ['written in hexadecimal', 'order-1001', Buffer.from('order-1001').toString('hex')],
    ['as its hash', 'test-operation', hashSecret('test-operation').slice(0, 32)]
  ])('holds nothing of a request ID that has the operation key %s', async (_name, operationKey, id) => {
    const context = await open();
    await callers[caller]!(context)(context.key.secret, operationKey, undefined, id);
    await callers[caller]!(context)(context.key.secret, undefined, undefined, hashSecret(context.key.secret).slice(0, 32));
    expect(context.events.map(({ correlation }) => correlation.requestId)).toEqual([
      hashOf(id), hashOf(hashSecret(context.key.secret).slice(0, 32))
    ]);
    expectValid(context.events);
  });

  it('holds nothing that belongs to the key, its owner or the request', async () => {
    const context = await open();
    const { config, key, ada, root, rootSecret, events, issue } = context;
    const ask = callers[caller]!(context);
    const operationKey = 'test-operation-key';
    const other = await issue(null, 'test-other-tenant');
    const answers = [];
    for (const [secret, operation] of [
      [key.secret, operationKey], [key.secret, operationKey], [key.secret], [key.secret], [other.secret], [rootSecret], ['test-unknown-key']
    ] as const) answers.push(await ask(secret, operation).catch(({ message }: Error) => ({ text: message })));
    const handles = answers.flatMap(({ text }) => text.match(/authfn_usage_v1\.[\w-]+/g) ?? []);
    if (caller !== 'the gateway') expect(handles.length).toBeGreaterThan(0);
    const record = (await findApiKeyById(config, key.keyId))!;
    const operationHashes = context.env.reserves.mock.calls.map(([{ idempotencyKey }]) => idempotencyKey);
    const holds = await context.env.db.findMany<{ id: string }>({ model: 'usageReservations', where: [], namespace: 'billfn' });
    const text = JSON.stringify(events);
    expect(events.length).toBeGreaterThan(4);
    expect(holds.length).toBeGreaterThan(0);
    for (const hidden of [
      key.secret, other.secret, rootSecret, 'test-unknown-key', hashSecret(key.secret), record.secretHash, record.displayPrefix!, operationKey,
      ada.id, ada.primaryEmail!, TENANT, 'test-other-tenant', record.name!, 'docs:read', root.keyId, 'gateway', resource,
      ...handles, ...operationHashes, ...operationHashes.map((hash) => hash.split(':').pop()!), ...holds.map(({ id }) => id)
    ]) {
      expect(hidden).toBeTruthy();
      expect(text).not.toContain(hidden);
    }
    expectValid(events);
  });
});

it('tells nothing about a key outside the scope of the root key', async () => {
  const context = await open();
  const { config, key, bob, events } = context;
  const root = { keyId: 'key_test-root', rootScope: { type: 'tenant' as const, userId: bob.id, externalIdentity: TENANT } };
  for (const secret of [key.secret, 'test-unknown-key']) await verifyApiKey(config, root, secret, { now, requestId: REQUEST_ID });
  const gateway = callers['the gateway']!(context, { rootScope: root.rootScope });
  for (const secret of [key.secret, 'test-unknown-key']) await gateway(secret);
  expect(events).toEqual(Array(4).fill(eventOf('verify', 'invalid_key')));
});

/** Functions of the host that fail in some way. */
const FAILURES: Record<string, () => Listener> = {
  'throws': () => () => { throw new Error(ERROR_TEXT); },
  'throws nothing': () => () => { throw undefined; },
  'rejects': () => async () => { throw new Error(ERROR_TEXT); },
  'never settles': () => () => new Promise(() => undefined),
  'returns one promise every time': () => { const same = Promise.reject(new Error(ERROR_TEXT)); same.catch(() => undefined); return () => same; },
  'returns a thenable that throws': () => () => ({ then() { throw new Error(ERROR_TEXT); } }),
  'returns an object whose then cannot be read': () => () => Object.defineProperty({}, 'then', { get() { throw new Error(ERROR_TEXT); } }),
  'returns a rejected promise with a catch of its own': () => () =>
    Object.assign(Promise.reject(new Error(ERROR_TEXT)), { catch: () => { throw new Error(ERROR_TEXT); } }),
  'returns a callable that rejects': () => () =>
    Object.assign(() => undefined, { then: (_: unknown, reject: (error: Error) => void) => reject(new Error(ERROR_TEXT)) }),
  'returns false': () => () => false,
  'changes the event': () => (event) => {
    Object.assign(event, { decision: 'deny', category: 'invalid_key', stage: 'verify' });
    Object.assign(event.identity, { keyId: 'key_test-changed' });
  }
};

describe.each(Object.keys(callers))('a failing function behind %s', (caller) => {
  it.each(Object.entries(FAILURES))('that %s changes no answer and no row', async (_name, make) => {
    // The time of a rate limit window and the last use are part of what is compared.
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const context = await open(false, 'limit');
    const ask = callers[caller]!(context);
    const run = async (onApiKeyDecision?: Listener) => {
      const { secret, keyId } = context.key;
      const config = { ...context.config, onApiKeyDecision };
      const row = async () => JSON.stringify(await findApiKeyById(config, keyId));
      const seen = [];
      // Two are admitted, and the third is refused.
      for (const candidate of [secret, secret, secret, 'test-unknown-key']) {
        seen.push(await ask(candidate, undefined, config), await row());
      }
      await setApiKeyEnabled(config, OPERATOR, keyId, false, { now });
      seen.push(await ask(secret, undefined, config));
      await setApiKeyEnabled(config, OPERATOR, keyId, true, { now });
      return seen;
    };
    const counted = vi.spyOn(context.atomicStore, 'get');
    const without = await run();
    // The second run starts from the same empty count.
    await context.atomicStore.delete(counted.mock.calls[0]![0]);
    const listener = vi.fn(make());
    expect(await run(listener)).toEqual(without);
    expect(listener).toHaveBeenCalledTimes(5);
    // A rejection that nobody handles would fail the run of this file.
    await new Promise((resolve) => { setImmediate(resolve); });
  });
});

describe('no answer, no event', () => {
  it('when the step or the database fails', async () => {
    const context = await open(false, () => { throw new Error(ERROR_TEXT); });
    await expect(verifyApiKey(context.config, context.root, context.key.secret, { now })).rejects.toThrow('The API key could not be admitted');
    const database = { ...context.config.database, findOne: async () => { throw new Error(ERROR_TEXT); } } as Config['database'];
    await expect(verifyApiKey({ ...context.config, database }, context.root, context.key.secret, { now })).rejects.toThrow('could not be read');
    await expect(verifyApiKey(context.config, context.root, context.key.secret, { now, operationKey: 'two words' })).rejects.toThrow('operation key');
    expect(context.events).toEqual([]);
  });

  it('when the hold has expired before the answer is final', async () => {
    const context = await open(false, 'quota');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const observability = { events: { emit: async () => { vi.setSystemTime(Date.now() + 61_000); } } } as never;
    await expect(verifyApiKey({ ...context.config, observability }, context.root, context.key.secret, { now })).rejects.toThrow('could not be admitted');
    expect(context.events).toEqual([]);
  });

  it('when the gateway has refused the request because the check was late', async () => {
    const context = await open(false, 'limit');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let finish = () => undefined as void;
    const emit = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const observability = { events: { emit } } as never;
    const answer = callers['the gateway']!(context)(context.key.secret, undefined, { ...context.config, observability });
    await vi.waitFor(() => expect(emit).toHaveBeenCalled(), { interval: 1 });
    vi.advanceTimersByTime(5_000);
    expect((await answer).status).toBe(500);
    finish();
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(context.events).toEqual([]);
  });

  it('for settling usage, a session of the key and the check of the root key', async () => {
    const context = await open(false, 'quota');
    const { config, key, root, rootSecret, events } = context;
    const answers = [await verifyApiKey(config, root, key.secret, { now }), await verifyApiKey(config, root, key.secret, { now })];
    events.length = 0;
    const [first, second] = answers.map((answer) => ({
      keyId: key.keyId, reservationId: (answer as Extract<typeof answer, { code: 'allowed' }>).reservation!.id
    }));
    expect(await commitApiKeyUsage(config, root, first!)).toEqual({ code: 'committed' });
    expect(await cancelApiKeyUsage(config, root, second!)).toEqual({ code: 'ended' });
    expect(await authenticateApiKey(config, key.secret, { now })).not.toBeNull();
    expect(await authenticateRootApiKey(config, rootSecret, { now })).not.toBeNull();
    expect(events).toEqual([]);
  });
});

it('hands the event over after the last write and outside the time of the gateway', async () => {
  const context = await open(false, 'limit');
  const { config, key, root } = context;
  const order: string[] = [];
  const database = {
    ...config.database,
    update: async (input: never) => { const row = await config.database.update(input); order.push('write'); return row; }
  } as Config['database'];
  const observability = { events: { emit: async ({ type }: { type: string }) => { order.push(type); } } } as never;
  const onApiKeyDecision = () => { order.push('decision'); };
  await verifyApiKey({ ...config, database, observability, onApiKeyDecision }, root, key.secret, { now });
  expect(order).toEqual(['write', 'authfn.api_key.verified', 'decision']);

  // Longer than the gateway gives the whole check.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const slow = vi.fn(() => { vi.advanceTimersByTime(6_000); });
  const admit = createAuthFnGatewayKeyAdmission({ ...config, onApiKeyDecision: slow });
  const request = new Request('https://account.example.com/work', { headers: { authorization: `Bearer ${key.secret}` } });
  expect(await admit({ request } as never)).toMatchObject({ admitted: true });
  expect(slow).toHaveBeenCalledTimes(1);
});

it('holds the hash of a new ID when the request has none', async () => {
  const { config, root, key, events } = await open();
  const emit = vi.fn(async (_event: { requestId: string }) => undefined);
  for (let count = 0; count < 2; count += 1) {
    await verifyApiKey({ ...config, observability: { events: { emit } } as never }, root, key.secret, { now });
  }
  const ids = emit.mock.calls.map(([{ requestId }]) => requestId);
  expect(new Set(ids).size).toBe(2);
  expect(events.map(({ correlation }) => correlation.requestId)).toEqual(ids.map(hashOf));
});

it('reports a key that is no text', async () => {
  const { config, root, events } = await open();
  expect(await verifyApiKey(config, root, 1 as never, { now, requestId: REQUEST_ID })).toEqual({ code: 'invalid' });
  expect(events).toEqual([eventOf('verify', 'invalid_key')]);
});

it('names the refusal that came after the step', async () => {
  const context = await open(false, async () => {
    await setApiKeyEnabled(context.config, OPERATOR, context.key.keyId, false, { now });
    return { code: 'admitted' };
  });
  await verifyApiKey(context.config, context.root, context.key.secret, { now, requestId: REQUEST_ID });
  expect(context.events).toEqual([eventOf('verify', 'disabled_key', context.key.keyId)]);
});

describe('the option', () => {
  it('is read once for a check, and once by a gateway for all of them', async () => {
    const { config, root, key, listener } = await open(false, 'none');
    const read = vi.fn(() => listener);
    const watched = Object.defineProperty({ ...config }, 'onApiKeyDecision', { get: read });
    await verifyApiKey(watched, root, key.secret, { now });
    expect(read).toHaveBeenCalledTimes(1);
    const admit = createAuthFnGatewayKeyAdmission(watched);
    const request = () => new Request('https://account.example.com/work', { headers: { authorization: `Bearer ${key.secret}` } });
    await admit({ request: request() } as never);
    await admit({ request: request() } as never);
    expect(read).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it.each(['inherited', 'read'])('counts for a server when it is %s, and is read once', async (kind) => {
    const { config, key, rootSecret, listener } = await open(false, 'none');
    const { onApiKeyDecision, plugins, namespace, scopes, ...options } = config;
    const read = vi.fn(() => onApiKeyDecision);
    const holder = Object.defineProperty({}, 'onApiKeyDecision', { get: read, enumerable: true });
    const auth = authfn({ plugins, namespace, scopes }).createServer(Object.assign(
      kind === 'inherited' ? Object.create(holder) : holder, options
    ));
    await auth.router.handle(new Request('https://account.example.com/auth/api-keys/verify', {
      method: 'POST', headers: { authorization: `Bearer ${rootSecret}`, 'content-type': 'application/json' }, body: JSON.stringify({ secret: key.secret })
    }));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('reads the database option first, as without this option', async () => {
    const { config, key, rootSecret } = await open(false, 'none');
    const { plugins, namespace, scopes, database, ...options } = config;
    const wrong = { ...database, findOne: async () => { throw new Error(ERROR_TEXT); } } as Config['database'];
    const read = vi.fn(() => wrong).mockReturnValueOnce(database);
    const auth = authfn({ plugins, namespace, scopes }).createServer(
      Object.defineProperty({ ...options }, 'database', { get: read, enumerable: true }) as unknown as Config
    );
    const response = await auth.router.handle(new Request('https://account.example.com/auth/api-keys/verify', {
      method: 'POST', headers: { authorization: `Bearer ${rootSecret}`, 'content-type': 'application/json' }, body: JSON.stringify({ secret: key.secret })
    }));
    expect(response.status).toBe(200);
  });

  it.each(['the function', 'the gateway'])('runs no code of the host to find the stage: %s', async (caller) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const asked = vi.fn();
    // Longer than the time of the step, and of the gateway's whole check.
    const ask = (name: PropertyKey) => { if (name === WITHIN_LIMIT) { asked(); vi.advanceTimersByTime(6_000); } };
    const { config, root, key, events } = await open(false, () => new Proxy({ code: 'admitted' }, {
      has: (_target, name) => { ask(name); return false; },
      getOwnPropertyDescriptor: (target, name) => { ask(name); return Reflect.getOwnPropertyDescriptor(target, name); }
    }));
    const request = new Request('https://account.example.com/work', { headers: { authorization: `Bearer ${key.secret}` } });
    await (caller === 'the function'
      ? verifyApiKey(config, root, key.secret, { now })
      : createAuthFnGatewayKeyAdmission(config)({ request } as never));
    expect(events).toEqual([expect.objectContaining({ stage: 'verify', category: 'allowed' })]);
    expect(asked).not.toHaveBeenCalled();
  });

  it('keeps the stage of an answer that the host clears later', async () => {
    const answer: Record<PropertyKey, unknown> = { code: 'admitted', [WITHIN_LIMIT]: true };
    const { config, root, key, events } = await open(false, () => answer as never);
    const observability = { events: { emit: async () => { delete answer[WITHIN_LIMIT]; } } } as never;
    await verifyApiKey({ ...config, observability }, root, key.secret, { now });
    expect(events).toEqual([expect.objectContaining({ stage: 'request_limit', category: 'allowed' })]);
  });

  it('handles each rejection of a thenable that is returned again', async () => {
    const { config, root, key } = await open(false, 'none');
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      // A client that sends at once and hands out itself: what it sent fails whether or not anybody asks.
      let calls = 0;
      let sent: Promise<void> | undefined;
      const client = {
        send: () => { sent = calls++ === 0 ? Promise.resolve() : Promise.reject(new Error(ERROR_TEXT)); return client; },
        then: (resolve: () => void, reject: (error: unknown) => void) => { void sent!.then(resolve, reject); }
      };
      for (let count = 0; count < 2; count += 1) {
        await verifyApiKey({ ...config, onApiKeyDecision: () => client.send() }, root, key.secret, { now });
        await new Promise((resolve) => { setImmediate(resolve); });
      }
      expect(calls).toBe(2);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('admits with an answer of the host that cannot be asked for the stage', async () => {
    const { config, root, key, events } = await open(false, () => new Proxy({ code: 'admitted' }, {
      has: (_target, name) => { if (name === WITHIN_LIMIT) throw new Error(ERROR_TEXT); return false; }
    }));
    expect((await verifyApiKey(config, root, key.secret, { now, requestId: REQUEST_ID })).code).toBe('allowed');
    expect(events).toEqual([eventOf('verify', 'allowed', key.keyId)]);
  });

  it.each([null, {}, { emit: () => undefined }, 'test', true])('refuses %j before anything is read', async (value) => {
    const { config, root, key } = await open(false, 'none');
    const wrong = { ...config, onApiKeyDecision: value as never };
    const read = vi.spyOn(config.database, 'findOne');
    const error = { code: 'AUTHFN_CONFIG_INVALID' };
    expect(() => createTestServer(wrong)).toThrow(expect.objectContaining(error));
    expect(() => createAuthFnGatewayKeyAdmission(wrong)).toThrow(expect.objectContaining(error));
    await expect(verifyApiKey(wrong, root, key.secret, { now })).rejects.toMatchObject(error);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([false, true])('changes no call to the database or another sink when it is left out, with the cache %s', async (cache) => {
    const trace = async (on: boolean) => {
      const { config, root, key, events: seen } = await open(cache, 'limit');
      await updateApiKey(config, OPERATOR, key.keyId, { name: 'test-key' }, { now });
      const calls: string[] = [];
      const database = new Proxy(config.database, {
        get: (target, name) => {
          const value: unknown = Reflect.get(target, name);
          return typeof value !== 'function' ? value : (...input: unknown[]) => { calls.push(String(name)); return value.apply(target, input); };
        }
      });
      const observability = { events: { emit: async ({ type }: { type: string }) => { calls.push(type); } } } as never;
      const { onApiKeyDecision, ...off } = { ...config, database, observability };
      for (let count = 0; count < 3; count += 1) {
        const { code } = await verifyApiKey(on ? { ...off, onApiKeyDecision } : off, root, key.secret, { now });
        calls.push(code);
      }
      return { calls, events: seen.length };
    };
    const [off, on] = [await trace(false), await trace(true)];
    expect(off.calls).toEqual(on.calls);
    expect([off.events, on.events]).toEqual([0, 3]);
  });
});
