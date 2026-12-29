import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiKeyQuotaAdmission, type ApiKeyQuotaAdmissionOptions } from '../core/api-key-quota-admission.js';
import {
  AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS,
  authenticateRootApiKey,
  cancelApiKeyUsage,
  commitApiKeyUsage,
  findApiKeyById,
  issueRootApiKey,
  revokeApiKeyById,
  updateApiKey,
  verifyApiKey,
  type ApiKeyAdmissionResult,
  type ApiKeyVerification
} from '../core/api-keys.js';
import { createAuthFnGatewayKeyAdmission } from '../core/gateway-key-admission.js';
import { serverOf } from './api-key-helpers.js';
import { now, OPERATOR } from './api-key-limit-helpers.js';
import { billing, GRANT, resource, serve, source, sqliteBillingDatabase } from './api-key-quota-helpers.js';

const OPERATION = 'test-operation-1';
const SETTLE_ERROR = { code: 'AUTHFN_INTERNAL_ERROR', status: 500, retryable: true, message: 'The API key usage could not be settled' };
const NOT_FOUND = { code: 'not_found' };
const START = Date.parse('2026-11-15T12:00:00.000Z');

type Held = Extract<ApiKeyVerification, { code: 'allowed' }>;

/** The two IDs of an allowed answer, as a host passes them on. */
const heldOf = (answer: ApiKeyVerification) => {
  const { key, reservation } = answer as Held;
  if (!reservation) throw new Error(`Expected a reservation, got ${answer.code}`);
  return { keyId: key.keyId, reservationId: reservation.id };
};

/** BillFn with a quota of 10 for each of two owners, and a server that reserves from it. */
async function quotaServer({ env = billing(), cache = false, ...options }: Partial<ApiKeyQuotaAdmissionOptions> & {
  env?: ReturnType<typeof billing>; cache?: boolean;
} = {}) {
  const context = await serve(createApiKeyQuotaAdmission({ billing: env.billfn, resource, ...options }), cache);
  const { ada, bob, config, root } = context;
  await env.entitle('running', ada.id);
  await env.entitle('running', bob.id);
  const { secret, keyId } = await context.issue();
  const ask = (operationKey?: string, through = secret) => verifyApiKey(config, root, through, { now, operationKey });
  const usage = async (userId = ada.id) => {
    const { used, reserved } = (await env.billfn.getUsageQuota({ subject: { principalId: userId }, resource }))!;
    return { used, reserved };
  };
  const ledger = () => env.db.findMany<{ amount: number }>({ model: 'usageLedger', where: [], namespace: 'billfn' });
  return {
    ...context, env, secret, keyId, ask, usage, ledger,
    commit: (held: { keyId: string; reservationId: string }, as = root) => commitApiKeyUsage(config, as, held),
    cancel: (held: { keyId: string; reservationId: string }, as = root) => cancelApiKeyUsage(config, as, held)
  };
}

/** Sends a body to a route of the server with the root key. */
async function send(context: Awaited<ReturnType<typeof quotaServer>>, path: string, body: unknown, credential = context.rootSecret) {
  const response = await serverOf(context.config).router.handle(new Request(`https://account.example.com/auth/api-keys/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` }, body: JSON.stringify(body)
  }));
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, body: JSON.parse(text) };
}

afterEach(() => { vi.useRealTimers(); });

