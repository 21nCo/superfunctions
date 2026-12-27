import { describe, expect, it } from 'vitest';
import type { AuthFnRuntimeConfig } from 'authfn';
import { AuthFnValidationError } from 'authfn/core/errors';
import { authFnPasswordPlugin, type PasswordPluginConfig } from '@authfn/password';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import {
  createAuthFnClient,
  createAuthFnRegionalClient,
  type AuthFnClientRequestMetric,
  type AuthFnErrorEnvelope
} from '../index.js';
import { createTestServer } from './test-server.js';

const BASE_URL = 'https://account.example.test/auth';
const EMAIL = 'account-holder@example.test';
// Both contain "password", as the route's own field and flag names do.
const OLD_PASSWORD = 'test-old-password-01';
const NEW_PASSWORD = 'test-new-password-02';
const WRONG_PASSWORD = 'test-wrong-password-03';
const REFUSED_PASSWORD = 'test-refused-password-04';
const ALL_PASSWORDS = [OLD_PASSWORD, NEW_PASSWORD, WRONG_PASSWORD, REFUSED_PASSWORD];

/** A signed-up account on its own server, and a browser-like client that keeps its cookies. */
async function createAccount(
  { transactions = true, ...plugin }: PasswordPluginConfig & { transactions?: boolean } = {}
) {
  const memory = memoryAdapter({ debug: false });
  const database = transactions ? memory : new Proxy(memory, {
    get: (target, property) => property === 'capabilities'
      ? { ...target.capabilities, transactions: { supported: false, nested: false } }
      : Reflect.get(target, property)
  });
  const server = createTestServer({
    database,
    namespace: 'authfn',
    plugins: [authFnPasswordPlugin(plugin)]
  } as AuthFnRuntimeConfig);

  const cookies = new Map<string, string>();
  const cookieHeader = () => [...cookies].map((pair) => pair.join('=')).join('; ');
  const metrics: AuthFnClientRequestMetric[] = [];
  const changeRequests: Request[] = [];
  const options = {
    baseUrl: BASE_URL,
    cookieAccessor: cookieHeader,
    onRequestMetric: (metric: AuthFnClientRequestMetric) => { metrics.push(metric); },
    fetch: (async (input, init) => {
      const request = new Request(input, init);
      if (cookies.size > 0) request.headers.set('cookie', cookieHeader());
      if (request.url.endsWith('/password/change')) changeRequests.push(request.clone());
      const response = await server.router.handle(request);
      for (const cookie of response.headers.getSetCookie()) {
        const [name, value] = cookie.split(';')[0]!.split('=') as [string, string];
        if (value) cookies.set(name, value);
        else cookies.delete(name);
      }
      return response;
    }) as typeof fetch
  };
  const client = createAuthFnClient(options);
  const signUp = await client.signUpWithPassword({ email: EMAIL, password: OLD_PASSWORD });
  expect(signUp.ok).toBe(true);

  return {
    client,
    options,
    metrics,
    changeRequests,
    change: (currentPassword = OLD_PASSWORD, newPassword = NEW_PASSWORD) =>
      client.changePassword({ currentPassword, newPassword }),
    signIn: (password: string) => client.signInWithPassword({ email: EMAIL, password }),
    expireSessions: () => memory.updateMany({
      model: 'sessions',
      namespace: 'authfn',
      where: [],
      data: { expiresAt: new Date(0) }
    })
  };
}

/** The error of a refused change, which repeats no password. */
function errorOf(result: { ok: true } | AuthFnErrorEnvelope): AuthFnErrorEnvelope['error'] {
  if (result.ok) throw new Error('the change should have been refused');
  expectNoPassword(result);
  return result.error;
}

function expectNoPassword(value: unknown) {
  const text = JSON.stringify(value);
  for (const password of ALL_PASSWORDS) expect(text).not.toContain(password);
}

const answering = (respond: () => Response | Promise<Response>, onRequestMetric?: (metric: AuthFnClientRequestMetric) => void) =>
  createAuthFnClient({ baseUrl: BASE_URL, fetch: async () => respond(), onRequestMetric });

const refusal = (error: Record<string, unknown>, status: number) => () => Response.json({
  ok: false,
  error: { message: `refused ${OLD_PASSWORD}`, retryable: false, ...error },
  requestId: `req-${NEW_PASSWORD}`
}, { status });

