import { describe, expect, it, vi } from 'vitest';
import { CredentialMinterError, ScopeNotGrantable } from '@plugfn/core/credentials';
import {
  assertCreateTokenBody,
  buildCreateTokenBody,
  createCloudflareTokenMinter,
  type CloudflareCreateTokenBody,
  type CloudflareTokenMinterOptions,
} from '../../src/cloudflare-tokens/index.js';
import {
  ACCOUNT,
  CATALOGUE,
  cfId,
  childToken,
  envelope,
  failure,
  gate,
  GROUPS,
  NOW_MS,
  PARENT_SCOPE,
  PARENT_TOKEN,
  recordingFetch,
  SESSION,
  TOKEN_ID,
  ZONE_A,
  ZONE_B,
  type RecordedResponse,
} from './helpers.js';

const INSTALLATION = { accountId: ACCOUNT, sessionId: SESSION };
const SCOPE = { account: ACCOUNT, permissionGroups: [GROUPS.dnsWrite, GROUPS.accountRead], zones: [ZONE_B, ZONE_A], lifetime: 900 };
const BASE = 'https://api.cloudflare.com/client/v4';

function minterWith(responses?: RecordedResponse[], options: Partial<CloudflareTokenMinterOptions> = {}) {
  const recorder = recordingFetch(responses);
  let hold = 0;
  const minter = createCloudflareTokenMinter({
    apiToken: PARENT_TOKEN,
    parentScope: PARENT_SCOPE,
    permissionGroups: CATALOGUE,
    fetch: recorder.fetch,
    now: () => NOW_MS + hold,
    monotonicNow: () => hold,
    cleanupRetryDelayMs: 0,
    ...options,
  });
  return { minter, calls: recorder.calls, advance: (ms: number) => (hold += ms) };
}

/** One page of `GET /accounts/{id}/tokens`; `totalCount` is the whole list's count (this page's by default). */
const listPage = (tokens: { id: string; name: string }[], pageNo: number, total: number, totalCount = tokens.length) =>
  envelope(
    tokens.map((t) => ({ ...t, status: 'active', expires_on: '2026-11-28T12:10:00Z', policies: [] })),
    { result_info: { page: pageNo, per_page: 50, count: tokens.length, total_count: totalCount, total_pages: total } },
  );

async function rejection(promise: Promise<unknown>): Promise<CredentialMinterError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(CredentialMinterError);
  return error as CredentialMinterError;
}