describe.each([['memory', false], ['memory', true], ['sqlite', false], ['sqlite', true]] as const)(
  'one client operation with BillFn on %s and the verification cache %s', (kind, cache) => {
    const start = (options: Parameters<typeof quotaServer>[0] = {}) => quotaServer({
      cache, env: billing(undefined, kind === 'sqlite' ? { db: sqliteBillingDatabase() } : {}), ...options
    });
    const repeated = (keyId: string, state: 'active' | 'committed') =>
      ({ code: 'operation_repeated', state, key: expect.objectContaining({ keyId }) });

    it('is charged once: a retry is refused while it runs and after it was counted', async () => {
      const { ask, commit, usage, ledger, keyId } = await start();
      const first = await ask(OPERATION);
      const running = await ask(OPERATION);
      expect(running).toEqual(repeated(keyId, 'active'));
      expect(await usage()).toEqual({ used: 0, reserved: 1 });
      expect(await commit(heldOf(first))).toEqual({ code: 'committed' });
      expect(await ask(OPERATION)).toEqual(repeated(keyId, 'committed'));
      expect(await usage()).toEqual({ used: 1, reserved: 0 });
      expect(await ledger()).toHaveLength(1);
    });

    it('can be tried again after its work was cancelled, which leaves the usage unchanged', async () => {
      const { ask, commit, cancel, usage, ledger } = await start();
      const first = heldOf(await ask(OPERATION));
      expect(await cancel(first)).toEqual({ code: 'ended' });
      expect(await usage()).toEqual({ used: 0, reserved: 0 });
      expect(await ledger()).toEqual([]);
      const second = heldOf(await ask(OPERATION));
      expect(second.reservationId).not.toBe(first.reservationId);
      // The first attempt can no longer end or count the second one.
      expect([await cancel(first), await commit(first)]).toEqual([{ code: 'ended' }, { code: 'cancelled' }]);
      expect(await usage()).toEqual({ used: 0, reserved: 1 });
      expect(await commit(second)).toEqual({ code: 'committed' });
      expect(await usage()).toEqual({ used: 1, reserved: 0 });
    });

    it('can be tried again after its hold expired', async () => {
      const { env, ask, commit, cancel, usage } = await start();
      const first = heldOf(await ask(OPERATION));
      env.to(new Date(START + 60_000).toISOString());
      expect(await commit(first)).toEqual({ code: 'expired' });
      const second = heldOf(await ask(OPERATION));
      expect(second.reservationId).not.toBe(first.reservationId);
      expect([await commit(first), await cancel(first)]).toEqual([{ code: 'expired' }, { code: 'ended' }]);
      expect(await usage()).toEqual({ used: 0, reserved: 1 });
      expect(await commit(second)).toEqual({ code: 'committed' });
      expect(await usage()).toEqual({ used: 1, reserved: 0 });
    });

    it('can be tried again after a used-up quota refused it', async () => {
      const { env, ada, ask, usage } = await start();
      const others = await env.billfn.reserveUsage({ subject: { principalId: ada.id }, resource, amount: 10, idempotencyKey: 'test-others' });
      expect([(await ask(OPERATION)).code, (await ask(OPERATION)).code]).toEqual(['usage_exceeded', 'usage_exceeded']);
      await env.billfn.releaseUsage(others.reservationId);
      expect((await ask(OPERATION)).code).toBe('allowed');
      expect(await usage()).toEqual({ used: 0, reserved: 1 });
    });

    it('is admitted exactly once of twenty requests at once, and counted once by twenty commits at once', async () => {
      const { ask, commit, usage, ledger } = await start();
      // A slow machine must not run into the time limit here.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const answers = await Promise.all(Array.from({ length: 20 }, () => ask(OPERATION)));
      expect(answers.map(({ code }) => code).sort()).toEqual(['allowed', ...Array(19).fill('operation_repeated')]);
      expect(answers.filter((answer) => 'reservation' in answer)).toHaveLength(1);
      expect(await usage()).toEqual({ used: 0, reserved: 1 });
      const held = heldOf(answers.find(({ code }) => code === 'allowed')!);
      const commits = await Promise.all(Array.from({ length: 20 }, () => commit(held)));
      expect(commits).toEqual(Array(20).fill({ code: 'committed' }));
      expect(await usage()).toEqual({ used: 1, reserved: 0 });
      expect(await ledger()).toMatchObject([{ amount: 1 }]);
    });

    it('is another one for another key, owner, tenant or operation key', async () => {
      const { ada, bob, env, ask, issue } = await start();
      const secrets = [(await issue()).secret, (await issue(ada.id, 'org_one')).secret, (await issue(ada.id, 'org_two')).secret, (await issue(bob.id)).secret];
      const ids = [heldOf(await ask(OPERATION)), heldOf(await ask('test-operation-2')), heldOf(await ask())];
      for (const secret of secrets) ids.push(heldOf(await ask(OPERATION, secret)));
      expect(new Set(ids.map(({ reservationId }) => reservationId)).size).toBe(7);
      const keys = env.reserves.mock.calls.map(([input]) => input.idempotencyKey);
      expect(new Set(keys).size).toBe(7);
      expect(keys.join()).not.toMatch(/test-operation|org_|key_/);
    });
  }
);

