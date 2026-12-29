import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSchema } from '../../../../billfn/core/src/index.js';
import { createApiKeyQuotaAdmission, type ApiKeyQuota, type ApiKeyQuotaAdmissionOptions } from '../core/api-key-quota-admission.js';
import {
  AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS,
  authenticateRootApiKey,
  commitApiKeyUsage,
  findApiKeyById,
  getApiKeyQuota,
  issueRootApiKey,
  revokeApiKeyById,
  setApiKeyEnabled,
  verifyApiKey,
  type ApiKeyAdmission,
  type ApiKeyRateLimitAccess,
  type ApiKeyVerification,
  type RootApiKeyScope
} from '../core/api-keys.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { serverOf, signInToApiKeys } from './api-key-helpers.js';
import { now, OPERATOR } from './api-key-limit-helpers.js';
import { billing, GRANT, resource, serve, source, sqliteBillingDatabase } from './api-key-quota-helpers.js';

const NOVEMBER = '2026-11-30T23:59:59.999Z';
const DECEMBER = '2026-12-01T00:00:00.000Z';
const JANUARY = '2027-01-01T00:00:00.000Z';
const UNREADABLE = { code: 'AUTHFN_INTERNAL_ERROR', status: 500, retryable: true, message: 'The API key quota could not be read' };

const heldOf = (answer: ApiKeyVerification) => {
  if (answer.code !== 'allowed' || !answer.reservation) throw new Error(`Expected a reservation, got ${answer.code}`);
  return { keyId: answer.key.keyId, reservationId: answer.reservation.id };
};

/** BillFn with a monthly quota of 10 for the owner of one key, and a server that reserves from it. */
async function quotaServer({ env = billing(), cache = false, planKey = 'monthly', ...options }: Partial<ApiKeyQuotaAdmissionOptions> & {
  env?: ReturnType<typeof billing>; cache?: boolean; planKey?: string | null;
} = {}) {
  const context = await serve(createApiKeyQuotaAdmission({ billing: env.billfn, resource, ...options }), cache);
  const { ada, config, root } = context;
  const grant = planKey === null ? null : await env.entitle(planKey, ada.id);
  const { secret, keyId } = await context.issue();
  const read = (id = keyId, access: ApiKeyRateLimitAccess = OPERATOR, through = config) => getApiKeyQuota(through, access, id);
  const ask = (through = secret) => verifyApiKey(config, root, through, { now });
  return {
    ...context, env, secret, keyId, read, ask,
    grantId: grant?.data?.grant.id ?? '',
    code: async (through = secret) => (await ask(through)).code,
    commit: (held: { keyId: string; reservationId: string }) => commitApiKeyUsage(config, root, held)
  };
}

/** Every row of BillFn and every key of AuthFn. */
async function everything({ env, config }: { env: ReturnType<typeof billing>; config: AuthFnRuntimeConfig }) {
  const rows = await Promise.all(getSchema().schemas.map(async ({ modelName }) =>
    [modelName, await env.db.findMany({ model: modelName, where: [], namespace: 'billfn' })]));
  return structuredClone([rows, await config.database.findMany({ model: 'api_keys', where: [], namespace: 'authfn' })]);
}

async function rootFor(config: AuthFnRuntimeConfig, rootScope: RootApiKeyScope) {
  const { secret, keyId } = await issueRootApiKey(config, OPERATOR, { name: 'test-scoped-root', rootScope }, { now });
  return { secret, keyId, access: (await authenticateRootApiKey(config, secret, { now }))! };
}

/** `GET` of a quota route; the answer has nothing that differs between two equal ones. */
async function get(config: AuthFnRuntimeConfig, path: string, headers: Record<string, string>) {
  const response = await serverOf(config).router.handle(new Request(`https://account.example.com/auth/api-keys/${path}/quota`, {
    headers: { 'x-request-id': 'test-request', ...headers }
  }));
  const text = await response.text();
  return { status: response.status, headers: Object.fromEntries(response.headers), text, body: JSON.parse(text) };
}
const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

afterEach(() => { vi.useRealTimers(); });

