import { afterEach, describe, expect, it, vi } from 'vitest';
import { authFnApiKeyPlugin } from '@authfn/api-keys';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import type { AuthFnPlugin, AuthFnRuntimeConfig } from '../index.js';
import { deleteAccountForUser } from '../core/account.js';
import { createApiKey } from '../core/api-keys.js';
import { createInMemoryAuthFnCredentialPlacementIndex, hashAuthFnCredential } from '../core/credential-placement.js';
import {
  AUTHFN_ACCOUNT_REMOVAL_RETIREMENT_WAIT_MS,
  AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY,
  AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS,
  indexAuthFnCredentialPlacement,
  retireAuthFnDeletedUserCredentials,
  type AuthFnResolvedCredentialPlacement
} from '../core/credential-placement-lifecycle.js';
import { authFnMultiRegionEnvironment } from '../core/regions.js';
import { createUser, findUserById } from '../core/users.js';

const now = () => new Date('2026-12-01T00:00:00.000Z');
const expired = () => new Date(now().getTime() - 1);
const multiRegion: AuthFnPlugin<'multiRegion'> = { name: 'multiRegion' };
const oauthProvider: AuthFnPlugin<'oauthProvider'> = { name: 'oauthProvider' };

function cell() {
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
        async identityKeyForUserId(userId) {
          if (!(await findUserById(config, userId))) throw new Error('owner missing');
          return `owner:${userId}`;
        }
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

afterEach(() => vi.useRealTimers());

describe('credential placement edges', () => {
  it('removes a newly inserted key if account deletion already swept its keys', async () => {
    const { config, database, index } = cell();
    const user = await createUser(config, { primaryEmail: 'owner@example.com' });
    const put = vi.spyOn(index, 'put');
    const create = database.create.bind(database);
    vi.spyOn(database, 'create').mockImplementation(async <T>(input: Parameters<typeof create>[0]) => {
      if (input.model === 'api_keys') await deleteAccountForUser(config, {}, { user });
      return create<T>(input);
    });

    await expect(createApiKey(config, { userId: user.id, name: 'test-key' }, { now }))
      .rejects.toMatchObject({ code: 'AUTHFN_NOT_FOUND' });
    expect(await database.findMany({ model: 'api_keys', where: [], namespace: 'authfn' })).toEqual([]);
    expect(put).toHaveBeenCalledTimes(1);
    expect(await index.resolve(put.mock.calls[0][0].credentialHash)).toBeNull();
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

  it('keeps at most four retirements in flight and counts the ones that finish on time', async () => {
    vi.useFakeTimers();
    const { index } = cell();
    const items = Array.from({ length: 6 }, (_, i) => credential(`test-key-${i}`));
    const stalled = items.slice(0, 3).map((item) => item.credentialHash);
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
      expect(await retirement).toEqual(new Set(items.slice(3).map((item) => item.credentialHash)));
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

  it('deletes the account when the token inventory stalls and retires the entries already read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { config, database, index } = cell();
    config.plugins.push(oauthProvider);
    const user = await createUser(config, { primaryEmail: 'owner@example.com' });
    const item = credential('test-access-token', user.id);
    const expiresAt = new Date(Date.now() + 60_000);
    for (const id of ['test-grant-read', 'test-grant-stalled']) {
      await database.create({ model: 'oauth_provider_grants', data: { id, userId: user.id }, namespace: 'authfn' });
    }
    await database.create({ model: 'oauth_provider_tokens', namespace: 'authfn', data: {
      id: 'test-token-row', grantId: 'test-grant-read', userId: user.id, tokenHash: item.credentialHash, expiresAt
    } });
    await index.put(indexEntry(item));
    const findMany = database.findMany.bind(database);
    const reads = vi.spyOn(database, 'findMany').mockImplementation(<T>(input: Parameters<typeof findMany>[0]) => {
      if (input.model === 'oauth_provider_tokens' && input.where?.some(({ value }) => value === 'test-grant-stalled')) {
        return new Promise<never>(() => undefined);
      }
      return findMany<T>(input);
    });

    const finished = vi.fn();
    const deletion = deleteAccountForUser(config, {}, { user }).then(finished);
    await vi.advanceTimersByTimeAsync(AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS - 10);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    expect(finished).toHaveBeenCalledWith(expect.objectContaining({
      deleted: true,
      counts: expect.objectContaining({ users: 1, credentialInventoriesAwaitingBackfill: 1 })
    }));
    await deletion;
    expect(reads.mock.calls.filter(([input]) => input.model === 'oauth_provider_tokens')).toHaveLength(2);
    expect(await index.resolve(item.credentialHash)).toBeNull();
    expect(await findUserById(config, user.id)).toBeNull();
  });
});