describe('settling', () => {
  it('answers the same for whatever does not belong to the key, and changes nothing', async () => {
    const context = await quotaServer();
    const { ada, bob, config, ask, issue, commit, cancel, usage, keyId } = context;
    const mine = heldOf(await ask(OPERATION));
    const theirs = await issue(bob.id);
    const held = heldOf(await ask(OPERATION, theirs.secret));
    const tenantRoot = await issueRootApiKey(config, OPERATOR, {
      name: 'test-tenant-root', rootScope: { type: 'tenant', userId: ada.id, externalIdentity: 'org_one' }
    }, { now });
    const outside = (await authenticateRootApiKey(config, tenantRoot.secret, { now }))!;
    for (const settle of [commit, cancel]) {
      expect(await settle({ keyId, reservationId: held.reservationId })).toEqual(NOT_FOUND);
      expect(await settle({ keyId: theirs.keyId, reservationId: mine.reservationId })).toEqual(NOT_FOUND);
      expect(await settle(mine, outside)).toEqual(NOT_FOUND);
      for (const wrong of ['usr_unknown', '', ' ', 'x'.repeat(257), 7, null, undefined, {}]) {
        expect(await settle({ keyId, reservationId: wrong as string })).toEqual(NOT_FOUND);
        expect(await settle({ keyId: wrong as string, reservationId: mine.reservationId })).toEqual(NOT_FOUND);
      }
      expect(await settle({ keyId: tenantRoot.keyId, reservationId: mine.reservationId })).toEqual(NOT_FOUND);
    }
    expect([await usage(), await usage(bob.id)]).toEqual([{ used: 0, reserved: 1 }, { used: 0, reserved: 1 }]);
  });

  it.each([commitApiKeyUsage, cancelApiKeyUsage])('does not show that a foreign key exists when its row cannot be decoded: %o', async (settle) => {
    const { config, ada, ask, issue } = await quotaServer();
    const held = heldOf(await ask(undefined, (await issue(ada.id, 'org_one')).secret));
    const { secret } = await issueRootApiKey(config, OPERATOR, {
      name: 'test-tenant-root', rootScope: { type: 'tenant', userId: ada.id, externalIdentity: 'ORG_ONE' }
    });
    const outside = (await authenticateRootApiKey(config, secret, { now }))!;
    // A database that compares without case, and a row that cannot be decoded in any column but the three that decide the scope.
    const readable = ['id', 'userId', 'externalIdentity'];
    const database = new Proxy(config.database, {
      get: (target, property) => property !== 'findOne' ? Reflect.get(target, property)
        : async (params: { select?: string[]; where: { field: string }[] }) => {
          const where = params.where.filter(({ field }) => field !== 'externalIdentity');
          const row = await target.findOne<{ id: string }>({ ...params, where } as never);
          if (row?.id === held.keyId && !params.select?.every((field) => readable.includes(field))) throw new TypeError('Invalid value');
          return row;
        }
    });
    expect(await settle({ ...config, database }, outside, held)).toEqual(NOT_FOUND);
    expect(await settle(config, outside, { ...held, keyId: 'test-missing-key' })).toEqual(NOT_FOUND);
  });

  it('keeps tenants with accounts of their own apart, and refuses another resource', async () => {
    const env = billing();
    await env.entitle('running', 'org_one', 'organization');
    await env.entitle('running', 'org_two', 'organization');
    let meter = resource;
    const { ada, issue, ask, commit, cancel } = await quotaServer({
      env, resource: () => meter, subject: ({ externalIdentity }) => ({ tenantId: externalIdentity! })
    });
    const [one, two] = [await issue(ada.id, 'org_one'), await issue(ada.id, 'org_two')];
    const held = heldOf(await ask(OPERATION, one.secret));
    for (const settle of [commit, cancel]) expect(await settle({ ...held, keyId: two.keyId })).toEqual(NOT_FOUND);
    meter = 'storage';
    for (const settle of [commit, cancel]) expect(await settle(held)).toEqual(NOT_FOUND);
    meter = resource;
    expect(await env.holds()).toEqual(['active']);
    expect(await commit(held)).toEqual({ code: 'committed' });
  });

  it('is not found for a key that has no quota, and for one that was moved to another payer', async () => {
    let without = false;
    const context = await quotaServer({
      resource: () => (without ? null : resource), subject: ({ externalIdentity }) => ({ principalId: externalIdentity ?? 'nobody' })
    });
    const { ada, bob, config, env, issue, ask, commit } = context;
    const { keyId, secret } = await issue(ada.id, bob.id);
    const held = heldOf(await ask(undefined, secret));
    without = true;
    expect(await commit(held)).toEqual(NOT_FOUND);
    without = false;
    await config.database.update({ model: 'api_keys', where: [{ field: 'id', operator: 'eq', value: keyId }], data: { externalIdentity: ada.id }, namespace: 'authfn' });
    expect(await commit(held)).toEqual(NOT_FOUND);
    expect(await env.holds()).toEqual(['active']);
  });

  it('counts work of a key that was revoked meanwhile', async () => {
    const { config, ask, commit, usage, keyId } = await quotaServer();
    const held = heldOf(await ask());
    await revokeApiKeyById(config, keyId, { now });
    expect(await commit(held)).toEqual({ code: 'committed' });
    expect(await usage()).toEqual({ used: 1, reserved: 0 });
  });

  it('leaves counted usage counted when it is cancelled afterwards', async () => {
    const { ask, commit, cancel, usage } = await quotaServer();
    const held = heldOf(await ask());
    await commit(held);
    expect(await cancel(held)).toEqual({ code: 'ended' });
    expect(await usage()).toEqual({ used: 1, reserved: 0 });
  });

  it('counts all units, in the month in which it is committed', async () => {
    const env = billing('2026-11-30T23:59:30.000Z');
    const { ask, commit } = await quotaServer({ env, units: () => 3, subject: () => ({ tenantId: 'org_one' }) });
    await env.entitle('monthly', 'org_one', 'organization');
    const held = heldOf(await ask());
    env.to('2026-12-01T00:00:10.000Z');
    expect(await commit(held)).toEqual({ code: 'committed' });
    expect(await env.billfn.getUsageQuota({ subject: { tenantId: 'org_one' }, resource }))
      .toMatchObject({ used: 3, reserved: 0, period: { start: '2026-12-01T00:00:00.000Z' } });
  });

  it('can be repeated after a failure whose outcome is unknown, and counts once', async () => {
    const { env, ask, commit, usage } = await quotaServer({ env: (() => {
      const made = billing();
      const real = made.billfn.commitUsage;
      let failed = false;
      made.billfn.commitUsage = async (...input) => {
        await real(...input);
        if (!failed) { failed = true; throw new Error('test connection lost'); }
      };
      return made;
    })() });
    const held = heldOf(await ask(OPERATION));
    await expect(commit(held)).rejects.toMatchObject(SETTLE_ERROR);
    expect(await commit(held)).toEqual({ code: 'committed' });
    expect(await usage()).toEqual({ used: 1, reserved: 0 });
    expect(await env.holds()).toEqual(['committed']);
  });

  const failing = (error: unknown) => async () => { throw error; };
  const billError = (code: string, reason?: string) => Object.assign(new Error('test refusal'), { code, status: 409, details: reason && { reason } });

  it.each<[string, () => Promise<unknown>]>([
    ['a store error', failing(new Error('test store down'))], ['nothing thrown', failing(undefined)],
    ['too many writers', failing(billError('BILLFN_CONFLICT', 'concurrent_writes'))],
    ['a conflict without a reason', failing(billError('BILLFN_CONFLICT'))],
    ['a reason with another code', failing(billError('BILLFN_VALIDATION_ERROR', 'reservation_expired'))],
    ['an answer that is none', async () => ({ ok: true })], ['false', async () => false]
  ])('fails, and says nothing of the cause: %s', async (_name, answer) => {
    const call = answer as () => Promise<void>;
    const context = await quotaServer({ billing: source(async () => GRANT, { commitUsage: call, releaseUsage: call }) });
    const { ask, commit, cancel } = context;
    const held = heldOf(await ask());
    for (const settle of [commit, cancel]) await expect(settle(held)).rejects.toMatchObject(SETTLE_ERROR);
    const posted = await send(context, 'usage/commit', held);
    expect(posted).toMatchObject({ status: 500, body: { ok: false, error: { code: 'AUTHFN_INTERNAL_ERROR' } } });
    expect(posted.text).not.toMatch(/test |billfn|concurrent/i);
  });

  it('fails when BillFn does not answer in time', async () => {
    let asked = () => {};
    const waiting = new Promise<void>((resolve) => { asked = resolve; });
    const { ask, commit } = await quotaServer({
      billing: source(async () => GRANT, { commitUsage: () => { asked(); return new Promise(() => undefined); } })
    });
    const held = heldOf(await ask());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const failed = expect(commit(held)).rejects.toMatchObject(SETTLE_ERROR);
    await waiting;
    await vi.advanceTimersByTimeAsync(AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS);
    await failed;
  });

  it.each(['commit', 'cancel'] as const)('does not ask BillFn for a %s that failed while the payer was looked up', async (action) => {
    let slow = false;
    let found = () => {};
    let asked = () => {};
    const waiting = new Promise<void>((resolve) => { asked = resolve; });
    const context = await quotaServer({
      resource: async () => {
        if (slow) { asked(); await new Promise<void>((resolve) => { found = resolve; }); }
        return resource;
      }
    });
    const { ask, env, usage } = context;
    const held = heldOf(await ask());
    slow = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const failed = expect(context[action](held)).rejects.toMatchObject(SETTLE_ERROR);
    await waiting;
    await vi.advanceTimersByTimeAsync(AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS);
    await failed;
    found();
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(await usage()).toEqual({ used: 0, reserved: 1 });
    expect(await env.holds()).toEqual(['active']);
  });

  it.each([['no step', undefined], ['a step without settle', async () => ({ code: 'admitted' as const })]])(
    'is a configuration error with %s', async (_name, apiKeyAdmission) => {
      const { ask, config, root } = await quotaServer();
      const held = heldOf(await ask());
      for (const settle of [commitApiKeyUsage, cancelApiKeyUsage]) {
        await expect(settle({ ...config, apiKeyAdmission }, root, held)).rejects.toMatchObject({ code: 'AUTHFN_CONFIG_INVALID' });
        // An ID that is no handle belongs to a step of the host, which needs no settle.
        expect(await settle({ ...config, apiKeyAdmission }, root, { ...held, reservationId: 'test-hold' })).toEqual(NOT_FOUND);
      }
    }
  );

  it.each(['ended', 'unknown', undefined, true])('takes no other answer from a settle of the host for a commit: %s', async (answer) => {
    const { ask, config, root } = await quotaServer();
    const held = heldOf(await ask());
    const apiKeyAdmission = Object.assign(async () => ({ code: 'admitted' as const }), { settle: async () => answer as never });
    await expect(commitApiKeyUsage({ ...config, apiKeyAdmission }, root, held)).rejects.toMatchObject(SETTLE_ERROR);
  });
});