describe.each([['memory', false], ['memory', true], ['sqlite', false], ['sqlite', true]] as const)(
  'a month end with BillFn on %s and the verification cache %s', (kind, cache) => {
    const start = (options: Parameters<typeof quotaServer>[0] = {}) => quotaServer({
      cache, env: billing(NOVEMBER, kind === 'sqlite' ? { db: sqliteBillingDatabase() } : {}), ...options
    });

    it('refills a used-up quota at the moment BillFn names, with nothing asked in between', async () => {
      const { env, ada, code, read } = await start();
      await env.use(ada.id, 10);
      expect(await code()).toBe('usage_exceeded');
      expect(await read()).toEqual({ state: 'limited', limit: 10, used: 10, reserved: 0, remaining: 0, refillsAt: DECEMBER });
      env.to(DECEMBER);
      expect(await code()).toBe('allowed');
      expect(await read()).toEqual({ state: 'limited', limit: 10, used: 0, reserved: 1, remaining: 9, refillsAt: JANUARY });
    });

    it('shows the new month before any request in it', async () => {
      const { env, ada, read } = await start();
      await env.use(ada.id, 10);
      env.to(DECEMBER);
      expect(await read()).toEqual({ state: 'limited', limit: 10, used: 0, reserved: 0, remaining: 10, refillsAt: JANUARY });
    });

    it('counts a hold from before it in the month of the commit', async () => {
      const { env, ada, ask, read, commit } = await start({ units: () => 3 });
      await env.use(ada.id, 7);
      const held = heldOf(await ask());
      env.to(DECEMBER);
      // Until it is settled, the hold takes room in the new month.
      expect(await read()).toMatchObject({ used: 0, reserved: 3, remaining: 7 });
      expect(await commit(held)).toEqual({ code: 'committed' });
      expect(await read()).toEqual({ state: 'limited', limit: 10, used: 3, reserved: 0, remaining: 7, refillsAt: JANUARY });
    });

    it('counts a hold from before it nowhere when it expires', async () => {
      const { env, ask, read, commit } = await start({ units: () => 3 });
      const held = heldOf(await ask());
      env.to('2026-12-01T00:01:00.000Z');
      expect(await read()).toMatchObject({ used: 0, reserved: 0, remaining: 10, refillsAt: JANUARY });
      expect(await commit(held)).toEqual({ code: 'expired' });
      expect(await read()).toMatchObject({ used: 0, reserved: 0 });
      expect(await env.db.findMany({ model: 'usageLedger', where: [], namespace: 'billfn' })).toEqual([]);
    });
  }
);

describe.each([false, true])('an entitlement change with the verification cache %s', (cache) => {
  it('counts for the next check and the next reading: raised, lowered, removed and granted again', async () => {
    const { env, ada, code, read, grantId } = await quotaServer({ cache });
    // BillFn allows one active comp for an account, so a change of the plan is two steps.
    const revoke = (id: string) => env.billfn.services.grants.revoke({ billingAccountId: `ba_user_${ada.id}`, grantId: id });
    const change = async (from: string, planKey: string) => {
      await revoke(from);
      return (await env.entitle(planKey, ada.id)).data!.grant.id;
    };
    await env.use(ada.id, 10);
    expect([await code(), await read()]).toEqual(['usage_exceeded', expect.objectContaining({ limit: 10, remaining: 0 })]);

    const raised = await change(grantId, 'monthly twenty');
    expect([await code(), await read()]).toEqual(['allowed', expect.objectContaining({ limit: 20, used: 10, reserved: 1, remaining: 9 })]);

    const lowered = await change(raised, 'monthly');
    // Less than what is used and held: nothing remains, and never less than that.
    expect([await code(), await read()]).toEqual(['usage_exceeded', expect.objectContaining({ limit: 10, used: 10, reserved: 1, remaining: 0 })]);

    await revoke(lowered);
    expect([await code(), await read()]).toEqual(['usage_exceeded', { state: 'not_entitled' }]);

    await env.entitle('unlimited', ada.id);
    expect([await code(), await read()]).toEqual(['allowed', { state: 'unlimited', used: 10, reserved: 2 }]);
  });

  it('leaves a request that was admitted before it countable', async () => {
    const { env, ada, ask, commit, read, grantId } = await quotaServer({ cache });
    const held = heldOf(await ask());
    await env.billfn.services.grants.revoke({ billingAccountId: `ba_user_${ada.id}`, grantId });
    expect(await commit(held)).toEqual({ code: 'committed' });
    expect(await read()).toEqual({ state: 'not_entitled' });
  });

  it('counts for the next check of a key that had no quota, and of one that has none any more', async () => {
    let meter: string | null = null;
    const { env, ada, code, read } = await quotaServer({ cache, resource: () => meter });
    await env.use(ada.id, 10);
    expect([await code(), await read()]).toEqual(['allowed', { state: 'not_configured' }]);
    meter = resource;
    expect([await code(), await read()]).toEqual(['usage_exceeded', expect.objectContaining({ state: 'limited' })]);
    meter = null;
    expect([await code(), await read()]).toEqual(['allowed', { state: 'not_configured' }]);
  });
});

