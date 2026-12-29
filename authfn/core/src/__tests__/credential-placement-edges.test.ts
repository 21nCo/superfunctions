import { afterEach, describe, expect, it, vi } from 'vitest';
import { authFnApiKeyPlugin } from '@authfn/api-keys';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { authFnOAuthProviderPlugin } from '../../../oauth-provider/src/index.js';
import type { AuthFnPlugin, AuthFnRuntimeConfig } from '../index.js';
import { removePreVerificationAccess } from '../core/account-claim.js';
import { deleteAccountForUser } from '../core/account.js';
import { createApiKey, rotateApiKey } from '../core/api-keys.js';
import { createInMemoryAuthFnCredentialPlacementIndex, hashAuthFnCredential } from '../core/credential-placement.js';
import {
  AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS,
  AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY,
  AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS,
  backfillAuthFnCredentialPlacements,
  indexAuthFnCredentialPlacement,
  readAuthFnUserOAuthTokenCredentials,
  retireAuthFnDeletedUserCredentials,
  type AuthFnResolvedCredentialPlacement
} from '../core/credential-placement-lifecycle.js';
import { authFnMultiRegionEnvironment } from '../core/regions.js';
import { createUser, findUserById } from '../core/users.js';
import { composePluginHooks } from '../plugin-runner.js';

const now = () => new Date('2026-12-01T00:00:00.000Z');
const expired = () => new Date(now().getTime() - 1);
const multiRegion: AuthFnPlugin<'multiRegion'> = { name: 'multiRegion' };
const oauthProvider: AuthFnPlugin<'oauthProvider'> = { name: 'oauthProvider' };

function cell(identityKeyForUserId?: AuthFnResolvedCredentialPlacement['identityKeyForUserId']) {
  const index = createInMemoryAuthFnCredentialPlacementIndex({ now });
  const database = memoryAdapter({ debug: false });
  const config: AuthFnRuntimeConfig = {
    database,
    namespace: 'authfn',
    plugins: [authFnApiKeyPlugin(), multiRegion],
    environment: authFnMultiRegionEnvironment({
      credentialPlacement: {
        index,
        indexId: 'test-index',
        identityKeyForUserId: identityKeyForUserId ?? (async (userId) => {
          if (!(await findUserById(config, userId))) throw new Error('owner missing');
          return `owner:${userId}`;
        })
      }
    })
  };
  return { config, database, index };
}

function credential(label: string, userId = 'test-owner') {
  return { credentialHash: hashAuthFnCredential(label), userId, expiresAt: null };
}

function indexEntry({ credentialHash, userId }: ReturnType<typeof credential>) {
  return { credentialHash, identityKey: `owner:${userId}`, expiresAt: AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY };
}

async function addOAuthTokens({ database, index }: ReturnType<typeof cell>, items: ReturnType<typeof credential>[]) {
  const grantId = 'test-grant';
  await database.create({ model: 'oauth_provider_grants', data: { id: grantId, userId: items[0].userId }, namespace: 'authfn' });
  await Promise.all(items.map(async (item, i) => {
    await index.put(indexEntry(item));
    await database.create({ model: 'oauth_provider_tokens', namespace: 'authfn', data: {
      id: `test-token-row-${i}`, grantId, userId: item.userId, tokenHash: item.credentialHash,
      expiresAt: new Date(now().getTime() + 60_000)
    } });
  }));
}

afterEach(() => vi.useRealTimers());