describe('an operation key', () => {
  it.each<[string, unknown]>([
    ['empty', ''], ['too long', 'x'.repeat(257)], ['with a space', 'test operation'], ['with a line break', 'test\n'],
    ['with a letter outside ASCII', 'tést'], ['a number', 7], ['null', null], ['a list', ['test']]
  ])('is refused, before anything is read or reserved, when it is %s', async (_name, value) => {
    const context = await quotaServer();
    const read = vi.spyOn(context.config.database, 'findOne');
    await expect(context.ask(value as string)).rejects.toMatchObject({ code: 'AUTHFN_VALIDATION_ERROR', status: 400 });
    expect(read).not.toHaveBeenCalled();
    expect((await send(context, 'verify', { secret: context.secret, operationKey: value })).status).toBe(400);
    expect(context.env.reserves).not.toHaveBeenCalled();
  });

  it('of the longest and shortest form works', async () => {
    const { ask } = await quotaServer();
    for (const key of ['!', '~'.repeat(256)]) expect([(await ask(key)).code, (await ask(key)).code]).toEqual(['allowed', 'operation_repeated']);
  });

  it('reaches no function that decides who pays and how much, and the step only as a hash', async () => {
    const seen: unknown[] = [];
    const see = <T>(answer: T) => (check: unknown) => { seen.push(check); return answer; };
    const { ada, config, root, secret } = await quotaServer();
    const step = createApiKeyQuotaAdmission({
      billing: billing().billfn, resource: see(resource), subject: see({ principalId: ada.id }), units: see(1)
    });
    let operation: string | undefined;
    await verifyApiKey({ ...config, apiKeyAdmission: (check) => { operation = check.operation; return step(check); } }, root, secret, { now, operationKey: OPERATION });
    expect(operation).toMatch(/^[0-9a-f]{64}$/);
    expect(seen).toHaveLength(3);
    expect(JSON.stringify(seen)).not.toContain(OPERATION);
    expect(JSON.stringify(seen)).not.toContain(operation);
  });

  it('names the same operation when the function for the units changes the key it got', async () => {
    let calls = 0;
    const { ask, usage, env } = await quotaServer({
      units: ({ key }) => {
        calls += 1;
        Object.assign(key, { keyId: `key_${calls}`, externalIdentity: `org_${calls}` });
        return 1;
      }
    });
    expect([(await ask(OPERATION)).code, (await ask(OPERATION)).code]).toEqual(['allowed', 'operation_repeated']);
    expect(await usage()).toEqual({ used: 0, reserved: 1 });
    expect(await env.holds()).toEqual(['active']);
  });

  it('with another number of units is a fault of the host, and changes nothing', async () => {
    let units = 2;
    const { ask, usage } = await quotaServer({ units: () => units });
    await ask(OPERATION);
    units = 1;
    await expect(ask(OPERATION)).rejects.toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR' });
    expect(await usage()).toEqual({ used: 0, reserved: 2 });
  });

  it('leaves the last use of the key as it was when the request is refused', async () => {
    const { ask, config, keyId, root, secret } = await quotaServer();
    await ask(OPERATION);
    const { lastUsedAt } = (await findApiKeyById(config, keyId))!;
    const later = () => new Date(now().getTime() + 120_000);
    expect((await verifyApiKey(config, root, secret, { now: later, operationKey: OPERATION })).code).toBe('operation_repeated');
    expect((await findApiKeyById(config, keyId))!.lastUsedAt).toEqual(lastUsedAt);
  });

  it.each([
    ['a repeat it made itself', { ...GRANT, repeated: true }, undefined, 'allowed'],
    ['the same, with an operation key', { ...GRANT, repeated: true }, OPERATION, 'operation_repeated'],
    ['its own hold, counted by another caller already', { ...GRANT, state: 'committed' }, OPERATION, 'operation_repeated'],
    ['a shared refusal', { ...GRANT, state: 'denied', repeated: true }, OPERATION, 'usage_exceeded']
  ] as const)('decides by the state for %s', async (_name, reply, operationKey, code) => {
    const { ask } = await quotaServer({ billing: source(async () => reply) });
    expect((await ask(operationKey)).code).toBe(code);
  });
});

