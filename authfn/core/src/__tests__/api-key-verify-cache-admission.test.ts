import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS,
  authenticateRootApiKey,
  createApiKey,
  findApiKeyById,
  issueRootApiKey,
  revokeApiKeyById,
  setApiKeyEnabled,
  verifyApiKey,
  type ApiKeyAdmission,
  type ApiKeyAdmissionResult,
  type RootApiKeyScope
} from '../core/api-keys.js';
import { hashSecret } from '../core/sessions.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { createDatabase, NOW, postApiKeyVerification, setup } from './api-key-helpers.js';

const OPERATOR = { operator: true } as const;
const LATER = new Date(NOW.getTime() + 86_400_000);
const at = (milliseconds: number) => () => new Date(NOW.getTime() + milliseconds);

/** A customer key, a tenant root key that covers it, and an admission step that admits until told otherwise. */
async function start(kind: 'memory' | 'sqlite', apiKeyVerificationCache: boolean) {
  const context = await setup({ database: createDatabase(kind) });
  const admission = vi.fn<ApiKeyAdmission>(() => ({ code: 'admitted' }));
  const config: AuthFnRuntimeConfig = { ...context.config, apiKeyVerificationCache, apiKeyAdmission: admission };
  const issue = (expiresAt = LATER, externalIdentity = 'org_one') => createApiKey(config, {
    userId: context.ada.id, externalIdentity, name: 'test-private-name', scopes: ['docs:read'], metadata: { note: 'test-private-note' }, expiresAt
  }, { now: at(0) });
  const rootScope: RootApiKeyScope = { type: 'tenant', userId: context.ada.id, externalIdentity: 'org_one' };
  const { keyId: rootKeyId, secret: rootSecret } = await issueRootApiKey(config, OPERATOR, { name: 'test-root', rootScope }, { now: at(0) });
  const root = (await authenticateRootApiKey(config, rootSecret, { now: at(0) }))!;
  const verify = (secret: string, now = at(1_000)) => verifyApiKey(config, root, secret, { now });
  const writes = vi.spyOn(config.database, 'update');
  return { ...context, config, admission, issue, root, rootKeyId, rootScope, rootSecret, verify, writes };
}

afterEach(() => { vi.useRealTimers(); });

