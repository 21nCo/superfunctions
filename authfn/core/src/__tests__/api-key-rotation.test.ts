import { describe, expect, it } from 'vitest';
import {
  authenticateApiKey,
  createApiKey,
  findApiKeyById,
  getApiKey,
  listApiKeys,
  revokeApiKeyById,
  rotateApiKey,
  setApiKeyEnabled,
  updateApiKey,
  type RotateApiKeyInput
} from '../core/api-keys.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { aroundNextWrite, createDatabase, NOW, setup, signInToApiKeys } from './api-key-helpers.js';

const DAY = 86_400_000;
const NOT_FOUND = { code: 'AUTHFN_NOT_FOUND', status: 404 };
const INVALID = { code: 'AUTHFN_VALIDATION_ERROR', status: 400 };
const CONFLICT = { code: 'AUTHFN_CONFLICT', status: 409 };
const REVOKED = { code: 'AUTHFN_API_KEY_REVOKED' };
const now = () => NOW;

describe('api key rotation scope', () => {
  it('refuses a foreign, unowned, missing or malformed key alike and issues nothing', async () => {
    const { config, ada, bob, issue } = await setup();
    const foreign = await issue(bob.id);
    const unowned = await issue(null);
    const messages = new Set<string>();
    for (const keyId of [foreign.keyId, unowned.keyId, 'key_missing', 'key\0']) {
      const error = await rotateApiKey(config, { userId: ada.id }, keyId).then(() => null, (thrown) => thrown);
      expect(error).toMatchObject({ ...NOT_FOUND, details: { keyId } });
      messages.add(error.message);
    }
    expect(messages.size).toBe(1);
    await expect(rotateApiKey(config, { userId: '' }, foreign.keyId)).rejects.toMatchObject(INVALID);
    await expect(rotateApiKey(config, { operator: true, userId: null }, foreign.keyId)).rejects.toMatchObject(NOT_FOUND);
    // Retirement is revocation, with the same refusal.
    await expect(revokeApiKeyById(config, foreign.keyId, { userId: ada.id })).rejects.toMatchObject(NOT_FOUND);
    expect((await listApiKeys(config, { operator: true })).keys).toHaveLength(2);
  });

  it('lets an operator rotate an owned and an unowned key, which keep their owner', async () => {
    const { config, ada, issue, authenticate } = await setup();
    for (const [userId, actorType] of [[ada.id, 'user'], [null, 'api-key']] as const) {
      const rotated = await rotateApiKey(config, { operator: true }, (await issue(userId)).keyId, {}, { now });
      expect(rotated.record.userId).toBe(userId);
      await expect(authenticate(rotated.secret)).resolves.toMatchObject({ actorType });
    }
  });
});