describe('the hold time', () => {
  it.each([10, 900])('can be %s seconds', async (holdSeconds) => {
    vi.useFakeTimers({ now: START, toFake: ['Date'] });
    const { env, ask, commit } = await quotaServer({ holdSeconds });
    const answer = await ask() as Held;
    expect(answer.reservation!.expiresAt).toBe(new Date(START + holdSeconds * 1_000).toISOString());
    env.to(new Date(START + holdSeconds * 1_000 - 1).toISOString());
    expect(await commit(heldOf(answer))).toEqual({ code: 'committed' });
  });

  it.each([9, 901, 10.5, Number.NaN, '60', null])('cannot be %s', (holdSeconds) => {
    expect(() => createApiKeyQuotaAdmission({ billing: source(async () => GRANT), resource, holdSeconds: holdSeconds as number }))
      .toThrow(expect.objectContaining({ code: 'AUTHFN_CONFIG_INVALID', details: expect.objectContaining({ option: 'holdSeconds' }) }));
  });

  it.each(['reserveUsage', 'commitUsage', 'releaseUsage', 'getUsageQuota'])('and the step need BillFn with %s', (name) => {
    expect(() => createApiKeyQuotaAdmission({ billing: { ...source(async () => GRANT), [name]: undefined }, resource }))
      .toThrow(expect.objectContaining({ code: 'AUTHFN_CONFIG_INVALID', details: expect.objectContaining({ option: 'billing' }) }));
  });
});