describe('the quota', () => {
  it.each<[string, object]>([
    ['monthly', { state: 'limited', limit: 10, used: 2, reserved: 1, remaining: 7, refillsAt: DECEMBER }],
    ['running', { state: 'limited', limit: 10, used: 2, reserved: 1, remaining: 7 }],
    ['unlimited', { state: 'unlimited', used: 2, reserved: 1 }],
    ['other', { state: 'not_entitled' }]
  ])('of the plan %s is what BillFn answers, through the function and both routes', async (planKey, expected) => {
    const { env, ada, config, code, read, keyId, rootSecret } = await quotaServer({ planKey });
    await env.use(ada.id, 2);
    await code();
    const subject = { principalId: ada.id };
    const told = await env.billfn.getUsageQuota({ subject, resource });
    const quota = await read();
    expect(quota).toEqual(expected);
    if (told) expect(quota).toMatchObject({ used: told.used, reserved: told.reserved, ...(told.period && { refillsAt: told.period.end }) });
    else expect(planKey).toBe('other');
    const managed = await get(config, `managed/${keyId}`, bearer(rootSecret));
    expect(managed).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
    expect(managed.body.data).toEqual({ quota: expected });
    expect((await (await signInToApiKeys(config, ada))(`/${keyId}/quota`)).body.data).toEqual({ quota: expected });
  });

  it('of a payer that BillFn does not know is not entitled, and makes no account', async () => {
    const { env, read } = await quotaServer({ planKey: null });
    expect(await read()).toEqual({ state: 'not_entitled' });
    expect(await env.db.findMany({ model: 'billingAccounts', where: [], namespace: 'billfn' })).toEqual([]);
  });

  const answer: ApiKeyQuota = {
    billingAccountId: 'ba_test', resource, limit: 10, used: 3, reserved: 1, refill: 'calendar_month',
    period: { start: '2026-11-01T00:00:00.000Z', end: DECEMBER }
  };
  const answering = (quota: unknown) => quotaServer({ billing: source(async () => GRANT, { getUsageQuota: async () => quota as ApiKeyQuota }) });

  it.each<[string, Partial<ApiKeyQuota>, object]>([
    ['no refill time when BillFn does not know it', { period: { start: DECEMBER, end: null } }, { state: 'limited', limit: 10, used: 3, reserved: 1, remaining: 6 }],
    ['whole units when usage has a fraction', { used: 3.5 }, { state: 'limited', limit: 10, used: 3.5, reserved: 1, remaining: 5, refillsAt: DECEMBER }],
    ['nothing left of a limit of 0', { limit: 0 }, { state: 'limited', limit: 0, used: 3, reserved: 1, remaining: 0, refillsAt: DECEMBER }],
    ['no field that it does not know', { note: 'test-private-detail' } as never, { state: 'limited', limit: 10, used: 3, reserved: 1, remaining: 6, refillsAt: DECEMBER }]
  ])('has %s', async (_name, change, expected) => {
    const { read } = await answering({ ...answer, ...change });
    expect(await read()).toEqual(expected);
  });

  it.each([
    [10, 0, 10], [10, 3, 7], [10, 9, 1], [10, 10, 0], [10, 12, 0], [0, 0, 0],
    // A subtraction gives 0, 90 and 3 for these.
    [1.4, 0.4, 1], [126.8, 36.800000000000004, 89], [3.28, 0.28, 2],
    // BillFn has a ceiling of its own, also where numbers are too large to count one by one.
    [2 ** 31 + 9, 7, 2 ** 31 - 8], [2 ** 53 + 6, 3, 2 ** 31 - 4], [1e300, 2 ** 31, 0]
  ])('has as remaining what BillFn grants of a limit of %d with %d used: %d', async (limit, used, remaining) => {
    const plan = { productKey: 'test-product', planKey: 'test-plan', displayName: 'Test', features: {}, prices: [], limits: { [resource]: limit } };
    const env = billing(NOVEMBER, { catalog: { plans: [plan] } });
    const { read, ada } = await quotaServer({ env, planKey: 'test-plan' });
    await env.use(ada.id, 1);
    // BillFn counts whole units, but its table can hold a fraction that an earlier version counted.
    await env.db.update({ model: 'usageMeters', where: [{ field: 'resource', operator: 'eq', value: resource }], data: { current: used }, namespace: 'billfn' });
    expect(await read()).toMatchObject({ limit, used, reserved: 0, remaining });
    const reserve = (amount: number) => env.billfn.reserveUsage({ subject: { principalId: ada.id }, resource, amount, idempotencyKey: `test-${amount}` });
    if (limit < 2 ** 31) expect(await reserve(remaining + 1)).toMatchObject({ granted: false, state: 'denied' });
    else await expect(reserve(remaining + 1)).rejects.toThrow('total usage exceeds 2147483647');
    if (!remaining) return;
    expect(await reserve(remaining)).toMatchObject({ granted: true });
    expect(await read()).toMatchObject({ used, reserved: remaining, remaining: 0 });
  });

  it.each<[string, unknown]>([
    ['nothing', undefined], ['an empty object', {}], ['a text', 'test-private-detail'], ['a list', [answer]],
    ...Object.entries<unknown[]>({
      billingAccountId: ['', 7], resource: ['storage', undefined], limit: ['10', Number.NaN, Infinity, null],
      used: [-1, '3', Number.NaN, 2 ** 53], reserved: [-1, 0.5, undefined], refill: ['never', '', undefined],
      period: [null, undefined, { start: DECEMBER, end: DECEMBER }, { start: DECEMBER }, { start: DECEMBER, end: 'soon' },
        { start: DECEMBER, end: '2027-02-30T00:00:00.000Z' }, { start: DECEMBER, end: new Date(JANUARY) }]
    }).flatMap(([field, values]) => values.map((value): [string, unknown] => [`${field} ${JSON.stringify(value)}`, { ...answer, [field]: value }]))
  ])('is an error and never made up when BillFn answers %s', async (_name, quota) => {
    const { config, keyId, read, rootSecret } = await answering(quota);
    await expect(read()).rejects.toMatchObject(UNREADABLE);
    const { status, text } = await get(config, `managed/${keyId}`, bearer(rootSecret));
    expect(status).toBe(500);
    expect(text).not.toMatch(/test-private-detail|ba_test|quota"/);
  });

  it('of an unowned key is read by an operator of unowned keys', async () => {
    const { env, issue, read } = await quotaServer({ subject: () => ({ tenantId: 'org_service' }) });
    await env.entitle('monthly', 'org_service', 'organization');
    expect(await read((await issue(null)).keyId, { operator: true, userId: null })).toMatchObject({ limit: 10 });
  });

  it('takes each value of the answer once', async () => {
    const reads: Record<string, number> = {};
    const once = <T extends object>(value: T, name: string): T => new Proxy(value, {
      get: (target, field) => { if (typeof field === 'string') reads[`${name}.${field}`] = (reads[`${name}.${field}`] ?? 0) + 1; return Reflect.get(target, field); }
    });
    const { read } = await answering(once({ ...answer, period: once(answer.period!, 'period') }, 'quota'));
    expect(await read()).toMatchObject({ remaining: 6 });
    // Awaiting an answer looks for `then` as often as it is passed on.
    delete reads['quota.then'];
    expect(new Set(Object.values(reads))).toEqual(new Set([1]));
  });

  it.each<[string, () => Promise<never>]>([
    ['fails', async () => { throw new Error('test-private-detail'); }],
    ['is in conflict', async () => { throw Object.assign(new Error('test-private-detail'), { code: 'BILLFN_CONFLICT' }); }]
  ])('is an error without BillFn\'s text when BillFn %s, and is asked for once', async (_name, fail) => {
    const getUsageQuota = vi.fn(fail);
    const { read } = await quotaServer({ billing: source(async () => GRANT, { getUsageQuota }) });
    const error = await read().catch((reason: unknown) => reason);
    expect(error).toMatchObject(UNREADABLE);
    expect(String((error as Error).stack) + JSON.stringify((error as Error).cause)).not.toContain('test-private-detail');
    expect(getUsageQuota).toHaveBeenCalledTimes(1);
  });

  it('is an error for a resource that no plan has, and for a key that nobody pays for', async () => {
    const context = await quotaServer({ resource: () => 'unknown' });
    await expect(context.read()).rejects.toMatchObject(UNREADABLE);
    const { issue, read, env } = await quotaServer();
    env.calls.mockClear();
    await expect(read((await issue(null)).keyId)).rejects.toMatchObject(UNREADABLE);
    expect(env.calls).not.toHaveBeenCalled();
  });

  it('is an error when BillFn does not answer in time', async () => {
    let asked = () => {};
    const waiting = new Promise<void>((resolve) => { asked = resolve; });
    const { read } = await quotaServer({ billing: source(async () => GRANT, { getUsageQuota: () => { asked(); return new Promise(() => undefined); } }) });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const failed = expect(read()).rejects.toMatchObject(UNREADABLE);
    await waiting;
    await vi.advanceTimersByTimeAsync(AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS);
    await failed;
  });

  it('does not ask BillFn any more when finding the payer took too long', async () => {
    let found = (_name: string) => {};
    let asked = () => {};
    const waiting = new Promise<void>((resolve) => { asked = resolve; });
    const { read, env } = await quotaServer({ resource: () => { asked(); return new Promise<string>((resolve) => { found = resolve; }); } });
    env.calls.mockClear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const failed = expect(read()).rejects.toMatchObject(UNREADABLE);
    await waiting;
    await vi.advanceTimersByTimeAsync(AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS);
    await failed;
    found(resource);
    await vi.advanceTimersByTimeAsync(20);
    expect(env.calls).not.toHaveBeenCalled();
  });

  it('gives the functions of the host a copy of the stored key each, as a check does', async () => {
    const seen: unknown[] = [];
    const look = <T>(answer: T) => (key: object) => { seen.push({ ...key }); Object.assign(key, { userId: 'test-changed' }); return answer; };
    const { read, ada, issue, env } = await quotaServer({ resource: look(resource), subject: look({ tenantId: 'org_paying' }) });
    await env.entitle('monthly twenty', 'org_paying', 'organization');
    const { keyId } = await issue(ada.id, 'org_one');
    expect(await read(keyId)).toMatchObject({ limit: 20 });
    expect(seen).toEqual(Array(2).fill({ keyId, userId: ada.id, externalIdentity: 'org_one', expiresAt: null }));
  });

  it('needs a step that can read it, and a step of the host that passes readQuota on is enough', async () => {
    const { config, read, keyId } = await quotaServer();
    const own: ApiKeyAdmission = (check) => config.apiKeyAdmission!(check);
    for (const apiKeyAdmission of [undefined, own]) {
      await expect(read(keyId, OPERATOR, { ...config, apiKeyAdmission }))
        .rejects.toMatchObject({ code: 'AUTHFN_CONFIG_INVALID', details: { option: 'apiKeyAdmission' } });
    }
    const passing = Object.assign(own, { readQuota: config.apiKeyAdmission!.readQuota });
    expect(await read(keyId, OPERATOR, { ...config, apiKeyAdmission: passing })).toMatchObject({ limit: 10 });
    // A function is called, never awaited, also one that has a `then`.
    const thenable = Object.assign(passing.readQuota!.bind(own), { then: (done: (value?: unknown) => void) => done() });
    const withThen = Object.assign((async () => ({ code: 'admitted' })) as ApiKeyAdmission, { readQuota: thenable });
    expect(await read(keyId, OPERATOR, { ...config, apiKeyAdmission: withThen })).toMatchObject({ limit: 10 });
    const throwing = Object.defineProperty((async () => ({ code: 'admitted' })) as ApiKeyAdmission, 'readQuota', { get: () => { throw new Error('test-private-detail'); } });
    await expect(read(keyId, OPERATOR, { ...config, apiKeyAdmission: throwing })).rejects.toMatchObject(UNREADABLE);
    for (const wrong of [undefined, {}, { resource }, { quota: { ...answer, resource: undefined } }, { quota: null }, { resource: '', quota: null }]) {
      const step = Object.assign((async () => ({ code: 'admitted' })) as ApiKeyAdmission, { readQuota: async () => wrong as never });
      await expect(read(keyId, OPERATOR, { ...config, apiKeyAdmission: step })).rejects.toMatchObject(UNREADABLE);
    }
  });
});

describe('reading it', () => {
  it.each(['memory', 'sqlite'] as const)('changes nothing in BillFn on %s or in AuthFn, however often and by whom', async (kind) => {
    const context = await quotaServer({ env: billing(undefined, kind === 'sqlite' ? { db: sqliteBillingDatabase() } : {}) });
    const { env, ada, bob, config, issue, ask, commit, read, keyId, rootSecret } = context;
    await commit(heldOf(await ask()));
    await ask();
    const unknownPayer = await issue(bob.id);
    const asAda = await signInToApiKeys(config, ada);
    // Asking marks the root key as used, as every route that takes one does.
    await get(config, `managed/${keyId}`, bearer(rootSecret));
    const before = await everything(context);
    const rootRow = (rows: unknown[]) => (rows[1] as { id: string }[]).filter(({ id }) => id !== context.root.keyId);
    env.reserves.mockClear();
    for (let count = 0; count < 5; count += 1) {
      expect(await read()).toMatchObject({ used: 1, reserved: 1, remaining: 8 });
      expect(await read(unknownPayer.keyId)).toEqual({ state: 'not_entitled' });
      expect((await asAda(`/${keyId}/quota`)).status).toBe(200);
      expect((await get(config, `managed/${keyId}`, bearer(rootSecret))).status).toBe(200);
    }
    const after = await everything(context);
    expect(after[0]).toEqual(before[0]);
    expect(rootRow(after)).toEqual(rootRow(before));
    expect(env.reserves).not.toHaveBeenCalled();
  });

  it('extends no hold', async () => {
    const { env, ask, commit, read } = await quotaServer();
    const held = heldOf(await ask());
    env.to('2026-11-15T12:00:59.000Z');
    expect(await read()).toMatchObject({ reserved: 1 });
    env.to('2026-11-15T12:01:00.000Z');
    expect(await read()).toMatchObject({ reserved: 0 });
    expect(await commit(held)).toEqual({ code: 'expired' });
  });
});

describe('who may read it', () => {
  /** Two owners and two tenants of the first, each with an account and use of its own. */
  async function tenants() {
    const env = billing();
    const context = await quotaServer({
      env, planKey: null,
      subject: ({ userId, externalIdentity }) => (externalIdentity ? { tenantId: externalIdentity } : { principalId: userId! })
    });
    const { ada, bob, config, issue } = context;
    for (const [index, name] of ['org_one', 'org_two', 'org_bob'].entries()) {
      await env.entitle('monthly', name, 'organization');
      await env.billfn.recordUsage({ subject: { tenantId: name }, resource, amount: index + 1 });
    }
    const [one, two, theirs] = [await issue(ada.id, 'org_one'), await issue(ada.id, 'org_two'), await issue(bob.id, 'org_bob')];
    const tenant = (userId: string, externalIdentity: string) => rootFor(config, { type: 'tenant', userId, externalIdentity });
    return {
      ...context, env, one, two, theirs,
      roots: { one: await tenant(ada.id, 'org_one'), two: await tenant(ada.id, 'org_two'), theirs: await tenant(bob.id, 'org_bob') }
    };
  }
  /** Everything a caller can see of an error, without the ID that they sent. */
  const refusal = async (run: Promise<unknown>, keyId: string) => {
    const error = await run.then(() => { throw new Error('Expected a refusal'); }, (reason) => reason as Error & Record<string, unknown>);
    return JSON.stringify([error.name, error.code, error.status, error.message, error.details, error.retryable, error.cause]).replaceAll(keyId, 'test-id');
  };

  it('is the owner, an operator and a root key that covers the key, each with the numbers of that key alone', async () => {
    const { ada, bob, one, two, theirs, roots, root, read } = await tenants();
    const used = async (keyId: string, access: ApiKeyRateLimitAccess) => (await read(keyId, access) as { used: number }).used;
    for (const access of [OPERATOR, root, { userId: ada.id }, roots.one.access]) expect(await used(one.keyId, access)).toBe(1);
    for (const access of [OPERATOR, root, { userId: ada.id }, roots.two.access]) expect(await used(two.keyId, access)).toBe(2);
    for (const access of [OPERATOR, root, { userId: bob.id }, roots.theirs.access]) expect(await used(theirs.keyId, access)).toBe(3);
  });

  it.each<[string, (context: Awaited<ReturnType<typeof tenants>>) => Promise<unknown>]>([
    ['active', async () => undefined],
    ['revoked', ({ config, two }) => revokeApiKeyById(config, two.keyId, { now })],
    ['disabled', ({ config, two }) => setApiKeyEnabled(config, OPERATOR, two.keyId, false, { now })],
    ['expired', ({ config, two }) => config.database.update({
      model: 'api_keys', where: [{ field: 'id', operator: 'eq', value: two.keyId }], data: { expiresAt: new Date(0) }, namespace: 'authfn'
    })],
    ['in a BillFn that fails', async ({ env }) => { env.calls.mockRejectedValue(new Error('test-private-detail')); }]
  ])('sees a key of another owner or tenant as one that does not exist when it is %s', async (_name, change) => {
    const context = await tenants();
    const { bob, config, env, one, two, roots, read } = context;
    await change(context);
    const without = { ...config, apiKeyAdmission: undefined };
    for (const access of [roots.one.access, roots.theirs.access, { userId: bob.id }, { operator: true, userId: bob.id }, { operator: true, userId: null }] as const) {
      for (const through of [config, without]) {
        expect(await refusal(read(two.keyId, access, through), two.keyId)).toBe(await refusal(read('key_test-missing', access, through), 'key_test-missing'));
      }
    }
    // A root key is no key with a quota, also for its own holder.
    expect(await refusal(read(roots.one.keyId, roots.one.access), roots.one.keyId)).toBe(await refusal(read('key_test-missing', roots.one.access), 'key_test-missing'));
    const asBob = await signInToApiKeys(config, bob);
    const sent = { headers: { 'x-request-id': 'test-request' } };
    expect((await asBob(`/${two.keyId}/quota`)).status).toBe(404);
    expect((await asBob('/key_test-missing/quota', sent)).status).toBe(404);
    for (const { secret } of [roots.one, roots.theirs]) {
      const [foreign, missing] = [await get(config, `managed/${two.keyId}`, bearer(secret)), await get(config, 'managed/key_test-missing', bearer(secret))];
      expect(missing.status).toBe(404);
      expect(JSON.stringify(foreign).replaceAll(two.keyId, 'key_test-missing')).toBe(JSON.stringify(missing));
    }
    expect(env.calls).not.toHaveBeenCalled();
    expect(one.keyId).not.toBe(two.keyId);
  });

  it('does not show that a foreign key exists when its row cannot be decoded, also where the database ignores case', async () => {
    const { config, ada, bob, two, read } = await tenants();
    const outside = await rootFor(config, { type: 'tenant', userId: ada.id, externalIdentity: 'ORG_TWO' });
    const selected: string[][] = [];
    const database = new Proxy(config.database, {
      get: (target, property) => property !== 'findOne' ? Reflect.get(target, property)
        : async (params: { select: string[]; where: { field: string }[] }) => {
          // Finds the row for every owner and tenant, and fails on all but the columns that decide the scope.
          const row = await target.findOne<{ id: string }>({ ...params, where: params.where.filter(({ field }) => field === 'id') } as never);
          if (row?.id !== two.keyId) return row;
          selected.push(params.select);
          if (!params.select.every((field) => ['id', 'userId', 'externalIdentity'].includes(field))) throw new TypeError('test-private-detail');
          return row;
        }
    });
    const damaged = { ...config, database };
    for (const access of [outside.access, { userId: bob.id }]) {
      expect(await refusal(read(two.keyId, access, damaged), two.keyId)).toBe(await refusal(read('key_test-missing', access, damaged), 'key_test-missing'));
    }
    expect(selected).toHaveLength(2);
    // Whoever may read the key gets the failure.
    await expect(read(two.keyId, { userId: ada.id }, damaged)).rejects.toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR', message: 'The API key could not be read' });
  });

  it('does not show the holder of a root key that a root key exists whose expiry cannot be decoded', async () => {
    const { config, roots, root, read } = await tenants();
    const database = new Proxy(config.database, {
      get: (target, property) => property !== 'findOne' ? Reflect.get(target, property)
        : async (params: { select: string[] }) => {
          const row = await target.findOne<{ id: string }>(params as never);
          if (row && params.select.includes('expiresAt')) throw new TypeError('test-private-detail');
          return row;
        }
    });
    const damaged = { ...config, database };
    const held = { keyId: roots.one.keyId, reservationId: 'test-reservation' };
    for (const access of [root, roots.one.access]) {
      expect(await refusal(read(roots.one.keyId, access, damaged), roots.one.keyId)).toBe(await refusal(read('key_test-missing', access, damaged), 'key_test-missing'));
      expect(await commitApiKeyUsage(damaged, access, held)).toEqual({ code: 'not_found' });
    }
  });

  it('leaves foreign rows out of its queries', async () => {
    const { ada, config, roots, read, two } = await tenants();
    const queries = vi.spyOn(config.database, 'findOne');
    const id = { field: 'id', operator: 'eq', value: two.keyId };
    const owner = { field: 'userId', operator: 'eq', value: ada.id };
    const unowned = { ...owner, value: null };
    await read(two.keyId, roots.one.access).catch(() => undefined);
    await read(two.keyId, { userId: ada.id });
    await read(two.keyId, { operator: true, userId: null }).catch(() => undefined);
    expect(queries.mock.calls.map(([{ where }]) => where)).toEqual([
      [id, owner, { field: 'externalIdentity', operator: 'eq', value: 'org_one' }], [id, owner], [id, owner], [id, unowned]
    ]);
  });

  it('is decided again when the key is moved to another tenant between the two reads', async () => {
    const { ada, env, config, one, roots, read } = await tenants();
    const findOne = config.database.findOne.bind(config.database);
    let reads = 0;
    const database = { ...config.database, findOne: async (query: never) => {
      const row = await findOne<object>(query);
      reads += 1;
      return reads === 1 ? row : { ...row, externalIdentity: 'org_two' };
    } } as AuthFnRuntimeConfig['database'];
    await expect(read(one.keyId, roots.one.access, { ...config, database })).rejects.toMatchObject({ code: 'AUTHFN_NOT_FOUND' });
    expect(reads).toBe(2);
    expect(env.calls).not.toHaveBeenCalled();
    expect((await findApiKeyById(config, one.keyId))?.userId).toBe(ada.id);
  });

  it('can read a covered key that is revoked, expired or disabled, whose payer may have other keys', async () => {
    const { config, read, keyId } = await quotaServer();
    await setApiKeyEnabled(config, OPERATOR, keyId, false, { now });
    expect(await read()).toMatchObject({ limit: 10 });
    await config.database.update({ model: 'api_keys', where: [{ field: 'id', operator: 'eq', value: keyId }], data: { expiresAt: new Date(0) }, namespace: 'authfn' });
    expect(await read()).toMatchObject({ limit: 10 });
    await revokeApiKeyById(config, keyId, { now });
    expect(await read()).toMatchObject({ limit: 10 });
  });

  it('is nobody without the right credential, the key itself included', async () => {
    const { ada, bob, config, one, read, roots } = await tenants();
    for (const headers of [{}, bearer(one.secret), bearer('test-api-token')] as Array<Record<string, string>>) {
      expect((await get(config, `managed/${one.keyId}`, headers)).status).toBe(401);
      expect((await get(config, one.keyId, headers)).status).toBe(401);
    }
    const [asAda, asBob] = [await signInToApiKeys(config, ada), await signInToApiKeys(config, bob)];
    expect((await asAda(`/managed/${one.keyId}/quota`)).status).toBe(401);
    expect((await asAda(`/${one.keyId}/quota`)).body.data.quota).toMatchObject({ used: 1 });
    expect((await asBob(`/${one.keyId}/quota`)).status).toBe(404);
    expect((await get(config, one.keyId, bearer(roots.one.secret))).status).toBe(401);
    for (const access of [null, {}, { operator: 'yes' }, { userId: '' }, { rootScope: { type: 'other' } }, { rootScope: null }]) {
      await expect(read(one.keyId, access as never)).rejects.toMatchObject({ status: expect.any(Number) });
    }
    await expect(read(roots.one.keyId, OPERATOR)).rejects.toMatchObject({ code: 'AUTHFN_VALIDATION_ERROR' });
  });
});
