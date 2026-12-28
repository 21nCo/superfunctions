import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiKeyRateLimitAdmission } from '../core/api-key-limit-admission.js';
import {
  AUTHFN_API_KEY_QUOTA_HOLD_SECONDS,
  createApiKeyQuotaAdmission,
  resolveApiKeyQuota,
  type ApiKeyQuotaAdmissionOptions,
  type ApiKeyQuotaOptions
} from '../core/api-key-quota-admission.js';
import {
  AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS,
  commitApiKeyUsage,
  findApiKeyById,
  setApiKeyEnabled,
  updateApiKey,
  verifyApiKey,
  type ApiKeyAdmission,
  type ApiKeyAdmissionResult,
  type ApiKeyVerification
} from '../core/api-keys.js';
import { createAuthFnGatewayKeyAdmission } from '../core/gateway-key-admission.js';
import { NOW } from './api-key-helpers.js';
import { LIMITS, now, OPERATOR } from './api-key-limit-helpers.js';
import { billing, GRANT, keyOf, resource, serve, SERVICE_ERROR, source, sqliteBillingDatabase } from './api-key-quota-helpers.js';
import { createHarness } from './gateway-harness.js';

const RESERVATION = { id: expect.stringMatching(/^authfn_usage_v1\.[\w-]+$/), expiresAt: expect.any(String) };

/** BillFn with a quota of 10 for one owner, and a server that reserves from it. */
async function quotaServer(cache = false, options: Partial<ApiKeyQuotaAdmissionOptions> = {}, env = billing()) {
  const context = await serve(createApiKeyQuotaAdmission({ billing: env.billfn, resource, ...options }), cache);
  await env.entitle('monthly', context.ada.id);
  const { secret } = await context.issue();
  const ask = (through = secret) => verifyApiKey(context.config, context.root, through, { now });
  const quota = (userId = context.ada.id) => env.billfn.getUsageQuota({ subject: { principalId: userId }, resource });
  return { ...context, env, secret, ask, quota };
}

const reservationOf = (answer: ApiKeyVerification) => {
  if (answer.code !== 'allowed') throw new Error(`Expected allowed, got ${answer.code}`);
  return answer.reservation;
};

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe.each([['memory', false], ['memory', true], ['sqlite', false], ['sqlite', true]] as const)(
  'checks at once with BillFn on %s and the verification cache %s', (kind, cache) => {
    const start = () => quotaServer(cache, {}, billing(undefined, kind === 'sqlite' ? { db: sqliteBillingDatabase() } : {}));
    const atOnce = (ask: () => Promise<ApiKeyVerification>) => {
      // A slow machine must not run into the time limit here; other tests cover it.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      return Promise.all(Array.from({ length: 10 }, () => ask()));
    };

    it('admits exactly one request for the last unit', async () => {
      const { env, ada, ask, quota } = await start();
      await env.use(ada.id, 9);
      const answers = await atOnce(ask);
      expect(answers.map(({ code }) => code).sort()).toEqual(['allowed', ...Array(9).fill('usage_exceeded')]);
      expect(answers.filter((answer) => 'reservation' in answer)).toHaveLength(1);
      expect(await quota()).toMatchObject({ used: 9, reserved: 1 });
    });

    it('admits all requests that fit, each with a reservation of its own', async () => {
      const { ask, quota } = await start();
      const ids = (await atOnce(ask)).map((answer) => reservationOf(answer)?.id);
      expect(new Set(ids).size).toBe(10);
      expect(await quota()).toMatchObject({ used: 0, reserved: 10 });
      expect((await ask()).code).toBe('usage_exceeded');
    });
  }
);

