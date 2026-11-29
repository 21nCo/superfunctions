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

const listPage = (tokens: { id: string; name: string }[], pageNo: number, total: number) =>
  envelope(
    tokens.map((t) => ({ ...t, status: 'active', expires_on: '2026-11-28T12:10:00Z', policies: [] })),
    { result_info: { page: pageNo, per_page: 50, count: tokens.length, total_count: tokens.length, total_pages: total } },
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

  it('takes a 404 as deleted only when a full token list no longer has the token', async () => {
    const notFound: RecordedResponse = { status: 404, body: failure(7003, 'Could not route to /accounts/x/tokens/y, perhaps your object identifier is invalid?') };
    const gone = minterWith([{ echo: {} }, notFound, { status: 200, body: listPage([{ id: cfId(0x71), name: 'plugfn:other' }], 1, 1) }]);
    await gone.minter.revoke((await gone.minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 })).revokeHandle);
    expect(gone.calls.map((c) => [c.method, c.url])).toEqual([
      ['POST', `${BASE}/accounts/${ACCOUNT}/tokens`],
      ['DELETE', `${BASE}/accounts/${ACCOUNT}/tokens/${TOKEN_ID}`],
      ['GET', `${BASE}/accounts/${ACCOUNT}/tokens?page=1&per_page=50`],
    ]);

    const live = minterWith([
      { echo: {} },
      notFound,
      { status: 200, body: listPage([{ id: TOKEN_ID, name: `plugfn:${SESSION}` }], 1, 1) },
      notFound,
      { status: 404, body: failure(7003, 'Could not route to /accounts/x/tokens') },
    ]);
    const { revokeHandle } = await live.minter.mint({ installation: INSTALLATION, scope: SCOPE, ttl: 600 });
    expect((await rejection(live.minter.revoke(revokeHandle))).code).toBe('provider_error');
    expect((await rejection(live.minter.revoke(revokeHandle))).code).toBe('installation_not_found');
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
      { status: 200, body: page([], 1, 2) },
      { status: 200, body: page([{ id: cfId(5), name: 'plugfn:orphan' }], 2, 2) },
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
        { status: 200, body: page([{ id: cfId(1), name: 'plugfn:session-1' }, { id: cfId(2), name: 'deploy' }], 1, 2) },
        { status: 200, body: page([{ id: cfId(3), name: 'plugfn:session-12' }, { id: cfId(4), name: 'plugfn:other' }], 2, 2) },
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

  it('redacts a child value of any shape from revoke, list and cleanup errors', async () => {
    const value = 'test-short-child-value';
    const echoed = failure(9109, `cannot delete ${value} with ${PARENT_TOKEN}`);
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
    expect(b).toBe(a);
    expect(await minter.mint(keyed)).toBe(a);
    expect(calls).toHaveLength(1);
    expect((await rejection(minter.mint({ ...keyed, ttl: 300 }))).code).toBe('invalid_request');
    await minter.revoke(a.revokeHandle);
    const next = await minter.mint(keyed);
    expect(next.revokeHandle.tokenId).toBe(cfId(0x71));
  });

  it('replays from its own record of expires_on, not the Date the caller holds', async () => {
    const { minter, calls } = minterWith([{ echo: {} }]);
    const first = await minter.mint(keyed);
    first.expiresAt.setTime(0);
    expect(await minter.mint(keyed)).toBe(first);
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