describe.each([
  ['memory', false], ['memory', true], ['sqlite', false], ['sqlite', true]
] as const)('apiKeyAdmission on %s with the verification cache %s', (kind, cache) => {
  let context: Awaited<ReturnType<typeof start>>;
  beforeEach(async () => { context = await start(kind, cache); });

  it('runs once on every allowed check, the first and the repeated ones, and leaves the answer as it is', async () => {
    const { config, admission, issue, root, rootKeyId, rootScope, verify, writes, ada } = context;
    const { keyId, secret } = await issue();
    const plain = await verifyApiKey({ ...config, apiKeyVerificationCache: false, apiKeyAdmission: undefined }, root, secret, { now: at(-60_000) });
    expect(plain).toMatchObject({ code: 'allowed', scopes: ['docs:read'] });
    writes.mockClear();
    for (let call = 1; call <= 4; call += 1) {
      expect(await verify(secret)).toEqual(plain);
      expect(admission).toHaveBeenCalledTimes(call);
    }
    expect(writes).toHaveBeenCalledTimes(cache ? 1 : 4);
    for (const [check] of admission.mock.calls) {
      expect(check).toEqual({
        key: { keyId, userId: ada.id, externalIdentity: 'org_one', expiresAt: LATER }, root: { keyId: rootKeyId, rootScope }
      });
    }
    const seen = JSON.stringify(admission.mock.calls);
    for (const hidden of [secret, hashSecret(secret), 'test-private']) expect(seen).not.toContain(hidden);
  });

  it.each(['rate_limited', 'usage_exceeded'] as const)('answers %s for a refused key, first and repeated, and writes nothing', async (code) => {
    const { config, admission, issue, rootKeyId, verify, writes, events } = context;
    const { keyId, secret } = await issue();
    const key = { keyId, userId: context.ada.id, externalIdentity: 'org_one', expiresAt: LATER };
    const unused = await findApiKeyById(config, keyId);
    admission.mockResolvedValue({ code });
    events.length = 0;
    expect(await verify(secret)).toEqual({ code, key });
    expect(await findApiKeyById(config, keyId)).toEqual(unused);
    expect(events.filter(({ type }) => type === 'authfn.api_key.verified'))
      .toMatchObject([{ outcome: code, metadata: { rootKeyId, keyId } }]);

    admission.mockResolvedValueOnce({ code: 'admitted' });
    expect((await verify(secret)).code).toBe('allowed');
    const used = await findApiKeyById(config, keyId);
    writes.mockClear();
    for (const now of [at(2_000), at(3_000), at(120_000)]) expect(await verify(secret, now)).toEqual({ code, key });
    expect(writes).not.toHaveBeenCalled();
    expect(await findApiKeyById(config, keyId)).toEqual(used);
    expect(admission).toHaveBeenCalledTimes(5);
    // A refusal does not make the next check a full one.
    admission.mockResolvedValue({ code: 'admitted' });
    expect((await verify(secret, at(4_000))).code).toBe('allowed');
    expect(writes).toHaveBeenCalledTimes(cache ? 0 : 1);
  });

  it('is not called for an invalid, disabled, expired or revoked key, also one that was allowed before', async () => {
    const { config, admission, issue, verify } = context;
    const [disabled, expired, revoked, foreign] = [await issue(), await issue(at(5_000)()), await issue(), await issue(LATER, 'org_two')];
    for (const { secret } of [disabled, expired, revoked]) expect((await verify(secret)).code).toBe('allowed');
    await setApiKeyEnabled(config, OPERATOR, disabled.keyId, false);
    await revokeApiKeyById(config, revoked.keyId);
    admission.mockClear();
    for (const [secret, code] of [
      [disabled.secret, 'disabled'], [expired.secret, 'expired'], [revoked.secret, 'revoked'],
      [foreign.secret, 'invalid'], ['ak_test-unknown-key', 'invalid']
    ] as const) {
      expect((await verify(secret, at(5_000))).code).toBe(code);
    }
    expect(admission).not.toHaveBeenCalled();
  });

  it.each([
    ['throws', () => { throw Object.assign(new RangeError('test-private-detail'), { code: 'TEST_DOWN' }); }, 'RangeError', 'TEST_DOWN'],
    ['rejects', () => Promise.reject(Object.assign(new RangeError('test-private-detail'), { code: 'TEST_DOWN' })), 'RangeError', 'TEST_DOWN'],
    ['answers nothing', () => undefined, 'TypeError', 'no error code'],
    ['answers true', () => true, 'TypeError', 'no error code'],
    ['answers an unknown code', () => ({ code: 'allowed' }), 'TypeError', 'no error code']
  ])('fails the check when the step %s, first and repeated', async (_name, step, name, message) => {
    const { config, admission, issue, verify, writes } = context;
    const { keyId, secret } = await issue();
    const refuses = async () => {
      admission.mockClear();
      writes.mockClear();
      admission.mockImplementationOnce(step as unknown as ApiKeyAdmission);
      const before = await findApiKeyById(config, keyId);
      const error = await verify(secret).catch((reason: unknown) => reason);
      expect(error).toMatchObject({
        code: 'AUTHFN_INTERNAL_ERROR', status: 500, retryable: true, message: 'The API key could not be admitted', cause: { name, message }
      });
      expect(admission).toHaveBeenCalledTimes(1);
      expect(writes).not.toHaveBeenCalled();
      expect(await findApiKeyById(config, keyId)).toEqual(before);
    };
    await refuses();
    expect((await verify(secret)).code).toBe('allowed');
    await refuses();
  });

  it('fails the check when the step does not answer in time, and ignores a late answer', async () => {
    const { admission, issue, verify, writes } = context;
    const { secret } = await issue();
    vi.useFakeTimers();
    for (const warm of [false, true]) {
      if (warm) await verify(secret);
      writes.mockClear();
      let answer!: (result: ApiKeyAdmissionResult) => void;
      const called = new Promise<void>((resolve) => {
        admission.mockImplementationOnce(() => {
          resolve();
          return new Promise((settle) => { answer = settle; });
        });
      });
      const outcome = verify(secret).then(({ code }) => code, (error: unknown) => error);
      await called;
      let settled = false;
      void outcome.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR', cause: { message: 'ETIMEDOUT' } });
      answer({ code: 'admitted' });
      await vi.advanceTimersByTimeAsync(0);
      expect(writes).not.toHaveBeenCalled();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['admitted', 'rate_limited'] as const)('answers expired for a key that expires while the step runs and answers %s, first and repeated', async (code) => {
    const { config, admission, issue, verify, writes } = context;
    for (const warm of [false, true]) {
      const { keyId, secret } = await issue(at(5_000)());
      if (warm) await verify(secret);
      const before = await findApiKeyById(config, keyId);
      writes.mockClear();
      let elapsed = 4_999;
      admission.mockImplementationOnce(async ({ key }) => {
        elapsed = 5_000;
        // What the step does to its input changes nothing.
        key.expiresAt!.setTime(LATER.getTime());
        return { code };
      });
      expect(await verify(secret, () => at(elapsed)())).toMatchObject({ code: 'expired', key: { expiresAt: at(5_000)() } });
      expect(writes).not.toHaveBeenCalled();
      expect(await findApiKeyById(config, keyId)).toEqual(before);
    }
  });

  it.each([
    ['first', 0], ['second, after the step,', 1]
  ] as const)('answers expired for a key that expires during the %s read of its owner', async (_name, admissions) => {
    const { config, admission, issue, verify, writes } = context;
    const { keyId, secret } = await issue(at(5_000)());
    const unused = await findApiKeyById(config, keyId);
    let elapsed = 4_999;
    const { findOne } = config.database;
    vi.spyOn(config.database, 'findOne').mockImplementation(async (params) => {
      if (params.model === 'users' && admission.mock.calls.length === admissions) elapsed = 5_000;
      return findOne.call(config.database, params) as never;
    });
    writes.mockClear();
    expect((await verify(secret, () => at(elapsed)())).code).toBe('expired');
    expect(admission).toHaveBeenCalledTimes(admissions);
    expect(writes).not.toHaveBeenCalled();
    expect(await findApiKeyById(config, keyId)).toEqual(unused);
  });

  it.each(['disabled', 'deleted'])('answers disabled on a full check whose owner is %s while the step runs', async (change) => {
    const { config, ada, admission, issue, verify, writes } = context;
    const { keyId, secret } = await issue();
    const unused = await findApiKeyById(config, keyId);
    const owner = { model: 'users', where: [{ field: 'id', operator: 'eq' as const, value: ada.id }], namespace: 'authfn' };
    admission.mockImplementationOnce(async () => {
      if (change === 'deleted') await config.database.delete(owner);
      else await config.database.update({ ...owner, data: { metadata: { disabled: true } } });
      writes.mockClear();
      return { code: 'admitted' };
    });
    expect((await verify(secret)).code).toBe('disabled');
    expect(writes).not.toHaveBeenCalled();
    expect(await findApiKeyById(config, keyId)).toEqual(unused);
    expect((await verify(secret)).code).toBe('disabled');
    expect(admission).toHaveBeenCalledTimes(1);
  });

  it('marks the key as used at the time its expiry was last checked', async () => {
    const { config, admission, issue, verify } = context;
    const { keyId, secret } = await issue(at(5_000)());
    // Every look at the clock takes a millisecond, and the last one before the expiry is the one after the step.
    let elapsed = 0;
    admission.mockImplementationOnce(() => {
      elapsed = 4_997;
      return { code: 'admitted' };
    });
    expect((await verify(secret, () => at(elapsed += 1)())).code).toBe('allowed');
    expect((await findApiKeyById(config, keyId))!.lastUsedAt).toEqual(at(4_999)());
  });

  it('runs once when a failed read leaves the decision to the full check', async () => {
    const { config, admission, issue, verify } = context;
    const { keyId, secret } = await issue();
    await verify(secret);
    admission.mockClear();
    const reads = vi.spyOn(config.database, 'findOne');
    if (cache) reads.mockRejectedValueOnce(new Error('test-failed-read'));
    expect((await verify(secret)).code).toBe('allowed');
    expect(admission).toHaveBeenCalledTimes(1);
    await revokeApiKeyById(config, keyId);
    if (cache) reads.mockRejectedValueOnce(new Error('test-failed-read'));
    expect((await verify(secret)).code).toBe('revoked');
    expect(admission).toHaveBeenCalledTimes(1);
  });
});

it.each([false, true])('is used by POST /auth/api-keys/verify with the cache %s', async (cache) => {
  const { config, admission, issue, rootKeyId, rootScope, rootSecret } = await start('memory', cache);
  const { keyId, secret } = await issue();
  const call = () => postApiKeyVerification(config, { authorization: `Bearer ${rootSecret}` }, JSON.stringify({ secret }));
  const key = { keyId, userId: rootScope.type === 'tenant' ? rootScope.userId : null, externalIdentity: 'org_one', expiresAt: LATER.toISOString() };
  for (let index = 0; index < 2; index += 1) {
    expect(await call()).toMatchObject({ status: 200, body: { data: { code: 'allowed', key, scopes: ['docs:read'] } } });
  }
  const used = await findApiKeyById(config, keyId);
  admission.mockResolvedValueOnce({ code: 'rate_limited' });
  const refused = await call();
  expect(refused.status).toBe(200);
  expect(refused.body.data).toEqual({ code: 'rate_limited', key });
  admission.mockRejectedValueOnce(new Error('test-private-detail'));
  const failed = await call();
  expect(failed).toMatchObject({ status: 500, body: { ok: false, error: { code: 'AUTHFN_INTERNAL_ERROR', retryable: true } } });
  expect(failed.text).not.toContain('test-private');
  expect(await findApiKeyById(config, keyId)).toEqual(used);
  // The root key's own check is no request with a customer key.
  expect(admission).toHaveBeenCalledTimes(4);
  expect(admission.mock.calls.every(([{ root }]) => root.keyId === rootKeyId)).toBe(true);
});