describe('changePassword', () => {
  it('changes the password, after which only the new one signs in', async () => {
    const account = await createAccount();

    expect(await account.change()).toEqual({
      ok: true,
      data: { passwordUpdated: true },
      requestId: expect.any(String)
    });

    const [request] = account.changeRequests;
    expect(request!.method).toBe('POST');
    expect(request!.credentials).toBe('include');
    expect(request!.headers.get('x-authfn-csrf')).toMatch(/^csrf_/);
    expect(await request!.json()).toEqual({ currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD });

    const session = await account.client.getSession();
    expect(session.ok && session.data.session?.primaryEmail).toBe(EMAIL);
    expect(errorOf(await account.signIn(OLD_PASSWORD)).code).toBe('AUTHFN_INVALID_CREDENTIALS');
    expect((await account.signIn(NEW_PASSWORD)).ok).toBe(true);
    expectNoPassword(account.metrics);
  });

  it('reports a wrong current password, and a retry succeeds', async () => {
    const account = await createAccount();

    expect(errorOf(await account.change(WRONG_PASSWORD))).toEqual({
      code: 'AUTHFN_INVALID_CREDENTIALS',
      message: 'AuthFn request failed (401)',
      retryable: false,
      details: { status: 401 }
    });
    expect((await account.change()).ok).toBe(true);
    expectNoPassword(account.metrics);
  });

  it('reports an expired session, and a retry after signing in succeeds', async () => {
    const account = await createAccount();
    await account.expireSessions();

    expect(errorOf(await account.change()).code).toBe('AUTHFN_SESSION_EXPIRED');
    expect((await account.signIn(OLD_PASSWORD)).ok).toBe(true);
    expect((await account.change()).ok).toBe(true);
  });

  it('reports a password the provider refuses, and a retry succeeds', async () => {
    const account = await createAccount({
      compromisedPasswordChecker: async ({ password }) => {
        if (password === REFUSED_PASSWORD) {
          throw new AuthFnValidationError(`refused ${password}`, { password });
        }
        return { compromised: false };
      }
    });

    expect(errorOf(await account.change(OLD_PASSWORD, REFUSED_PASSWORD))).toMatchObject({
      code: 'AUTHFN_VALIDATION_ERROR',
      details: { status: 400, field: 'password' }
    });
    expect((await account.change()).ok).toBe(true);
  });

  it('names the limit a too short password missed', async () => {
    const account = await createAccount();

    const { code, details } = errorOf(await account.change(OLD_PASSWORD, 'short'));
    expect(code).toBe('AUTHFN_VALIDATION_ERROR');
    expect(details).toEqual({ status: 400, field: 'password', minLength: expect.any(Number) });
  });

  it('reports that changing the password is not available on the database', async () => {
    const account = await createAccount({ transactions: false });

    expect(errorOf(await account.change())).toMatchObject({
      code: 'AUTHFN_NOT_IMPLEMENTED',
      retryable: false,
      details: { status: 501 }
    });
    expect((await account.signIn(OLD_PASSWORD)).ok).toBe(true);
  });

  it('goes to the current region of a regional client', async () => {
    const account = await createAccount();
    const { baseUrl: _baseUrl, ...clientOptions } = account.options;
    const regional = createAuthFnRegionalClient({
      defaultRegionId: 'us',
      resolveBaseUrl: (regionId) => `https://${regionId}.example.test/auth`,
      clientOptions
    });
    regional.setCurrentRegionId('eu');

    expect((await regional.changePassword({ currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD })).ok).toBe(true);
    expect(account.changeRequests.map(({ url }) => url)).toEqual(['https://eu.example.test/auth/password/change']);
  });
});