describe.each(['memory', 'sqlite'] as const)('api key rotation on %s', (kind) => {
  it('issues an equal key, keeps the old one working until it is retired, and returns the secret once', async () => {
    const { config, clock, events, ada, authenticate, derive } = await setup({ database: createDatabase(kind) });
    const old = await createApiKey(config, {
      userId: ada.id, name: 'ci', externalIdentity: 'org_one', scopes: ['docs:read'],
      // The provider checks the expiry on the real clock.
      metadata: { team: 'one' }, expiresAt: new Date(Date.now() + DAY)
    }, { now });
    const request = await signInToApiKeys(config, ada);
    clock.value += 1000;
    const answer = await request(`/${old.keyId}/rotate`, { method: 'POST' });
    expect(answer.status).toBe(201);
    const { keyId, secret } = answer.body.data;
    expect(answer.body.data).toEqual({ keyId, secret, secretReturnedOnce: true, replacesKeyId: old.keyId });
    expect(keyId).not.toBe(old.keyId);
    expect(secret).not.toBe(old.secret);
    const stored = (await findApiKeyById(config, keyId))!;
    const issuedAt = new Date(clock.value);
    expect(stored).toEqual({
      ...old.record, id: keyId, secretHash: stored.secretHash, displayPrefix: secret.slice(0, 9),
      createdAt: issuedAt, updatedAt: issuedAt
    });
    expect(stored.secretHash).not.toBe(old.record.secretHash);
    expect(await findApiKeyById(config, old.keyId)).toEqual(old.record);

    for (const working of [old.secret, secret]) {
      await expect(authenticate(working)).resolves.toMatchObject({ actorId: ada.id, scopes: ['docs:read'] });
      await expect(derive(working)).resolves.toMatchObject({ actorType: 'api-key' });
    }
    const listed = await request('');
    expect(listed.body.data.keys).toEqual([
      expect.objectContaining({ id: old.keyId, replacesKeyId: null, replacedByKeyId: keyId, status: 'active' }),
      expect.objectContaining({ id: keyId, replacesKeyId: old.keyId, replacedByKeyId: null, status: 'active' })
    ]);
    const detail = await request(`/${keyId}`);

    expect((await request(`/${old.keyId}`, { method: 'DELETE' })).status).toBe(200);
    const { revokedAt } = (await findApiKeyById(config, old.keyId))!;
    clock.value += 1000;
    expect((await request(`/${old.keyId}`, { method: 'DELETE' })).status).toBe(200);
    expect((await findApiKeyById(config, old.keyId))!.revokedAt).toEqual(revokedAt);
    await expect(authenticate(old.secret)).rejects.toMatchObject(REVOKED);
    await expect(authenticateApiKey(config, old.secret)).rejects.toMatchObject(REVOKED);
    await expect(derive(old.secret)).rejects.toMatchObject(REVOKED);
    await expect(authenticate(secret)).resolves.toMatchObject({ type: 'api-key' });
    await expect(getApiKey(config, { userId: ada.id }, old.keyId, { now }))
      .resolves.toMatchObject({ status: 'revoked', replacedByKeyId: keyId });

    expect(events.filter(({ type }) => type.startsWith('authfn.api_key.'))).toMatchObject([
      {
        type: 'authfn.api_key.rotated', outcome: 'rotated', actorId: ada.id, userId: ada.id,
        metadata: { keyId: old.keyId, replacedByKeyId: keyId, scopes: ['docs:read'] }
      },
      { type: 'authfn.api_key.revoked' },
      { type: 'authfn.api_key.revoked' }
    ]);
    for (const text of [listed.text, detail.text, JSON.stringify(events), JSON.stringify(stored)]) {
      expect(text).not.toContain(secret);
    }
    for (const text of [answer.text, listed.text, detail.text, JSON.stringify(events)]) {
      expect(text).not.toContain(stored.secretHash);
    }
  });

  it('lets exactly one of several concurrent rotations issue a key', async () => {
    const { config, ada, issue, authenticate } = await setup({ database: createDatabase(kind) });
    const scope = { userId: ada.id };
    const old = await issue(ada.id);
    const settled = await Promise.allSettled(
      Array.from({ length: 5 }, () => rotateApiKey(config, scope, old.keyId, {}, { now }))
    );
    const won = settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
    const lost = settled.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
    expect(won).toHaveLength(1);
    const conflict = { ...CONFLICT, details: { keyId: old.keyId, replacedByKeyId: won[0]!.keyId } };
    expect(lost).toEqual(Array.from({ length: 4 }, () => expect.objectContaining(conflict)));
    // Also when the other rotation is stored after this one has looked for it.
    const next = await issue(ada.id);
    const state = { config } as Awaited<ReturnType<typeof setup>>;
    const racing = aroundNextWrite(state, 'before', () => rotateApiKey(config, scope, next.keyId, {}, { now }), ['create']);
    await expect(rotateApiKey(racing, scope, next.keyId, {}, { now })).rejects.toMatchObject(CONFLICT);

    const { keys } = await listApiKeys(config, { operator: true }, { now });
    expect(keys).toHaveLength(4);
    await expect(authenticate(won[0]!.secret)).resolves.toMatchObject({ type: 'api-key' });
  });

  it.each([
    ['revoked', (config: AuthFnRuntimeConfig, keyId: string) => revokeApiKeyById(config, keyId, { now })],
    ['disabled', (config: AuthFnRuntimeConfig, keyId: string) => setApiKeyEnabled(config, { operator: true }, keyId, false)]
  ] as const)('leaves no working replacement for a key %s while it is rotated', async (status, stop) => {
    const state = await setup({ database: createDatabase(kind) });
    const { config, ada, issue } = state;
    const old = await issue(ada.id);
    const racing = aroundNextWrite(state, 'before', () => stop(config, old.keyId), ['create']);
    await expect(rotateApiKey(racing, { userId: ada.id }, old.keyId, {}, { now }))
      .rejects.toMatchObject({ ...CONFLICT, details: { keyId: old.keyId, status } });
    const { keys } = await listApiKeys(config, { userId: ada.id }, { now });
    expect(keys.map(({ status }) => status)).toEqual([status, 'revoked']);
  });

  it('reports the storage error, not a conflict, when no replacement exists', async () => {
    const state = await setup({ database: createDatabase(kind) });
    const old = await state.issue(state.ada.id);
    const failing = aroundNextWrite(state, 'before', () => Promise.reject(new Error('test storage failure')), ['create']);
    await expect(rotateApiKey(failing, { userId: state.ada.id }, old.keyId, {}, { now }))
      .rejects.toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR' });
    await expect(rotateApiKey(state.config, { userId: state.ada.id }, old.keyId, {}, { now })).resolves.toMatchObject({});
  });
});