describe.each([false, true])('reserving with the verification cache %s', (cache) => {
  it('reserves once for each check and returns that reservation, also through the route', async () => {
    const { env, ask, post, secret } = await quotaServer(cache);
    const seen: Array<string | undefined> = [];
    for (let count = 1; count <= 3; count += 1) {
      const answer = await ask();
      expect(answer).toMatchObject({ code: 'allowed', reservation: RESERVATION });
      seen.push(reservationOf(answer)?.id);
      expect(env.reserves).toHaveBeenCalledTimes(count);
    }
    const posted = await post(secret);
    expect(posted.body.data).toMatchObject({ code: 'allowed', reservation: RESERVATION });
    expect(Object.keys(posted.body.data.reservation).sort()).toEqual(['expiresAt', 'id']);
    expect(posted.text).not.toMatch(/ba_user|api_requests|principalId/);
    seen.push(posted.body.data.reservation.id);
    expect(new Set(seen).size).toBe(4);
    expect(env.calls).not.toHaveBeenCalled();
    const keys = env.reserves.mock.calls.map(([input]) => input.idempotencyKey);
    expect(new Set(keys).size).toBe(4);
  });

  it('refuses a used-up quota, through the function and the route, and admits again after the refill', async () => {
    const { env, ada, ask, post, secret } = await quotaServer(cache);
    await env.use(ada.id, 10);
    const refused = await ask();
    expect(refused).toMatchObject({ code: 'usage_exceeded' });
    expect(refused).not.toHaveProperty('reservation');
    const posted = await post(secret);
    expect(posted).toMatchObject({ status: 200, code: 'usage_exceeded' });
    expect(posted.body.data).not.toHaveProperty('reservation');
    env.to('2026-12-01T00:00:00.000Z');
    expect((await ask()).code).toBe('allowed');
  });

  it('reserves nothing for a request that is refused before the step', async () => {
    const { env, ada, atomicStore, config, root, secret, issue } = await quotaServer(cache);
    const rateLimit = createApiKeyRateLimitAdmission({ ...config, apiKeyRateLimit: LIMITS }, { atomicStore });
    const quota = config.apiKeyAdmission!;
    const limited: ApiKeyAdmission = async (check) => {
      const answer = await rateLimit(check);
      return answer.code === 'admitted' ? quota(check) : answer;
    };
    const ask = (through: string) => verifyApiKey({ ...config, apiKeyAdmission: limited }, root, through, { now });
    const answers = [];
    for (let count = 0; count < 4; count += 1) answers.push(await ask(secret));
    expect(answers.map(({ code }) => code)).toEqual(['allowed', 'allowed', 'rate_limited', 'rate_limited']);
    expect(answers.map((answer) => 'reservation' in answer)).toEqual([true, true, false, false]);
    const other = await issue(ada.id);
    await setApiKeyEnabled(config, OPERATOR, other.keyId, false, { now });
    expect((await ask(other.secret)).code).toBe('disabled');
    expect((await ask('unknown-test-key')).code).toBe('invalid');
    expect(env.reserves).toHaveBeenCalledTimes(2);
  });

  it('returns no reservation when the key expires while the step runs, and the hold stays until it expires', async () => {
    const { env, config, root, ask, secret, quota } = await quotaServer(cache);
    const first = await ask();
    if (first.code !== 'allowed') throw new Error('Expected allowed');
    await updateApiKey(config, OPERATOR, first.key.keyId, { expiresAt: new Date(NOW.getTime() + 60_000) }, { now });
    let clock = NOW;
    const step = config.apiKeyAdmission!;
    const expiring: ApiKeyAdmission = async (check) => {
      const answer = await step(check);
      clock = new Date(NOW.getTime() + 60_000);
      return answer;
    };
    const answer = await verifyApiKey({ ...config, apiKeyAdmission: expiring }, root, secret, { now: () => clock });
    expect(answer.code).toBe('expired');
    expect(answer).not.toHaveProperty('reservation');
    expect(env.reserves).toHaveBeenCalledTimes(2);
    expect(await quota()).toMatchObject({ reserved: 2 });
  });
});

