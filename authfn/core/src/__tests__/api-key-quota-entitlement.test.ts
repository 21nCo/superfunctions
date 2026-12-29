import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { looseStore } from '../../../../billfn/core/src/__tests__/loose-store.js';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { createApiKeyRateLimitAdmission } from '../core/api-key-limit-admission.js';
import {
  createApiKeyQuotaAdmission,
  resolveApiKeyQuota,
  type ApiKeyQuota,
  type ApiKeyQuotaAdmissionOptions,
  type ApiKeyQuotaOptions
} from '../core/api-key-quota-admission.js';
import { createAuthFnGatewayKeyAdmission } from '../core/gateway-key-admission.js';
import { AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS, verifyApiKey, type VerifiedApiKey } from '../core/api-keys.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { LIMITS, now, start } from './api-key-limit-helpers.js';
import { billing, GRANT, keyOf, resource, serve, SERVICE_ERROR, source } from './api-key-quota-helpers.js';

const [NOVEMBER, DECEMBER, JANUARY] = ['2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'];
const quotaOf = async (options: ApiKeyQuotaOptions, key: VerifiedApiKey): Promise<ApiKeyQuota> => {
  const found = await resolveApiKeyQuota(options, key);
  if (found.state !== 'quota') throw new Error(`Expected a quota, got ${found.state}`);
  return found.quota;
};

afterEach(() => { vi.useRealTimers(); });

