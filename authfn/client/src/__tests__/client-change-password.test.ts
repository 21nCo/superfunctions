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
import { createCookieJar } from '../../../core/src/__tests__/cookie-jar.js';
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

  const cookieJar = createCookieJar();
  const metrics: AuthFnClientRequestMetric[] = [];
  const changeRequests: Request[] = [];
  const options = {
    baseUrl: BASE_URL,
    cookieAccessor: () => cookieJar.header(),
    onRequestMetric: (metric: AuthFnClientRequestMetric) => { metrics.push(metric); },
    fetch: (async (input, init) => {
      const request = new Request(input, init);
      if (cookieJar.header()) request.headers.set('cookie', cookieJar.header());
      if (request.url.endsWith('/password/change')) changeRequests.push(request.clone());
      const response = await server.router.handle(request);
      cookieJar.applySetCookies(response.headers.getSetCookie());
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

  it('names only the fields of its own operation in a validation error', async () => {
    const naming = (field: string) => answering(refusal({ code: 'AUTHFN_VALIDATION_ERROR', details: { field } }, 400));

    expect(await naming('verifier').changePassword({ ...input, newPassword: 'verifier' }))
      .toHaveProperty('error.details', { status: 400 });
    expect(await naming('newPassword').exchangeSocialHandoff({ code: 'newPassword', verifier: 'test-verifier' }))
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

  it('redacts a reflected secret that equals an error code of the other operation', async () => {
    const [handoffCode, passwordCode] = ['AUTHFN_OAUTH_STATE_REPLAYED', 'AUTHFN_INVALID_CREDENTIALS'];
    const client = answering(refusal({ code: handoffCode }, 409));

    expect(errorOf(await client.changePassword({ ...input, newPassword: handoffCode })).code).toBe('AUTHFN_INTERNAL_ERROR');
    expect(errorOf(await client.changePassword(input)).code).toBe(handoffCode);
    expect(await answering(refusal({ code: passwordCode }, 401)).exchangeSocialHandoff({ code: passwordCode, verifier: 'test-verifier' }))
      .toHaveProperty('error.code', 'AUTHFN_INTERNAL_ERROR');
  });

  it.each([
    ['newPassword', { ...input, currentPassword: 'newPassword' }, { status: 409 }],
    ['AUTHFN_SESSION_EXPIRED', { ...input, newPassword: 'AUTHFN_SESSION_EXPIRED' }, { status: 409 }],
    ['verifier', { ...input, newPassword: 'verifier' }, { status: 409 }],
    ['aws:eu-west-1', input, { status: 409, regionId: 'aws:eu-west-1' }],
    ['EU_west.2', input, { status: 409, regionId: 'EU_west.2' }],
    ['eu west', input, { status: 409 }],
    ['eu/west', input, { status: 409 }]
  ])('keeps region %s only when it is plain and shares no text with a password', async (regionId, credentials, details) => {
    const client = answering(refusal({ code: 'AUTHFN_REGION_MISMATCH', details: { regionId } }, 409));

    const error = errorOf(await client.changePassword(credentials));
    expect(error.code).toBe('AUTHFN_REGION_MISMATCH');
    expect(error.details).toEqual(details);
  });

  // Mostly non-ASCII, so its coded forms share no run of characters with it.
  const ACCENTED = '\u00fcbergr\u00f6\u00dfentr\u00e4ger';
  const codedHost = new URL(`https://${ACCENTED}.example.test`).hostname;
  /** Every character percent-encoded as one Latin-1 byte. */
  const latin1 = (text: string) =>
    [...text].map((character) => `%${character.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');

  it.each([
    ['a plus sign for a space', 'test+new+pass', 'test new pass'],
    ['letters in another encoding', latin1(ACCENTED), ACCENTED],
    ['a coded host name', codedHost.split('.')[0]!, ACCENTED],
    ['a coded host name in upper case', codedHost.split('.')[0]!.toUpperCase(), ACCENTED],
    ['accented capital letters', ACCENTED.toUpperCase(), ACCENTED]
  ])('leaves out a region name that hides a password as %s', async (_label, regionId, newPassword) => {
    const metrics: AuthFnClientRequestMetric[] = [];
    const client = answering(() => {
      const response = refusal({ code: 'AUTHFN_REGION_MISMATCH', details: { regionId } }, 409)();
      response.headers.set('x-account-region', regionId);
      return response;
    }, (metric) => { metrics.push(metric); });

    const result = await client.changePassword({ ...input, newPassword });
    expect(result).toHaveProperty('error.code', 'AUTHFN_REGION_MISMATCH');
    expect(result).toHaveProperty('error.details', { status: 409 });
    expect(metrics).toHaveLength(1);
    expect(metrics[0]).not.toHaveProperty('accountRegion');
  });

  it.each([
    ['another letter case', 'TEST-NEW-1', 'test-new-1'],
    ['letters that upper case spells differently', 'TESTPASS-1', 'te\u017ftpa\u00df-1'],
    ['a capital sharp s', 'TESTPASS-1', 'TESTPA\u1e9e-1'],
    ['a coded host name', new URL('https://b\u00fccher').hostname, 'b\u00fccher']
  ])('reports no text of the answer that repeats a password in %s', async (_label, text, newPassword) => {
    const metrics: AuthFnClientRequestMetric[] = [];
    const client = answering(() => Response.json(
      { ok: false, error: { code: 'AUTHFN_REGION_MISMATCH', message: text, retryable: false, details: { regionId: text } }, requestId: text },
      { status: 409, headers: { 'x-request-id': text, 'x-account-region': text, 'x-account-worker-colo': text } }
    ), (metric) => { metrics.push(metric); });

    const result = await client.changePassword({ ...input, newPassword });
    expect(result).toMatchObject({ error: { code: 'AUTHFN_REGION_MISMATCH', details: { status: 409 } }, requestId: 'authfn-redacted' });
    expect(metrics).toHaveLength(1);
    expect(JSON.stringify([result, metrics])).not.toContain(text);
  });

  it('replaces an error code that repeats a password in another letter case', async () => {
    const client = answering(refusal({ code: 'TEST_NEW_1' }, 409));

    expect(errorOf(await client.changePassword(input)).code).toBe('TEST_NEW_1');
    expect(errorOf(await client.changePassword({ ...input, newPassword: 'test_new_1' })).code).toBe('AUTHFN_INTERNAL_ERROR');
  });

  /** `text` in `layers` layers of percent encoding. */
  const encodeLayers = (text: string, layers: number) => {
    let encoded = latin1(text);
    for (let layer = 1; layer < layers; layer += 1) encoded = encoded.replaceAll('%', '%25');
    return encoded;
  };
  const nestedPath = encodeURIComponent('/account?p=test+new+pass');

  it.each([
    ['no password in it', '/auth', NEW_PASSWORD],
    ['a password in a coded host name', `//${codedHost}/auth`, ACCENTED],
    ['a password in another encoding', `/auth/${latin1(ACCENTED)}`, ACCENTED],
    ['a password in a query key', '/auth?test+new+pass=next', 'test new pass'],
    ['a password in a query value', '/auth?next=test+new+pass', 'test new pass'],
    ['a password in a fragment key', '/auth#test+new+pass=next', 'test new pass'],
    ['a password in a fragment value', '/auth#next=test+new+pass', 'test new pass'],
    ['a password in a nested query value', `/auth?${new URLSearchParams({ next: '/account?p=test+new+pass' })}`, 'test new pass'],
    ['a password in a nested fragment value', `/auth#${new URLSearchParams({ next: '/account?p=test%2Bnew+pass' })}`, 'test+new pass'],
    ['a password in a nested query value with a BOM', `/auth?${new URLSearchParams({ next: '/account?p=test%EF%BB%BFpass' })}`, 'test\uFEFFpass'],
    ['a password in a nested URL in a path', `/auth/${nestedPath}`, 'test new pass'],
    ['a password in a nested URL in a path removed by normalization', `/auth/${nestedPath}/../done`, 'test new pass'],
    ['a password in many layers of encoding', `/auth/${encodeLayers(NEW_PASSWORD, 4)}`, NEW_PASSWORD],
    ['a password with a plus sign above further layers of encoding', '/auth/test%252Ba%2B%252562', 'test+a b']
  ])('carries no address, with %s', async (_label, reference, newPassword) => {
    const authority = 'https://eu.example.test/auth';
    const redirectTo = new URL(reference, authority).href;
    const credentials = { currentPassword: OLD_PASSWORD, newPassword };

    const mismatch = answering(refusal({
      code: 'AUTHFN_REGION_MISMATCH',
      details: { regionId: 'eu', authority, redirectTo, continueLocally: false }
    }, 409));
    expect(await mismatch.changePassword(credentials))
      .toHaveProperty('error.details', { status: 409, regionId: 'eu', continueLocally: false });

    const redirect = answering(() => new Response(null, { status: 307, headers: { location: reference } }));
    const redirected = await redirect.changePassword(credentials);
    expect(redirected).toHaveProperty('error.code', 'AUTHFN_REDIRECT_REQUIRES_NAVIGATION');
    expect(redirected).toHaveProperty('error.details', { status: 307 });
  });

  const ADDRESS = 'https://elsewhere.example.test/continue';
  const everyDetail = Object.fromEntries([
    'regionId', 'authority', 'redirectTo', 'continueLocally', 'resetAt', 'field', 'minLength', 'maxBytes', 'exposureCount',
    'passwordMayHaveChanged', 'status', 'url'
  ].map((field) => [field, ADDRESS]));

  it.each<[string, () => Response]>([
    ...[
      'AUTHFN_REGION_MISMATCH', 'AUTHFN_REDIRECT_REQUIRES_NAVIGATION', 'AUTHFN_VALIDATION_ERROR', 'AUTHFN_RATE_LIMITED',
      'AUTHFN_INTERNAL_ERROR', 'AUTHFN_OTHER', ADDRESS
    ].map((code): [string, () => Response] => [`the code ${code}`, refusal({ code, message: ADDRESS, details: everyDetail }, 409)]),
    ...[301, 302, 303, 307, 308].map((status): [string, () => Response] => [
      `a ${status} redirect`, () => new Response(null, { status, headers: { location: ADDRESS, 'x-request-id': ADDRESS } })
    ]),
    ['a relative redirect', () => new Response(null, { status: 307, headers: { location: '/elsewhere' } })],
    ['text that is not JSON', () => new Response(ADDRESS, { status: 502 })],
    ['a success without the confirmation', () => Response.json({ ok: true, data: { redirectTo: ADDRESS }, requestId: ADDRESS })],
    ['no answer', () => { throw new Error(ADDRESS); }]
  ])('carries no web address from %s', async (_label, respond) => {
    const result = await answering(respond).changePassword(input);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('elsewhere');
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