describe('api key rotation rules', () => {
  it.each(['revoked', 'disabled', 'expired'] as const)('refuses a key that is %s', async (status) => {
    const { config, clock, ada, issue } = await setup();
    const scope = { userId: ada.id };
    const { keyId } = await issue(ada.id, new Date(NOW.getTime() + 1000));
    if (status === 'revoked') await revokeApiKeyById(config, keyId);
    if (status === 'disabled') await setApiKeyEnabled(config, scope, keyId, false);
    if (status === 'expired') clock.value += 1000;
    const expiresAt = new Date(clock.value + DAY);
    await expect(rotateApiKey(config, scope, keyId, { expiresAt }, { now: () => new Date(clock.value) }))
      .rejects.toMatchObject({ ...CONFLICT, details: { keyId, status } });
    expect((await listApiKeys(config, scope)).keys).toHaveLength(1);
  });

  it('leaves no working replacement for a key that expires while it is rotated', async () => {
    const { config, ada, issue } = await setup();
    const scope = { userId: ada.id };
    const old = await issue(ada.id, new Date(NOW.getTime() + 1));
    let time = NOW.getTime();
    const ticking = { now: () => new Date(time++) };
    await expect(rotateApiKey(config, scope, old.keyId, { expiresAt: null }, ticking))
      .rejects.toMatchObject({ ...CONFLICT, details: { keyId: old.keyId, status: 'expired' } });
    const { keys } = await listApiKeys(config, scope, ticking);
    expect(keys.map(({ status }) => status).sort()).toEqual(['expired', 'revoked']);
  });

  it('stores nothing when the requested expiry passes before the new key is stored', async () => {
    const { config, ada, issue } = await setup();
    const scope = { userId: ada.id };
    const old = await issue(ada.id);
    let time = NOW.getTime();
    const ticking = { now: () => new Date(time++) };
    const expiresAt = new Date(NOW.getTime() + 1);
    await expect(rotateApiKey(config, scope, old.keyId, { expiresAt }, ticking)).rejects.toMatchObject(INVALID);
    expect((await listApiKeys(config, scope)).keys).toEqual([expect.objectContaining({ id: old.keyId, replacedByKeyId: null })]);
    await expect(rotateApiKey(config, scope, old.keyId, {}, { now })).resolves.toMatchObject({ record: { expiresAt: null } });
  });

  it('refuses a second replacement, and rotates the new key before the old one is retired', async () => {
    const { config, ada, issue, authenticate } = await setup();
    const scope = { userId: ada.id };
    const chain = [await issue(ada.id)];
    for (let step = 0; step < 10; step += 1) chain.push(await rotateApiKey(config, scope, chain[step]!.keyId, {}, { now }));
    await expect(rotateApiKey(config, scope, chain[0]!.keyId, {}, { now })).rejects.toMatchObject(CONFLICT);
    await revokeApiKeyById(config, chain[1]!.keyId);
    // Still replaced, even though its replacement was revoked.
    await expect(rotateApiKey(config, scope, chain[0]!.keyId, {}, { now })).rejects.toMatchObject(CONFLICT);
    for (const [index, { keyId, secret }] of chain.entries()) {
      expect(await getApiKey(config, scope, keyId)).toMatchObject({
        replacesKeyId: chain[index - 1]?.keyId ?? null, replacedByKeyId: chain[index + 1]?.keyId ?? null
      });
      if (index !== 1) await expect(authenticate(secret)).resolves.toMatchObject({ credential: { id: keyId } });
    }
  });

  it('links the keys of a full page, and never to a key of another owner', async () => {
    const { config, ada, bob, issue } = await setup();
    const issued = [];
    for (let index = 0; index < 100; index += 1) issued.push(await issue(ada.id));
    const sorted = issued.map(({ keyId }) => keyId).sort();
    const last = await rotateApiKey(config, { userId: ada.id }, sorted[99]!, {}, { now: () => new Date(NOW.getTime() + 1) });
    const imported = await issue(bob.id);
    await config.database.create({
      model: 'api_keys', namespace: 'authfn',
      data: { ...imported.record, id: `${sorted[0]}_rot2`, secretHash: 'test-imported-hash' }
    });
    const { keys } = await listApiKeys(config, { userId: ada.id });
    expect(keys.map(({ id }) => id)).toEqual(sorted);
    expect(keys.filter(({ replacedByKeyId }) => replacedByKeyId !== null))
      .toEqual([expect.objectContaining({ id: sorted[99], replacedByKeyId: last.keyId })]);
    // The refusal does not name the other owner's key either.
    const error = await rotateApiKey(config, { userId: ada.id }, sorted[0]!, {}, { now }).then(() => null, (thrown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toMatchObject(CONFLICT);
  });

  it('takes a new expiry, and refuses a past one, any other field and a scope no longer registered', async () => {
    const { config, ada, issue } = await setup();
    const scope = { userId: ada.id };
    const { keyId } = await issue(ada.id, new Date(NOW.getTime() + DAY));
    const refused: unknown[] = [null, [1], { name: 'changed' }, { scopes: ['*'] }, { expiresAt: 0 }, { expiresAt: NOW }];
    for (const input of refused) {
      await expect(rotateApiKey(config, scope, keyId, input as RotateApiKeyInput, { now })).rejects.toMatchObject(INVALID);
    }
    await expect(rotateApiKey({ ...config, scopes: {} }, scope, keyId, {}, { now })).rejects.toMatchObject(INVALID);
    expect((await listApiKeys(config, scope)).keys).toHaveLength(1);

    const expiresAt = new Date(NOW.getTime() + 9 * DAY);
    const later = await rotateApiKey(config, scope, keyId, { expiresAt }, { now });
    expect(later.record.expiresAt).toEqual(expiresAt);
    const never = await rotateApiKey(config, scope, later.keyId, { expiresAt: null }, { now });
    expect(never.record.expiresAt).toBeNull();
  });

  it('refuses a replacement ID longer than the database allows', async () => {
    const { config, ada, issue } = await setup();
    const id = 'k'.repeat(251);
    const { record } = await issue(ada.id);
    await config.database.create({ model: 'api_keys', namespace: 'authfn', data: { ...record, id, secretHash: 'test-long-id-hash' } });
    await expect(rotateApiKey(config, { userId: ada.id }, id, {}, { now })).rejects.toMatchObject(INVALID);
  });

  it('counts the maximum lifetime of the new key from the rotation', async () => {
    const { config, clock, ada, issue } = await setup({ plugin: { maxExpiresInSeconds: DAY / 1000 } });
    const { keyId } = await issue(ada.id);
    const request = await signInToApiKeys(config, ada);
    clock.value += DAY;
    const rotate = (body?: string) => request(`/${keyId}/rotate`, { method: 'POST', body });
    const other = await issue(ada.id);
    await setApiKeyEnabled(config, { userId: ada.id }, other.keyId, false);
    expect((await request(`/${other.keyId}/rotate`, { method: 'POST' })).status).toBe(409);
    // The old key never expires, which the maximum does not allow a new key.
    for (const body of [undefined, 'null', '{"expiresAt":null}', '{"expiresAt":"soon"}', '{"name":"changed"}',
      JSON.stringify({ expiresAt: new Date(clock.value + DAY + 1) })]) {
      expect((await rotate(body)).status).toBe(400);
    }
    expect((await rotate(JSON.stringify({ expiresAt: new Date(clock.value + DAY) }))).status).toBe(201);
    expect((await rotate(JSON.stringify({ expiresAt: new Date(clock.value + DAY) }))).status).toBe(409);
  });

  it('needs a recent sign-in to rotate a key, not to retire it', async () => {
    const { config, clock, ada, issue } = await setup({ plugin: { recentAuthenticationSeconds: 600 } });
    clock.value = Date.now();
    const { keyId } = await issue(ada.id);
    const request = await signInToApiKeys(config, ada);
    clock.value += 601_000;
    const refused = await request(`/${keyId}/rotate`, { method: 'POST' });
    expect(refused).toMatchObject({ status: 403, body: { error: { code: 'AUTHFN_REAUTHENTICATION_REQUIRED' } } });
    clock.value -= 601_000;
    expect((await request(`/${keyId}/rotate`, { method: 'POST' })).status).toBe(201);
    clock.value += 601_000;
    expect((await request(`/${keyId}`, { method: 'DELETE' })).status).toBe(200);
  });

  it('keeps the links of a key that is changed', async () => {
    const { config, ada, issue } = await setup();
    const scope = { userId: ada.id };
    const old = await issue(ada.id);
    const rotated = await rotateApiKey(config, scope, old.keyId, {}, { now });
    await expect(updateApiKey(config, scope, old.keyId, { name: 'old' })).resolves.toMatchObject({ replacedByKeyId: rotated.keyId });
    await expect(setApiKeyEnabled(config, scope, rotated.keyId, false)).resolves.toMatchObject({ replacesKeyId: old.keyId });
  });
});