describe('resolving a quota from BillFn', () => {
  it('gives the meter, limit, used and reserved units and the current period', async () => {
    const env = billing();
    await env.entitle('monthly', 'test-owner');
    await env.use('test-owner', 4);
    await env.billfn.reserveUsage({ subject: { principalId: 'test-owner' }, resource, amount: 3, idempotencyKey: 'test-hold' });
    await expect(resolveApiKeyQuota({ billing: env.billfn, resource }, keyOf('test-owner'))).resolves.toEqual({
      state: 'quota',
      quota: {
        billingAccountId: 'ba_user_test-owner', resource, limit: 10, used: 4, reserved: 3,
        refill: 'calendar_month', period: { start: NOVEMBER, end: DECEMBER }
      }
    });
    expect(env.calls).toHaveBeenCalledTimes(1);
  });

  it('follows the period at its start, inside it and at its end', async () => {
    const env = billing(NOVEMBER);
    await env.entitle('monthly', 'test-owner');
    await env.use('test-owner', 10);
    const read = () => quotaOf({ billing: env.billfn, resource }, keyOf('test-owner'));
    for (const at of [NOVEMBER, '2026-11-15T12:00:00.000Z', '2026-11-30T23:59:59.999Z']) {
      env.to(at);
      expect(await read()).toMatchObject({ used: 10, period: { start: NOVEMBER, end: DECEMBER } });
    }
    env.to(DECEMBER);
    expect(await read()).toMatchObject({ used: 0, period: { start: DECEMBER, end: JANUARY } });
  });

  it.each([['running', 10], ['unlimited', -1], ['nothing', 0]])('gives a limit that never refills without a period (%s)', async (planKey, limit) => {
    const env = billing();
    await env.entitle(planKey, 'test-owner');
    expect(await quotaOf({ billing: env.billfn, resource }, keyOf('test-owner')))
      .toMatchObject({ limit, used: 0, refill: 'never', period: null });
  });

  it('passes on a period whose end BillFn does not know', async () => {
    const quota = { billingAccountId: 'ba_test', resource, limit: 10, used: 1, reserved: 0, refill: 'test_rule', period: { start: NOVEMBER, end: null } };
    const source = { getUsageQuota: async () => ({ ...quota, extra: 'left out' }) };
    expect(await quotaOf({ billing: source, resource }, keyOf('test-owner'))).toEqual(quota);
  });

  it('never reads one owner or tenant for another', async () => {
    const env = billing();
    await env.entitle('monthly', 'test-one');
    await env.entitle('monthly twenty', 'test-two');
    await env.entitle('running', 'test-one', 'organization');
    await env.entitle('monthly twenty', 'org_two', 'organization');
    await env.use('test-one', 7);
    const byOwner: ApiKeyQuotaOptions = { billing: env.billfn, resource };
    const [one, two] = await Promise.all([quotaOf(byOwner, keyOf('test-one')), quotaOf(byOwner, keyOf('test-two'))]);
    expect(one).toMatchObject({ billingAccountId: 'ba_user_test-one', limit: 10, used: 7 });
    expect(two).toMatchObject({ billingAccountId: 'ba_user_test-two', limit: 20, used: 0 });
    // An identity that is named like another account changes nothing: the owner pays unless the host says otherwise.
    expect(await quotaOf(byOwner, keyOf('test-one', 'org_two'))).toMatchObject({ billingAccountId: 'ba_user_test-one' });

    const byTenant: ApiKeyQuotaOptions = { ...byOwner, subject: ({ externalIdentity }) => (externalIdentity ? { tenantId: externalIdentity } : null) };
    expect(await quotaOf(byTenant, keyOf('test-one', 'org_two'))).toMatchObject({ billingAccountId: 'ba_organization_org_two', limit: 20 });
    expect(await quotaOf(byTenant, keyOf('test-one', 'test-one'))).toMatchObject({ billingAccountId: 'ba_organization_test-one', used: 0 });
    expect(await resolveApiKeyQuota(byTenant, keyOf('test-one', 'org_none')))
      .toEqual({ state: 'not_entitled', subject: { tenantId: 'org_none' }, resource });
  });

  it('does not admit a tenant on the quota of another whose ID the database of BillFn treats as equal', async () => {
    const env = billing(undefined, { db: looseStore(memoryAdapter({ debug: false }) as never) });
    await env.entitle('monthly', 'test-cafe', 'organization');
    const step = createApiKeyQuotaAdmission({ billing: env.billfn, resource, subject: ({ externalIdentity }) => ({ tenantId: externalIdentity! }) });
    const admit = (tenant: string) => step({ key: keyOf('test-owner', tenant), root: {} as never });
    expect(await admit('test-cafe')).toMatchObject({ code: 'admitted' });
    for (const tenant of ['Test-Cafe', 'test-café', 'test-cafe ']) await expect(admit(tenant)).rejects.toMatchObject({ code: 'BILLFN_CONFLICT' });
    expect(await env.holds()).toEqual(['active']);
  });

  it('chooses the meter by the key, and does not ask BillFn for a key without one', async () => {
    const env = billing();
    await env.entitle('other', 'test-owner');
    const options: ApiKeyQuotaOptions = {
      billing: env.billfn,
      resource: async (key) => (key.externalIdentity === 'org_storage' ? 'storage' : null),
      subject: () => { throw new Error('Not asked for'); }
    };
    expect(await resolveApiKeyQuota(options, keyOf(null))).toEqual({ state: 'not_configured' });
    expect(env.calls).not.toHaveBeenCalled();
    expect(await quotaOf({ ...options, subject: undefined }, keyOf('test-owner', 'org_storage'))).toMatchObject({ resource: 'storage', limit: 5 });
  });
});