describe('a reservation', () => {
  it('ends after the hold time when nobody settles it: its units are free and nothing was used', async () => {
    const { env, ask, quota } = await quotaServer(false, { units: () => 10 });
    expect((await ask()).code).toBe('allowed');
    expect((await ask()).code).toBe('usage_exceeded');
    env.to(new Date(Date.parse('2026-11-15T12:00:00.000Z') + AUTHFN_API_KEY_QUOTA_HOLD_SECONDS * 1_000).toISOString());
    expect(await quota()).toMatchObject({ used: 0, reserved: 0 });
    expect((await ask()).code).toBe('allowed');
    expect(await env.holds()).toEqual(['expired', 'denied', 'active']);
  });

  it('is the one BillFn stored, and its expiry is not later than BillFn\'s on the same clock', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-15T12:00:00.000Z'), toFake: ['Date'] });
    const env = billing(undefined, { now: () => { vi.advanceTimersByTime(1); return new Date(); } });
    const { ask, config, root } = await quotaServer(false, {}, env);
    const answer = await ask();
    const reservation = reservationOf(answer)!;
    const [stored] = await env.db.findMany<{ expiresAt: string }>({ model: 'usageReservations', where: [], namespace: 'billfn' });
    expect(reservation.expiresAt <= stored!.expiresAt).toBe(true);
    await commitApiKeyUsage(config, root, { keyId: (answer as { key: { keyId: string } }).key.keyId, reservationId: reservation.id });
    expect(await env.holds()).toEqual(['committed']);
  });

  it('is never returned after it expired, however slow the rest of the check was', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-15T12:00:00.000Z'), toFake: ['Date'] });
    const { config, root, secret } = await quotaServer();
    const after = (milliseconds: number) => verifyApiKey({
      ...config, observability: { events: { emit: async () => { vi.advanceTimersByTime(milliseconds); } } } as never
    }, root, secret, { now });
    expect(reservationOf(await after(AUTHFN_API_KEY_QUOTA_HOLD_SECONDS * 1_000 - 1))).toBeDefined();
    await expect(after(AUTHFN_API_KEY_QUOTA_HOLD_SECONDS * 1_000)).rejects.toMatchObject(SERVICE_ERROR);
  });

  /** Checks a key that another program moves from `org_one`, or `from`, to `org_two` while the step runs. */
  async function checkMovedKey({ cache = false, warm = false, from = 'org_one', step, wrap = (admit) => admit, ...options }: {
    cache?: boolean; warm?: boolean; from?: string | null; step?: ApiKeyAdmission; wrap?: (admit: ApiKeyAdmission) => ApiKeyAdmission;
    resource?: ApiKeyQuotaAdmissionOptions['resource'];
  }) {
    const { env, config, root, issue } = await quotaServer(cache, {
      ...options,
      subject: ({ externalIdentity }) => ({ tenantId: externalIdentity! })
    });
    await env.entitle('monthly', 'org_one', 'organization');
    await env.entitle('monthly', 'org_two', 'organization');
    const { keyId, secret } = await issue(undefined, from ?? undefined);
    const admit = wrap(step ?? config.apiKeyAdmission!);
    const moving: ApiKeyAdmission = async (check) => {
      const answer = await admit(check);
      await config.database.update({
        model: 'api_keys', where: [{ field: 'id', operator: 'eq', value: keyId }], data: { externalIdentity: 'org_two' }, namespace: 'authfn'
      });
      return answer;
    };
    const ask = (apiKeyAdmission = admit) => verifyApiKey({ ...config, apiKeyAdmission }, root, secret, { now });
    if (warm) await ask();
    const reserved = async (tenantId: string) => (await env.billfn.getUsageQuota({ subject: { tenantId }, resource }))?.reserved;
    const answer = await ask(moving);
    return { answer, ask, reserved, lastUsedAt: (await findApiKeyById(config, keyId))?.lastUsedAt ?? null };
  }

  it.each([false, true])('is not returned by a full check of a key that was moved to another tenant meanwhile (cache %s)', async (cache) => {
    expect((await checkMovedKey({ cache })).answer).toEqual({ code: 'invalid' });
  });

  it.each<[string, ((admit: ApiKeyAdmission) => ApiKeyAdmission) | undefined]>([
    ['alone', undefined], ['in a step that copies its answer', (admit) => async (check) => ({ ...await admit(check) })]
  ])('is needed after a move from a tenant without a quota to one with a quota (%s)', async (_name, wrap) => {
    const { answer, ask } = await checkMovedKey({ wrap, resource: ({ externalIdentity }) => (externalIdentity === 'org_one' ? null : resource) });
    expect(answer).toEqual({ code: 'invalid' });
    expect(reservationOf(await ask())).toEqual(RESERVATION);
  });

  describe.each([false, true])('of a key that was moved to another tenant meanwhile (cache %s)', (cache) => {
    const held: ApiKeyAdmission = () => ({ code: 'admitted', reservation: { id: 'test-hold', expiresAt: '2099-12-01T00:01:00.000Z' } });

    it.each<[string, Parameters<typeof checkMovedKey>[0]]>([
      ['with a reservation', {}],
      ['from a tenant without a quota', { resource: ({ externalIdentity }) => (externalIdentity === 'org_one' ? null : resource) }],
      ['from no tenant', { from: null, step: held }]
    ])('leaves the last use of the key as it was: %s', async (_name, options) => {
      const { answer, lastUsedAt } = await checkMovedKey({ cache, ...options });
      expect(answer).toEqual({ code: 'invalid' });
      expect(lastUsedAt).toBeNull();
    });

    it('is no reason to leave out the last use when the step reserves nothing', async () => {
      const { answer, lastUsedAt } = await checkMovedKey({ cache, step: () => ({ code: 'admitted' }) });
      expect(answer.code).toBe('allowed');
      expect(lastUsedAt).toEqual(NOW);
    });
  });

  it('stays with the tenant that a warm cache check named when the key is moved meanwhile', async () => {
    const { answer, ask, reserved } = await checkMovedKey({ cache: true, warm: true });
    expect(answer).toMatchObject({ code: 'allowed', key: { externalIdentity: 'org_one' }, reservation: RESERVATION });
    expect([await reserved('org_one'), await reserved('org_two')]).toEqual([2, 0]);
    expect(await ask()).toMatchObject({ code: 'allowed', key: { externalIdentity: 'org_two' }, reservation: RESERVATION });
    expect([await reserved('org_one'), await reserved('org_two')]).toEqual([2, 1]);
  });

  it('is what a move to another tenant is checked for: a step that reserves nothing still admits', async () => {
    const { answer } = await checkMovedKey({ step: () => ({ code: 'admitted' }) });
    expect(answer).toMatchObject({ code: 'allowed', key: { externalIdentity: 'org_two' } });
    expect(answer).not.toHaveProperty('reservation');
  });

  it('is never taken from another owner or tenant', async () => {
    const env = billing();
    const { ada, bob, issue, ask } = await quotaServer(false, {
      subject: ({ userId, externalIdentity }) => (externalIdentity ? { tenantId: `${userId}/${externalIdentity}` } : { principalId: userId! })
    }, env);
    await env.entitle('monthly', bob.id);
    await env.entitle('monthly', `${ada.id}/org_one`, 'organization');
    await env.entitle('monthly', `${bob.id}/org_one`, 'organization');
    await env.use(ada.id, 10);
    const codes = [];
    for (const [owner, identity] of [[ada.id], [bob.id], [ada.id, 'org_one'], [bob.id, 'org_one']]) {
      codes.push((await ask((await issue(owner, identity)).secret)).code);
    }
    expect(codes).toEqual(['usage_exceeded', 'allowed', 'allowed', 'allowed']);
    const holds = await env.db.findMany<{ billingAccountId: string; status: string }>({ model: 'usageReservations', where: [], namespace: 'billfn' });
    expect(holds.map(({ billingAccountId, status }) => [billingAccountId, status])).toEqual([
      [`ba_user_${ada.id}`, 'denied'], [`ba_user_${bob.id}`, 'active'],
      [`ba_organization_${ada.id}/org_one`, 'active'], [`ba_organization_${bob.id}/org_one`, 'active']
    ]);
  });
});