describe('changePassword answers that repeat a password', () => {
  const input = { currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD };

  it('keeps the code and the known details only', async () => {
    const client = answering(refusal({
      code: 'AUTHFN_VALIDATION_ERROR',
      details: { field: 'newPassword', maxBytes: 1024, exposureCount: 3, received: NEW_PASSWORD, [OLD_PASSWORD]: true }
    }, 400));

    const result = await client.changePassword(input);
    expect(errorOf(result)).toEqual({
      code: 'AUTHFN_VALIDATION_ERROR',
      message: 'AuthFn request failed (400)',
      retryable: false,
      details: { status: 400, field: 'newPassword', maxBytes: 1024, exposureCount: 3 }
    });
  });

  it('omits a handoff field from a password validation error', async () => {
    const client = answering(refusal({ code: 'AUTHFN_VALIDATION_ERROR', details: { field: 'verifier' } }, 400));

    expect(await client.changePassword({ ...input, newPassword: 'verifier' }))
      .toHaveProperty('error.details', { status: 400 });
  });

  it('omits a password field from a handoff validation error', async () => {
    const client = answering(refusal({ code: 'AUTHFN_VALIDATION_ERROR', details: { field: 'newPassword' } }, 400));

    expect(await client.exchangeSocialHandoff({ code: 'newPassword', verifier: 'test-verifier' }))
      .toHaveProperty('error.details', { status: 400 });
  });

  it.each([
    ['a count equal to the password', '12345678', { exposureCount: 12345678 }],
    ['a count that is not a whole number', OLD_PASSWORD, { exposureCount: 1.5, minLength: OLD_PASSWORD }]
  ])('drops %s', async (_label, currentPassword, details) => {
    const client = answering(refusal({ code: 'AUTHFN_VALIDATION_ERROR', details }, 400));

    expect(errorOf(await client.changePassword({ ...input, currentPassword })).details).toEqual({ status: 400 });
  });

  it('keeps the typed code when the password is part of its text', async () => {
    const client = answering(refusal({ code: 'AUTHFN_INVALID_CREDENTIALS' }, 401));

    expect(errorOf(await client.changePassword({ ...input, currentPassword: 'CREDENTIALS' })).code)
      .toBe('AUTHFN_INVALID_CREDENTIALS');
  });

  it('redacts a reflected password that equals a handoff error code', async () => {
    const code = 'AUTHFN_OAUTH_STATE_REPLAYED';
    const client = answering(refusal({ code }, 409));

    expect(errorOf(await client.changePassword({ ...input, newPassword: code })).code).toBe('AUTHFN_INTERNAL_ERROR');
    expect(errorOf(await client.changePassword(input)).code).toBe(code);
  });

  it('redacts a reflected handoff secret that equals a password error code', async () => {
    const code = 'AUTHFN_INVALID_CREDENTIALS';
    const client = answering(refusal({ code }, 401));

    expect(await client.exchangeSocialHandoff({ code, verifier: 'test-verifier' }))
      .toHaveProperty('error.code', 'AUTHFN_INTERNAL_ERROR');
  });

  it.each([
    ['newPassword', { ...input, currentPassword: 'newPassword' }, { status: 409 }],
    ['AUTHFN_SESSION_EXPIRED', { ...input, newPassword: 'AUTHFN_SESSION_EXPIRED' }, { status: 409 }],
    ['aws:eu-west-1', input, { status: 409, regionId: 'aws:eu-west-1' }]
  ])('keeps region %s only when it shares no text with a password', async (regionId, credentials, details) => {
    const client = answering(refusal({ code: 'AUTHFN_REGION_MISMATCH', details: { regionId } }, 409));

    const error = errorOf(await client.changePassword(credentials));
    expect(error.code).toBe('AUTHFN_REGION_MISMATCH');
    expect(error.details).toEqual(details);
  });

  it('checks decoded regional URL parameters against both passwords', async () => {
    const currentPassword = 'test old pass';
    const newPassword = 'test new pass';
    const authority = `https://eu.example.test/auth?${new URLSearchParams({ [currentPassword]: 'next' })}`;
    const redirectTo = `https://eu.example.test/auth?${new URLSearchParams({ next: newPassword })}`;
    const client = answering(refusal({
      code: 'AUTHFN_REGION_MISMATCH', details: { regionId: 'eu', authority, redirectTo }
    }, 409));

    expect(await client.changePassword({ currentPassword, newPassword }))
      .toHaveProperty('error.details', { status: 409, regionId: 'eu' });
  });

  const nestedPath = encodeURIComponent('/account?p=test+new+pass');
  it.each([
    ['a fragment key', '/continue#test+old+pass=next', 'test new pass'],
    ['a fragment value', '/continue#next=test+new+pass', 'test new pass'],
    ['a nested query value', `/continue?${new URLSearchParams({ next: '/account?p=test+new+pass' })}`, 'test new pass'],
    ['a nested fragment value', `/continue#${new URLSearchParams({ next: '/account?p=test%2Bnew+pass' })}`, 'test+new pass'],
    ['a nested query value with a BOM', `/continue?${new URLSearchParams({ next: '/account?p=test%EF%BB%BFpass' })}`, 'test\uFEFFpass'],
    ['a nested URL in a relative path', `/continue/${nestedPath}`, 'test new pass'],
    ['a nested URL in an absolute path', `https://account.example.test/${nestedPath}`, 'test new pass'],
    ['a nested URL in a path removed by normalization', `/continue/${nestedPath}/../done`, 'test new pass']
  ])('redacts a redirect carrying a password in %s', async (_label, redirectTo, newPassword) => {
    const client = answering(() => new Response(null, { status: 307, headers: { location: redirectTo } }));

    const error = errorOf(await client.changePassword({ currentPassword: 'test old pass', newPassword }));
    expect(error.code).toBe('AUTHFN_REDIRECT_REQUIRES_NAVIGATION');
    expect(error.details).toEqual({ status: 307 });
  });

  /** Every character percent-encoded, in `layers` layers. */
  const encodeLayers = (text: string, layers: number) => {
    let encoded = [...text].map((character) => `%${character.charCodeAt(0).toString(16)}`).join('');
    for (let layer = 1; layer < layers; layer += 1) encoded = encoded.replaceAll('%', '%25');
    return encoded;
  };

  it('drops a URL encoded in more layers than the check decodes, and keeps the plain region address', async () => {
    const authority = 'https://eu.example.test/auth';
    const client = answering(refusal({
      code: 'AUTHFN_REGION_MISMATCH',
      details: { regionId: 'eu', authority, redirectTo: `${authority}/${encodeLayers(NEW_PASSWORD, 4)}` }
    }, 409));

    expect(errorOf(await client.changePassword(input)).details).toEqual({ status: 409, regionId: 'eu', authority });
  });

  it('redacts a password whose space is a plus sign above further encoding layers', async () => {
    // One layer down the path reads 'test%2Ba+%2562', the form encoding of 'test+a b' with its last letter encoded twice more.
    const redirectTo = '/continue/test%252Ba%2B%252562';
    const client = answering(() => new Response(null, { status: 307, headers: { location: redirectTo } }));

    expect(errorOf(await client.changePassword({ ...input, newPassword: 'test+a b' })).details).toEqual({ status: 307 });
  });

  it('keeps a redirect without a password in as many layers as the check decodes', async () => {
    const redirectTo = `/continue/${encodeLayers('settings', 3)}?next=account+settings`;
    const client = answering(() => new Response(null, { status: 307, headers: { location: redirectTo } }));

    expect(errorOf(await client.changePassword(input)).details).toEqual({ status: 307, redirectTo });
  });

  it('keeps a relative redirect whose query and fragment contain no password', async () => {
    const redirectTo = '/continue?next=account+settings#section=sign+in';
    const client = answering(() => new Response(null, { status: 307, headers: { location: redirectTo } }));

    expect(errorOf(await client.changePassword(input)).details).toEqual({ status: 307, redirectTo });
  });

  it('says when the new password may already be active', async () => {
    const client = answering(refusal({ code: 'AUTHFN_INTERNAL_ERROR', details: { passwordMayHaveChanged: true } }, 500));

    expect(errorOf(await client.changePassword(input)).details).toEqual({ status: 500, passwordMayHaveChanged: true });
  });

  it('passes on only the confirmation of a success', async () => {
    const client = answering(() => Response.json({
      ok: true, data: { passwordUpdated: true, newPassword: NEW_PASSWORD }, requestId: 'req_test'
    }));

    expect(await client.changePassword(input)).toEqual({ ok: true, data: { passwordUpdated: true }, requestId: 'req_test' });
  });

  it('reports a success without the confirmation as an error', async () => {
    const client = answering(() => Response.json({ ok: true, data: { received: NEW_PASSWORD }, requestId: 'req_test' }));

    expect(errorOf(await client.changePassword(input)).code).toBe('AUTHFN_INTERNAL_ERROR');
  });

  it('reports a failed request without its text', async () => {
    const metrics: AuthFnClientRequestMetric[] = [];
    const client = answering(
      () => { throw new Error(`could not send ${NEW_PASSWORD}`); },
      (metric) => { metrics.push(metric); }
    );

    expect(errorOf(await client.changePassword(input))).toMatchObject({ code: 'AUTHFN_NETWORK_ERROR', retryable: true });
    expect(metrics).toHaveLength(1);
    expectNoPassword(metrics);
  });
});
