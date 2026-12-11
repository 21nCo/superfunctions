import { describe, expect, it } from 'vitest';
import { ScopeNotGrantable } from '@plugfn/core/credentials';
import { createCloudflareTokenMinter } from '../../src/cloudflare-tokens/index.js';
import {
  ACCOUNT,
  CATALOGUE,
  cfId,
  childToken,
  envelope,
  failure,
  GROUPS,
  NOW_MS,
  PARENT_SCOPE,
  PARENT_TOKEN,
  recordingFetch,
  TOKEN_ID,
  ZONE_A,
  type RecordedResponse,
} from '../cloudflare-tokens/helpers.js';

const SCOPE = { account: ACCOUNT, permissionGroups: [GROUPS.dnsRead], zones: [ZONE_A], lifetime: 900 };

function minterWith(responses: RecordedResponse[]) {
  const recorder = recordingFetch(responses);
  const minter = createCloudflareTokenMinter({
    apiToken: PARENT_TOKEN,
    parentScope: PARENT_SCOPE,
    permissionGroups: CATALOGUE,
    namePrefix: 'omr:',
    fetch: recorder.fetch,
    now: () => NOW_MS,
  });
  return { minter, calls: recorder.calls };
}

describe('Cloudflare token minter on workerd', () => {
  it('runs on the Workers runtime', () => {
    expect(navigator.userAgent).toBe('Cloudflare-Workers');
  });

  it('mints, lists and revokes a child token', async () => {
    const { minter, calls } = minterWith([
      { echo: {} },
      {
        status: 200,
        body: envelope([{ id: TOKEN_ID, name: 'omr:session-1', status: 'active', expires_on: '2026-11-28T12:15:00Z' }], {
          result_info: { page: 1, per_page: 50, count: 1, total_count: 1, total_pages: 1 },
        }),
      },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const minted = await minter.mint({ installation: { accountId: ACCOUNT, sessionId: 'session-1' }, scope: SCOPE, ttl: 900 });
    expect(minted.secret).toBe(childToken());
    expect(minted.expiresAt.toISOString()).toBe('2026-11-28T12:15:00.000Z');
    expect(JSON.parse(calls[0]!.body!).expires_on).toBe('2026-11-28T12:15:00Z');

    const [orphan] = await minter.list({ namePrefix: 'omr:session-1' });
    expect(orphan!.id).toBe(TOKEN_ID);
    await minter.revoke(orphan!.revokeHandle);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE']);
  });

  it('refuses a child wider than the parent, and maps a recorded permission error', async () => {
    const { minter, calls } = minterWith([{ status: 403, body: failure(9109, 'Unauthorized to access requested resource') }]);
    const installation = { accountId: ACCOUNT, sessionId: 'session-2' };
    await expect(minter.mint({ installation, scope: { ...SCOPE, permissionGroups: [cfId(0xa2)] }, ttl: 900 })).rejects.toBeInstanceOf(ScopeNotGrantable);
    expect(calls).toHaveLength(0);
    await expect(minter.mint({ installation, scope: SCOPE, ttl: 900 })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
  });
});