describe('the units of a request', () => {
  it('are 1, or what the host\'s function says, which gets a copy of the key and the asking root key', async () => {
    const seen: unknown[] = [];
    const { env, ada, bob, root, ask } = await quotaServer(false, {
      units: async (check) => {
        seen.push(structuredClone(check));
        check.key.userId = bob.id;
        return 3;
      }
    });
    await ask();
    expect(seen).toEqual([{
      key: { keyId: expect.any(String), userId: ada.id, externalIdentity: null, expiresAt: null },
      root: { keyId: root.keyId, rootScope: { type: 'installation' } }
    }]);
    expect(env.reserves.mock.calls[0]![0]).toMatchObject({ amount: 3, subject: { principalId: ada.id }, ttlSeconds: 60 });
    const plain = await quotaServer();
    await plain.ask();
    expect(plain.env.reserves.mock.calls[0]![0]).toMatchObject({ amount: 1 });
  });

  it.each<[string, unknown]>([
    ['0', 0], ['less than 0', -1], ['a fraction', 1.5], ['more than BillFn takes', 2 ** 31], ['text', '1'], ['nothing', undefined], ['no number', Number.NaN]
  ])('fail the check when they are %s, and nothing is reserved', async (_name, units) => {
    const { env, ask } = await quotaServer(false, { units: () => units as number });
    await expect(ask()).rejects.toMatchObject(SERVICE_ERROR);
    expect(env.reserves).not.toHaveBeenCalled();
  });

  it('are not asked for a key without a quota', async () => {
    const units = vi.fn(() => 1);
    const { env, ask } = await quotaServer(false, { resource: () => null, units });
    const answer = await ask();
    expect(answer.code).toBe('allowed');
    expect(answer).not.toHaveProperty('reservation');
    expect(units).not.toHaveBeenCalled();
    expect(env.reserves).not.toHaveBeenCalled();
  });
});