describe('through the routes', () => {
  it('refuses a repeated operation, counts it once and gives a cancelled one back', async () => {
    const context = await quotaServer();
    const { secret, usage } = context;
    const verify = async (operationKey: string) => (await send(context, 'verify', { secret, operationKey }));
    const first = await verify(OPERATION);
    const held = heldOf(first.body.data);
    const again = await verify(OPERATION);
    expect(again).toMatchObject({ status: 200, body: { ok: true, data: { code: 'operation_repeated', state: 'active' } } });
    expect(again.body.data).not.toHaveProperty('reservation');
    for (let count = 0; count < 2; count += 1) {
      const posted = await send(context, 'usage/commit', held);
      expect(posted).toMatchObject({ status: 200, body: { ok: true, data: { code: 'committed' } } });
      expect(posted.headers.get('cache-control')).toBe('no-store');
    }
    expect((await verify(OPERATION)).body.data).toMatchObject({ code: 'operation_repeated', state: 'committed' });
    const other = heldOf((await verify('test-operation-2')).body.data);
    expect((await send(context, 'usage/cancel', other)).body.data).toEqual({ code: 'ended' });
    expect((await send(context, 'usage/cancel', { ...other, reservationId: 'usr_unknown' })).body.data).toEqual(NOT_FOUND);
    expect(await usage()).toEqual({ used: 1, reserved: 0 });
  });

  it.each(['commit', 'cancel'])('%s takes a root key only, and exactly the two IDs', async (action) => {
    const context = await quotaServer();
    const held = heldOf(await context.ask());
    for (const credential of [context.secret, 'test-unknown-key']) {
      expect((await send(context, `usage/${action}`, held, credential)).status).toBe(401);
    }
    for (const body of [null, [], {}, { keyId: held.keyId }, { ...held, amount: 5 }, { ...held, reservationId: 7 }, { ...held, keyId: null }]) {
      expect(await send(context, `usage/${action}`, body)).toMatchObject({ status: 400, body: { error: { code: 'AUTHFN_VALIDATION_ERROR' } } });
    }
    expect(await context.usage()).toEqual({ used: 0, reserved: 1 });
  });

  it.each(['commit', 'cancel'])('%s reaches only keys of the tenant that the root key is for, as verify does', async (action) => {
    const context = await quotaServer();
    const { ada, config, issue, ask, usage } = context;
    const rootFor = async (externalIdentity: string) => (await issueRootApiKey(config, OPERATOR, {
      name: 'test-tenant-root', rootScope: { type: 'tenant', userId: ada.id, externalIdentity }
    })).secret;
    const [mine, other] = [await rootFor('org_one'), await rootFor('org_two')];
    const { secret } = await issue(ada.id, 'org_one');
    const held = heldOf(await ask(undefined, secret));
    expect((await send(context, 'verify', { secret }, other)).body.data).toEqual({ code: 'invalid' });
    expect(await send(context, `usage/${action}`, held, other)).toMatchObject({ status: 200, body: { data: NOT_FOUND } });
    expect(await usage()).toEqual({ used: 0, reserved: 1 });
    expect((await send(context, `usage/${action}`, held, mine)).body.data).toEqual({ code: action === 'commit' ? 'committed' : 'ended' });
  });

  it('never repeats a presented secret in a refusal of the body', async () => {
    const context = await quotaServer();
    const { status, text } = await send(context, 'verify', { secret: context.secret, [context.secret]: 'x' });
    expect(status).toBe(400);
    expect(text).not.toContain(context.secret);
  });
});