describe('Cloudflare token minter: create', () => {
  it('POSTs exactly the scope as one policy per resource kind, named for the session, with expires_on = now + ttl', async () => {
    const { minter, calls } = minterWith();
    const minted = await minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toBe(`${BASE}/accounts/${ACCOUNT}/tokens`);
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${PARENT_TOKEN}`);
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      name: `plugfn:${SESSION}`,
      policies: [
        { effect: 'allow', permission_groups: [{ id: GROUPS.accountRead }], resources: { [`com.cloudflare.api.account.${ACCOUNT}`]: '*' } },
        {
          effect: 'allow',
          permission_groups: [{ id: GROUPS.dnsWrite }],
          resources: { [`com.cloudflare.api.account.zone.${ZONE_A}`]: '*', [`com.cloudflare.api.account.zone.${ZONE_B}`]: '*' },
        },
      ],
      expires_on: '2026-11-28T12:10:00Z',
    });
    expect(minted.secret).toBe(childToken());
    expect(minted.expiresAt.toISOString()).toBe('2026-11-28T12:10:00.000Z');
    expect(minted.revokeHandle.tokenId).toBe(TOKEN_ID);
    expect(minted.revokeHandle.name).toBe(`plugfn:${SESSION}`);
  });

  it('encodes the session under the configured prefix and scopes Workers scripts by name', async () => {
    const { minter, calls } = minterWith(undefined, { namePrefix: 'omr:' });
    await minter.mint({
      installation: INSTALLATION,
      scope: { account: ACCOUNT, permissionGroups: [GROUPS.scriptWrite], workersScripts: ['omr-build'], lifetime: 300 },
      ttl: 300,
    });
    const body = JSON.parse(calls[0]!.body!);
    expect(body.name).toBe(`omr:${SESSION}`);
    expect(body.policies).toEqual([
      { effect: 'allow', permission_groups: [{ id: GROUPS.scriptWrite }], resources: { [`com.cloudflare.edge.worker.script.${ACCOUNT}.omr-build`]: '*' } },
    ]);
  });

  it('rounds expires_on down to the second, so the token never outlives the requested ttl', async () => {
    const { minter, calls } = minterWith(undefined, { now: () => NOW_MS + 999 });
    const minted = await minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 60 });
    expect(JSON.parse(calls[0]!.body!).expires_on).toBe('2026-11-28T12:01:00Z');
    expect(minted.expiresAt.getTime()).toBeLessThanOrEqual(NOW_MS + 999 + 60_000);
  });

  it('mints the frozen snapshot isSubset returned', async () => {
    const { minter, calls } = minterWith();
    const envelope = { ...PARENT_SCOPE, permissionGroups: [GROUPS.dnsRead], zones: [ZONE_A] };
    const decision = minter.grammar.isSubset({ account: ACCOUNT, permissionGroups: [GROUPS.dnsRead], zones: [ZONE_A], lifetime: 120 }, envelope);
    expect(decision.ok).toBe(true);
    await minter.mint({ installation: INSTALLATION, scope: decision.scope!, ttl: 120 });
    expect(JSON.parse(calls[0]!.body!).policies[0].resources).toEqual({ [`com.cloudflare.api.account.zone.${ZONE_A}`]: '*' });
  });
});

describe('Cloudflare token minter: the child is a subset of the parent', () => {
  it.each([
    ['a permission group the parent lacks', { ...SCOPE, permissionGroups: [GROUPS.workersWrite] }],
    ['a script outside the parent', { account: ACCOUNT, permissionGroups: [GROUPS.scriptWrite], workersScripts: ['prod'], lifetime: 900 }],
    ['a lifetime above the parent', { ...SCOPE, lifetime: 7200 }],
    ['a zone glob', { ...SCOPE, zones: ['*'] }],
    ['zone groups without zones', { ...SCOPE, zones: [] }],
    ['zones without zone groups', { ...SCOPE, permissionGroups: [GROUPS.accountRead] }],
    ['no permission group', { account: ACCOUNT, lifetime: 900 }],
    ['a group outside the catalogue', { ...SCOPE, permissionGroups: [cfId(0xdead)] }],
  ])('refuses %s with ScopeNotGrantable before any request', async (_label, scope) => {
    const { minter, calls } = minterWith();
    await expect(minter.mint({ installation: INSTALLATION, scope, ttl: 600 })).rejects.toBeInstanceOf(ScopeNotGrantable);
    expect(calls).toHaveLength(0);
  });

  it('refuses a ttl longer than the scope lifetime', async () => {
    const { minter, calls } = minterWith();
    await expect(minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 901 })).rejects.toBeInstanceOf(ScopeNotGrantable);
    expect(calls).toHaveLength(0);
  });

  it('refuses an installation in another account or a session that cannot be a name', async () => {
    const { minter, calls } = minterWith();
    for (const installation of [{ accountId: cfId(1), sessionId: SESSION }, { accountId: ACCOUNT, sessionId: 'a b' }, { accountId: ACCOUNT, sessionId: 'x:y' }]) {
      expect((await rejection(minter.mint({ installation, scope: SCOPE, ttl: 600 }))).code).toBe('invalid_request');
    }
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['the parent token', PARENT_TOKEN],
    ['a session holding the parent token', `s.${PARENT_TOKEN}.1`],
    ['a value shaped like an API token', childToken(7)],
  ])('refuses %s as a session ID before any request, without quoting it', async (_label, sessionId) => {
    const { minter, calls } = minterWith();
    const error = await rejection(minter.mint({ installation: { accountId: ACCOUNT, sessionId }, scope: SCOPE, ttl: 600, idempotencyKey: 'k' }));
    expect(error.code).toBe('invalid_request');
    const serialized = `${error.message} ${error.stack} ${JSON.stringify(error)}`;
    expect(serialized).not.toContain(sessionId);
    expect(serialized).not.toContain(PARENT_TOKEN);
    expect(calls).toHaveLength(0);
  });
});

describe('Cloudflare token minter: expires_on is required', () => {
  it('rejects a body without expires_on, or one that is past or beyond the ttl, at run time', () => {
    const body = buildCreateTokenBody('plugfn:s', [{ effect: 'allow', permission_groups: [{ id: GROUPS.accountRead }], resources: {} }], NOW_MS + 60_000);
    expect(() => assertCreateTokenBody(body, NOW_MS, 60)).not.toThrow();
    const { expires_on: _dropped, ...withoutExpiry } = body;
    // @ts-expect-error expires_on is a required field of the create body
    const missing: CloudflareCreateTokenBody = withoutExpiry;
    expect(() => assertCreateTokenBody(missing, NOW_MS, 60)).toThrow(/expires_on/);
    expect(() => assertCreateTokenBody({ ...body, expires_on: '' }, NOW_MS, 60)).toThrow(/expires_on/);
    expect(() => assertCreateTokenBody({ ...body, expires_on: '2026-11-28T12:01:00.000Z' }, NOW_MS, 60)).toThrow(/expires_on/);
    expect(() => assertCreateTokenBody(body, NOW_MS, 59)).toThrow(/requested lifetime/);
    expect(() => assertCreateTokenBody(body, NOW_MS + 60_000, 60)).toThrow(/future/);
  });

  it('refuses a mint without a ttl before any request', async () => {
    const { minter, calls } = minterWith();
    for (const ttl of [undefined, 0, 59, 1.5, '600']) {
      expect((await rejection(minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: ttl as number }))).code).toBe('invalid_request');
    }
    expect(calls).toHaveLength(0);
  });
});

describe('Cloudflare token minter: recorded errors', () => {
  it.each([
    [401, failure(10000, 'Authentication error'), 'unauthorized', false],
    [403, failure(9109, 'Unauthorized to access requested resource'), 'forbidden', false],
    [404, failure(7003, 'Could not route to /accounts/x/tokens, perhaps your object identifier is invalid?'), 'installation_not_found', false],
    [400, failure(1001, 'Permission group is not valid for the resource'), 'scope_not_grantable', false],
    [429, failure(971, 'Please wait and consider throttling your request speed'), 'provider_unavailable', true],
    [500, failure(1000, 'Internal error'), 'provider_unavailable', true],
  ] as const)('maps POST %i to %s', async (status, body, code, retryable) => {
    const { minter } = minterWith([{ status, body }]);
    const error = await rejection(minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 }));
    expect(error.code).toBe(code);
    expect(error.status).toBe(status);
    expect(error.retryable).toBe(retryable);
    expect(error.message).toContain(String((body.errors as { code: number }[])[0]!.code));
    if (status === 400) expect(error).toBeInstanceOf(ScopeNotGrantable);
  });

  it('maps a transport failure to a retryable provider_unavailable', async () => {
    const { minter } = minterWith([{ throws: new TypeError('fetch failed') }]);
    const error = await rejection(minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 }));
    expect([error.code, error.retryable]).toEqual(['provider_unavailable', true]);
  });

  it('reports a success whose body has no token as mint_outcome_unknown', async () => {
    for (const body of ['{"success":true,"result":', envelope(null)]) {
      const { minter } = minterWith([{ status: 200, body }]);
      expect((await rejection(minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 }))).code).toBe('mint_outcome_unknown');
    }
  });

  it.each([
    ['wider policies', { policies: [{ effect: 'allow', permission_groups: [{ id: GROUPS.dnsWrite }], resources: { 'com.cloudflare.api.account.zone.*': '*' } }] }],
    ['a later expires_on', { expires_on: '2026-11-28T13:10:00Z' }],
    ['no expires_on', { expires_on: null }],
    ['another name', { name: 'plugfn:other' }],
    ['no value', { value: undefined }],
    ['a value shorter than a Cloudflare token', { value: 'test-short-child-value' }],
    ['a value with characters a Cloudflare token never has', { value: 'test child value with spaces'.padEnd(48, '.') }],
  ])('deletes a token issued with %s and fails', async (_label, overrides) => {
    const { minter, calls } = minterWith([{ echo: overrides }, { status: 200, body: envelope({ id: TOKEN_ID }) }]);
    const error = await rejection(minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 }));
    expect(error.code).toBe('provider_error');
    expect(calls[1]!.method).toBe('DELETE');
    expect(calls[1]!.url).toBe(`${BASE}/accounts/${ACCOUNT}/tokens/${TOKEN_ID}`);
  });

  it('when that delete fails, rejects with rejected_credential_not_revoked and a handle that finishes the cleanup', async () => {
    const { minter, calls } = minterWith([
      { echo: { expires_on: '2026-11-28T13:10:00Z' } },
      { status: 500 },
      { throws: new TypeError('fetch failed') },
      { status: 503 },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const error = await rejection(minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 }));
    expect(error.code).toBe('rejected_credential_not_revoked');
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(3);
    await minter.revoke(error.revokeHandle as never);
    expect(calls.at(-1)!.method).toBe('DELETE');
  });
});

describe('Cloudflare token minter: a rejected token Cloudflare could not delete', () => {
  const keyed = { installation: INSTALLATION, scope: SCOPE, ttl: 600, idempotencyKey: 'test-operation-1' };
  const denied: RecordedResponse = { status: 403, body: failure(9109, 'Unauthorized to access requested resource') };

  it('reports the later expires_on Cloudflare echoed, and holds the key until then, not the requested expiry', async () => {
    const { minter, calls, advance } = minterWith([{ echo: { expires_on: '2026-11-28T13:10:00Z' } }, denied, { echo: { id: cfId(0x71) } }]);
    const first = await rejection(minter.mint(keyed));
    expect(first.code).toBe('rejected_credential_not_revoked');
    const handle = first.revokeHandle as { expiresAt: Date | undefined };
    expect(handle.expiresAt?.toISOString()).toBe('2026-11-28T13:10:00.000Z');

    advance(15 * 60_000 + 1); // past the requested expires_on (12:10) plus the five-minute tolerance
    const repeated = await rejection(minter.mint(keyed));
    expect(repeated.code).toBe('rejected_credential_not_revoked');
    expect(repeated.revokeHandle).toBe(first.revokeHandle);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);

    advance(60 * 60_000); // past 13:10 plus the tolerance
    expect((await minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2);
  });

  it('with no readable expires_on, holds the key until a revoke confirms the delete', async () => {
    const { minter, calls, advance } = minterWith([
      { echo: { expires_on: null } },
      denied,
      { status: 200, body: envelope({ id: TOKEN_ID }) },
      { echo: { id: cfId(0x71) } },
    ]);
    const first = await rejection(minter.mint(keyed));
    expect(first.code).toBe('rejected_credential_not_revoked');
    expect((first.revokeHandle as { expiresAt: Date | undefined }).expiresAt).toBeUndefined();
    advance(48 * 60 * 60_000);
    expect((await rejection(minter.mint(keyed))).revokeHandle).toBe(first.revokeHandle);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);

    await minter.revoke(first.revokeHandle as never);
    expect((await minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
  });

  it('treats cleanup answered 200 with success: false as not deleted: the handle is returned and the key stays held', async () => {
    const unconfirmed: RecordedResponse = { status: 200, body: failure(1000, 'Internal error') };
    const { minter, calls } = minterWith([{ echo: { name: 'plugfn:other' } }, unconfirmed, unconfirmed, unconfirmed]);
    const error = await rejection(minter.mint(keyed));
    expect(error.code).toBe('rejected_credential_not_revoked');
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(3);
    expect((await rejection(minter.mint(keyed))).code).toBe('rejected_credential_not_revoked');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });
});

describe('Cloudflare token minter: revoke', () => {
  it('DELETEs the token, and resolves a repeat revoke after a confirmed delete without asking again', async () => {
    const { minter, calls } = minterWith([{ echo: {} }, { status: 200, body: envelope({ id: TOKEN_ID }) }, { status: 401, body: failure(10000, 'Authentication error') }]);
    const { revokeHandle } = await minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 });
    await minter.revoke(revokeHandle);
    await minter.revoke(revokeHandle);
    expect(calls.slice(1).map((c) => [c.method, c.url, c.headers.authorization])).toEqual([
      ['DELETE', `${BASE}/accounts/${ACCOUNT}/tokens/${TOKEN_ID}`, `Bearer ${PARENT_TOKEN}`],
    ]);
  });

  it.each([
    ['success: false', failure(1000, 'Internal error')],
    ['another token ID', envelope({ id: cfId(0x71) })],
    ['no result', envelope(null)],
    ['an unreadable body', '{"success":true'],
  ])('does not take a 2xx with %s as a confirmed delete, and the handle stays usable', async (_label, body) => {
    const { minter, calls } = minterWith([{ echo: {} }, { status: 200, body }, { status: 200, body: envelope({ id: TOKEN_ID }) }]);
    const { revokeHandle } = await minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 });
    const error = await rejection(minter.revoke(revokeHandle));
    expect([error.code, error.retryable]).toEqual(['provider_error', true]);
    await minter.revoke(revokeHandle);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE', 'DELETE']);
  });

  it.each([
    ['a route-shaped 404 (7003)', failure(7003, 'Could not route to /accounts/x/tokens/y, perhaps your object identifier is invalid?')],
    ['a bare 404', undefined],
  ])('never takes %s as a delete before expiry: revoke rejects retryably, the key stays held, and after expiry it resolves', async (_label, body) => {
    const notFound: RecordedResponse = { status: 404, body };
    const { minter, calls, advance } = minterWith([{ echo: {} }, notFound, notFound]);
    const keyed = { installation: INSTALLATION, scope: SCOPE, ttl: 600, idempotencyKey: 'key-404' };
    const { revokeHandle } = await minter.mint(keyed);
    for (let i = 0; i < 2; i++) {
      const error = await rejection(minter.revoke(revokeHandle));
      expect([error.code, error.retryable, error.status, i]).toEqual(['provider_error', true, 404, i]);
    }
    // The same key still replays the live credential: no second POST.
    expect((await minter.mint(keyed)).revokeHandle).toBe(revokeHandle);
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['POST', `${BASE}/accounts/${ACCOUNT}/tokens`],
      ['DELETE', `${BASE}/accounts/${ACCOUNT}/tokens/${TOKEN_ID}`],
      ['DELETE', `${BASE}/accounts/${ACCOUNT}/tokens/${TOKEN_ID}`],
    ]);
    // Past expires_on (12:10) plus the five-minute tolerance the token is inactive: revoke resolves with no request.
    advance(15 * 60_000);
    await minter.revoke(revokeHandle);
    expect(calls).toHaveLength(3);
  });

  it.each([
    [401, 'unauthorized', false],
    [403, 'forbidden', false],
    [500, 'provider_unavailable', true],
  ] as const)('maps DELETE %i to %s', async (status, code, retryable) => {
    const { minter } = minterWith([{ echo: {} }, { status, body: failure(9109, 'denied') }]);
    const { revokeHandle } = await minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 });
    const error = await rejection(minter.revoke(revokeHandle));
    expect([error.code, error.retryable]).toEqual([code, retryable]);
  });

  it('accepts only handles this minter returned', async () => {
    const one = minterWith();
    const other = minterWith();
    const { revokeHandle } = await one.minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 });
    await expect(other.minter.revoke(revokeHandle)).rejects.toBeInstanceOf(TypeError);
    await expect(other.minter.revoke({ ...revokeHandle } as never)).rejects.toBeInstanceOf(TypeError);
  });
});

describe('Cloudflare token minter: list', () => {
  const page = listPage;

  it('reads every page total_pages advertises, even after an empty page', async () => {
    const { minter, calls } = minterWith([
      { status: 200, body: page([], 1, 2, 1) },
      { status: 200, body: page([{ id: cfId(5), name: 'plugfn:orphan' }], 2, 2, 1) },
    ]);
    expect((await minter.list({ namePrefix: 'plugfn:' })).map((t) => t.id)).toEqual([cfId(5)]);
    expect(calls).toHaveLength(2);
  });

  it('fails when Cloudflare answers a different page than the one asked for', async () => {
    const { minter } = minterWith([
      { status: 200, body: page([{ id: cfId(1), name: 'plugfn:a' }], 1, 2) },
      { status: 200, body: page([{ id: cfId(1), name: 'plugfn:a' }], 1, 2) },
    ]);
    expect((await rejection(minter.list({ namePrefix: 'plugfn:' }))).code).toBe('provider_error');
  });

  it('pages through the account tokens and keeps those with the name prefix, each revocable', async () => {
    const { minter, calls } = minterWith(
      [
        { status: 200, body: page([{ id: cfId(1), name: 'plugfn:session-1' }, { id: cfId(2), name: 'deploy' }], 1, 2, 4) },
        { status: 200, body: page([{ id: cfId(3), name: 'plugfn:session-12' }, { id: cfId(4), name: 'plugfn:other' }], 2, 2, 4) },
        { status: 200, body: envelope({ id: cfId(3) }) },
      ],
    );
    const found = await minter.list({ namePrefix: 'plugfn:session-1' });
    expect(found.map((t) => [t.id, t.name, t.status, t.expiresAt?.toISOString()])).toEqual([
      [cfId(1), 'plugfn:session-1', 'active', '2026-11-28T12:10:00.000Z'],
      [cfId(3), 'plugfn:session-12', 'active', '2026-11-28T12:10:00.000Z'],
    ]);
    expect(calls.map((c) => c.url)).toEqual([
      `${BASE}/accounts/${ACCOUNT}/tokens?page=1&per_page=50`,
      `${BASE}/accounts/${ACCOUNT}/tokens?page=2&per_page=50`,
    ]);
    await minter.revoke(found[1]!.revokeHandle);
    expect(calls.at(-1)!.url).toBe(`${BASE}/accounts/${ACCOUNT}/tokens/${cfId(3)}`);
  });

  it('refuses a prefix outside its own, and a page it cannot read', async () => {
    const { minter, calls } = minterWith([{ status: 200, body: envelope([]) }, { status: 403, body: failure(9109, 'Unauthorized to access requested resource') }]);
    for (const namePrefix of ['', 'omr:', 'plugfn']) expect((await rejection(minter.list({ namePrefix }))).code).toBe('invalid_request');
    expect(calls).toHaveLength(0);
    expect((await rejection(minter.list({ namePrefix: 'plugfn:' }))).code).toBe('provider_error');
    expect((await rejection(minter.list({ namePrefix: 'plugfn:' }))).code).toBe('forbidden');
  });
});

describe('Cloudflare token minter: redaction', () => {
  it('never puts the parent token or a child token in an error message, cause or handle', async () => {
    const leaked = childToken(7);
    const { minter } = minterWith([
      { status: 403, body: failure(9109, `token ${PARENT_TOKEN} cannot grant ${leaked}`) },
      { throws: new TypeError(`connect failed for Bearer ${PARENT_TOKEN}`) },
      { echo: { name: 'plugfn:other' } },
      { status: 500, body: failure(1000, `boom ${childToken()}`) },
      { status: 500 },
      { status: 500 },
    ]);
    const errors = [];
    for (let i = 0; i < 3; i++) errors.push(await rejection(minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 })));
    for (const error of errors) {
      const text = `${error.message} ${String((error.cause as Error | undefined)?.message)} ${JSON.stringify(error.revokeHandle ?? null)} ${JSON.stringify(error)}`;
      expect(text).not.toContain(PARENT_TOKEN);
      expect(text).not.toContain(leaked);
      expect(text).not.toContain(childToken());
    }
    expect(errors.map((e) => e.code)).toEqual(['forbidden', 'provider_unavailable', 'rejected_credential_not_revoked']);
  });

  it('keeps only Cloudflare error codes, never its message text, in revoke, list and cleanup errors', async () => {
    const value = childToken(2);
    const echoed = failure(9109, `cannot delete ${value} with ${PARENT_TOKEN}: test-provider-detail`);
    const { minter } = minterWith([
      { echo: { value } },
      { status: 403, body: echoed },
      { status: 403, body: echoed },
      { echo: { value, name: 'plugfn:other' } },
      { status: 500, body: echoed },
      { status: 500, body: echoed },
      { status: 500, body: echoed },
    ]);
    const minted = await minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 });
    expect(minted.secret).toBe(value);
    const errors = [
      await rejection(minter.revoke(minted.revokeHandle)),
      await rejection(minter.list({ namePrefix: 'plugfn:' })),
      await rejection(minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 })),
    ];
    expect(errors.map((e) => e.code)).toEqual(['forbidden', 'forbidden', 'rejected_credential_not_revoked']);
    for (const error of errors) {
      const text = `${error.message} ${String((error.cause as Error | undefined)?.message)} ${JSON.stringify(error)}`;
      expect(text).not.toContain(value);
      expect(text).not.toContain(PARENT_TOKEN);
      expect(text).not.toContain('test-provider-detail');
    }
    // Delete and list errors keep Cloudflare's code, never its message text.
    for (const error of errors.slice(0, 2)) expect(error.message).toMatch(/— 9109$/);
  });

  it('redacts the parent token from scope errors that quote caller input', async () => {
    const { minter, calls } = minterWith();
    const scripts = [[PARENT_TOKEN], [`omr-${PARENT_TOKEN}*`]];
    for (const workersScripts of scripts) {
      const error = await rejection(
        minter.mint({ installation: INSTALLATION, scope: { account: ACCOUNT, permissionGroups: [GROUPS.scriptWrite], workersScripts, lifetime: 900 }, ttl: 600 }),
      );
      expect(error).toBeInstanceOf(ScopeNotGrantable);
      expect(`${error.message} ${JSON.stringify((error as ScopeNotGrantable).violations)}`).not.toContain(PARENT_TOKEN);
    }
    expect(calls).toHaveLength(0);
  });

  it('keeps the child token out of the handle and its JSON', async () => {
    const { minter } = minterWith();
    const minted = await minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 });
    expect(JSON.stringify(minted.revokeHandle)).not.toContain(minted.secret);
    expect(JSON.stringify(minted.revokeHandle)).not.toContain(PARENT_TOKEN);
    expect(Object.values(minted.revokeHandle)).not.toContain(minted.secret);
  });
});

describe('Cloudflare token minter: idempotency keys', () => {
  const keyed = { installation: INSTALLATION, scope: SCOPE, ttl: 600, idempotencyKey: 'test-operation-1' };

  it('shares one POST between concurrent and retried mints with the same key, and frees the key once revoked', async () => {
    const { minter, calls } = minterWith([{ echo: {} }, { status: 200, body: envelope({ id: TOKEN_ID }) }, { echo: { id: cfId(0x71) } }]);
    const [a, b] = await Promise.all([minter.mint(keyed), minter.mint(keyed)]);
    expect(b).toEqual(a);
    expect(await minter.mint(keyed)).toEqual(a);
    expect(calls).toHaveLength(1);
    expect((await rejection(minter.mint({ ...keyed, ttl: 300 }))).code).toBe('invalid_request');
    await minter.revoke(a.revokeHandle);
    const next = await minter.mint(keyed);
    expect(next.revokeHandle.tokenId).toBe(cfId(0x71));
  });

  it('replays from its own record of expires_on, not the Date the caller holds', async () => {
    const { minter, calls } = minterWith([{ echo: {} }]);
    const first = await minter.mint(keyed);
    const confirmed = first.expiresAt.getTime();
    first.expiresAt.setTime(0);
    const replay = await minter.mint(keyed);
    expect(replay).not.toBe(first);
    expect([replay.secret, replay.revokeHandle, replay.expiresAt.getTime()]).toEqual([first.secret, first.revokeHandle, confirmed]);
    expect(calls).toHaveLength(1);
  });

  it('frees the key after a 4xx, which issued nothing', async () => {
    const { minter, calls } = minterWith([{ status: 429, body: failure(971, 'slow down') }, { echo: {} }]);
    expect((await rejection(minter.mint(keyed))).code).toBe('provider_unavailable');
    await minter.mint(keyed);
    expect(calls).toHaveLength(2);
  });

  it('holds the key after a 5xx or a lost answer until the token it may have created has expired', async () => {
    const { minter, calls, advance } = minterWith([{ status: 502 }, { echo: {} }]);
    expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    advance(600_000);
    expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    expect(calls).toHaveLength(1);
    advance(5 * 60_000);
    await minter.mint(keyed);
    expect(calls).toHaveLength(2);
  });

  it('stops returning an expired credential but sends no second POST until the hold ends', async () => {
    const { minter, calls, advance } = minterWith([{ echo: {} }, { echo: { id: cfId(0x71) } }]);
    await minter.mint(keyed);
    advance(600_000);
    const error = await rejection(minter.mint(keyed));
    expect([error.code, error.retryable]).toEqual(['provider_unavailable', true]);
    expect(calls).toHaveLength(1);
    advance(5 * 60_000);
    expect((await minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
  });

  it('times out a POST that never answers: unkeyed it is retryable, keyed it holds the key as mint_outcome_unknown', async () => {
    vi.useFakeTimers({ now: NOW_MS });
    try {
      const { minter, calls } = minterWith([{ hang: true }, { hang: true }]);
      const unkeyed = rejection(minter.mint({ ...keyed, idempotencyKey: undefined }));
      await vi.advanceTimersByTimeAsync(30_000);
      expect([(await unkeyed).code, (await unkeyed).retryable]).toEqual(['provider_unavailable', true]);

      const first = rejection(minter.mint(keyed));
      const second = rejection(minter.mint(keyed));
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await first).code).toBe('mint_outcome_unknown');
      expect((await second).code).toBe('mint_outcome_unknown');
      expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Cloudflare token minter: round-2 invariants', () => {
  const keyed = { installation: INSTALLATION, scope: SCOPE, ttl: 600, idempotencyKey: 'test-operation-1' };
  const posts = (calls: { method: string }[]) => calls.filter((c) => c.method === 'POST');

  it('never quotes a provider-supplied page field from list, nor a 404 message from a revoke', async () => {
    const odd = envelope([], { result_info: { page: PARENT_TOKEN, per_page: 50, total_pages: 1 } });
    const { minter } = minterWith([{ status: 200, body: odd }, { echo: {} }, { status: 404, body: failure(7003, `no route for ${PARENT_TOKEN}`) }]);
    const listError = await rejection(minter.list({ namePrefix: 'plugfn:' }));
    const { revokeHandle } = await minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 });
    const revokeError = await rejection(minter.revoke(revokeHandle));
    for (const error of [listError, revokeError]) {
      expect(error.code).toBe('provider_error');
      expect(`${error.message} ${JSON.stringify(error)}`).not.toContain(PARENT_TOKEN);
    }
  });

  it('never quotes a catalogue key or scope field holding the parent token', async () => {
    const thrown = (() => {
      try {
        createCloudflareTokenMinter({ apiToken: PARENT_TOKEN, parentScope: PARENT_SCOPE, permissionGroups: { ...CATALOGUE, [PARENT_TOKEN]: { access: 'read', resource: 'account' } } });
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).not.toContain(PARENT_TOKEN);

    const { minter, calls } = minterWith();
    const error = await rejection(minter.mint({ installation: INSTALLATION, scope: { ...SCOPE, [PARENT_TOKEN]: [] } as never, ttl: 600 }));
    expect(error).toBeInstanceOf(ScopeNotGrantable);
    expect(`${error.message} ${JSON.stringify((error as ScopeNotGrantable).violations)}`).not.toContain(PARENT_TOKEN);
    expect(calls).toHaveLength(0);
  });

  it('fails a list whose later page changes total_pages from page 1, or omits its page number', async () => {
    const { minter, calls } = minterWith([
      { status: 200, body: listPage([{ id: cfId(1), name: 'plugfn:a' }], 1, 3) },
      { status: 200, body: listPage([{ id: cfId(2), name: 'plugfn:b' }], 2, 1) },
      { status: 200, body: envelope([], { result_info: { per_page: 50, total_pages: 1 } }) },
    ]);
    expect((await rejection(minter.list({ namePrefix: 'plugfn:' }))).code).toBe('provider_error');
    expect(calls).toHaveLength(2);
    expect((await rejection(minter.list({ namePrefix: 'plugfn:' }))).code).toBe('provider_error');
  });

  it('holds the key before cleanup starts: a same-key mint during a stalled cleanup past the requested hold sends no POST', async () => {
    const stalled = gate();
    // The rejected token reports a later expires_on (13:10), so it may be live past the requested hold.
    const { minter, calls, advance } = minterWith([
      { echo: { name: 'plugfn:other', expires_on: '2026-11-28T13:10:00Z' } },
      { after: stalled.opened, then: { status: 200, body: envelope({ id: TOKEN_ID }) } },
      { echo: { id: cfId(0x71) } },
    ]);
    const first = rejection(minter.mint(keyed));
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']));
    advance(15 * 60_000 + 1); // past the requested expires_on (12:10) plus the five-minute tolerance
    expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    expect(posts(calls)).toHaveLength(1);
    stalled.open();
    expect((await first).code).toBe('provider_error');
    expect((await minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
  });

  it('never returns a token a revoke deleted while its keyed POST was in flight, to the mint or a same-key join', async () => {
    const posted = gate();
    const { minter, calls } = minterWith([
      { after: posted.opened, then: { echo: {} } },
      { status: 200, body: listPage([{ id: TOKEN_ID, name: `plugfn:${SESSION}` }], 1, 1) },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
      { echo: { id: cfId(0x71) } },
    ]);
    const first = rejection(minter.mint(keyed));
    const joined = rejection(minter.mint(keyed));
    const [listed] = await minter.list({ namePrefix: `plugfn:${SESSION}` });
    await minter.revoke(listed!.revokeHandle);
    posted.open();
    for (const error of [await first, await joined]) expect([error.code, error.retryable]).toEqual(['provider_unavailable', true]);
    expect((await minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE', 'POST']);
  });

  it('resolves a revoke of another handle for a token already confirmed deleted without a request', async () => {
    const { minter, calls } = minterWith([
      { echo: {} },
      { status: 200, body: listPage([{ id: TOKEN_ID, name: `plugfn:${SESSION}` }], 1, 1) },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const minted = await minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 });
    const [listed] = await minter.list({ namePrefix: `plugfn:${SESSION}` });
    await minter.revoke(listed!.revokeHandle);
    await minter.revoke(minted.revokeHandle);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE']);
  });

  it('resolves a revoke whose delete failed when a concurrent revoke of another handle confirmed it', async () => {
    const denied = gate();
    const { minter, calls } = minterWith([
      { echo: {} },
      { status: 200, body: listPage([{ id: TOKEN_ID, name: `plugfn:${SESSION}` }], 1, 1) },
      { after: denied.opened, then: { status: 403, body: failure(9109, 'Unauthorized to access requested resource') } },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const minted = await minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 });
    const [listed] = await minter.list({ namePrefix: `plugfn:${SESSION}` });
    const first = minter.revoke(minted.revokeHandle);
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE']));
    await minter.revoke(listed!.revokeHandle);
    denied.open();
    await expect(first).resolves.toBeUndefined();
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE', 'DELETE']);
  });

  it('keeps its deadlines when fetch ignores the abort signal and never settles', async () => {
    const { minter, calls } = minterWith([
      { status: 200, body: listPage([{ id: TOKEN_ID, name: `plugfn:${SESSION}` }], 1, 1) },
      { never: true },
      { never: true },
      { never: true },
      { never: true },
    ]);
    const [listed] = await minter.list({ namePrefix: 'plugfn:' });
    vi.useFakeTimers({ now: NOW_MS });
    try {
      const unkeyed = rejection(minter.mint({ ...keyed, idempotencyKey: undefined }));
      const first = rejection(minter.mint(keyed));
      const revoking = rejection(minter.revoke(listed!.revokeHandle));
      const listing = rejection(minter.list({ namePrefix: 'plugfn:' }));
      await vi.advanceTimersByTimeAsync(10_000);
      for (const error of [await revoking, await listing]) expect([error.code, error.retryable]).toEqual(['provider_unavailable', true]);
      await vi.advanceTimersByTimeAsync(20_000);
      expect([(await unkeyed).code, (await unkeyed).retryable]).toEqual(['provider_unavailable', true]);
      expect((await first).code).toBe('mint_outcome_unknown');
      expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
      expect(posts(calls)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Cloudflare token minter: round-3 invariants', () => {
  const keyed = { installation: INSTALLATION, scope: SCOPE, ttl: 600, idempotencyKey: 'test-operation-1' };
  const posts = (calls: { method: string }[]) => calls.filter((c) => c.method === 'POST');
  /** `n` listed tokens with IDs `from`, `from + 1`, … */
  const tokens = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: cfId(from + i), name: `plugfn:s${from + i}` }));

  it('fails list() when total_count changes between pages or the pages do not hold total_count tokens', async () => {
    const { minter } = minterWith([
      // A token was created between the pages: page 2 holds the 51st token and says there are 52.
      { status: 200, body: listPage(tokens(1, 50), 1, 2, 51) },
      { status: 200, body: listPage(tokens(52, 1), 2, 2, 52) },
      { status: 200, body: listPage(tokens(1, 50), 1, 2, 52) },
      { status: 200, body: listPage(tokens(52, 1), 2, 2, 52) },
      { status: 200, body: envelope([], { result_info: { page: 1, per_page: 50, total_pages: 1 } }) },
    ]);
    for (let i = 0; i < 2; i++) {
      const error = await rejection(minter.list({ namePrefix: 'plugfn:' }));
      expect([error.code, error.retryable, i]).toEqual(['provider_error', true, i]);
    }
    expect((await rejection(minter.list({ namePrefix: 'plugfn:' }))).code).toBe('provider_error');
  });

  it('frees the key when a revoke deletes a rejected token whose own cleanup then fails, whatever the order', async () => {
    const cleanup = gate();
    const { minter, calls } = minterWith([
      { echo: { expires_on: null } },
      { after: cleanup.opened, then: { status: 403, body: failure(9109, 'denied') } },
      { status: 200, body: listPage([{ id: TOKEN_ID, name: `plugfn:${SESSION}` }], 1, 1) },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
      { echo: { id: cfId(0x71) } },
    ]);
    const first = rejection(minter.mint(keyed));
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']));
    const [listed] = await minter.list({ namePrefix: `plugfn:${SESSION}` });
    await minter.revoke(listed!.revokeHandle);
    cleanup.open();
    const error = await first;
    expect([error.code, error.revokeHandle]).toEqual(['provider_error', undefined]);
    expect((await minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
    expect(posts(calls)).toHaveLength(2);
  });

  it('frees a key whose mint never settles once the requested expiry plus tolerance and the join wait have passed', async () => {
    const { minter, calls, advance } = minterWith([{ never: true }, { echo: { id: cfId(0x71) } }]);
    vi.useFakeTimers({ now: NOW_MS });
    try {
      // As on Workers when the invocation that sent the POST ended: its deadline timer never fires.
      minter.mint(keyed).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      advance(5 * 60_000);
      const early = rejection(minter.mint(keyed));
      await vi.advanceTimersByTimeAsync(0);
      expect((await early).code).toBe('mint_outcome_unknown');
      expect(posts(calls)).toHaveLength(1);
      advance(10 * 60_000); // now past the requested expires_on (12:10) plus the five-minute tolerance
      expect((await minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
      expect(posts(calls)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a returned child value out of scope violations and out of transport failures of revoke and list', async () => {
    const { minter } = minterWith();
    const { secret } = await minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 });
    const scopeError = await rejection(
      minter.mint({ installation: INSTALLATION, scope: { account: ACCOUNT, permissionGroups: [GROUPS.scriptWrite], workersScripts: [secret], lifetime: 900 }, ttl: 600 }),
    );
    expect(scopeError).toBeInstanceOf(ScopeNotGrantable);
    expect(`${scopeError.message} ${JSON.stringify((scopeError as ScopeNotGrantable).violations)}`).not.toContain(secret);

    // A fetch wrapper that puts the child value into the errors it throws.
    const value = childToken(2);
    const echoed = (): TypeError => new TypeError(`request failed for ${value}`, { cause: { code: 'ECONNRESET' } });
    const { minter: short } = minterWith([{ echo: { value } }, { throws: echoed() }, { throws: echoed() }]);
    const minted = await short.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 });
    expect(minted.secret).toBe(value);
    const errors = [await rejection(short.list({ namePrefix: 'plugfn:' })), await rejection(short.revoke(minted.revokeHandle))];
    for (const error of errors) {
      expect([error.code, error.retryable]).toEqual(['provider_unavailable', true]);
      const cause = error.cause as Error;
      expect(`${error.message} ${error.stack} ${cause.name} ${cause.message} ${cause.stack} ${JSON.stringify(error)}`).not.toContain(value);
    }
    expect([(errors[0]!.cause as Error).name, (errors[0]!.cause as Error).message]).toEqual(['TypeError', 'the request failed (ECONNRESET)']);
  });

  it('treats a body whose reader cannot be acquired, or an answer without a status, as unreadable', async () => {
    const locked = (body: unknown, status = 200): Response => {
      const response = new Response(JSON.stringify(body), { status });
      response.body!.getReader();
      return response;
    };
    const queue: (() => unknown)[] = [
      () => locked(envelope({ id: TOKEN_ID })),
      () => ({}),
      () => locked(listPage([], 1, 1)),
    ];
    const calls: string[] = [];
    const fetchFake = (async (_input: unknown, init?: RequestInit) => {
      calls.push(init?.method ?? 'GET');
      return queue.shift()!();
    }) as typeof fetch;
    const { minter } = minterWith(undefined, { fetch: fetchFake });
    expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    const unkeyed = await rejection(minter.mint({ ...keyed, idempotencyKey: undefined }));
    expect([unkeyed.code, unkeyed.retryable]).toEqual(['provider_unavailable', true]);
    expect((await rejection(minter.list({ namePrefix: 'plugfn:' }))).code).toBe('provider_error');
    expect(calls).toEqual(['POST', 'POST', 'GET']);
  });
});

describe('Cloudflare token minter: round-4 invariants', () => {
  const keyed = { installation: INSTALLATION, scope: SCOPE, ttl: 600, idempotencyKey: 'test-operation-1' };
  const posts = (calls: { method: string }[]) => calls.filter((c) => c.method === 'POST');

  it('never quotes caller input in scope violations: each keeps its code and dimension, with fixed text and no item', async () => {
    const { minter, calls } = minterWith();
    const outside = 'test-outside-script';
    const error = await rejection(
      minter.mint({ installation: INSTALLATION, scope: { account: ACCOUNT, permissionGroups: [GROUPS.scriptWrite], workersScripts: [outside], lifetime: 900 }, ttl: 600 }),
    );
    expect(error).toBeInstanceOf(ScopeNotGrantable);
    const { violations } = error as ScopeNotGrantable;
    expect(violations.length).toBeGreaterThan(0);
    for (const v of violations) {
      expect([v.code, v.dimension, v.item]).toEqual(['not_in_envelope', 'workersScripts', undefined]);
      expect(v.message).toBe('The requested workersScripts names an item outside the parent token’s scope');
      expect(Object.isFrozen(v)).toBe(true);
    }
    expect(`${error.message} ${JSON.stringify(violations)} ${JSON.stringify(error)}`).not.toContain(outside);

    const malformed = await rejection(minter.mint({ installation: INSTALLATION, scope: { ...SCOPE, zones: [`bad zone ${outside}`] }, ttl: 600 }));
    expect(`${malformed.message} ${JSON.stringify((malformed as ScopeNotGrantable).violations)} ${JSON.stringify(malformed)}`).not.toContain(outside);
    expect(calls).toHaveLength(0);
  });

  it('refuses a short child value: the token is deleted, and the value appears in no error even when the delete fails', async () => {
    const value = 'test-short-child-value';
    const echoed = failure(9109, `cannot delete ${value}`);
    const { minter, calls } = minterWith([{ echo: { value } }, { status: 403, body: echoed }]);
    const error = await rejection(minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 }));
    expect(error.code).toBe('rejected_credential_not_revoked');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']);
    expect(`${error.message} ${error.stack} ${JSON.stringify(error)} ${JSON.stringify(error.revokeHandle)}`).not.toContain(value);
  });

  it('frees a key once its token is confirmed deleted while its cleanup is still pending, and a late cleanup leaves the newer key alone', async () => {
    const cleanup = gate();
    const { minter, calls } = minterWith([
      // No readable expires_on: the key is held until a confirmed delete.
      { echo: { expires_on: null } },
      { after: cleanup.opened, then: { status: 403, body: failure(9109, 'denied') } },
      { status: 200, body: listPage([{ id: TOKEN_ID, name: `plugfn:${SESSION}` }], 1, 1) },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
      { echo: { id: cfId(0x71) } },
    ]);
    const first = rejection(minter.mint(keyed));
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']));
    const [listed] = await minter.list({ namePrefix: `plugfn:${SESSION}` });
    await minter.revoke(listed!.revokeHandle);

    // The first mint's cleanup has not settled (as when its Worker invocation ended), and no clock has moved.
    const second = minter.mint(keyed);
    await vi.waitFor(() => expect(posts(calls)).toHaveLength(2));
    const credential = await second;
    expect(credential.revokeHandle.tokenId).toBe(cfId(0x71));

    cleanup.open();
    expect((await first).code).toBe('provider_error');
    expect(await minter.mint(keyed)).toEqual(credential);
    expect(posts(calls)).toHaveLength(2);
  });

  it('raises the hold to a later expires_on even when the answer has no readable token ID', async () => {
    const { minter, calls, advance } = minterWith([{ echo: { id: null, expires_on: '2026-11-28T13:10:00Z' } }, { echo: { id: cfId(0x71) } }]);
    expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    advance(15 * 60_000 + 1); // past the requested expires_on (12:10) plus the five-minute tolerance
    expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    expect(posts(calls)).toHaveLength(1);
    advance(60 * 60_000); // past 13:10 plus the tolerance
    expect((await minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
    expect(posts(calls)).toHaveLength(2);
  });

  it('holds the key until a confirmed delete when the answer has neither a readable token ID nor a readable expires_on', async () => {
    const { minter, calls, advance } = minterWith([{ echo: { id: null, expires_on: null } }, { echo: { id: cfId(0x71) } }]);
    expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    advance(15 * 60_000 + 1); // past the requested expires_on (12:10) plus the five-minute tolerance: not assumed
    expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    advance(2 * 86_400_000); // two days later
    expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    expect(posts(calls)).toHaveLength(1);
  });

  it('keeps the requested hold when the answer has no readable result at all', async () => {
    const { minter, calls, advance } = minterWith([{ status: 200, body: 'not json' }, { echo: { id: cfId(0x71) } }]);
    expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    advance(15 * 60_000 - 1);
    expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    expect(posts(calls)).toHaveLength(1);
    advance(2); // past the requested expires_on plus the tolerance
    expect((await minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
    expect(posts(calls)).toHaveLength(2);
  });

  it('deletes a token whose expires_on passed before its answer arrived, instead of returning it', async () => {
    const answer = gate();
    const { minter, calls, advance } = minterWith([{ after: answer.opened, then: { echo: {} } }, { status: 200, body: envelope({ id: TOKEN_ID }) }]);
    const pending = rejection(minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 }));
    await vi.waitFor(() => expect(posts(calls)).toHaveLength(1));
    advance(10 * 60_000); // the clock reaches the requested expires_on (12:10)
    answer.open();
    expect((await pending).code).toBe('provider_error');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']);
  });
});

describe('Cloudflare token minter: one key state and one token state', () => {
  const keyed = { installation: INSTALLATION, scope: SCOPE, ttl: 600, idempotencyKey: 'test-operation-reset' };
  const posts = (calls: { method: string }[]) => calls.filter((c) => c.method === 'POST');
  const later = '2026-11-28T13:10:00Z';
  const denied = { status: 403, body: failure(9109, 'Unauthorized to access requested resource') };
  const pastRequestedHold = 15 * 60_000 + 1; // the requested expires_on (12:10) plus the five-minute tolerance
  const pastLaterHold = 75 * 60_000; // the reported expires_on (13:10) plus the tolerance

  it('reads a 4xx answer that names a token: deletes it, and holds the key while that fails', async () => {
    const { minter, calls, advance } = minterWith([{ echo: { expires_on: null }, status: 429 }, denied, { echo: { id: cfId(0x71) } }]);
    expect((await rejection(minter.mint(keyed))).code).toBe('rejected_credential_not_revoked');
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['POST', `${BASE}/accounts/${ACCOUNT}/tokens`],
      ['DELETE', `${BASE}/accounts/${ACCOUNT}/tokens/${TOKEN_ID}`],
    ]);
    advance(pastRequestedHold);
    expect((await rejection(minter.mint(keyed))).code).toBe('rejected_credential_not_revoked');
    advance(2 * 86_400_000);
    expect((await rejection(minter.mint(keyed))).code).toBe('rejected_credential_not_revoked');
    expect(posts(calls)).toHaveLength(1);
  });

  it('holds the key after a 5xx with a readable result to its reported expires_on, or with none until a confirmed delete', async () => {
    const reported = minterWith([{ status: 503, body: envelope({ id: null, expires_on: later }) }, { echo: { id: cfId(0x71) } }]);
    expect((await rejection(reported.minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    reported.advance(pastRequestedHold);
    expect((await rejection(reported.minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    reported.advance(pastLaterHold - pastRequestedHold - 1);
    expect((await rejection(reported.minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    expect(posts(reported.calls)).toHaveLength(1);
    reported.advance(1);
    expect((await reported.minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));

    const none = minterWith([{ status: 503, body: envelope({ id: null, expires_on: null }) }, { echo: { id: cfId(0x71) } }]);
    expect((await rejection(none.minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    none.advance(2 * 86_400_000);
    expect((await rejection(none.minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    expect(posts(none.calls)).toHaveLength(1);
  });

  it('deletes a token a 5xx names: a confirmed delete frees the key, a failed one holds it to the reported expires_on', async () => {
    const issued = { status: 500, body: envelope({ id: TOKEN_ID, value: childToken(), expires_on: later }) };
    const confirmed = minterWith([issued, { status: 200, body: envelope({ id: TOKEN_ID }) }, { echo: { id: cfId(0x71) } }]);
    expect((await rejection(confirmed.minter.mint(keyed))).code).toBe('provider_error');
    expect((await confirmed.minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
    expect(confirmed.calls.map((c) => c.method)).toEqual(['POST', 'DELETE', 'POST']);

    const failed = minterWith([issued, denied, { echo: { id: cfId(0x71) } }]);
    const error = await rejection(failed.minter.mint(keyed));
    expect(error.code).toBe('rejected_credential_not_revoked');
    expect((error.revokeHandle as { expiresAt: Date | undefined }).expiresAt?.toISOString()).toBe('2026-11-28T13:10:00.000Z');
    expect(JSON.stringify(error)).not.toContain(childToken());
    failed.advance(pastRequestedHold);
    expect((await rejection(failed.minter.mint(keyed))).code).toBe('rejected_credential_not_revoked');
    failed.advance(pastLaterHold - pastRequestedHold);
    expect((await failed.minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
    expect(posts(failed.calls)).toHaveLength(2);
  });

  it('still frees the key at once after a 4xx error envelope with no result, keeping its refusal', async () => {
    const { minter, calls } = minterWith([{ status: 400, body: failure(1001, 'Invalid policy') }, { echo: {} }]);
    expect(await minter.mint(keyed).catch((e: unknown) => e)).toBeInstanceOf(ScopeNotGrantable);
    await minter.mint(keyed);
    expect(posts(calls)).toHaveLength(2);
  });

  it.each<[string, RecordedResponse]>([
    ['403', denied],
    ['503', { status: 503 }],
    ['a fetch that never settles', { never: true }],
  ])('resolves a revoke past the token’s expires_on plus the tolerance (DELETE answer: %s)', async (_label, deleteAnswer) => {
    const { minter, calls, advance } = minterWith([{ echo: {} }, deleteAnswer]);
    const minted = await minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 });
    advance(pastRequestedHold);
    await expect(minter.revoke(minted.revokeHandle)).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it('resolves a revoke of a listed token past its expires_on plus the tolerance', async () => {
    const { minter, advance } = minterWith([{ status: 200, body: listPage([{ id: TOKEN_ID, name: `plugfn:${SESSION}` }], 1, 1) }, denied]);
    advance(pastRequestedHold);
    const [listed] = await minter.list({ namePrefix: 'plugfn:' });
    await expect(minter.revoke(listed!.revokeHandle)).resolves.toBeUndefined();
  });

  it('keeps a confirmed delete on every handle for the token, however long ago it was confirmed', async () => {
    const noExpiry = envelope([{ id: TOKEN_ID, name: `plugfn:${SESSION}`, status: 'active', policies: [] }], {
      result_info: { page: 1, per_page: 50, count: 1, total_count: 1, total_pages: 1 },
    });
    const { minter, calls, advance } = minterWith([{ echo: {} }, { status: 200, body: noExpiry }, { status: 200, body: envelope({ id: TOKEN_ID }) }, denied]);
    const minted = await minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 });
    const [listed] = await minter.list({ namePrefix: 'plugfn:' });
    await minter.revoke(listed!.revokeHandle);
    advance(2 * 86_400_000); // past any retention of deletion records; the listing reported no expiry
    await expect(minter.revoke(minted.revokeHandle)).resolves.toBeUndefined();
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE']);
  });

  it('still rejects a revoke of a token with no readable expiry whose delete fails, and keeps its key held', async () => {
    const { minter, calls, advance } = minterWith([{ echo: { expires_on: null } }, denied, denied, { echo: { id: cfId(0x71) } }]);
    const error = await rejection(minter.mint(keyed));
    expect([error.code, (error.revokeHandle as { expiresAt: Date | undefined }).expiresAt]).toEqual(['rejected_credential_not_revoked', undefined]);
    advance(2 * 86_400_000);
    expect((await rejection(minter.revoke(error.revokeHandle as never))).code).toBe('forbidden');
    expect((await rejection(minter.mint(keyed))).code).toBe('rejected_credential_not_revoked');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE', 'DELETE']);
  });

  it('gives each concurrent same-key caller its own expiresAt', async () => {
    const { minter, calls } = minterWith([{ echo: {} }]);
    const [a, b] = await Promise.all([minter.mint(keyed), minter.mint(keyed)]);
    expect(a.expiresAt).not.toBe(b.expiresAt);
    a.expiresAt.setTime(0);
    expect(b.expiresAt.toISOString()).toBe('2026-11-28T12:10:00.000Z');
    expect(b.revokeHandle).toBe(a.revokeHandle);
    expect(calls).toHaveLength(1);
  });
});

describe('Cloudflare token minter: evidence from answers and listings', () => {
  const keyed = { installation: INSTALLATION, scope: SCOPE, ttl: 600, idempotencyKey: 'test-operation-evidence' };
  const posts = (calls: { method: string }[]) => calls.filter((c) => c.method === 'POST');
  const denied = { status: 403, body: failure(9109, 'Unauthorized to access requested resource') };
  const pastRequestedHold = 15 * 60_000 + 1; // the requested expires_on (12:10) plus the five-minute tolerance
  /** A one-token listing of the minted token, with the given `expires_on` and status. */
  const listing = (expiresOn: string | null, status = 'active') =>
    envelope([{ id: TOKEN_ID, name: `plugfn:${SESSION}`, status, expires_on: expiresOn, policies: [] }], {
      result_info: { page: 1, per_page: 50, count: 1, total_count: 1, total_pages: 1 },
    });

  it.each<[number, string, unknown]>([
    [400, 'a short value', 'test-short-child-value'],
    [500, 'a short value', 'test-short-child-value'],
    [400, 'a value that is not a string', { token: 'test-short-child-value' }],
  ])('keeps what a %i create answer names as %s, and echoes, out of the error', async (status, _label, value) => {
    const echoed = 'test-short-child-value';
    const body = { success: false, errors: [{ code: 1000, message: `rejected token ${echoed}` }], messages: [], result: { value } };
    const { minter } = minterWith([{ status, body }]);
    const error = await rejection(minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 }));
    expect(error.status).toBe(status);
    expect(error.message).toContain('1000');
    for (const text of [error.message, String(error.stack), JSON.stringify(error)]) expect(text).not.toContain(echoed);
  });

  it('keeps a token state indexed while its expiry is unknown, so a later listing reaches the key and the old handle', async () => {
    const { minter, calls, advance } = minterWith([
      { echo: { expires_on: null } },
      denied,
      { status: 200, body: listing(null) },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
      { echo: { id: cfId(0x71) } },
    ]);
    const error = await rejection(minter.mint(keyed));
    expect(error.code).toBe('rejected_credential_not_revoked');
    advance(25 * 3_600_000); // longer than a child token's longest lifetime, with no list meanwhile
    const [listed] = await minter.list({ namePrefix: 'plugfn:' });
    await minter.revoke(listed!.revokeHandle);
    await minter.revoke(error.revokeHandle as never);
    expect((await minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE', 'GET', 'DELETE', 'POST']);
  });

  it('extends a key hold to a later expires_on a listing reports for its token', async () => {
    const { minter, calls, advance } = minterWith([{ echo: {} }, { status: 200, body: listing('2026-11-28T13:10:00Z') }, { echo: { id: cfId(0x71) } }]);
    await minter.mint(keyed);
    await minter.list({ namePrefix: 'plugfn:' });
    advance(pastRequestedHold);
    const error = await rejection(minter.mint(keyed));
    expect([error.code, error.retryable]).toEqual(['provider_unavailable', true]);
    expect(posts(calls)).toHaveLength(1);
    advance(60 * 60_000); // past 13:10 plus the tolerance
    expect((await minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
  });

  it('holds a key while a listing reports no expiry for its token', async () => {
    const { minter, calls, advance } = minterWith([{ echo: {} }, { status: 200, body: listing(null) }, { echo: { id: cfId(0x71) } }]);
    await minter.mint(keyed);
    await minter.list({ namePrefix: 'plugfn:' });
    for (const ms of [pastRequestedHold, 2 * 86_400_000]) {
      advance(ms);
      expect((await rejection(minter.mint(keyed))).code).toBe('provider_unavailable');
    }
    expect(posts(calls)).toHaveLength(1);
  });

  it('takes a 4xx whose result object names other fields as evidence: the key stays held', async () => {
    const body = { success: true, errors: [], messages: [], result: { name: `plugfn:${SESSION}`, status: 'active' } };
    const { minter, calls, advance } = minterWith([{ status: 429, body }, { echo: { id: cfId(0x71) } }]);
    expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    for (const ms of [pastRequestedHold, 2 * 86_400_000]) {
      advance(ms);
      expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    }
    expect(posts(calls)).toHaveLength(1);
  });

  it.each([
    ['an empty result object', {}],
    ['no result', undefined],
  ])('still frees the key at once after a 4xx with %s', async (_label, result) => {
    const body = { success: false, errors: [{ code: 1000, message: 'refused' }], messages: [], ...(result === undefined ? {} : { result }) };
    const { minter, calls } = minterWith([{ status: 429, body }, { echo: { id: cfId(0x71) } }]);
    expect((await rejection(minter.mint(keyed))).code).toBe('provider_unavailable');
    expect((await minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
    expect(posts(calls)).toHaveLength(2);
  });

  it('reports a listed status outside active, disabled and expired as unknown', async () => {
    const { minter } = minterWith([{ status: 200, body: listing('2026-11-28T12:10:00Z', `held-by-${PARENT_TOKEN}`) }]);
    const [listed] = await minter.list({ namePrefix: 'plugfn:' });
    expect(listed!.status).toBe('unknown');
  });
});

describe('Cloudflare token minter: listing evidence, codes-only create errors and guarded input', () => {
  const keyed = { installation: INSTALLATION, scope: SCOPE, ttl: 600, idempotencyKey: 'test-operation-round-9' };
  const posts = (calls: { method: string }[]) => calls.filter((c) => c.method === 'POST');
  const requestedHold = 15 * 60_000; // the requested expires_on (12:10) plus the five-minute tolerance
  /** A one-token listing of the minted token (named for SESSION) with the given `expires_on`. */
  const listing = (expiresOn: string | null) =>
    envelope([{ id: TOKEN_ID, name: `plugfn:${SESSION}`, status: 'active', expires_on: expiresOn, policies: [] }], {
      result_info: { page: 1, per_page: 50, count: 1, total_count: 1, total_pages: 1 },
    });
  /** A getter that throws an error quoting the parent token. */
  const throwing = (target: object, key: string) =>
    Object.defineProperty(target, key, {
      enumerable: true,
      get() {
        throw new Error(`boom ${PARENT_TOKEN}`);
      },
    });

  it.each<[string, string | null]>([
    ['a later expires_on', '2026-11-28T13:10:00Z'],
    ['no expires_on', null],
  ])('extends a held key and its handles when a list with another prefix reports %s for its token', async (_label, expiresOn) => {
    const { minter, calls, advance } = minterWith([{ echo: {} }, { status: 200, body: listing(expiresOn) }, { status: 503, body: failure(1000, 'unavailable') }]);
    const minted = await minter.mint(keyed);
    expect(await minter.list({ namePrefix: 'plugfn:session-2' })).toEqual([]);
    advance(requestedHold + 1);
    expect((await rejection(minter.mint(keyed))).code).toBe('provider_unavailable');
    expect(posts(calls)).toHaveLength(1);
    // The token may still be live, so a revoke of the mint's handle still asks Cloudflare.
    expect((await rejection(minter.revoke(minted.revokeHandle))).code).toBe('provider_unavailable');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE']);
  });

  it('keeps the token state a held key names after the wall clock passes its expiry, so a listed handle frees the key', async () => {
    let wall = 0;
    const { minter, calls } = minterWith(
      [{ echo: {} }, { status: 200, body: listing('2026-11-28T13:10:00Z') }, { status: 200, body: envelope({ id: TOKEN_ID }) }, { echo: { id: cfId(0x71) } }],
      { now: () => NOW_MS + wall },
    );
    const minted = await minter.mint(keyed);
    wall = requestedHold + 60_000; // only the wall clock moves: the key is still held on the hold clock
    const [listed] = await minter.list({ namePrefix: 'plugfn:' });
    await minter.revoke(listed!.revokeHandle);
    await minter.revoke(minted.revokeHandle);
    expect((await minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE', 'POST']);
  });

  it.each<[string, number, unknown, boolean]>([
    ['a 400 with a null result', 400, null, false],
    ['a 400 with an array result', 400, ['test-short-child-value'], false],
    ['a 500 with no result', 500, undefined, true],
  ])('shows only Cloudflare error codes for %s, never an echoed value', async (_label, status, result, omit) => {
    const echoed = 'test-short-child-value';
    const body = { success: false, errors: [{ code: 1001, message: `rejected token ${echoed}` }], messages: [], ...(omit ? {} : { result }) };
    const { minter } = minterWith([{ status, body }]);
    const error = await minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 }).then(
      () => undefined,
      (e: unknown) => e as Error & { status?: number },
    );
    expect(error).toBeInstanceOf(Error);
    expect(error!.status).toBe(status);
    expect(error!.message).toContain('1001');
    for (const text of [error!.message, String(error!.stack), JSON.stringify(error)]) expect(text).not.toContain(echoed);
  });

  it('redacts a listed name holding the parent token or a token-shaped run, and still revokes by ID', async () => {
    const shaped = `test-${'x'.repeat(40)}`;
    const names = [`plugfn:${PARENT_TOKEN}`, `plugfn:${shaped}`];
    const ids = [cfId(0x81), cfId(0x82)];
    const { minter, calls } = minterWith([
      { status: 200, body: listPage(names.map((name, i) => ({ id: ids[i]!, name })), 1, 1) },
      { status: 200, body: envelope({ id: ids[0] }) },
      { status: 200, body: envelope({ id: ids[1] }) },
    ]);
    const listed = await minter.list({ namePrefix: 'plugfn:' });
    expect(listed.map((l) => l.id)).toEqual(ids);
    for (const entry of listed) {
      for (const text of [entry.name, entry.revokeHandle.name, JSON.stringify(entry.revokeHandle), JSON.stringify(entry)]) {
        expect(text).not.toContain(PARENT_TOKEN);
        expect(text).not.toContain(shaped);
      }
      expect(entry.name.startsWith('plugfn:')).toBe(true);
      await minter.revoke(entry.revokeHandle);
    }
    expect(calls.slice(1).map((c) => c.url)).toEqual(ids.map((id) => `${BASE}/accounts/${ACCOUNT}/tokens/${id}`));
  });

  it.each<[string, (minter: ReturnType<typeof minterWith>['minter']) => Promise<unknown>]>([
    ['request.scope', (minter) => minter.mint(throwing({ installation: INSTALLATION, ttl: 600 }, 'scope') as never)],
    ['installation.sessionId', (minter) => minter.mint({ installation: throwing({ accountId: ACCOUNT }, 'sessionId') as never, scope: SCOPE, ttl: 600 })],
    ['listOptions.namePrefix', (minter) => minter.list(throwing({}, 'namePrefix') as never)],
  ])('turns a throwing getter on %s into a fixed invalid_request with no request', async (_label, call) => {
    const { minter, calls } = minterWith();
    const error = await rejection(call(minter));
    expect(error.code).toBe('invalid_request');
    expect(error.cause).toBeUndefined();
    for (const text of [error.message, String(error.stack), JSON.stringify(error)]) {
      expect(text).not.toContain(PARENT_TOKEN);
      expect(text).not.toContain('boom');
    }
    expect(calls).toHaveLength(0);
  });

  it.each<[string, RecordedResponse]>([
    ['a 429 with a text body', { status: 429, body: 'Too Many Requests' }],
    ['a 400 with an array result', { status: 400, body: { success: false, errors: [{ code: 1001, message: 'refused' }], messages: [], result: [] } }],
  ])('holds the key to the requested expiry after %s: nothing proves no token was issued', async (_label, response) => {
    const { minter, calls, advance } = minterWith([response, { echo: { id: cfId(0x71) } }]);
    expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    advance(requestedHold - 1);
    expect((await rejection(minter.mint(keyed))).code).toBe('mint_outcome_unknown');
    expect(posts(calls)).toHaveLength(1);
    advance(2);
    expect((await minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
  });

  it('still frees the key at once after a 400 error envelope with a null result', async () => {
    const { minter, calls } = minterWith([{ status: 400, body: failure(1001, 'refused') }, { echo: { id: cfId(0x71) } }]);
    await expect(minter.mint(keyed)).rejects.toBeInstanceOf(ScopeNotGrantable);
    expect((await minter.mint(keyed)).revokeHandle.tokenId).toBe(cfId(0x71));
    expect(posts(calls)).toHaveLength(2);
  });
});