describe.each([false, true])('the quota step with the verification cache %s', (cache) => {
  it('refuses a key whose owner has no quota to use, from the next check on', async () => {
    const env = billing();
    const { ada, bob, issue, check, post } = await serve(createApiKeyQuotaAdmission({ billing: env.billfn, resource }), cache);
    await env.entitle('monthly', ada.id, 'user', '2026-11-16T00:00:00.000Z');
    await env.entitle('other', bob.id);
    const [entitled, without] = [await issue(ada.id), await issue(bob.id)];
    expect(await check(without.secret)).toBe('usage_exceeded');
    expect(await post(without.secret)).toMatchObject({ status: 200, code: 'usage_exceeded' });
    expect(await check(entitled.secret)).toBe('allowed');
    env.to('2026-11-16T00:00:00.000Z');
    expect(await check(entitled.secret)).toBe('usage_exceeded');
  });

  it('does not ask BillFn without a quota or for a key that may not act', async () => {
    const env = billing();
    const plain = await start(cache);
    const { secret } = await plain.issue();
    expect(await plain.verify(secret, { ...plain.config, apiKeyAdmission: undefined })).toBe('allowed');
    const { issue, check } = await serve(createApiKeyQuotaAdmission({ billing: env.billfn, resource: () => null }), cache);
    expect(await check((await issue()).secret)).toBe('allowed');
    expect(await check('unknown-test-key')).toBe('invalid');
    expect(env.reserves).not.toHaveBeenCalled();
  });

  it('makes no BillFn call for a rate-limited request', async () => {
    const env = billing();
    const context = await start(cache);
    await env.entitle('monthly', context.ada.id);
    const rateLimit = createApiKeyRateLimitAdmission({ ...context.config, apiKeyRateLimit: LIMITS }, { atomicStore: context.atomicStore as never });
    const quota = createApiKeyQuotaAdmission({ billing: env.billfn, resource });
    const config: AuthFnRuntimeConfig = {
      ...context.config,
      apiKeyAdmission: async (check) => {
        const limited = await rateLimit(check);
        return limited.code === 'admitted' ? quota(check) : limited;
      }
    };
    const { secret } = await context.issue();
    const codes = [];
    for (let count = 0; count < 4; count += 1) codes.push(await context.verify(secret, config));
    expect(codes).toEqual(['allowed', 'allowed', 'rate_limited', 'rate_limited']);
    expect(env.reserves).toHaveBeenCalledTimes(2);
  });
});