describe('an answer from a step of the host', () => {
  const answering = async (result: unknown) => {
    const { config, issue, root } = await serve(() => result as ApiKeyAdmissionResult);
    return { config, root, ...await issue() };
  };

  it('that is a repeat is passed on with its state only', async () => {
    const { config, root, secret } = await answering({ code: 'operation_repeated', state: 'committed', reservation: { id: 'test-hold' }, note: 'x' });
    expect(await verifyApiKey(config, root, secret, { now })).toEqual({ code: 'operation_repeated', state: 'committed', key: expect.any(Object) });
  });

  it.each([undefined, 'released', true])('that is a repeat fails the check with the state %s', async (state) => {
    const { config, root, secret } = await answering({ code: 'operation_repeated', state });
    await expect(verifyApiKey(config, root, secret, { now })).rejects.toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR' });
  });

  it('with a reservation is passed on with its own ID, and AuthFn does not settle it', async () => {
    const settle = vi.fn(async () => 'committed' as const);
    const reservation = { id: 'test-hold', expiresAt: '2099-12-01T00:00:00.000Z' };
    const { config, issue, root } = await serve(Object.assign(() => ({ code: 'admitted' as const, reservation }), { settle }));
    const { keyId, secret } = await issue();
    expect(await verifyApiKey(config, root, secret, { now })).toMatchObject({ code: 'allowed', reservation });
    expect(await commitApiKeyUsage(config, root, { keyId, reservationId: reservation.id })).toEqual(NOT_FOUND);
    expect(settle).not.toHaveBeenCalled();
  });

  it('that is a repeat is a conflict at the gateway, which passes no operation key itself', async () => {
    const { config, secret } = await answering({ code: 'operation_repeated', state: 'active' });
    const seen: unknown[] = [];
    const step = config.apiKeyAdmission!;
    const admit = createAuthFnGatewayKeyAdmission({ ...config, apiKeyAdmission: (check) => { seen.push(check); return step(check); } });
    const request = new Request('https://api.example.com/work', { headers: { authorization: `Bearer ${secret}` } });
    await expect(admit({ request, route: { path: '/work', backend: 'test' } })).rejects.toMatchObject({ code: 'AUTHFN_CONFLICT', status: 409 });
    expect(seen).toEqual([{ key: expect.any(Object), root: expect.any(Object) }]);
  });
});

it('still counts work of a key that got an expiry after the request was admitted', async () => {
  const { config, ask, commit, keyId, usage } = await quotaServer();
  const held = heldOf(await ask());
  await updateApiKey(config, OPERATOR, keyId, { expiresAt: new Date(now().getTime() + 1_000) }, { now });
  expect(await commit(held)).toEqual({ code: 'committed' });
  expect(await usage()).toEqual({ used: 1, reserved: 0 });
});