describe('a reservation call that does not succeed', () => {
  const answering = (value: unknown) => source(async () => value as never);
  const REFUSAL = { ...GRANT, state: 'denied' };

  it.each<[string, ApiKeyQuotaAdmissionOptions['billing']]>([
    ['a store error', source(async () => { throw new Error('test store down'); })],
    ['a conflict', source(async () => { throw Object.assign(new Error('test conflict'), { code: 'BILLFN_CONFLICT', status: 409 }); })],
    ['no answer', answering(undefined)], ['null', answering(null)], ['an empty object', answering({})],
    ['a list that looks like a grant', answering(Object.assign([], GRANT))], ['text', answering('granted')],
    ['a list without a prototype', answering(Object.setPrototypeOf(Object.assign([], GRANT), null))],
    ['a function that looks like a grant', answering(Object.assign(() => {}, GRANT))],
    ['a class instance', answering(new (class { reservationId = 'usr_test'; repeated = false; get state() { return 'active'; } })())],
    ['a grant that is inherited', answering(Object.create(GRANT))],
    ['a promise-like that gives a list', answering({ then: (give: (value: unknown) => void) => give(Object.assign([], GRANT)) })],
    ['a refusal with an endless ID', answering({ ...REFUSAL, reservationId: 'x'.repeat(257) })],
    ['a refusal without an ID', answering({ ...REFUSAL, reservationId: undefined })],
    ['a state that is not known', answering({ ...GRANT, state: 'granted' })], ['no state', answering({ reservationId: 'usr_test', repeated: false, granted: true })],
    ['a hold that is released already', answering({ ...GRANT, state: 'released' })], ['a hold that is expired already', answering({ ...GRANT, state: 'expired' })],
    ['repeated as text', answering({ ...GRANT, repeated: 'false' })], ['no word on whether it is a repeat', answering({ reservationId: 'usr_test', state: 'active' })],
    ['a grant without an ID', answering({ ...GRANT, reservationId: undefined })], ['a grant with a blank ID', answering({ ...GRANT, reservationId: ' ' })],
    ['a grant with an ID that is no text', answering({ ...GRANT, reservationId: 7 })],
    ['a grant with an endless ID', answering({ ...GRANT, reservationId: 'x'.repeat(257) })],
    ['a grant with an ID too long for a handle', answering({ ...GRANT, reservationId: 'x'.repeat(153) })]
  ])('fails the check for %s', async (_name, wrong) => {
    const { ask, post, secret } = await quotaServer(false, { billing: wrong });
    await expect(ask()).rejects.toMatchObject(SERVICE_ERROR);
    const posted = await post(secret);
    expect(posted).toMatchObject({ status: 500, code: 'AUTHFN_INTERNAL_ERROR' });
    expect(posted.text).not.toMatch(/reservation|test (store|conflict)|usr_test/i);
  });

  it('takes no field of the answer from the prototype of all objects', async () => {
    const { ask } = await quotaServer(false, { billing: answering({ reservationId: 'usr_test', repeated: false }) });
    Object.defineProperty(Object.prototype, 'state', { value: 'active', configurable: true });
    try {
      await expect(ask()).rejects.toMatchObject(SERVICE_ERROR);
    } finally {
      Reflect.deleteProperty(Object.prototype, 'state');
    }
  });

  it('takes each field of the answer once', async () => {
    let reads = 0;
    const { ask } = await quotaServer(false, { billing: answering({ ...GRANT, get state() { reads += 1; return reads > 1 ? 'active' : 'denied'; } }) });
    expect((await ask()).code).toBe('usage_exceeded');
    expect(reads).toBe(1);
  });

  it('fails the check for a resource that no plan has', async () => {
    const { ask, env } = await quotaServer(false, { resource: 'test_unknown' });
    await expect(ask()).rejects.toMatchObject(SERVICE_ERROR);
    expect(env.reserves).toHaveBeenCalledTimes(1);
  });

  it('refuses a request whose grant is late; its units stay held until the hold expires', async () => {
    const env = billing();
    let reserved = () => {};
    const done = new Promise<void>((resolve) => { reserved = resolve; });
    const { ask, quota } = await quotaServer(false, {
      billing: source(async (input) => { await env.billfn.reserveUsage(input); reserved(); return new Promise(() => undefined); })
    }, env);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const failed = expect(ask()).rejects.toMatchObject(SERVICE_ERROR);
    await done;
    await vi.advanceTimersByTimeAsync(AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS);
    await failed;
    expect(await quota()).toMatchObject({ used: 0, reserved: 1 });
    env.to('2026-11-15T12:01:00.000Z');
    expect(await quota()).toMatchObject({ used: 0, reserved: 0 });
  });

  it('reserves nothing when a function of the host took all the time', async () => {
    const { env, config } = await quotaServer(false, {
      units: () => { vi.advanceTimersByTime(AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS); return 1; }
    });
    vi.useFakeTimers({ toFake: ['performance'] });
    await expect(config.apiKeyAdmission!({ key: keyOf('test-owner'), root: { keyId: 'test-root', rootScope: { type: 'installation' } } }))
      .rejects.toThrow('The check took too long');
    expect(env.reserves).not.toHaveBeenCalled();
  });
});