describe('credential placement edges', () => {
  it.each(['none', 'delete', 'retire', 'timeout'])('refuses a key whose owner is gone (cleanup failure: %s)', async (failure) => {
    const { config, database, index } = cell();
    const user = await createUser(config, { primaryEmail: 'owner@example.com' });
    const put = vi.spyOn(index, 'put');
    const create = database.create.bind(database);
    vi.spyOn(database, 'create').mockImplementation(async <T>(input: Parameters<typeof create>[0]) => {
      if (input.model === 'api_keys') await deleteAccountForUser(config, {}, { user });
      return create<T>(input);
    });
    const deleteMany = database.deleteMany.bind(database);
    vi.spyOn(database, 'deleteMany').mockImplementation((input) => {
      if (failure === 'delete' && input.model === 'api_keys' && input.where?.some(({ field }) => field === 'secretHash')) {
        return Promise.reject(new Error('test delete failed'));
      }
      return deleteMany(input);
    });

    if (failure === 'retire') vi.spyOn(index, 'retire').mockRejectedValueOnce(new Error('test retire failed'));
    if (failure === 'timeout') {
      vi.useFakeTimers();
      vi.spyOn(index, 'retire').mockImplementationOnce(() => new Promise(() => undefined));
    }

    const refusal = expect(createApiKey(config, { userId: user.id, name: 'test-key' }, { now }))
      .rejects.toMatchObject({ code: 'AUTHFN_NOT_FOUND' });
    if (failure === 'timeout') await vi.advanceTimersByTimeAsync(AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS);
    await refusal;
    expect(put).toHaveBeenCalledTimes(1);
    const { credentialHash } = put.mock.calls[0][0];
    const readRows = () => database.findMany({ model: 'api_keys', where: [], namespace: 'authfn' });
    expect(await readRows()).toHaveLength(failure === 'none' ? 0 : 1);
    if (failure === 'retire' || failure === 'timeout') {
      expect(await index.resolve(credentialHash)).not.toBeNull();
      await expect(backfillAuthFnCredentialPlacements(config, { now })).resolves.toMatchObject({ retired: 1, removed: 1 });
      expect(await readRows()).toHaveLength(0);
    }
    expect(await index.resolve(credentialHash)).toBeNull();
  });

  it.each(['rejects', 'times out'])('can retry a rotation after the owner read fails and retirement %s', async (failure) => {
    const { config, database, index } = cell((userId) => `owner:${userId}`);
    const user = await createUser(config, { primaryEmail: 'owner@example.com' });
    const original = await createApiKey(config, { userId: user.id, name: 'test-key' }, { now });
    const findOne = database.findOne.bind(database);
    let failOwnerRead = true;
    vi.spyOn(database, 'findOne').mockImplementation(async <T>(input: Parameters<typeof findOne>[0]) => {
      if (input.model === 'users' && failOwnerRead) {
        failOwnerRead = false;
        throw new Error('test owner read failed');
      }
      return findOne<T>(input);
    });
    const retire = vi.spyOn(index, 'retire');
    if (failure === 'rejects') {
      retire.mockRejectedValueOnce(new Error('test retire failed'));
    } else {
      vi.useFakeTimers();
      retire.mockImplementationOnce(() => new Promise(() => undefined));
    }

    const rotate = () => rotateApiKey(config, { userId: user.id }, original.keyId, {}, { now });
    const firstAttempt = rotate().catch((error: unknown) => error);
    if (failure === 'times out') await vi.advanceTimersByTimeAsync(AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS);
    const issuanceError = await firstAttempt;
    await expect(rotate()).resolves.toMatchObject({ record: { userId: user.id } });
    expect(issuanceError).toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR', retryable: true });
    expect(retire).toHaveBeenCalledTimes(1);
  });

  it('refuses a past expiry as a validation error before starting an index write', async () => {
    const { config, index } = cell();
    const user = await createUser(config, { primaryEmail: 'owner@example.com' });
    const put = vi.spyOn(index, 'put');

    await expect(createApiKey(config, { userId: user.id, name: 'expired', expiresAt: expired() }, { now }))
      .rejects.toMatchObject({ code: 'AUTHFN_VALIDATION_ERROR', details: { field: 'expiresAt' } });
    expect(put).not.toHaveBeenCalled();
  });

  it('preserves key creation without placement, even with a missing owner and a past expiry', async () => {
    const { config, index } = cell();
    config.plugins = [authFnApiKeyPlugin()];
    const put = vi.spyOn(index, 'put');
    const input = { userId: 'test-missing-owner', name: 'expired', expiresAt: expired() };

    const { record, keyId } = await createApiKey(config, input, { now });
    expect(record).toMatchObject({ ...input, id: keyId });
    expect(put).not.toHaveBeenCalled();
  });

  it('retires an indexed write whose acknowledgement was lost', async () => {
    const { index } = cell();
    const item = credential('test-indexed-key');
    const placement: AuthFnResolvedCredentialPlacement = {
      index: {
        ...index,
        async put(input) {
          await index.put(input);
          throw new Error('test acknowledgement lost');
        }
      },
      identityKeyForUserId: () => indexEntry(item).identityKey
    };

    await expect(indexAuthFnCredentialPlacement(placement, item))
      .rejects.toMatchObject({ code: 'AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE' });
    await vi.waitFor(async () => expect(await index.resolve(item.credentialHash)).toBeNull());
    await expect(index.put(indexEntry(item))).rejects.toMatchObject({ code: 'AUTHFN_CONFLICT' });
  });

  it.each([3, 4])('keeps four retirement slots and drains the queue with %i slow entries', async (slowCount) => {
    vi.useFakeTimers();
    const { index } = cell();
    const items = Array.from({ length: 6 }, (_, i) => credential(`test-key-${i}`));
    const stalled = items.slice(0, slowCount).map((item) => item.credentialHash);
    await Promise.all(items.map((item) => index.put(indexEntry(item))));
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let active = 0;
    let peak = 0;
    const placement = {
      identityKeyForUserId: () => indexEntry(items[0]).identityKey,
      index: {
        ...index,
        async retire(input: Parameters<typeof index.retire>[0]) {
          active++;
          peak = Math.max(peak, active);
          try {
            if (stalled.includes(input.credentialHash)) await hold;
            return await index.retire(input);
          } finally {
            active--;
          }
        }
      }
    };

    try {
      const retirement = retireAuthFnDeletedUserCredentials(placement, items[0].userId, items, now());
      await vi.advanceTimersByTimeAsync(AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS);
      const confirmed = await retirement;
      const onTime = new Set(slowCount === 4 ? [] : items.slice(slowCount).map((item) => item.credentialHash));
      expect(confirmed).toEqual(onTime);
      expect(peak).toBe(4);

      release();
      await vi.advanceTimersByTimeAsync(0);
      for (const item of items) expect(await index.resolve(item.credentialHash)).toBeNull();
      expect(confirmed).toEqual(onTime);
      expect(peak).toBe(4);
    } finally {
      release();
    }
  });

  it('counts a deleted-user entry read that answers after 250 ms but before the read wait ends', async () => {
    vi.useFakeTimers();
    const { index } = cell();
    const slow = credential('test-slow-key');
    const stalled = credential('test-stalled-key');
    await index.put(indexEntry(slow));
    const placement = {
      identityKeyForUserId() { throw new Error('owner missing'); },
      index: {
        ...index,
        async resolve(credentialHash: string) {
          if (credentialHash === stalled.credentialHash) return new Promise<never>(() => undefined);
          await new Promise<void>((release) => setTimeout(release, 400));
          return index.resolve(credentialHash);
        }
      }
    };

    const retirement = retireAuthFnDeletedUserCredentials(placement, slow.userId, [slow, stalled], now());
    await vi.advanceTimersByTimeAsync(AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS);
    expect(await retirement).toEqual(new Set([slow.credentialHash]));
    expect(await index.resolve(slow.credentialHash)).toBeNull();
  });

  it('shares four retirement slots between account deletion and OAuth erasure', async () => {
    vi.useFakeTimers({ now: now() });
    const fixture = cell();
    const { config, database, index } = fixture;
    config.plugins.push(authFnOAuthProviderPlugin());
    const user = await createUser(config, { primaryEmail: 'owner@example.com' });
    const items = Array.from({ length: 5 }, (_, i) => credential(`test-oauth-${i}`, user.id));
    await addOAuthTokens(fixture, items);
    const retire = index.retire.bind(index);
    const held = new Map(items.slice(0, 4).map(({ credentialHash }) => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      return [credentialHash, { promise, release }] as const;
    }));
    const retirements = vi.spyOn(index, 'retire').mockImplementation(async (input) => {
      await held.get(input.credentialHash)?.promise;
      return retire(input);
    });

    try {
      const deletion = deleteAccountForUser(config, composePluginHooks(config), { user });
      await vi.advanceTimersByTimeAsync(AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS);
      expect(retirements).toHaveBeenCalledTimes(4);
      expect(await findUserById(config, user.id)).toBeNull();
      held.get(items[0].credentialHash)!.release();
      await vi.advanceTimersByTimeAsync(AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS);
      await expect(deletion).resolves.toMatchObject({ deleted: true });
      expect(retirements.mock.calls.map(([input]) => input.credentialHash)).toEqual(items.map((item) => item.credentialHash));
      const remaining = await database.findMany<{ tokenHash: string }>({ model: 'oauth_provider_tokens', namespace: 'authfn' });
      expect(remaining.map(({ tokenHash }) => tokenHash)).toEqual(items.slice(1, 4).map((item) => item.credentialHash));
    } finally {
      for (const gate of held.values()) gate.release();
    }
  });

  it('shares pending retirements between both passes of an account claim', async () => {
    vi.useFakeTimers({ now: now() });
    const { config, database, index } = cell();
    const user = await createUser(config, { primaryEmail: 'owner@example.com' });
    await Promise.all(Array.from({ length: 4 }, (_, i) => createApiKey(config, { userId: user.id, name: `test-key-${i}` }, { now })));
    const retire = index.retire.bind(index);
    const retirements = vi.spyOn(index, 'retire').mockImplementation(async (input) => {
      await new Promise<void>((resolve) => setTimeout(resolve, AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS + 500));
      return retire(input);
    });
    const reads = vi.spyOn(database, 'findMany');
    const finished = vi.fn();
    const claim = removePreVerificationAccess(config, user.id, now()).then(finished);

    await vi.advanceTimersByTimeAsync(AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS);
    const passes = reads.mock.calls.filter(([input]) => input.model === 'api_keys').length;
    const started = retirements.mock.calls.length;
    const finishedBeforeSecondWait = finished.mock.calls.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(passes).toBe(2);
    expect(started).toBe(4);
    expect(finishedBeforeSecondWait).toBe(0);
    await claim;
    expect(await database.findMany({ model: 'api_keys', namespace: 'authfn' })).toHaveLength(0);
  });

  it('retires OAuth entries by their known identities while the user resolver is stalled', async () => {
    vi.useFakeTimers({ now: now() });
    const fixture = cell(() => new Promise<never>(() => undefined));
    const { config, database, index } = fixture;
    config.plugins.push(authFnOAuthProviderPlugin());
    const user = await createUser(config, { primaryEmail: 'owner@example.com' });
    const items = Array.from({ length: 5 }, (_, i) => credential(`test-oauth-${i}`, user.id));
    await addOAuthTokens(fixture, items);

    const deletion = deleteAccountForUser(config, composePluginHooks(config), { user });
    await vi.advanceTimersByTimeAsync(4 * AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS);
    await expect(deletion).resolves.toMatchObject({ deleted: true });
    expect(await database.findMany({ model: 'oauth_provider_tokens', namespace: 'authfn' })).toHaveLength(0);
    for (const item of items) expect(await index.resolve(item.credentialHash)).toBeNull();
  });

  it.each([
    { description: 'large', size: 150_000, incomplete: false },
    { description: 'malformed', size: 0, incomplete: true }
  ])('handles a $description grant inventory without aborting account removal', async ({ size, incomplete }) => {
    const { config, database } = cell();
    config.plugins.push(oauthProvider);
    const item = credential('test-token');
    const token = { tokenHash: item.credentialHash, userId: item.userId, expiresAt: now() };
    const findMany = database.findMany.bind(database);
    vi.spyOn(database, 'findMany').mockImplementation(<T>(input: Parameters<typeof findMany>[0]) => {
      if (input.model === 'oauth_provider_grants') return Promise.resolve([{ id: 'test-grant' }] as T[]);
      if (input.model === 'oauth_provider_tokens') return Promise.resolve((size ? Array(size).fill(token) : [null]) as T[]);
      return findMany<T>(input);
    });

    const inventory = await readAuthFnUserOAuthTokenCredentials(config, item.userId);
    expect(inventory.incomplete).toBe(incomplete);
    expect(inventory.credentials).toHaveLength(size);
  });

  it.each([
    { coreStalls: true, erasureStalls: false, keysUnread: false },
    { coreStalls: true, erasureStalls: true, keysUnread: false },
    { coreStalls: false, erasureStalls: true, keysUnread: false },
    { coreStalls: false, erasureStalls: true, keysUnread: true }
  ])('reports incomplete inventory when core stalls: $coreStalls, erasure stalls: $erasureStalls, API keys unread: $keysUnread', async ({ coreStalls, erasureStalls, keysUnread }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { config, database, index } = cell();
    config.plugins.push(erasureStalls ? authFnOAuthProviderPlugin() : oauthProvider);
    const user = await createUser(config, { primaryEmail: 'owner@example.com' });
    const item = credential('test-access-token', user.id);
    const expiresAt = new Date(Date.now() + 60_000);
    for (const id of ['test-grant-read', 'test-grant-stalled']) {
      await database.create({ model: 'oauth_provider_grants', data: { id, userId: user.id }, namespace: 'authfn' });
    }
    await database.create({ model: 'oauth_provider_tokens', namespace: 'authfn', data: {
      id: 'test-token-row', grantId: 'test-grant-read', userId: user.id, tokenHash: item.credentialHash, expiresAt
    } });
    await database.create({ model: 'oauth_provider_codes', namespace: 'authfn', data: { id: 'test-code-row', userId: user.id } });
    await index.put(indexEntry(item));
    const findMany = database.findMany.bind(database);
    const reads = vi.spyOn(database, 'findMany').mockImplementation(<T>(input: Parameters<typeof findMany>[0]) => {
      if (keysUnread && input.model === 'api_keys') return Promise.reject(new Error('test API key inventory unavailable'));
      if (input.model === 'oauth_provider_tokens' && input.where?.some(({ field, value }) =>
        (coreStalls && value === 'test-grant-stalled') || (erasureStalls && field === 'userId'))) {
        return new Promise<never>(() => undefined);
      }
      return findMany<T>(input);
    });

    const finished = vi.fn();
    const deletion = deleteAccountForUser(config, composePluginHooks(config), { user }).then(finished);
    await vi.advanceTimersByTimeAsync(AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS - 10);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    if (coreStalls && erasureStalls) {
      expect(await findUserById(config, user.id)).toBeNull();
      expect(finished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS);
    }
    expect(finished).toHaveBeenCalledWith(expect.objectContaining({
      deleted: true,
      counts: expect.objectContaining({ users: 1, credentialInventoriesAwaitingBackfill: keysUnread ? 2 : 1 })
    }));
    await deletion;
    expect(reads.mock.calls.filter(([input]) => input.model === 'oauth_provider_tokens')).toHaveLength(erasureStalls ? 3 : 2);
    expect(await index.resolve(item.credentialHash)).toBeNull();
    expect(await findUserById(config, user.id)).toBeNull();
    if (erasureStalls) {
      expect(await findMany({ model: 'oauth_provider_codes', namespace: 'authfn' })).toHaveLength(0);
      expect(await findMany({ model: 'oauth_provider_tokens', namespace: 'authfn' })).toHaveLength(1);
    }
  });
});
