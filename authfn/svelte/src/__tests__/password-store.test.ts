import { createAuthFnClient, createAuthFnRegionalClient } from '@authfn/client';
import { get } from 'svelte/store';
import { expect, it, vi } from 'vitest';
import {
  createAuthFnPasswordChangeStore,
  type getAuthFnClientContext,
  type getAuthFnRegionalClientContext
} from '../index.js';

it('accepts the client types returned by both Svelte context getters', async () => {
  const fetch: typeof globalThis.fetch = async () => Response.json({
    ok: true,
    requestId: 'test-request',
    data: { passwordUpdated: true }
  });
  const client: ReturnType<typeof getAuthFnClientContext>['client'] = createAuthFnClient({ fetch });
  const regionalClient: ReturnType<typeof getAuthFnRegionalClientContext>['client'] = createAuthFnRegionalClient({
    defaultRegionId: 'test-region',
    resolveBaseUrl: () => 'https://auth.example.test/auth',
    clientOptions: { fetch }
  });

  for (const contextClient of [client, regionalClient]) {
    const onComplete = vi.fn();
    const store = createAuthFnPasswordChangeStore(contextClient, { onComplete });
    await store.submitChange({ currentPassword: 'test-old-password', newPassword: 'test-new-password' });
    expect(get(store)).toEqual({ step: 'complete', pending: false, error: null });
    expect(onComplete).toHaveBeenCalledExactlyOnceWith();
  }
});