describe('a reservation from a step of the host', () => {
  const expiresAt = '2099-12-01T00:01:00.000Z';
  const answered = async (result: unknown, cache = false) => {
    const { issue, config, root } = await serve(() => result as ApiKeyAdmissionResult, cache);
    const { secret } = await issue();
    return () => verifyApiKey(config, root, secret, { now });
  };

  it.each([false, true])('is passed on with its two fields only (cache %s)', async (cache) => {
    const ask = await answered({ code: 'admitted', reservation: { id: 'test-hold', expiresAt, billingAccountId: 'ba_test' } }, cache);
    for (let count = 0; count < 2; count += 1) expect(reservationOf(await ask())).toEqual({ id: 'test-hold', expiresAt });
  });

  it.each([false, true])('is absent when the step gives none (cache %s)', async (cache) => {
    const ask = await answered({ code: 'admitted' }, cache);
    for (let count = 0; count < 2; count += 1) expect(Object.keys(await ask()).sort()).toEqual(['code', 'key', 'scopes']);
  });

  it.each(['usage_exceeded', 'rate_limited'])('is dropped from a refusal with %s', async (code) => {
    const answer = await (await answered({ code, reservation: { id: 'test-hold', expiresAt } }))();
    expect(answer.code).toBe(code);
    expect(answer).not.toHaveProperty('reservation');
  });

  it.each<[string, unknown]>([
    ['null', null], ['text', 'test-hold'], ['two of them', [{ id: 'one', expiresAt }, { id: 'two', expiresAt }]],
    ['a list that looks like one', Object.assign([], { id: 'test-hold', expiresAt })],
    ['such a list without its prototype', Object.setPrototypeOf(Object.assign([], { id: 'test-hold', expiresAt }), null)],
    ['a function that looks like one', Object.assign(() => undefined, { id: 'test-hold', expiresAt })],
    ['a class instance', new (class { id = 'test-hold'; expiresAt = expiresAt; })()],
    ['a promise of one', Promise.resolve({ id: 'test-hold', expiresAt })],
    ['an object with a then', { id: 'test-hold', expiresAt, then: (done: (value: unknown) => void) => done({ id: 'test-hold', expiresAt }) }],
    ['an object that inherits both fields', Object.create({ id: 'test-hold', expiresAt })],
    ['an object that inherits its ID', Object.assign(Object.create({ id: 'test-hold' }), { expiresAt })],
    ['no ID', { expiresAt }], ['a blank ID', { id: '', expiresAt }], ['no expiry', { id: 'test-hold' }],
    ['one that has expired', { id: 'test-hold', expiresAt: '2026-11-01T00:00:00.000Z' }],
    ['a date object', { id: 'test-hold', expiresAt: new Date(expiresAt) }], ['a time in another form', { id: 'test-hold', expiresAt: '2026-12-01' }]
  ])('fails the check when it is %s', async (_name, reservation) => {
    const { issue, config, root, events } = await serve(() => ({ code: 'admitted', reservation }) as never);
    const { keyId, secret } = await issue();
    events.length = 0;
    await expect(verifyApiKey(config, root, secret, { now })).rejects.toMatchObject(SERVICE_ERROR);
    // Neither an event nor the key says that the request was allowed.
    expect(events).toEqual([]);
    expect((await findApiKeyById(config, keyId))?.lastUsedAt ?? null).toBeNull();
  });

  it('is read once', async () => {
    const reads: string[] = [];
    const ask = await answered({
      code: 'admitted',
      reservation: { get id() { reads.push('id'); return 'test-hold'; }, get expiresAt() { reads.push('expiresAt'); return expiresAt; } }
    });
    expect(reservationOf(await ask())).toEqual({ id: 'test-hold', expiresAt });
    expect(reads.sort()).toEqual(['expiresAt', 'id']);
  });

  /** Checks an owned key whose owner takes `milliseconds` to read again after the step; the hold ends after one second. */
  async function checkWithSlowOwner(milliseconds: number, cache: boolean, keyExpiresAt?: Date, changeMeanwhile?: Parameters<typeof updateApiKey>[3], prepare?: (config: { database: object }) => void) {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    const { config, root, issue, events } = await serve(
      () => ({ code: 'admitted', reservation: { id: 'test-hold', expiresAt: new Date(Date.now() + 1_000).toISOString() } }), cache
    );
    const { keyId, secret } = await issue();
    if (keyExpiresAt) await updateApiKey(config, OPERATOR, keyId, { expiresAt: keyExpiresAt }, { now });
    events.length = 0;
    const find = config.database.findOne.bind(config.database);
    let owners = 0;
    vi.spyOn(config.database, 'findOne').mockImplementation(async (query) => {
      const row = await find(query);
      if (query.model === 'users' && (owners += 1) === 2) {
        if (changeMeanwhile) await updateApiKey(config, OPERATOR, keyId, changeMeanwhile, { now });
        vi.advanceTimersByTime(milliseconds);
      }
      return row as never;
    });
    prepare?.(config);
    const answer = await verifyApiKey(config, root, secret, { now: () => new Date() }).catch((error: unknown) => error);
    return { answer, owners, events, lastUsedAt: (await findApiKeyById(config, keyId))?.lastUsedAt ?? null };
  }

  it.each([false, true])('that expires while the owner is read again fails the check, and the key is not marked as used (cache %s)', async (cache) => {
    expect(await checkWithSlowOwner(1_000, cache)).toMatchObject({ answer: SERVICE_ERROR, owners: 2, events: [], lastUsedAt: null });
  });

  it.each([false, true])('that had expired is not returned when the clock is set back before the answer (cache %s)', async (cache) => {
    const back = (config: { database: object }) => {
      // The next call for the key after the owner was read again.
      const database = config.database as Record<'update' | 'findOne', (query: { model: string }) => Promise<unknown>>;
      for (const method of ['update', 'findOne'] as const) {
        const run = database[method].bind(database);
        vi.spyOn(database, method).mockImplementation(async (query) => {
          if (query.model === 'api_keys' && Date.now() > NOW.getTime()) vi.setSystemTime(NOW);
          return run(query);
        });
      }
    };
    expect(await checkWithSlowOwner(1_000, cache, undefined, undefined, back)).toMatchObject({ answer: SERVICE_ERROR, events: [], lastUsedAt: null });
  });

  it.each([false, true])('that is still held after that is returned, and the key is marked as used (cache %s)', async (cache) => {
    expect(await checkWithSlowOwner(999, cache)).toMatchObject({
      answer: { code: 'allowed', reservation: { id: 'test-hold' } }, owners: 2, lastUsedAt: new Date(NOW.getTime() + 999)
    });
  });

  it.each([false, true])('that expires together with the key leaves the answer expired (cache %s)', async (cache) => {
    const expiry = new Date(NOW.getTime() + 1_000);
    const expired = { answer: { code: 'expired' }, lastUsedAt: null };
    expect(await checkWithSlowOwner(1_000, cache, expiry)).toMatchObject(expired);
    // Also when that expiry was stored after the key was read.
    expect(await checkWithSlowOwner(1_000, cache, undefined, { expiresAt: expiry })).toMatchObject(expired);
  });

  it.each([false, true])('costs no database call: a check that passes makes the same ones with and without it (cache %s)', async (cache) => {
    const callsOf = async (result: ApiKeyAdmissionResult) => {
      const { issue, config, root } = await serve(() => result, cache);
      const { secret } = await issue();
      const calls: string[] = [];
      const database = new Proxy(config.database, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property);
          if (typeof value !== 'function') return value;
          return (query: { model?: string }) => { calls.push(`${String(property)} ${query?.model}`); return value.call(target, query); };
        }
      });
      const ask = () => verifyApiKey({ ...config, database }, root, secret, { now });
      expect([(await ask()).code, (await ask()).code]).toEqual(['allowed', 'allowed']);
      return calls;
    };
    const full = ['findOne api_keys', 'findOne api_keys', 'findOne users', 'findOne users', 'update api_keys'];
    const expected = [...full, ...(cache ? ['findOne api_keys', 'findOne users'] : full)];
    expect(await callsOf({ code: 'admitted' })).toEqual(expected);
    expect(await callsOf({ code: 'admitted', reservation: { id: 'test-hold', expiresAt } })).toEqual(expected);
  });

  it('is returned also when the ORM model has no column for the tenant', async () => {
    const { issue, config, root } = await serve(() => ({ code: 'admitted', reservation: { id: 'test-hold', expiresAt } }));
    const { secret } = await issue();
    const database = new Proxy(config.database, {
      get(target, property) {
        if (property !== 'findOne' && property !== 'update') return Reflect.get(target, property);
        return async (query: { where: Array<{ field: string }> }) => {
          if (query.where.some(({ field }) => field === 'externalIdentity')) throw new Error('Unknown field');
          const row = await target[property]<Record<string, unknown>>(query as never);
          if (row) delete row.externalIdentity;
          return row;
        };
      }
    });
    const answer = await verifyApiKey({ ...config, database: database as typeof config.database }, root, secret, { now });
    expect(answer).toMatchObject({ code: 'allowed', key: { externalIdentity: null }, reservation: { id: 'test-hold', expiresAt } });
  });
});