describe('a quota decision that is missing', () => {
  const answer: ApiKeyQuota = {
    billingAccountId: 'ba_test', resource, limit: 10, used: 0, reserved: 0,
    refill: 'calendar_month', period: { start: NOVEMBER, end: DECEMBER }
  };
  const answering = (value: unknown): ApiKeyQuotaOptions => ({ billing: { getUsageQuota: async () => value as never }, resource });
  const granting: ApiKeyQuotaAdmissionOptions = { billing: source(async () => GRANT), resource };

  /** Through the function and the route, each time never allowed and with nothing of the error's text. */
  async function expectServiceError(options: ApiKeyQuotaAdmissionOptions, userId?: string | null) {
    const { issue, config, root, post } = await serve(createApiKeyQuotaAdmission(options), true);
    const { secret } = await issue(userId);
    await expect(verifyApiKey(config, root, secret, { now })).rejects.toMatchObject(SERVICE_ERROR);
    const answered = await post(secret);
    expect(answered).toMatchObject({ status: 500, code: 'AUTHFN_INTERNAL_ERROR' });
    expect(answered.text).toContain(SERVICE_ERROR.message);
    expect(answered.text).not.toMatch(/test (failure|conflict)|test_unknown|quota|subject|billfn/i);
  }

  it.each<Partial<ApiKeyQuota>>([
    { limit: -1 }, { limit: 0 }, { limit: 0.5 }, { limit: 2 ** 53 }, { used: 0.5 }, { used: Number.MAX_SAFE_INTEGER },
    { reserved: Number.MAX_SAFE_INTEGER }, { refill: 'never', period: null }, { period: { start: NOVEMBER, end: null } }
  ])('takes an answer at the edge of what BillFn can give: %j', async (change) => {
    expect(await quotaOf(answering({ ...answer, ...change }), keyOf('test-owner'))).toEqual({ ...answer, ...change });
  });

  it('fails when the store of BillFn fails', async () => {
    const env = billing();
    const { ada, issue, config, root } = await serve(createApiKeyQuotaAdmission({ billing: env.billfn, resource }));
    await env.entitle('monthly', ada.id);
    const { secret } = await issue();
    const read = vi.spyOn(env.db, 'findOne').mockRejectedValue(new Error('test store down'));
    const failed = verifyApiKey(config, root, secret, { now });
    await expect(failed).rejects.toMatchObject(SERVICE_ERROR);
    await expect(failed).rejects.not.toThrow('test store down');
    expect(read).toHaveBeenCalled();
    read.mockRestore();
    await expect(verifyApiKey(config, root, secret, { now })).resolves.toMatchObject({ code: 'allowed' });
  });

  it('fails for a meter that no plan has', async () => {
    const env = billing();
    await expect(resolveApiKeyQuota({ billing: env.billfn, resource: 'test_unknown' }, keyOf('test-owner')))
      .rejects.toMatchObject({ code: 'BILLFN_VALIDATION_ERROR', status: 400 });
    await expectServiceError({ billing: env.billfn, resource: 'test_unknown' });
  });

  it('fails at a conflict without asking again', async () => {
    const calls = vi.fn(async () => { throw Object.assign(new Error('test conflict'), { code: 'BILLFN_CONFLICT', status: 409 }); });
    const options: ApiKeyQuotaAdmissionOptions = { billing: source(calls), resource };
    await expectServiceError(options);
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it.each<[string, unknown]>([
    ['undefined', undefined], ['true', true], ['an empty object', {}], ['an array', []],
    ['another meter', { ...answer, resource: 'storage' }], ['no account', { ...answer, billingAccountId: '' }],
    ['no limit', { ...answer, limit: undefined }], ['a limit that is no number', { ...answer, limit: Number.NaN }],
    ['a limit as text', { ...answer, limit: '10' }], ['no use', { ...answer, used: null }], ['no holds', { ...answer, reserved: undefined }],
    ['no rule', { ...answer, refill: undefined }], ['a rule without a period', { ...answer, period: null }],
    ['a period left out', { ...answer, period: undefined }], ['a period without a rule', { ...answer, refill: 'never' }],
    ['a period without a start', { ...answer, period: { end: DECEMBER } }], ['a period without an end', { ...answer, period: { start: NOVEMBER } }],
    ['a period that ends at its start', { ...answer, period: { start: NOVEMBER, end: NOVEMBER } }],
    ['an endless limit', { ...answer, limit: Infinity }], ['more use than can be counted', { ...answer, used: 2 ** 53 }],
    ['use that is no number', { ...answer, used: Number.NaN }], ['endless holds', { ...answer, reserved: Infinity }],
    ['use below zero', { ...answer, used: -1 }], ['holds below zero', { ...answer, reserved: -1 }],
    ['more holds than can be counted', { ...answer, reserved: 2 ** 53 }],
    ['half a hold', { ...answer, reserved: 0.5 }],
    ['a day that does not exist', { ...answer, period: { start: '2026-11-31T00:00:00.000Z', end: JANUARY } }],
    ['a period of no time', { ...answer, period: { start: 'soon', end: null } }]
  ])('fails for a malformed answer: %s', async (_name, value) => {
    await expect(resolveApiKeyQuota(answering(value), keyOf('test-owner'))).rejects.toThrow(/Unknown quota/);
  });

  it.each<[string, Partial<ApiKeyQuotaAdmissionOptions>]>([
    ['a meter function that returns nothing', { resource: (() => undefined) as never }],
    ['a meter function that returns a blank name', { resource: () => ' ' }],
    ['a meter function that throws', { resource: () => { throw new Error('test failure'); } }],
    ['a subject function that returns nothing', { subject: (() => undefined) as never }],
    ['a subject that names nobody', { subject: () => ({}) }],
    ['a subject with a kind of actor only', { subject: () => ({ actorType: 'user' }) }],
    ['an unknown kind of actor', { subject: () => ({ actorId: 'test-owner', actorType: 'robot' as never }) }],
    ['a misspelled tenant beside a user', { subject: () => ({ principalId: 'test-owner', tenantID: 'test-tenant' }) }],
    ['a field that is a symbol', { subject: () => ({ principalId: 'test-owner', [Symbol('tenantId')]: 'test-tenant' }) }],
    ['an ID that is a number', { subject: () => ({ principalId: 7 as never }) }],
    ['a subject that is only text', { subject: () => 'test-owner' as never }],
    ['a subject that is a list', { subject: () => ['test-owner'] as never }],
    // Its misspelled getter is not seen among the fields of the object.
    ['a subject that is a class instance', { subject: () => new (class { principalId = 'test-owner'; get tenantID() { return 'test-tenant'; } })() }],
    ['a tenant that the subject inherits', { subject: () => Object.assign(Object.create({ tenantId: 'test-tenant' }), { principalId: 'test-owner' }) }],
    ['a blank tenant beside a user', { subject: () => ({ tenantId: ' ', principalId: 'test-owner' }) }],
    ['a tenant that was not found, beside a user', { subject: () => ({ tenantId: undefined, principalId: 'test-owner' }) }],
    ['a tenant that is null', { subject: () => ({ tenantId: null as never, principalId: 'test-owner' }) }],
    ['a subject function that returns null', { subject: () => null }],
    ['a subject function that throws', { subject: async () => { throw new Error('test failure'); } }]
  ])('fails for %s, without asking BillFn', async (_name, change) => {
    const calls = vi.fn(granting.billing.reserveUsage);
    const options = { ...granting, billing: source(calls), ...change };
    await expectServiceError(options);
    expect(calls).not.toHaveBeenCalled();
  });

  it('fails for a key without an owner, unless the host says who pays', async () => {
    const env = billing();
    await expectServiceError({ billing: env.billfn, resource }, null);
    expect(env.reserves).not.toHaveBeenCalled();
    await env.entitle('monthly', 'org_service', 'organization');
    expect(await quotaOf({ billing: env.billfn, resource, subject: () => ({ tenantId: 'org_service' }) }, keyOf(null))).toMatchObject({ limit: 10 });
  });

  it('fails when BillFn does not answer in time', async () => {
    const { issue, config, root } = await serve(createApiKeyQuotaAdmission({
      billing: source(() => new Promise(() => undefined)), resource
    }));
    const { secret } = await issue();
    let asked = () => {};
    const waiting = new Promise<void>((resolve) => { asked = resolve; });
    const step = config.apiKeyAdmission!;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const failed = expect(verifyApiKey(
      { ...config, apiKeyAdmission: (check) => { asked(); return step(check); } }, root, secret, { now }
    )).rejects.toMatchObject(SERVICE_ERROR);
    await waiting;
    await vi.advanceTimersByTimeAsync(AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS);
    await failed;
  });

  it.each<[string, unknown]>([
    ['billing', { resource }], ['billing', { billing: {}, resource }], ['resource', { ...granting, resource: undefined }],
    ['resource', { ...granting, resource: ' ' }], ['resource', { ...granting, resource: null }],
    ['subject', { ...granting, subject: { principalId: 'test-owner' } }]
  ])('refuses to make a step with a wrong %s', (option, options) => {
    expect(() => createApiKeyQuotaAdmission(options as ApiKeyQuotaAdmissionOptions))
      .toThrow(expect.objectContaining({ code: 'AUTHFN_CONFIG_INVALID', details: expect.objectContaining({ option }) }));
  });
});

describe('options and functions of the host', () => {
  /** Two owners and a tenant: only the first owner has a quota. */
  async function payers() {
    const env = billing();
    const context = await serve(() => ({ code: 'admitted' }));
    await env.entitle('monthly', context.ada.id);
    const { secret } = await context.issue(context.ada.id);
    const check = (options: ApiKeyQuotaAdmissionOptions) =>
      context.verify(secret, { ...context.config, apiKeyAdmission: createApiKeyQuotaAdmission(options) })
        .catch((error: { code: string }) => error.code);
    return { ...context, env, check };
  }

  it.each<[string, string, () => ReturnType<NonNullable<ApiKeyQuotaOptions['subject']>>]>([
    ['names a tenant without a quota', 'usage_exceeded', () => ({ tenantId: 'test-tenant' })],
    ['returns null', SERVICE_ERROR.code, () => null],
    ['throws', SERVICE_ERROR.code, () => { throw new Error('test failure'); }]
  ])('uses a subject that is a class method and %s, never the owner', async (_name, code, answer) => {
    const { env, check } = await payers();
    class Options {
      billing = env.billfn;
      resource = resource;
      #answer = answer;
      subject() { return this.#answer(); }
    }
    expect(await check(new Options())).toBe(code);
    expect(env.reserves.mock.calls.filter(([asked]) => asked.subject.principalId)).toEqual([]);
  });

  it('takes options from getters and methods, and a BillFn object that needs its this', async () => {
    const { env, ada, check } = await payers();
    class Source {
      #billfn = env.billfn;
      reserveUsage(input: Parameters<ApiKeyQuotaAdmissionOptions['billing']['reserveUsage']>[0]) { return this.#billfn.reserveUsage(input); }
      commitUsage() { return Promise.resolve(); }
      releaseUsage() { return Promise.resolve(); }
      getUsageQuota() { return Promise.resolve(null); }
    }
    class Getters {
      #source = new Source();
      #resource = resource;
      get billing() { return this.#source; }
      get resource() { return this.#resource; }
    }
    class Methods {
      billing = new Source();
      #resource = resource;
      resource() { return this.#resource; }
    }
    for (const options of [new Getters(), new Methods()]) expect(await check(options)).toBe('allowed');
    expect(env.reserves.mock.calls).toEqual(Array(2).fill([expect.objectContaining({ subject: { principalId: ada.id }, resource })]));
  });

  it('gives each function its own copy of the key, so that none changes who pays', async () => {
    const { env, ada, bob, check } = await payers();
    const seen: Array<string | null> = [];
    const change = (key: VerifiedApiKey) => { seen.push(key.userId); key.userId = bob.id; };
    expect(await check({ billing: env.billfn, resource: (key) => { change(key); return resource; } })).toBe('allowed');
    expect(await check({
      billing: env.billfn, resource: (key) => { change(key); return resource; },
      subject: (key) => { change(key); return { principalId: ada.id }; }
    })).toBe('allowed');
    expect(seen).toEqual([ada.id, ada.id, ada.id]);
    const key = keyOf(ada.id);
    const read = resolveApiKeyQuota({ billing: env.billfn, resource: async () => { key.userId = bob.id; return resource; } }, key);
    await expect(read).resolves.toMatchObject({ state: 'quota', quota: { billingAccountId: `ba_user_${ada.id}` } });
  });

  it('tells a service from the user with the same ID', async () => {
    const env = billing(undefined, { billingAccountResolver: { resolve: async ({ actorId, actorType }) => (
      { billingAccountId: `ba_${actorType}_${actorId}`, ownerType: 'user', ownerId: actorId! }) } });
    await env.billfn.services.grants.create({
      billingAccountId: 'ba_user_test-one', planKey: 'monthly', kind: 'comp', expiresAt: '2027-06-01T00:00:00.000Z',
      subject: { actorId: 'test-one', actorType: 'user' }, operator: { id: 'test-operator', type: 'service' }
    });
    const { check } = await payers();
    const as = (actorType: 'user' | 'service') => check({ billing: env.billfn, resource, subject: () => ({ actorId: 'test-one', actorType }) });
    expect([await as('user'), await as('service')]).toEqual(['allowed', 'usage_exceeded']);
  });

  it('asks the function of BillFn that it checked', async () => {
    const { env, ada, check } = await payers();
    let reads = 0;
    const changing = {
      ...source(env.billfn.reserveUsage),
      get reserveUsage() { reads += 1; return reads === 1 ? async () => ({ ...GRANT, state: 'denied' as const }) : env.billfn.reserveUsage; }
    };
    expect(await check({ billing: changing, resource, subject: () => ({ principalId: ada.id }) })).toBe('usage_exceeded');
    expect(reads).toBe(1);
  });

  it('keeps the options that it was made with', async () => {
    const { env, ada, config, verify, issue } = await payers();
    const options: ApiKeyQuotaAdmissionOptions = { billing: source(env.billfn.reserveUsage), resource, subject: () => ({ tenantId: 'test-tenant' }) };
    const step = createApiKeyQuotaAdmission(options);
    options.billing.reserveUsage = async () => { throw new Error('test failure'); };
    Object.assign(options, { resource: 'storage', subject: () => ({ principalId: ada.id }) });
    expect(await verify((await issue()).secret, { ...config, apiKeyAdmission: step })).toBe('usage_exceeded');
    expect(env.reserves.mock.calls).toEqual([[expect.objectContaining({ subject: { tenantId: 'test-tenant' }, resource })]]);
  });

  it('asks BillFn for the subject that it checked', async () => {
    const { env } = await payers();
    let reads = 0;
    const subject = { get tenantId() { reads += 1; return `test-tenant-${reads}`; } };
    await expect(resolveApiKeyQuota({ billing: env.billfn, resource, subject: () => subject }, keyOf(null)))
      .resolves.toEqual({ state: 'not_entitled', subject: { tenantId: 'test-tenant-1' }, resource });
    expect(env.calls).toHaveBeenCalledWith({ subject: { tenantId: 'test-tenant-1' }, resource });
  });

  it('refuses a key without a quota at the gateway as one whose usage is used up', async () => {
    const { env, bob, issue, config } = await payers();
    const admit = createAuthFnGatewayKeyAdmission({ ...config, apiKeyAdmission: createApiKeyQuotaAdmission({ billing: env.billfn, resource }) });
    const ask = async (userId?: string) => {
      const { secret } = await issue(userId);
      return admit({ request: new Request('https://api.example.com/v1/notes', { headers: { authorization: `Bearer ${secret}` } }) } as never);
    };
    await expect(ask()).resolves.toMatchObject({ admitted: true });
    await expect(ask(bob.id)).rejects.toMatchObject({
      code: 'AUTHFN_USAGE_EXCEEDED', status: 429, message: 'The usage allowed for this API key is used up'
    });
  });
});

// Tests are not part of the package's own typecheck, so this compiles the two declarations against each other.
it('takes the real BillFn object as its source', { timeout: 60_000 }, () => {
  const url = (path: string) => fileURLToPath(new URL(path, import.meta.url)).replaceAll('\\', '/');
  const probe = url('./__quota_source.ts');
  const compile = (body: string) => {
    const source = `
      import type { BillableSubject, BillFnInstance, BillFnUsageQuota } from '../../../../billfn/core/src/index.js';
      import type { ApiKeyQuota, ApiKeyQuotaSource, ApiKeyQuotaSubject, ApiKeyUsageReserver } from '../core/api-key-quota-admission.js';
      declare const billfn: BillFnInstance;
      ${body}`;
    const options: ts.CompilerOptions = {
      noEmit: true, strict: true, skipLibCheck: true, types: ['node'],
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler
    };
    const host = ts.createCompilerHost(options);
    const read = host.getSourceFile.bind(host);
    host.getSourceFile = (name, ...rest) => name === probe ? ts.createSourceFile(name, source, options.target!, true) : read(name, ...rest);
    const program = ts.createProgram([probe], options, host);
    return ts.getPreEmitDiagnostics(program, program.getSourceFile(probe))
      .map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, '\n'));
  };
  expect(compile(`
    export const source: ApiKeyQuotaSource & ApiKeyUsageReserver = billfn;
    // Every field of the answer is known here, so one that BillFn adds or renames is noticed.
    export const fields: Record<keyof BillFnUsageQuota, true> = {} as Record<keyof ApiKeyQuota, true>;`)).toEqual([]);
  // The subjects have the same fields with the same values. One that AuthFn does not know would be refused.
  const sameSubject = (theirs: string) => compile(`
    type Same<A, B> = [A, B, Required<A>, Required<B>] extends [B, A, Required<B>, Required<A>] ? true : false;
    export const same: Same<ApiKeyQuotaSubject, ${theirs}> = true;`);
  expect(sameSubject('BillableSubject')).toEqual([]);
  for (const changed of [
    "BillableSubject & Required<Pick<BillableSubject, 'tenantId'>>",
    'BillableSubject & { regionId?: string }', "Omit<BillableSubject, 'tenantId'> & { customerId?: string }",
    "Omit<BillableSubject, 'actorType'>", "Omit<BillableSubject, 'actorType'> & { actorType?: BillableSubject['actorType'] | 'robot' }"
  ]) expect(sameSubject(changed)).not.toEqual([]);
  // The types are found: without them everything above would pass as any.
  expect(compile('export const wrong: { getUsageQuota(input: number): string } = billfn;')).not.toEqual([]);
});
