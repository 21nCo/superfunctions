import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { authFnPasswordPlugin } from '@authfn/password';
import { authFnTwoFactorPlugin } from '@authfn/two-factor';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import type { TwoFactorPluginRuntimeConfig } from '../plugin-types.js';
import { createTestServer } from './test-server.js';

const EMAIL = 'ada@example.com';
const PASSWORD = 'test-password-for-enrollment';
const CALLBACK_ERROR = 'internal rollout service said no';

type Authorize = NonNullable<TwoFactorPluginRuntimeConfig['authorizeEnrollment']>;

/** The six-digit RFC 6238 code for a 30-second step, as an authenticator app computes it. */
function generateTwoFactorTotp(secret: string, now: Date): string {
  const bits = [...secret]
    .map((char) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char).toString(2).padStart(5, '0'))
    .join('');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now.getTime() / 30_000)));
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

async function signedInUser(authorizeEnrollment?: Authorize) {
  let now = new Date('2026-03-22T00:00:00.000Z');
  const twoFactor: TwoFactorPluginRuntimeConfig = {
    now: () => new Date(now),
    recoveryCodeCount: 3,
    encryptionKeyResolver: () => Buffer.alloc(32, 7),
    ...(authorizeEnrollment ? { authorizeEnrollment } : {})
  };
  const config: AuthFnRuntimeConfig = {
    database: memoryAdapter({ debug: false }),
    namespace: 'authfn',
    plugins: [authFnPasswordPlugin(), authFnTwoFactorPlugin()],
    pluginRuntime: { twoFactor }
  };
  const auth = createTestServer(config);
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await auth.router.handle(new Request(`https://account.example.com/auth${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body)
    }));
    return { status: response.status, cookies: response.headers.getSetCookie(), body: await response.json() };
  };
  const signUp = await post('/sign-up/password', { email: EMAIL, password: PASSWORD });
  expect(signUp.status).toBe(200);
  const [account] = await config.database.findMany<{ id: string }>({ model: 'users', namespace: 'authfn', where: [] });
  const pairs = signUp.cookies.map((value) => value.split(';', 1)[0]);
  const cookie = pairs.join('; ');
  const csrf = pairs.find((pair) => pair.startsWith('authfn.csrf='))!.slice('authfn.csrf='.length);
  const signedIn = { cookie, 'x-authfn-csrf': csrf };

  return {
    post,
    cookie,
    csrf,
    userId: account!.id,
    storePrimaryEmail: (primaryEmail: string | null | undefined) => config.database.update({
      model: 'users',
      namespace: 'authfn',
      where: [{ field: 'id', operator: 'eq', value: account!.id }],
      data: { primaryEmail }
    }),
    enroll: () => post('/2fa/enroll', {}, signedIn),
    confirm: (secret: string) => post('/2fa/confirm', { code: generateTwoFactorTotp(secret, now) }, signedIn),
    disable: (code: string) => post('/2fa/disable', { code }, signedIn),
    code: (secret: string) => generateTwoFactorTotp(secret, now),
    nextStep: () => {
      now = new Date(now.getTime() + 30_000);
    },
    signIn: async (code: string) => {
      const gated = await post('/sign-in/password', { email: EMAIL, password: PASSWORD });
      expect(gated.body.error.code).toBe('AUTHFN_2FA_REQUIRED');
      return post('/2fa/challenge', { challengeId: gated.body.error.details.challengeId, code });
    },
    rows: async () => ({
      enrollments: await config.database.findMany({ model: 'two_factor_enrollments', namespace: 'authfn', where: [] }),
      recoveryCodes: await config.database.findMany({ model: 'two_factor_recovery_codes', namespace: 'authfn', where: [] })
    })
  };
}

function expectForbidden(result: { status: number; body: unknown }) {
  expect(result.status).toBe(403);
  expect(result.body).toMatchObject({
    ok: false,
    error: {
      code: 'AUTHFN_2FA_ENROLLMENT_FORBIDDEN',
      message: 'Two-factor enrollment is not allowed',
      retryable: false
    }
  });
  expect((result.body as { error: { details?: unknown } }).error.details).toBeUndefined();
  expect(JSON.stringify(result.body)).not.toContain(CALLBACK_ERROR);
}

describe('two-factor authorizeEnrollment', () => {
  const authorize = vi.fn<Authorize>();

  beforeEach(() => {
    authorize.mockReset();
    authorize.mockReturnValue(true);
  });

  it.each<[string, () => unknown]>([
    ['returns false', () => false],
    ['resolves to false', async () => false],
    ['throws', () => { throw new Error(CALLBACK_ERROR); }],
    ['rejects', async () => { throw new Error(CALLBACK_ERROR); }],
    ['returns undefined', () => undefined],
    ['returns a truthy string', () => 'true'],
    ['resolves to 1', async () => 1]
  ])('refuses enroll and confirm, and writes nothing, when the callback %s', async (_name, decision) => {
    const user = await signedInUser(authorize);
    authorize.mockImplementation(decision as Authorize);
    expectForbidden(await user.enroll());
    expect(await user.rows()).toEqual({ enrollments: [], recoveryCodes: [] });

    // An enrollment started while allowed cannot be replaced or confirmed later.
    authorize.mockReset();
    authorize.mockReturnValue(true);
    const started = await user.enroll();
    expect(started.status).toBe(200);
    const before = structuredClone(await user.rows());
    expect(before.enrollments).toHaveLength(1);
    expect(before.recoveryCodes).toHaveLength(3);

    authorize.mockImplementation(decision as Authorize);
    expectForbidden(await user.enroll());
    expectForbidden(await user.confirm(started.body.data.secret));
    expect(await user.rows()).toEqual(before);
  });

  it.each<[string, Authorize]>([
    ['returns true', () => true],
    ['resolves to true', async () => true]
  ])('enrolls and confirms when the callback %s', async (_name, decision) => {
    const user = await signedInUser(authorize);
    authorize.mockImplementation(decision);
    const enrolled = await user.enroll();
    expect(enrolled.status).toBe(200);
    const confirmed = await user.confirm(enrolled.body.data.secret);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.data.enabled).toBe(true);
    expect(authorize.mock.calls).toEqual([
      [{ id: user.userId, primaryEmail: EMAIL }],
      [{ id: user.userId, primaryEmail: EMAIL }]
    ]);
  });

  it.each([null, undefined])('omits primaryEmail on enroll and confirm when the database holds %s', async (stored) => {
    const user = await signedInUser(authorize);
    await user.storePrimaryEmail(stored);
    const enrolled = await user.enroll();
    expect(enrolled.status).toBe(200);
    expect((await user.confirm(enrolled.body.data.secret)).status).toBe(200);

    // A policy that refuses users without an email by checking for undefined.
    authorize.mockImplementation(({ primaryEmail }) => primaryEmail !== undefined);
    expectForbidden(await user.enroll());
    expectForbidden(await user.confirm(enrolled.body.data.secret));

    expect(authorize).toHaveBeenCalledTimes(4);
    for (const [subject] of authorize.mock.calls) {
      expect(subject).toStrictEqual({ id: user.userId });
    }
  });

  it('lets every signed-in user enroll when the callback is omitted', async () => {
    const user = await signedInUser();
    const enrolled = await user.enroll();
    expect(enrolled.status).toBe(200);
    expect((await user.confirm(enrolled.body.data.secret)).status).toBe(200);
  });

  it('keeps sign-in, recovery codes and disable working for an enrolled user who is now refused', async () => {
    const user = await signedInUser(authorize);
    const enrolled = await user.enroll();
    const { secret, recoveryCodes } = enrolled.body.data;
    expect((await user.confirm(secret)).status).toBe(200);
    authorize.mockReset();
    authorize.mockReturnValue(false);

    user.nextStep();
    const totp = await user.signIn(user.code(secret));
    expect(totp.status).toBe(200);
    expect(totp.body.data.twoFactorSatisfied).toBe(true);
    const recovery = await user.signIn(recoveryCodes[0]);
    expect(recovery.status).toBe(200);
    expect(recovery.body.data.twoFactorSatisfied).toBe(true);
    user.nextStep();
    const disabled = await user.disable(user.code(secret));
    expect(disabled.status).toBe(200);
    expect(disabled.body.data.disabled).toBe(true);
    expect(authorize).not.toHaveBeenCalled();
  });

  it.each(['/2fa/enroll', '/2fa/confirm'])('does not call the callback on %s without a valid session and CSRF token', async (path) => {
    const user = await signedInUser(authorize);
    const requests: Array<[Record<string, string>, number, string]> = [
      [{}, 401, 'AUTHFN_UNAUTHENTICATED'],
      [{ 'x-authfn-csrf': user.csrf }, 401, 'AUTHFN_UNAUTHENTICATED'],
      [{ cookie: user.cookie }, 403, 'AUTHFN_CSRF_INVALID'],
      [{ cookie: user.cookie, 'x-authfn-csrf': 'wrong-test-token' }, 403, 'AUTHFN_CSRF_INVALID']
    ];
    for (const [headers, status, code] of requests) {
      const result = await user.post(path, { code: '000000' }, headers);
      expect(result.status).toBe(status);
      expect(result.body.error.code).toBe(code);
    }
    expect(authorize).not.toHaveBeenCalled();
  });
});