it('lets the gateway answer 429 for a used-up quota, and nothing reaches the backend', async () => {
  const { env, ada, config, secret } = await quotaServer();
  const backend = vi.fn(async () => new Response('from backend'));
  vi.stubGlobal('fetch', backend);
  const { send } = createHarness(undefined, {
    protectedRoutes: {
      backends: { notes: { baseUrl: 'https://notes.example.com' } },
      routes: [{ path: '/v1/notes', backend: 'notes' }],
      admit: createAuthFnGatewayKeyAdmission(config)
    }
  });
  const ask = () => send('/v1/notes', [['authorization', `Bearer ${secret}`]]);
  await env.use(ada.id, 9);
  expect((await ask()).status).toBe(200);
  expect(backend).toHaveBeenCalledTimes(1);
  const refused = await ask();
  expect(refused.status).toBe(429);
  expect(await refused.json()).toMatchObject({ error: { code: 'AUTHFN_USAGE_EXCEEDED' } });
  expect(backend).toHaveBeenCalledTimes(1);
  expect(env.reserves).toHaveBeenCalledTimes(2);
});

describe('an option with an unknown name', () => {
  const base = { billing: billing().billfn, resource };
  const subjects = () => ({ tenantId: 'test-tenant' });
  it.each<[string, string, object]>([
    ['misspelled', 'subjects', { ...base, subjects }],
    ['misspelled as a class method', 'subjects', new (class { billing = base.billing; resource = resource; subjects() { return subjects(); } })()],
    ['inherited', 'subjects', Object.assign(Object.create({ subjects }), base)],
    ['undefined', 'unit', { ...base, unit: undefined }],
    ['a name that every object has', 'toString', { ...base, toString: subjects }],
    ['a symbol', 'Symbol(subject)', { ...base, [Symbol('subject')]: subjects }]
  ])('is refused when it is %s, so the owner never pays instead', async (_name, option, options) => {
    const expected = expect.objectContaining({ code: 'AUTHFN_CONFIG_INVALID', details: expect.objectContaining({ option }) });
    expect(() => createApiKeyQuotaAdmission(options as ApiKeyQuotaAdmissionOptions)).toThrow(expected);
    await expect(resolveApiKeyQuota(options as ApiKeyQuotaOptions, keyOf('test-owner'))).rejects.toEqual(expected);
  });

  it('is not one of those that both functions know', async () => {
    const options = { ...base, subject: () => ({ principalId: 'test-owner' }), units: () => 1 };
    expect(() => createApiKeyQuotaAdmission(options)).not.toThrow();
    await expect(resolveApiKeyQuota(options, keyOf(null))).resolves.toMatchObject({ state: 'not_entitled' });
    expect(() => createApiKeyQuotaAdmission({ ...options, units: 2 as never })).toThrow(expect.objectContaining({ code: 'AUTHFN_CONFIG_INVALID' }));
  });
});
