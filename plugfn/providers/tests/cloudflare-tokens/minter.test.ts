import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { CredentialMinterError, ScopeNotGrantable } from '@plugfn/core/credentials';
import {
  assertCreateTokenBody,
  buildCreateTokenBody,
  createCloudflareTokenMinter,
  type CloudflareCreateTokenBody,
  type CloudflareTokenMinterOptions,
} from '../../src/cloudflare-tokens/index.js';
import { keptTokenStates } from '../../src/cloudflare-tokens/minter.js';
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
    const error = await rejection(minter.mint({ installation: { accountId: ACCOUNT, sessionId }, scope: SCOPE, ttl: 600 }));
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
  const request = { installation: INSTALLATION, scope: SCOPE, ttl: 600 };
  const denied: RecordedResponse = { status: 403, body: failure(9109, 'Unauthorized to access requested resource') };

  it('reports the later expires_on Cloudflare echoed, and its handle asks Cloudflare until then, not the requested expiry', async () => {
    const { minter, calls, advance } = minterWith([{ echo: { expires_on: '2026-11-28T13:10:00Z' } }, denied, denied]);
    const first = await rejection(minter.mint(request));
    expect(first.code).toBe('rejected_credential_not_revoked');
    const handle = first.revokeHandle as { expiresAt: Date | undefined };
    expect(handle.expiresAt?.toISOString()).toBe('2026-11-28T13:10:00.000Z');

    advance(15 * 60_000 + 1); // past the requested expires_on (12:10) plus the five-minute tolerance
    expect((await rejection(minter.revoke(first.revokeHandle as never))).code).toBe('forbidden');
    advance(60 * 60_000); // past 13:10 plus the tolerance
    await minter.revoke(first.revokeHandle as never);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE', 'DELETE']);
  });

  it('with no readable expires_on, its handle asks Cloudflare until a revoke confirms the delete', async () => {
    const { minter, calls, advance } = minterWith([{ echo: { expires_on: null } }, denied, denied, { status: 200, body: envelope({ id: TOKEN_ID }) }]);
    const first = await rejection(minter.mint(request));
    expect(first.code).toBe('rejected_credential_not_revoked');
    expect((first.revokeHandle as { expiresAt: Date | undefined }).expiresAt).toBeUndefined();
    advance(48 * 60 * 60_000);
    expect((await rejection(minter.revoke(first.revokeHandle as never))).code).toBe('forbidden');
    await minter.revoke(first.revokeHandle as never);
    await minter.revoke(first.revokeHandle as never);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE', 'DELETE', 'DELETE']);
  });

  it('treats cleanup answered 200 with success: false as not deleted: the handle is returned', async () => {
    const unconfirmed: RecordedResponse = { status: 200, body: failure(1000, 'Internal error') };
    const { minter, calls } = minterWith([{ echo: { name: 'plugfn:other' } }, unconfirmed, unconfirmed, unconfirmed]);
    const error = await rejection(minter.mint(request));
    expect(error.code).toBe('rejected_credential_not_revoked');
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(3);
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
  ])('never takes %s as a delete before expiry: revoke rejects retryably, and after expiry it resolves', async (_label, body) => {
    const notFound: RecordedResponse = { status: 404, body };
    const { minter, calls, advance } = minterWith([{ echo: {} }, notFound, notFound]);
    const { revokeHandle } = await minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 });
    for (let i = 0; i < 2; i++) {
      const error = await rejection(minter.revoke(revokeHandle));
      expect([error.code, error.retryable, error.status, i]).toEqual(['provider_error', true, 404, i]);
    }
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

describe('Cloudflare token minter: idempotency keys are refused', () => {
  it.each<[string, unknown]>([
    ['a key', 'test-operation-1'],
    ['an empty key', ''],
    ['a key that is not a string', 7],
  ])('refuses %s with invalid_request before any request', async (_label, idempotencyKey) => {
    const { minter, calls } = minterWith();
    const error = await rejection(minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600, idempotencyKey } as never));
    expect([error.code, error.retryable]).toEqual(['invalid_request', false]);
    expect(error.message).toContain('idempotencyKey');
    expect(calls).toHaveLength(0);
  });

  it('times out a POST that never answers as a retryable provider_unavailable', async () => {
    vi.useFakeTimers({ now: NOW_MS });
    try {
      const { minter, calls } = minterWith([{ hang: true }]);
      const pending = rejection(minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 }));
      await vi.advanceTimersByTimeAsync(30_000);
      expect([(await pending).code, (await pending).retryable]).toEqual(['provider_unavailable', true]);
      expect(calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Cloudflare token minter: round-2 invariants', () => {
  const request = { installation: INSTALLATION, scope: SCOPE, ttl: 600 };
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


  it('never returns a token a revoke deleted while its POST was in flight', async () => {
    const posted = gate();
    const { minter, calls } = minterWith([
      { after: posted.opened, then: { echo: {} } },
      { status: 200, body: listPage([{ id: TOKEN_ID, name: `plugfn:${SESSION}` }], 1, 1) },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const first = rejection(minter.mint(request));
    const [listed] = await minter.list({ namePrefix: `plugfn:${SESSION}` });
    await minter.revoke(listed!.revokeHandle);
    posted.open();
    const error = await first;
    expect([error.code, error.retryable]).toEqual(['provider_unavailable', true]);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE']);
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
    ]);
    const [listed] = await minter.list({ namePrefix: 'plugfn:' });
    vi.useFakeTimers({ now: NOW_MS });
    try {
      const minting = rejection(minter.mint(request));
      const revoking = rejection(minter.revoke(listed!.revokeHandle));
      const listing = rejection(minter.list({ namePrefix: 'plugfn:' }));
      await vi.advanceTimersByTimeAsync(10_000);
      for (const error of [await revoking, await listing]) expect([error.code, error.retryable]).toEqual(['provider_unavailable', true]);
      await vi.advanceTimersByTimeAsync(20_000);
      expect([(await minting).code, (await minting).retryable]).toEqual(['provider_unavailable', true]);
      expect(posts(calls)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Cloudflare token minter: round-3 invariants', () => {
  const request = { installation: INSTALLATION, scope: SCOPE, ttl: 600 };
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

  it('reports a rejected token a concurrent revoke deleted as deleted, even when its own cleanup then fails', async () => {
    const cleanup = gate();
    const { minter, calls } = minterWith([
      { echo: { expires_on: null } },
      { after: cleanup.opened, then: { status: 403, body: failure(9109, 'denied') } },
      { status: 200, body: listPage([{ id: TOKEN_ID, name: `plugfn:${SESSION}` }], 1, 1) },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const first = rejection(minter.mint(request));
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']));
    const [listed] = await minter.list({ namePrefix: `plugfn:${SESSION}` });
    await minter.revoke(listed!.revokeHandle);
    cleanup.open();
    const error = await first;
    expect([error.code, error.revokeHandle]).toEqual(['provider_error', undefined]);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE', 'GET', 'DELETE']);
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
    expect((await rejection(minter.mint(request))).code).toBe('mint_outcome_unknown');
    const statusless = await rejection(minter.mint(request));
    expect([statusless.code, statusless.retryable]).toEqual(['provider_unavailable', true]);
    expect((await rejection(minter.list({ namePrefix: 'plugfn:' }))).code).toBe('provider_error');
    expect(calls).toEqual(['POST', 'POST', 'GET']);
  });
});

describe('Cloudflare token minter: round-4 invariants', () => {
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

describe('Cloudflare token minter: one token state', () => {
  const request = { installation: INSTALLATION, scope: SCOPE, ttl: 600 };
  const later = '2026-11-28T13:10:00Z';
  const denied = { status: 403, body: failure(9109, 'Unauthorized to access requested resource') };
  const pastRequestedHold = 15 * 60_000 + 1; // the requested expires_on (12:10) plus the five-minute tolerance

  it('reads a 4xx answer that names a token: deletes it, and returns its handle when that fails', async () => {
    const { minter, calls } = minterWith([{ echo: { expires_on: null }, status: 429 }, denied]);
    expect((await rejection(minter.mint(request))).code).toBe('rejected_credential_not_revoked');
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['POST', `${BASE}/accounts/${ACCOUNT}/tokens`],
      ['DELETE', `${BASE}/accounts/${ACCOUNT}/tokens/${TOKEN_ID}`],
    ]);
  });

  it('maps a 5xx whose result names no token to a retryable provider_unavailable', async () => {
    const { minter, calls } = minterWith([{ status: 503, body: envelope({ id: null, expires_on: later }) }]);
    const error = await rejection(minter.mint(request));
    expect([error.code, error.retryable, error.status]).toEqual(['provider_unavailable', true, 503]);
    expect(calls).toHaveLength(1);
  });

  it('deletes a token a 5xx names, and reports the expires_on it named on the handle when that fails', async () => {
    const issued = { status: 500, body: envelope({ id: TOKEN_ID, value: childToken(), expires_on: later }) };
    const confirmed = minterWith([issued, { status: 200, body: envelope({ id: TOKEN_ID }) }]);
    expect((await rejection(confirmed.minter.mint(request))).code).toBe('provider_error');
    expect(confirmed.calls.map((c) => c.method)).toEqual(['POST', 'DELETE']);

    const failed = minterWith([issued, denied]);
    const error = await rejection(failed.minter.mint(request));
    expect(error.code).toBe('rejected_credential_not_revoked');
    expect((error.revokeHandle as { expiresAt: Date | undefined }).expiresAt?.toISOString()).toBe('2026-11-28T13:10:00.000Z');
    expect(JSON.stringify(error)).not.toContain(childToken());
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

  it('still rejects a revoke of a token with no readable expiry whose delete fails', async () => {
    const { minter, calls, advance } = minterWith([{ echo: { expires_on: null } }, denied, denied]);
    const error = await rejection(minter.mint(request));
    expect([error.code, (error.revokeHandle as { expiresAt: Date | undefined }).expiresAt]).toEqual(['rejected_credential_not_revoked', undefined]);
    advance(2 * 86_400_000);
    expect((await rejection(minter.revoke(error.revokeHandle as never))).code).toBe('forbidden');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE', 'DELETE']);
  });

});

describe('Cloudflare token minter: evidence from answers and listings', () => {
  const request = { installation: INSTALLATION, scope: SCOPE, ttl: 600 };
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

  it('keeps a token state indexed while its expiry is unknown, so a later listing reaches the old handle', async () => {
    const { minter, calls, advance } = minterWith([
      { echo: { expires_on: null } },
      denied,
      { status: 200, body: listing(null) },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const error = await rejection(minter.mint(request));
    expect(error.code).toBe('rejected_credential_not_revoked');
    advance(25 * 3_600_000); // longer than a child token's longest lifetime, with no list meanwhile
    const [listed] = await minter.list({ namePrefix: 'plugfn:' });
    await minter.revoke(listed!.revokeHandle);
    await minter.revoke(error.revokeHandle as never);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE', 'GET', 'DELETE']);
  });

  it('extends a minted handle to a later expires_on a listing reports for its token', async () => {
    const { minter, calls, advance } = minterWith([{ echo: {} }, { status: 200, body: listing('2026-11-28T13:10:00Z') }, denied]);
    const minted = await minter.mint(request);
    await minter.list({ namePrefix: 'plugfn:' });
    advance(pastRequestedHold);
    expect((await rejection(minter.revoke(minted.revokeHandle))).code).toBe('forbidden');
    advance(60 * 60_000); // past 13:10 plus the tolerance
    await minter.revoke(minted.revokeHandle);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE']);
  });

  it('keeps a minted handle asking Cloudflare while a listing reports no expiry for its token', async () => {
    const { minter, calls, advance } = minterWith([{ echo: {} }, { status: 200, body: listing(null) }, denied, denied]);
    const minted = await minter.mint(request);
    await minter.list({ namePrefix: 'plugfn:' });
    for (const ms of [pastRequestedHold, 2 * 86_400_000]) {
      advance(ms);
      expect((await rejection(minter.revoke(minted.revokeHandle))).code).toBe('forbidden');
    }
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE', 'DELETE']);
  });


  it('reports a listed status outside active, disabled and expired as unknown', async () => {
    const { minter } = minterWith([{ status: 200, body: listing('2026-11-28T12:10:00Z', `held-by-${PARENT_TOKEN}`) }]);
    const [listed] = await minter.list({ namePrefix: 'plugfn:' });
    expect(listed!.status).toBe('unknown');
  });
});

describe('Cloudflare token minter: listing evidence, codes-only create errors and guarded input', () => {
  const request = { installation: INSTALLATION, scope: SCOPE, ttl: 600 };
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
  ])('extends the handles of a tracked token when a list with another prefix reports %s for it', async (_label, expiresOn) => {
    const { minter, calls, advance } = minterWith([{ echo: {} }, { status: 200, body: listing(expiresOn) }, { status: 503, body: failure(1000, 'unavailable') }]);
    const minted = await minter.mint(request);
    expect(await minter.list({ namePrefix: 'plugfn:session-2' })).toEqual([]);
    advance(requestedHold + 1);
    // The token may still be live, so a revoke of the mint's handle still asks Cloudflare.
    expect((await rejection(minter.revoke(minted.revokeHandle))).code).toBe('provider_unavailable');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE']);
  });

  it('gives a handle whose token state was forgotten the newer state a later listing made for the same ID', async () => {
    const { minter, calls, advance } = minterWith([
      { echo: {} },
      { status: 200, body: listing('2026-11-28T13:10:00Z') },
      { status: 403, body: failure(9109, 'denied') },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const minted = await minter.mint(request);
    advance(requestedHold + 60_000); // past the minted expiry plus tolerance: the minter forgets the state at the next list
    const [listed] = await minter.list({ namePrefix: 'plugfn:' });
    // The listing reports 13:10, so the minted handle may still name a live token: its revoke asks Cloudflare.
    expect((await rejection(minter.revoke(minted.revokeHandle))).code).toBe('forbidden');
    await minter.revoke(listed!.revokeHandle);
    await minter.revoke(minted.revokeHandle);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE', 'DELETE']);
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

});

describe('Cloudflare token minter: pinned token states, reported expiry and redacted cleanup', () => {
  const request = { installation: INSTALLATION, scope: SCOPE, ttl: 600 };
  const denied: RecordedResponse = { status: 403, body: failure(9109, 'denied') };
  const pastRequested = 15 * 60_000 + 1; // the requested expires_on (12:10) plus the five-minute tolerance
  /** A one-token listing of TOKEN_ID with the given `expires_on` rows (one row each). */
  const listing = (...expiries: (string | null)[]) =>
    envelope(
      expiries.map((expiresOn) => ({ id: TOKEN_ID, name: `plugfn:${SESSION}`, status: 'active', expires_on: expiresOn, policies: [] })),
      { result_info: { page: 1, per_page: 50, count: expiries.length, total_count: 1, total_pages: 1 } },
    );

  it('keeps the state a pending cleanup uses, so a listing meanwhile reaches its handle', async () => {
    const cleanup = gate();
    const { minter, calls, advance } = minterWith([
      { echo: { name: 'plugfn:other' } },
      { after: cleanup.opened, then: denied },
      { status: 200, body: listing(null) },
      denied,
    ]);
    const pending = rejection(minter.mint(request));
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']));
    advance(pastRequested);
    await minter.list({ namePrefix: 'plugfn:' });
    cleanup.open();
    const error = await pending;
    expect(error.code).toBe('rejected_credential_not_revoked');
    // The listing reported no expiry: the token may be live, so the cleanup handle still asks Cloudflare.
    expect((await rejection(minter.revoke(error.revokeHandle as never))).code).toBe('forbidden');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE', 'GET', 'DELETE']);
  });

  it('reports a pending cleanup’s token as deleted when a listed handle confirms the delete after its expiry', async () => {
    const cleanup = gate();
    const { minter, calls, advance } = minterWith([
      { echo: { name: 'plugfn:other' } },
      { after: cleanup.opened, then: denied },
      { status: 200, body: listing('2026-11-28T13:10:00Z') },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const pending = rejection(minter.mint(request));
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']));
    advance(pastRequested);
    const [listed] = await minter.list({ namePrefix: 'plugfn:' });
    await minter.revoke(listed!.revokeHandle);
    cleanup.open();
    const error = await pending;
    expect([error.code, error.revokeHandle]).toEqual(['provider_error', undefined]);
  });

  it('keeps the state a pending revoke uses, so a listing meanwhile decides whether its failure resolves', async () => {
    const deleting = gate();
    const { minter, calls, advance } = minterWith([{ echo: {} }, { after: deleting.opened, then: denied }, { status: 200, body: listing(null) }]);
    const minted = await minter.mint(request);
    const revoking = rejection(minter.revoke(minted.revokeHandle));
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']));
    advance(pastRequested);
    await minter.list({ namePrefix: 'plugfn:' });
    deleting.open();
    expect((await revoking).code).toBe('forbidden');
  });

  it('judges a rejected token by the earlier expires_on Cloudflare reported, not the requested one', async () => {
    const { minter, calls, advance } = minterWith([{ echo: { expires_on: '2026-11-28T12:01:00Z' } }, denied]);
    const error = await rejection(minter.mint(request));
    expect(error.code).toBe('rejected_credential_not_revoked');
    expect((error.revokeHandle as { expiresAt: Date | undefined }).expiresAt?.toISOString()).toBe('2026-11-28T12:01:00.000Z');
    advance(6 * 60_000 + 1); // 12:06, past the reported 12:01 plus the tolerance, before the requested 12:10
    await minter.revoke(error.revokeHandle as never);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']);
  });

  it('redacts a value Cloudflare echoed from the cleanup handle’s name, and still revokes by ID', async () => {
    const value = 'test-short-child-value';
    const { minter, calls } = minterWith([{ echo: { value } }, denied, { status: 200, body: envelope({ id: TOKEN_ID }) }]);
    const error = await rejection(minter.mint({ ...request, installation: { accountId: ACCOUNT, sessionId: value } }));
    expect(error.code).toBe('rejected_credential_not_revoked');
    const handle = error.revokeHandle as { name: string };
    expect(handle.name).toBe('plugfn:[redacted]');
    for (const text of [error.message, String(error.stack), JSON.stringify(error), JSON.stringify(handle)]) expect(text).not.toContain(value);
    await minter.revoke(error.revokeHandle as never);
    expect(calls.map((c) => [c.method, c.url.endsWith(TOKEN_ID)])).toEqual([['POST', false], ['DELETE', true], ['DELETE', true]]);
  });

  it.each([
    ['an error code', 'ECONNRESET'],
    ['an error name', 'TypeError'],
    ['the fallback name', 'Error'],
    ['19 characters', 'x'.repeat(19)],
  ])('refuses a parent token shorter than every fixed cause name and code (%s) at construction', (_label, apiToken) => {
    const thrown = (() => {
      try {
        createCloudflareTokenMinter({ apiToken, parentScope: PARENT_SCOPE, permissionGroups: CATALOGUE });
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toBe('Cloudflare token minter: apiToken must be the parent API token (20 or more printable ASCII characters)');
  });

  it('refuses a child value that contains the parent token, and deletes its token', async () => {
    const value = `${'x'.repeat(20)}${PARENT_TOKEN}`;
    const { minter, calls } = minterWith([{ echo: { value } }, { status: 200, body: envelope({ id: TOKEN_ID }) }]);
    const error = await rejection(minter.mint(request));
    expect(error.code).toBe('provider_error');
    for (const text of [error.message, String(error.stack), JSON.stringify(error)]) expect(text).not.toContain(PARENT_TOKEN);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']);
  });

  it('keeps the later expiry of a token listed twice, a missing one counting as latest', async () => {
    const { minter, calls, advance } = minterWith([{ status: 200, body: listing('2026-11-28T12:10:00Z', null) }, denied]);
    const [listed] = await minter.list({ namePrefix: 'plugfn:' });
    advance(pastRequested);
    expect((await rejection(minter.revoke(listed!.revokeHandle))).code).toBe('forbidden');
    expect(calls.map((c) => c.method)).toEqual(['GET', 'DELETE']);
  });
});

describe('Cloudflare token minter: terminal deletes, guarded options and clock', () => {
  const request = { installation: INSTALLATION, scope: SCOPE, ttl: 600 };
  const confirmed: RecordedResponse = { status: 200, body: envelope({ id: TOKEN_ID }) };
  const pastRequested = 15 * 60_000 + 1; // the requested expires_on (12:10) plus the five-minute tolerance
  const listing = (expiresOn: string | null) =>
    envelope([{ id: TOKEN_ID, name: `plugfn:${SESSION}`, status: 'active', expires_on: expiresOn, policies: [] }], {
      result_info: { page: 1, per_page: 50, count: 1, total_count: 1, total_pages: 1 },
    });
  const emptyListing = envelope([], { result_info: { page: 1, per_page: 50, count: 0, total_count: 0, total_pages: 1 } });
  const boom = (): Error => new Error(`boom ${PARENT_TOKEN}`);

  it.each([['a later expiry', '2026-11-28T13:10:00Z'], ['no expiry', null]])(
    'keeps a confirmed delete after its expiry and a prune, so a listing with %s gets a handle that resolves with no request',
    async (_label, expiresOn) => {
      const { minter, calls, advance } = minterWith([{ echo: {} }, confirmed, { status: 200, body: emptyListing }, { status: 200, body: listing(expiresOn) }]);
      const { revokeHandle } = await minter.mint(request);
      await minter.revoke(revokeHandle);
      advance(pastRequested);
      await minter.list({ namePrefix: 'plugfn:' }); // prunes
      const [listed] = await minter.list({ namePrefix: 'plugfn:' });
      await minter.revoke(listed!.revokeHandle);
      await minter.revoke(revokeHandle);
      expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE', 'GET', 'GET']);
    },
  );

  it('applies a listing to a tracked token past its expiry before pruning, whatever the prefix', async () => {
    const { minter, calls, advance } = minterWith([{ echo: {} }, { status: 200, body: listing('2026-11-28T13:10:00Z') }, confirmed]);
    const { revokeHandle } = await minter.mint(request);
    advance(pastRequested); // past 12:10 plus skew, with no call in between
    expect(await minter.list({ namePrefix: 'plugfn:other' })).toEqual([]);
    await minter.revoke(revokeHandle);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE']);
  });

  const optionNames = ['apiToken', 'parentScope', 'permissionGroups', 'namePrefix', 'baseUrl', 'fetch', 'now', 'cleanupRetryDelayMs'] as const;
  it.each(optionNames)('raises fixed text with no cause when the %s option getter throws', (option) => {
    const options: Record<string, unknown> = { apiToken: PARENT_TOKEN, parentScope: PARENT_SCOPE, permissionGroups: CATALOGUE };
    Object.defineProperty(options, option, { enumerable: true, get: () => { throw boom(); } });
    const thrown = (() => {
      try {
        createCloudflareTokenMinter(options as never);
      } catch (error) {
        return error as Error;
      }
      return undefined;
    })();
    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown!.message).toBe('Cloudflare token minter: options could not be read');
    expect(thrown!.cause).toBeUndefined();
    for (const text of [thrown!.message, String(thrown!.stack), JSON.stringify(thrown)]) {
      expect(text).not.toContain(PARENT_TOKEN);
      expect(text).not.toContain('boom');
    }
  });

  it.each([
    ['a catalogue entry', () => ({ permissionGroups: { ...CATALOGUE, [GROUPS.accountRead]: { get access(): never { throw boom(); }, resource: 'account' } } })],
    ['a parent scope field', () => ({ parentScope: { ...PARENT_SCOPE, get zones(): never { throw boom(); } } })],
  ])('keeps nothing %s getter threw', (_label, override) => {
    const thrown = (() => {
      try {
        createCloudflareTokenMinter({ apiToken: PARENT_TOKEN, parentScope: PARENT_SCOPE, permissionGroups: CATALOGUE, ...override() } as never);
      } catch (error) {
        return error as Error;
      }
      return undefined;
    })();
    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown!.cause).toBeUndefined();
    for (const text of [thrown!.message, String(thrown!.stack)]) {
      expect(text).not.toContain(PARENT_TOKEN);
      expect(text).not.toContain('boom');
    }
  });

  it.each([
    ['throws', () => { throw boom(); }],
    ['answers NaN', () => Number.NaN],
  ])('refuses to mint with no request when now() %s', async (_label, now) => {
    const { minter, calls } = minterWith([{ echo: {} }], { now });
    const error = await rejection(minter.mint(request));
    expect(error.code).toBe('invalid_configuration');
    expect(error.cause).toBeUndefined();
    for (const text of [error.message, String(error.stack), JSON.stringify(error)]) {
      expect(text).not.toContain(PARENT_TOKEN);
      expect(text).not.toContain('boom');
    }
    expect(calls).toHaveLength(0);
  });

  it('deletes the token when now() throws after the POST, and returns no value or raw error', async () => {
    const recorder = recordingFetch([{ echo: {} }, confirmed]);
    const minter = createCloudflareTokenMinter({
      apiToken: PARENT_TOKEN,
      parentScope: PARENT_SCOPE,
      permissionGroups: CATALOGUE,
      fetch: recorder.fetch,
      cleanupRetryDelayMs: 0,
      now: () => {
        if (recorder.calls.length > 0) throw boom();
        return NOW_MS;
      },
    });
    const error = await rejection(minter.mint(request));
    expect(error.code).toBe('provider_error');
    expect(error.cause).toBeUndefined();
    for (const text of [error.message, String(error.stack), JSON.stringify(error)]) {
      expect(text).not.toContain(childToken());
      expect(text).not.toContain(PARENT_TOKEN);
      expect(text).not.toContain('boom');
    }
    expect(recorder.calls.map((c) => [c.method, c.url.endsWith(TOKEN_ID)])).toEqual([['POST', false], ['DELETE', true]]);
  });

  it('drops a transport cause’s code when the parent token lies across the fixed text around it', async () => {
    const apiToken = '(UND_ERR_SOCKETSABCD'; // 20 characters: the code below inside its parenthesis
    const thrown = new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKETSABCD' } });
    const { minter } = minterWith([{ throws: thrown }], { apiToken });
    const error = await rejection(minter.mint(request));
    expect([error.code, error.retryable]).toEqual(['provider_unavailable', true]);
    const cause = error.cause as Error;
    expect([cause.name, cause.message, cause.stack]).toEqual(['TypeError', 'the request failed', 'TypeError: the request failed']);
  });
});

describe('Cloudflare token minter: listed expiry during a mint, and cleanup of an expired token', () => {
  const request = { installation: INSTALLATION, scope: SCOPE, ttl: 600 };
  const listingOf = (expiresOn: string | null) =>
    envelope([{ id: TOKEN_ID, name: `plugfn:${SESSION}`, status: 'active', expires_on: expiresOn, policies: [] }], {
      result_info: { page: 1, per_page: 50, count: 1, total_count: 1, total_pages: 1 },
    });

  it.each([
    ['a later', '2026-11-28T13:10:00Z'],
    ['no', null],
  ])('rejects and deletes a token a list reported with %s expires_on while its POST was in flight', async (_label, expiresOn) => {
    const answer = gate();
    const { minter, calls } = minterWith([
      { after: answer.opened, then: { echo: {} } },
      { status: 200, body: listingOf(expiresOn) },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const pending = rejection(minter.mint(request));
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST']));
    await minter.list({ namePrefix: 'plugfn:session-1' });
    answer.open();
    const error = await pending;
    expect([error.code, error.revokeHandle]).toEqual(['provider_error', undefined]);
    expect(error.message).toContain('was listed with a later or unknown expires_on');
    for (const text of [error.message, String(error.stack), JSON.stringify(error)]) expect(text).not.toContain(childToken());
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE']);
  });

  it('still mints when a list during the POST reported the requested expires_on', async () => {
    const answer = gate();
    const { minter, calls } = minterWith([{ after: answer.opened, then: { echo: {} } }, { status: 200, body: listingOf('2026-11-28T12:10:00Z') }]);
    const pending = minter.mint(request);
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST']));
    await minter.list({ namePrefix: 'plugfn:session-1' });
    answer.open();
    const minted = await pending;
    expect([minted.secret, minted.expiresAt.toISOString()]).toEqual([childToken(), '2026-11-28T12:10:00.000Z']);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
  });

  it('sends no DELETE for a rejected token whose reported expires_on is already past, and returns no handle', async () => {
    const { minter, calls } = minterWith([{ echo: { expires_on: '2026-11-28T11:50:00Z' } }]);
    const error = await rejection(minter.mint(request));
    expect([error.code, error.revokeHandle]).toEqual(['provider_error', undefined]);
    expect(error.message).toContain('has a different expires_on; it is past its expires_on');
    expect(calls.map((c) => c.method)).toEqual(['POST']);
  });

  it('stops retrying a failed cleanup once the token passes its reported expires_on, and returns no handle', async () => {
    const first = gate();
    const failed: RecordedResponse = { status: 500, body: failure(10000, 'internal') };
    const { minter, calls, advance } = minterWith([{ echo: { name: 'plugfn:other' } }, { after: first.opened, then: failed }, failed, failed]);
    const pending = rejection(minter.mint(request));
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']));
    advance(15 * 60_000 + 1); // past the reported 12:10 plus the five-minute tolerance
    first.open();
    const error = await pending;
    expect([error.code, error.revokeHandle]).toEqual(['provider_error', undefined]);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']);
  });

  it('keeps the not-revoked handle for a rejected token still live whose DELETE is refused', async () => {
    const { minter, calls } = minterWith([{ echo: { name: 'plugfn:other' } }, { status: 403, body: failure(9109, 'denied') }]);
    const error = await rejection(minter.mint(request));
    expect(error.code).toBe('rejected_credential_not_revoked');
    expect(error.revokeHandle).toBeDefined();
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']);
  });
});

describe('Cloudflare token minter: an inferred expiry reopens, and listings of any prefix reach a pending mint', () => {
  const request = { installation: INSTALLATION, scope: SCOPE, ttl: 600 };
  const pastRequested = 15 * 60_000 + 1; // the requested expires_on (12:10) plus the five-minute tolerance
  const listingOf = (expiresOn: string | null, name = `plugfn:${SESSION}`) =>
    envelope([{ id: TOKEN_ID, name, status: 'active', expires_on: expiresOn, policies: [] }], {
      result_info: { page: 1, per_page: 50, count: 1, total_count: 1, total_pages: 1 },
    });

  it.each([['no', null], ['a later', '2026-11-28T13:10:00Z']])(
    'reopens a revoke that resolved by expiry once a later listing reports %s expires_on: one DELETE reaches every handle',
    async (_label, expiresOn) => {
      const { minter, calls, advance } = minterWith([{ echo: {} }, { status: 200, body: listingOf(expiresOn) }, { status: 200, body: envelope({ id: TOKEN_ID }) }]);
      const { revokeHandle } = await minter.mint(request);
      advance(pastRequested);
      await minter.revoke(revokeHandle); // past 12:10 plus skew: resolves with no request
      const [listed] = await minter.list({ namePrefix: 'plugfn:' });
      await minter.revoke(listed!.revokeHandle);
      await minter.revoke(revokeHandle);
      await minter.revoke(listed!.revokeHandle);
      expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE']);
    },
  );

  it('keeps a confirmed delete terminal when a later listing reports a later expires_on', async () => {
    const { minter, calls } = minterWith([{ echo: {} }, { status: 200, body: envelope({ id: TOKEN_ID }) }, { status: 200, body: listingOf('2026-11-28T13:10:00Z') }]);
    const { revokeHandle } = await minter.mint(request);
    await minter.revoke(revokeHandle);
    const [listed] = await minter.list({ namePrefix: 'plugfn:' });
    await minter.revoke(listed!.revokeHandle);
    await minter.revoke(revokeHandle);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE', 'GET']);
  });

  it('deletes a rejected token whose inferred expiry a later listing reopened, instead of skipping its cleanup', async () => {
    const answer = gate();
    const { minter, calls, advance } = minterWith([
      { after: answer.opened, then: { echo: {} } },
      { status: 200, body: listingOf('2026-11-28T12:10:00Z') },
      { status: 200, body: listingOf('2026-11-28T13:10:00Z') },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const pending = rejection(minter.mint(request));
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST']));
    const [listed] = await minter.list({ namePrefix: 'plugfn:' });
    advance(pastRequested);
    await minter.revoke(listed!.revokeHandle); // judged expired: no request
    await minter.list({ namePrefix: 'plugfn:' }); // reports 13:10: the token is live again
    answer.open();
    const error = await pending;
    expect([error.code, error.revokeHandle]).toEqual(['provider_error', undefined]);
    expect(error.message).toContain('it was deleted');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'GET', 'DELETE']);
  });

  it.each([['throws', () => { throw new Error(`boom ${PARENT_TOKEN}`); }], ['answers NaN', () => Number.NaN]])(
    'resolves a second revoke of a confirmed delete with no request when now() %s',
    async (_label, broken) => {
      let clock: () => number = () => NOW_MS;
      const { minter, calls } = minterWith([{ echo: {} }, { status: 200, body: envelope({ id: TOKEN_ID }) }], { now: () => clock() });
      const { revokeHandle } = await minter.mint(request);
      await minter.revoke(revokeHandle);
      clock = broken;
      await minter.revoke(revokeHandle);
      expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']);
    },
  );

  it.each([
    ['a later', '2026-11-28T13:10:00Z'],
    ['no', null],
  ])('rejects a token a list of another prefix reported with %s expires_on while its POST was in flight', async (_label, expiresOn) => {
    const answer = gate();
    const { minter, calls } = minterWith([
      { after: answer.opened, then: { echo: {} } },
      { status: 200, body: listingOf(expiresOn) },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const pending = rejection(minter.mint(request));
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST']));
    expect(await minter.list({ namePrefix: 'plugfn:session-2' })).toEqual([]);
    answer.open();
    const error = await pending;
    expect([error.code, error.revokeHandle]).toEqual(['provider_error', undefined]);
    expect(error.message).toContain('was listed with a later or unknown expires_on');
    for (const text of [error.message, String(error.stack), JSON.stringify(error)]) expect(text).not.toContain(childToken());
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE']);
  });

  it('still mints when a list of another prefix during the POST reported the requested expires_on', async () => {
    const answer = gate();
    const { minter, calls } = minterWith([{ after: answer.opened, then: { echo: {} } }, { status: 200, body: listingOf('2026-11-28T12:10:00Z') }]);
    const pending = minter.mint(request);
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST']));
    await minter.list({ namePrefix: 'plugfn:session-2' });
    answer.open();
    expect((await pending).secret).toBe(childToken());
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
  });

  it('rejects a pending mint once listings during its POST pass the bound on recorded IDs', async () => {
    const answer = gate();
    let next = 0x100000;
    const fullScan = (): RecordedResponse[] =>
      Array.from({ length: 100 }, (_, page) => ({
        status: 200,
        body: listPage(Array.from({ length: 50 }, () => ({ id: cfId(next++), name: 'plugfn:other' })), page + 1, 100, 5000),
      }));
    const { minter, calls } = minterWith([
      { after: answer.opened, then: { echo: {} } },
      ...fullScan(),
      ...fullScan(),
      { status: 200, body: listPage([{ id: cfId(next++), name: 'plugfn:other' }], 1, 1) },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const pending = rejection(minter.mint(request));
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST']));
    for (let scan = 0; scan < 3; scan++) await minter.list({ namePrefix: 'plugfn:session-2' });
    answer.open();
    const error = await pending;
    expect([error.code, error.revokeHandle]).toEqual(['provider_error', undefined]);
    expect(error.message).toContain('was listed with a later or unknown expires_on');
    expect(calls.at(-1)!.method).toBe('DELETE');
  });
});

describe('Cloudflare token minter: one indexed state while a revoke is pinned', () => {
  const request = { installation: INSTALLATION, scope: SCOPE, ttl: 600 };
  const pastRequested = 15 * 60_000 + 1; // the requested expires_on (12:10) plus the five-minute tolerance

  it('puts a forgotten state back in the index for its DELETE, so a handle listed meanwhile shares the confirmation', async () => {
    const deleted = gate();
    const { minter, calls, advance } = minterWith([
      { echo: {} },
      { status: 200, body: listPage([], 1, 1) },
      { after: deleted.opened, then: { status: 200, body: envelope({ id: TOKEN_ID }) } },
      { status: 200, body: listPage([{ id: TOKEN_ID, name: `plugfn:${SESSION}` }], 1, 1) },
    ]);
    const { revokeHandle } = await minter.mint(request);
    advance(pastRequested);
    expect(await minter.list({ namePrefix: 'plugfn:' })).toEqual([]); // prunes the expired, unused state
    advance(-pastRequested); // the clock steps back: the token is live again
    const revoking = minter.revoke(revokeHandle);
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE']));
    const [listed] = await minter.list({ namePrefix: 'plugfn:' });
    deleted.open();
    await revoking;
    await minter.revoke(listed!.revokeHandle);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE', 'GET']);
  });
});

/** Lets pending jobs finish, then runs a full garbage collection, so a state nothing holds is gone from every WeakRef. */
setFlagsFromString('--expose_gc');
const collect = runInNewContext('gc') as () => void;
async function settleAndCollect(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  collect();
}

describe('Cloudflare token minter: one state per ID while a handle holds it, and bounded deleted-token retention', () => {
  const request = { installation: INSTALLATION, scope: SCOPE, ttl: 600 };
  const CAP = 1000; // MAX_DELETED_TOKENS in minter.ts
  const pastRequested = 15 * 60_000 + 1; // the requested expires_on (12:10) plus the five-minute tolerance
  const name = `plugfn:${SESSION}`;
  const listingOf = (expiresOn: string | null) =>
    envelope([{ id: TOKEN_ID, name, status: 'active', expires_on: expiresOn, policies: [] }], {
      result_info: { page: 1, per_page: 50, count: 1, total_count: 1, total_pages: 1 },
    });

  it.each([['a later', '2026-11-28T13:10:00Z'], ['no', null]])(
    'reopens an inferred expiry the index stopped keeping when a list of another prefix reports %s expires_on',
    async (_label, expiresOn) => {
      const { minter, calls, advance } = minterWith([
        { echo: {} },
        { status: 200, body: listPage([], 1, 1) },
        { status: 200, body: listingOf(expiresOn) },
        { status: 200, body: envelope({ id: TOKEN_ID }) },
      ]);
      const { revokeHandle } = await minter.mint(request);
      advance(pastRequested);
      await minter.revoke(revokeHandle); // judged expired: no request
      expect(await minter.list({ namePrefix: 'plugfn:zzz' })).toEqual([]); // stops keeping the expired state
      expect(await minter.list({ namePrefix: 'plugfn:zzz' })).toEqual([]); // names TOKEN_ID under another prefix
      await minter.revoke(revokeHandle);
      await minter.revoke(revokeHandle);
      expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'GET', 'DELETE']);
    },
  );

  it('keeps a later listed expiry on the state an older handle holds, across pruning and a clock correction', async () => {
    const { minter, calls, advance } = minterWith([
      { echo: {} },
      { status: 200, body: listPage([], 1, 1) },
      { status: 200, body: listingOf('2026-11-28T13:10:00Z') },
      { status: 200, body: listPage([], 1, 1) },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const { revokeHandle } = await minter.mint(request);
    advance(pastRequested);
    await minter.list({ namePrefix: 'plugfn:' }); // stops keeping the state at 12:15
    const [listed] = await minter.list({ namePrefix: 'plugfn:' }); // reports 13:10 for the same ID
    advance(61 * 60_000); // past 13:10 plus the tolerance
    await minter.list({ namePrefix: 'plugfn:' }); // stops keeping it again
    advance(-(pastRequested + 61 * 60_000) + 30 * 60_000); // the clock is corrected to 12:30
    await minter.revoke(revokeHandle); // the older handle itself knows 13:10, so it sends the DELETE
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'GET', 'GET', 'DELETE']);
    await minter.revoke(listed!.revokeHandle);
    expect(calls).toHaveLength(5);
  });

  it('keeps at most the cap of confirmed deletes once concurrent revokes settle, and an evicted handle still resolves with no request', async () => {
    const ids = Array.from({ length: CAP + 1 }, (_, i) => cfId(0x200000 + i));
    const deleted = gate();
    const { minter, calls } = minterWith([
      ...ids.map((id): RecordedResponse => ({ echo: { id } })),
      ...ids.map((id): RecordedResponse => ({ after: deleted.opened, then: { status: 200, body: envelope({ id }) } })),
      { status: 200, body: listPage([ids[0]!, ids[1]!].map((id) => ({ id, name: `plugfn:${SESSION}` })), 1, 1) },
    ]);
    const handles = [];
    for (const _id of ids) handles.push((await minter.mint(request)).revokeHandle);
    const revoking = Promise.all(handles.map((h) => minter.revoke(h)));
    await vi.waitFor(() => expect(calls).toHaveLength(2 * (CAP + 1)));
    deleted.open();
    await revoking;
    expect(keptTokenStates(minter)).toBe(CAP);
    await minter.revoke(handles[0]!);
    expect(calls).toHaveLength(2 * (CAP + 1));
    const listed = await minter.list({ namePrefix: 'plugfn:' }); // names the two oldest deletes, whose handles are still held
    for (const row of listed) await minter.revoke(row.revokeHandle);
    expect(calls).toHaveLength(2 * (CAP + 1) + 1);
    expect(keptTokenStates(minter)).toBe(CAP);
  }, 30_000);

  it('keeps a delete confirmed while a POST is pending past the cap, so the POST never returns the revoked token', async () => {
    const answer = gate();
    const ids = Array.from({ length: CAP }, (_, i) => cfId(0x400000 + i));
    const { minter, calls } = minterWith([
      { after: answer.opened, then: { echo: {} } },
      { status: 200, body: listingOf('2026-11-28T12:10:00Z') },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
      ...ids.flatMap((id): RecordedResponse[] => [{ echo: { id } }, { status: 200, body: envelope({ id }) }]),
    ]);
    const pending = rejection(minter.mint(request));
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST']));
    await minter.revoke((await minter.list({ namePrefix: 'plugfn:' }))[0]!.revokeHandle);
    for (const _id of ids) await minter.revoke((await minter.mint(request)).revokeHandle);
    expect(keptTokenStates(minter)).toBe(CAP); // bounded while the POST is still pending
    await settleAndCollect();
    answer.open();
    const error = await pending;
    expect([error.code, error.revokeHandle]).toEqual(['provider_unavailable', undefined]);
    expect(error.message).toContain('revoked before its mint finished');
    expect(calls).toHaveLength(3 + 2 * CAP);
    expect(keptTokenStates(minter)).toBe(CAP);
  }, 30_000);

  it('keeps a delete confirmed and forgotten while a list scan is paused, so its row gives a handle that resolves with no request', async () => {
    const first = cfId(0x500000);
    const ids = Array.from({ length: CAP }, (_, i) => cfId(0x600000 + i));
    const page2 = gate();
    const { minter, calls } = minterWith([
      { echo: { id: first } },
      { status: 200, body: listPage([{ id: first, name }], 1, 2, 2) },
      { after: page2.opened, then: { status: 200, body: listPage([{ id: cfId(0x500001), name: 'plugfn:other' }], 2, 2, 2) } },
      { status: 200, body: envelope({ id: first }) },
      ...ids.flatMap((id): RecordedResponse[] => [{ echo: { id } }, { status: 200, body: envelope({ id }) }]),
    ]);
    let held: { revokeHandle: unknown } | undefined = await minter.mint(request);
    const listing = minter.list({ namePrefix: 'plugfn:' });
    await vi.waitFor(() => expect(calls).toHaveLength(3)); // page 1 read, page 2 pending
    await minter.revoke(held.revokeHandle as never);
    held = undefined;
    for (const _id of ids) await minter.revoke((await minter.mint(request)).revokeHandle);
    await settleAndCollect();
    page2.open();
    const [row] = await listing;
    await minter.revoke(row!.revokeHandle);
    expect(calls).toHaveLength(4 + 2 * CAP);
  }, 30_000);

  it('keeps an expiry judged and forgotten while a POST is pending, so its answer is rejected after a clock correction', async () => {
    const answer = gate();
    const { minter, calls, advance } = minterWith([
      { after: answer.opened, then: { echo: {} } },
      { status: 200, body: listingOf('2026-11-28T12:10:00Z') },
      { status: 200, body: listPage([], 1, 1) },
    ]);
    const pending = rejection(minter.mint(request));
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST']));
    advance(pastRequested);
    await minter.revoke((await minter.list({ namePrefix: 'plugfn:' }))[0]!.revokeHandle); // judged expired: no request
    await minter.list({ namePrefix: 'plugfn:' }); // stops keeping the judged state
    await settleAndCollect();
    advance(-pastRequested + 5 * 60_000); // the clock is corrected to 12:05
    answer.open();
    const error = await pending;
    expect([error.code, error.revokeHandle]).toEqual(['provider_error', undefined]);
    expect(error.message).toContain('was already judged past its expires_on');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'GET']);
  });

  it('withholds a token judged expired while its POST was pending when the answer reports a later expires_on, and deletes it', async () => {
    const answer = gate();
    const { minter, calls, advance } = minterWith([
      { after: answer.opened, then: { echo: {} } }, // reports the requested 12:10
      { status: 200, body: listingOf('2026-11-28T12:01:00Z') },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const pending = rejection(minter.mint(request));
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST']));
    const [row] = await minter.list({ namePrefix: 'plugfn:' });
    advance(7 * 60_000); // 12:07: past 12:01 plus the tolerance, before 12:10
    await minter.revoke(row!.revokeHandle); // judged expired: no request
    answer.open();
    const error = await pending;
    expect([error.code, error.revokeHandle]).toEqual(['provider_error', undefined]);
    expect(error.message).toContain('was already judged past its expires_on; it was deleted');
    for (const text of [error.message, String(error.stack), JSON.stringify(error)]) expect(text).not.toContain(childToken());
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE']); // the answer reports it live until 12:10
  });

  it.each([
    ['a listing of another prefix reported no expires_on', { echo: {} }, true],
    ['its answer has no readable expires_on', { echo: { expires_on: null } }, false],
  ] as const)('withholds a token judged expired while its POST was pending, and deletes it when %s', async (_label, posted, otherPrefix) => {
    const answer = gate();
    const { minter, calls, advance } = minterWith([
      { after: answer.opened, then: posted },
      ...(otherPrefix ? [{ status: 200, body: listingOf(null) }] : []),
      { status: 200, body: listingOf('2026-11-28T12:01:00Z') },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const pending = rejection(minter.mint(request));
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST']));
    if (otherPrefix) expect(await minter.list({ namePrefix: 'plugfn:other' })).toEqual([]); // recorded for the POST, no state made
    const [row] = await minter.list({ namePrefix: 'plugfn:' });
    advance(7 * 60_000);
    await minter.revoke(row!.revokeHandle); // judged expired: no request
    answer.open();
    const error = await pending;
    expect([error.code, error.revokeHandle]).toEqual(['provider_error', undefined]);
    expect(error.message).toContain('; it was deleted');
    expect(calls.at(-1)!.method).toBe('DELETE');
  });

  it('judges a POST answer before releasing its watch, so a judged expiry forgotten and collected just after the answer stays judged', async () => {
    // A WeakRef whose targets the test drops, standing in for a collection at an exact point between two microtasks.
    let collected = false;
    class DroppableRef<T extends object> {
      constructor(private readonly target: T) {}
      deref(): T | undefined {
        return collected ? undefined : this.target;
      }
    }
    vi.stubGlobal('WeakRef', DroppableRef);
    try {
      for (let ticks = 0; ticks < 40; ticks++) {
        collected = false;
        const answer = gate();
        const { minter, calls, advance } = minterWith([
          { after: answer.opened, then: { echo: {} } },
          { status: 200, body: listingOf('2026-11-28T12:10:00Z') },
          { echo: { id: cfId(0x700000 + ticks) } },
        ]);
        const pending = minter.mint(request).then(() => 'minted', (e: unknown) => (e as CredentialMinterError).code);
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        advance(pastRequested);
        await minter.revoke((await minter.list({ namePrefix: 'plugfn:' }))[0]!.revokeHandle); // judged expired: no request
        answer.open();
        for (let i = 0; i < ticks; i++) await Promise.resolve();
        const other = minter.mint(request); // its pruning stops keeping the judged state
        collected = true;
        advance(-pastRequested + 5 * 60_000); // the clock is corrected to 12:05
        expect([ticks, await pending]).toEqual([ticks, 'provider_error']);
        await other;
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  /** A full scan of `ids` tokens named `name` (50 a page) from `cfId(from)`, each listed until `expiresOn`. */
  const pages = (from: number, ids = 5000, expiresOn = '2026-11-28T12:10:00Z'): RecordedResponse[] =>
    Array.from({ length: Math.ceil(ids / 50) }, (_, page) => ({
      status: 200,
      body: envelope(
        Array.from({ length: Math.min(50, ids) }, (_, i) => ({ id: cfId(from + page * 50 + i), name, status: 'active', expires_on: expiresOn, policies: [] })),
        { result_info: { page: page + 1, per_page: 50, count: Math.min(50, ids), total_count: ids, total_pages: Math.ceil(ids / 50) } },
      ),
    }));

  /** Runs `body` with WeakRef stubbed so the test drops every weakly held state at an exact point (`collect`). */
  async function withDroppableRefs(body: (collect: () => void) => Promise<void>): Promise<void> {
    let collected = false;
    class DroppableRef<T extends object> {
      constructor(private readonly target: T) {}
      deref(): T | undefined {
        return collected ? undefined : this.target;
      }
    }
    vi.stubGlobal('WeakRef', DroppableRef);
    try {
      await body(() => {
        collected = true;
      });
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it('keeps an expiry judged while a POST is pending visible to it after a later listing reopens it and it is pruned and collected', async () => {
    await withDroppableRefs(async (collect) => {
      const answer = gate();
      const { minter, calls, advance } = minterWith([
        { after: answer.opened, then: { echo: {} } }, // reports the requested 12:10
        { status: 200, body: listingOf('2026-11-28T12:01:00Z') },
        { status: 200, body: listingOf('2026-11-28T12:03:00Z') },
        { status: 200, body: listPage([], 1, 1) },
        { status: 200, body: envelope({ id: TOKEN_ID }) },
      ]);
      const pending = rejection(minter.mint(request));
      await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST']));
      advance(7 * 60_000); // 12:07: past 12:01 plus the tolerance
      await minter.revoke((await minter.list({ namePrefix: 'plugfn:' }))[0]!.revokeHandle); // judged expired: no request
      await minter.list({ namePrefix: 'plugfn:' }); // 12:03 reopens the judgement
      advance(90_000); // 12:08:30: past 12:03 plus the tolerance, before 12:10
      await minter.list({ namePrefix: 'plugfn:' }); // stops keeping the reopened state
      collect();
      answer.open();
      const error = await pending;
      expect(error.revokeHandle).toBeUndefined();
      expect([error.code, error.message]).toEqual(['provider_error', expect.stringContaining('was already judged past its expires_on')]);
      for (const text of [error.message, String(error.stack), JSON.stringify(error)]) expect(text).not.toContain(childToken());
      expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'GET', 'GET', 'DELETE']); // the answer reports it live until 12:10
    });
  });

  it('keeps a later listed expiry forgotten while a list scan is paused, so its older row never undercuts it after a clock correction', async () => {
    await withDroppableRefs(async (collect) => {
      const page2 = gate();
      const { minter, calls, advance } = minterWith([
        { status: 200, body: listingOf('2026-11-28T12:01:00Z') },
        {
          status: 200,
          body: envelope([{ id: TOKEN_ID, name, status: 'active', expires_on: '2026-11-28T12:01:00Z', policies: [] }], {
            result_info: { page: 1, per_page: 50, count: 1, total_count: 2, total_pages: 2 },
          }),
        },
        { after: page2.opened, then: { status: 200, body: listPage([{ id: cfId(0x900000), name: 'plugfn:other' }], 2, 2, 2) } },
        { status: 200, body: listingOf('2026-11-28T12:03:00Z') },
        { status: 200, body: listPage([], 1, 1) },
        { status: 200, body: envelope({ id: TOKEN_ID }) },
      ]);
      advance(7 * 60_000); // 12:07: past 12:01 plus the tolerance
      await minter.revoke((await minter.list({ namePrefix: 'plugfn:' }))[0]!.revokeHandle); // judged expired: no request
      const scan = minter.list({ namePrefix: 'plugfn:' });
      await vi.waitFor(() => expect(calls).toHaveLength(3)); // page 1 (12:01) read, page 2 pending
      await minter.list({ namePrefix: 'plugfn:' }); // 12:03 reopens the judgement
      advance(90_000); // 12:08:30: past 12:03 plus the tolerance
      await minter.list({ namePrefix: 'plugfn:' }); // stops keeping the reopened state
      collect();
      advance(-90_000); // the clock is corrected to 12:07, within 12:03 plus the tolerance
      page2.open();
      const [row] = await scan;
      await minter.revoke(row!.revokeHandle); // the 12:03 listing may still be live: it is deleted
      expect(calls.map((c) => c.method)).toEqual(['GET', 'GET', 'GET', 'GET', 'GET', 'DELETE']);
    });
  });

  it('counts each ID once toward a pending scan\'s bound, so forgetting an ID it already holds never overflows it', async () => {
    const page2 = gate();
    const { minter, calls, advance } = minterWith([
      { status: 200, body: listPage([{ id: cfId(0xa00000), name: 'plugfn:other' }], 1, 2, 2) },
      { after: page2.opened, then: { status: 200, body: listPage([{ id: cfId(0xa00001), name: 'plugfn:other' }], 2, 2, 2) } },
      ...pages(0xb00000),
      ...pages(0xc00000),
      { status: 200, body: listPage([{ id: cfId(0xb00000), name }], 1, 1) },
    ]);
    const scan = minter.list({ namePrefix: 'plugfn:' });
    await vi.waitFor(() => expect(calls).toHaveLength(2)); // page 1 read, page 2 pending
    advance(pastRequested); // every listed 12:10 expiry has passed: each listed state is forgotten by the next prune
    const held = [await minter.list({ namePrefix: name }), await minter.list({ namePrefix: name })];
    expect(held.map((rows) => rows.length)).toEqual([5000, 5000]);
    await minter.list({ namePrefix: name }); // reaches an ID the scan's watch already holds, then forgets it again
    page2.open();
    expect(await scan).toHaveLength(2);
  }, 30_000);

  it('never lets unrelated expiries pruned while a POST is pending overflow its watch, so a rejected token keeps its reported expiry', async () => {
    const answer = gate();
    const denied: RecordedResponse = { status: 403, body: failure(9109, 'Unauthorized to access requested resource') };
    const { minter, calls, advance } = minterWith([
      ...pages(0xd00000),
      ...pages(0xe00000),
      ...pages(0xf00000, 1),
      { after: answer.opened, then: { echo: {} } }, // reports the requested 12:10
      { status: 200, body: listPage([], 1, 1) },
      denied,
      denied,
      denied,
      denied,
    ]);
    const held = [await minter.list({ namePrefix: name }), await minter.list({ namePrefix: name }), await minter.list({ namePrefix: name })];
    expect(held.map((rows) => rows.length)).toEqual([5000, 5000, 1]);
    const pending = rejection(minter.mint(request));
    await vi.waitFor(() => expect(calls.at(-1)!.method).toBe('POST'));
    advance(pastRequested); // 12:15: the 10,001 listed states and the requested 12:10 have passed
    await minter.list({ namePrefix: name }); // prunes the listed states while the POST is pending
    answer.open();
    const error = await pending;
    if (error.revokeHandle !== undefined) await minter.revoke(error.revokeHandle as never);
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0); // past its reported 12:10: no cleanup request
  }, 30_000);

  it('still gives a pending POST the expiry a scan listed when unrelated expiries overflow that scan\'s watch', async () => {
    const [answer, scanned] = [gate(), gate()];
    const { minter, calls, advance } = minterWith([
      ...pages(0x100000, 5000, '2026-11-28T12:01:00Z'),
      ...pages(0x200000, 5000, '2026-11-28T12:01:00Z'),
      ...pages(0x300000, 1, '2026-11-28T12:01:00Z'),
      { after: answer.opened, then: { echo: {} } }, // reports the requested 12:10
      { after: scanned.opened, then: { status: 200, body: listingOf('2026-11-28T13:10:00Z') } },
      { status: 200, body: listPage([], 1, 1) },
      { status: 200, body: envelope({ id: TOKEN_ID }) },
    ]);
    const held = [await minter.list({ namePrefix: name }), await minter.list({ namePrefix: name }), await minter.list({ namePrefix: name })];
    expect(held.map((rows) => rows.length)).toEqual([5000, 5000, 1]);
    const pending = rejection(minter.mint(request));
    const scan = minter.list({ namePrefix: 'plugfn:' }).then(() => 'listed', (e: unknown) => (e as CredentialMinterError).code);
    await vi.waitFor(() => expect(calls.slice(-2).map((c) => c.method)).toEqual(['POST', 'GET']));
    advance(7 * 60_000); // 12:07: the 10,001 listed 12:01 expiries have passed
    await minter.list({ namePrefix: name }); // prunes them: the pending scan's watch overflows
    scanned.open();
    expect(['listed', 'provider_error']).toContain(await scan); // failed retryably or not, its rows reach the pending POST
    answer.open();
    const error = await pending;
    expect([error.code, error.revokeHandle]).toEqual(['provider_error', undefined]);
    expect(error.message).toContain('was listed with a later or unknown expires_on');
    expect(calls.at(-1)!.method).toBe('DELETE');
  }, 30_000);

  it('counts only unpinned confirmed deletes toward the cap, so a delete held pinned never evicts a newer one', async () => {
    const ids = Array.from({ length: CAP }, (_, i) => cfId(0x800000 + i));
    const first = gate();
    const second = gate();
    const { minter, calls } = minterWith([
      { echo: {} },
      { status: 200, body: listingOf('2026-11-28T12:10:00Z') },
      { after: first.opened, then: { status: 200, body: envelope({ id: TOKEN_ID }) } },
      { after: second.opened, then: { status: 404, body: failure(1003, 'Token not found') } },
      ...ids.flatMap((id): RecordedResponse[] => [{ echo: { id } }, { status: 200, body: envelope({ id }) }]),
      { status: 200, body: listPage([{ id: ids[0]!, name }], 1, 1) },
    ]);
    const minted = await minter.mint(request);
    const [row] = await minter.list({ namePrefix: 'plugfn:' });
    const revoking = minter.revoke(minted.revokeHandle);
    const holding = minter.revoke(row!.revokeHandle); // a second DELETE for the same token keeps its state pinned
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE', 'DELETE']));
    first.open();
    await revoking; // confirmed, still pinned by the second revoke
    for (const _id of ids) await minter.revoke((await minter.mint(request)).revokeHandle);
    second.open();
    await holding;
    expect(keptTokenStates(minter)).toBe(CAP); // the newest CAP confirmed deletes
    await settleAndCollect(); // no dropped handle keeps an evicted state reachable
    const [stale] = await minter.list({ namePrefix: 'plugfn:' }); // names the oldest of them
    await minter.revoke(stale!.revokeHandle);
    expect(calls).toHaveLength(4 + 2 * CAP + 1);
  }, 30_000);
});

describe('Cloudflare token minter: lists without total_pages', () => {
  /** A page as Cloudflare documents it: page, per_page, count and total_count, no total_pages. */
  const documentedPage = (from: number, size: number, pageNo: number, totalCount: number, perPage: unknown) =>
    envelope(
      Array.from({ length: size }, (_, i) => ({ id: cfId(0x300000 + from + i), name: `plugfn:session-${from + i}`, status: 'active', expires_on: '2026-11-28T12:10:00Z', policies: [] })),
      { result_info: { page: pageNo, per_page: perPage, count: size, total_count: totalCount } },
    );

  it('reads one page when total_count fits it', async () => {
    const { minter, calls } = minterWith([{ status: 200, body: documentedPage(0, 1, 1, 1, 50) }]);
    const listed = await minter.list({ namePrefix: 'plugfn:' });
    expect(listed.map((t) => t.id)).toEqual([cfId(0x300000)]);
    expect(calls).toHaveLength(1);
  });

  it('reads ceil(total_count / per_page) pages', async () => {
    const { minter, calls } = minterWith([
      { status: 200, body: documentedPage(0, 50, 1, 120, 50) },
      { status: 200, body: documentedPage(50, 50, 2, 120, 50) },
      { status: 200, body: documentedPage(100, 20, 3, 120, 50) },
    ]);
    const listed = await minter.list({ namePrefix: 'plugfn:' });
    expect(listed).toHaveLength(120);
    expect(calls.map((c) => c.url.slice(BASE.length))).toEqual([1, 2, 3].map((page) => `/accounts/${ACCOUNT}/tokens?page=${page}&per_page=50`));
  });

  it.each([
    ['no per_page', undefined],
    ['a zero per_page', 0],
    ['a text per_page', '50'],
  ])('fails a list with no total_pages and %s', async (_label, perPage) => {
    const { minter } = minterWith([{ status: 200, body: documentedPage(0, 1, 1, 1, perPage) }]);
    const error = await rejection(minter.list({ namePrefix: 'plugfn:' }));
    expect(error.code).toBe('provider_error');
    expect(error.message).toContain('a body the minter cannot read');
  });
});
