import { authFnPasswordPlugin } from '@authfn/password';
import { authFnTwoFactorPlugin } from '@authfn/two-factor';
import { describe, expect, it } from 'vitest';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { createCookieJar } from '../../../core/src/__tests__/cookie-jar.js';
import { generateTotp } from '../../../core/src/__tests__/helpers.js';
import { createAuthFnClient, createAuthFnTwoFactorEnrollmentModel } from '../index.js';
import { createTestServer } from './test-server.js';

const credentials = { email: 'test-user@example.test', password: 'Test-Password-Example-1!' };
const stepMs = 30_000;

/** A signed-in client of an in-memory AuthFn server, and a model with a requested secret. */
async function setup() {
  let now = new Date('2026-03-25T00:00:00.000Z');
  const network = {
    loseAnswer: false, lostAnswer: undefined as unknown, nameEnrollment: true,
    /** Runs once, right after the next session answer. */
    afterSession: undefined as (() => void) | undefined
  };
  const database = memoryAdapter({ debug: false });
  const { router } = createTestServer({
    database,
    namespace: 'authfn',
    plugins: [authFnPasswordPlugin(), authFnTwoFactorPlugin()],
    pluginRuntime: {
      twoFactor: { now: () => now, recoveryCodeCount: 2, encryptionKeyResolver: () => Buffer.alloc(32, 7) }
    }
  });
  let cookies = createCookieJar();
  const client = createAuthFnClient({
    baseUrl: 'https://account.example.test/auth',
    cookieAccessor: () => cookies.header(),
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('cookie', cookies.header());
      const response = await router.handle(new Request(String(input), { ...init, headers }));
      cookies.applySetCookies(response.headers.getSetCookie());
      if (network.loseAnswer) {
        network.lostAnswer = await response.json();
        throw new Error('test-lost-answer');
      }
      if (String(input).endsWith('/session')) {
        const { afterSession } = network;
        network.afterSession = undefined;
        afterSession?.();
      }
      if (!network.nameEnrollment && String(input).endsWith('/2fa/confirm')) {
        // The Python server answers without the enrollment id.
        const answer = await response.json() as { data?: { enrollmentId?: string } };
        delete answer.data?.enrollmentId;
        return Response.json(answer, { status: response.status });
      }
      return response;
    }
  });
  const signUp = await client.signUpWithPassword(credentials);
  expect(signUp.ok).toBe(true);

  const model = createAuthFnTwoFactorEnrollmentModel(client);
  await model.start();
  const { secret } = model.getSetup()!;
  const codeAt = (offset: number, from = secret) => generateTotp(from, new Date(now.getTime() + offset));
  return {
    client, database, model, network,
    currentCode: (from?: string) => codeAt(0, from),
    /** The server also accepts the codes of the neighbouring time steps. */
    acceptedCodes: () => [-stepMs, 0, stepMs].map((offset) => codeAt(offset)),
    advance: (ms: number) => { now = new Date(now.getTime() + ms); },
    /** Signs in as whoever these cookies belong to, and returns the cookies used before. */
    useCookies: (next: typeof cookies) => {
      const previous = cookies;
      cookies = next;
      return previous;
    }
  };
}

describe('two-factor enrollment model against an AuthFn server', () => {
  it('reaches the code and recovery states, also when the confirming answer is lost', async () => {
    const { client, model, network, currentCode, acceptedCodes, advance } = await setup();
    const expiredCode = currentCode();
    do advance(10 * stepMs); while (acceptedCodes().includes(expiredCode));
    const incorrectCode = ['000000', '000001', '000002', '000003'].find((code) => !acceptedCodes().includes(code))!;

    for (const code of [incorrectCode, expiredCode]) {
      await model.confirm(code);
      expect(model.getState()).toEqual({ step: 'confirm', pending: false, error: 'invalid-or-expired-code', mayBeEnabled: false });
    }

    network.loseAnswer = true;
    await model.confirm(currentCode());
    expect(model.getState()).toEqual({ step: 'confirm', pending: false, error: 'request-failed', mayBeEnabled: true });
    expect(network.lostAnswer).toMatchObject({ ok: true, data: { enabled: true } });
    network.loseAnswer = false;
    advance(stepMs);
    await model.confirm(currentCode());
    expect(model.getState()).toEqual({ step: 'recovery-codes', pending: false, error: null, mayBeEnabled: false });
    expect(model.getRecoveryCodes()).toHaveLength(2);

    const second = createAuthFnTwoFactorEnrollmentModel(client);
    await second.start();
    expect(second.getState()).toEqual({ step: 'start', pending: false, error: 'already-enabled', mayBeEnabled: false });
  });

  it('shows the recovery codes after a new sign-in when the session ended during the confirmation', async () => {
    const { client, database, model, currentCode, advance } = await setup();
    // The confirm route looks the session up by id only after it has confirmed the enrollment.
    const findOne = database.findOne.bind(database);
    database.findOne = async (query) => {
      if (query.model === 'sessions' && query.where[0]?.field === 'id') {
        await database.deleteMany({ model: 'sessions', where: query.where, namespace: query.namespace });
      }
      return findOne(query);
    };
    await model.confirm(currentCode());
    database.findOne = findOne;
    expect(model.getState()).toEqual({ step: 'confirm', pending: false, error: 'enrollment-not-found', mayBeEnabled: true });

    advance(stepMs);
    await model.confirm(currentCode());
    expect(model.getState()).toEqual({ step: 'confirm', pending: false, error: 'signed-out', mayBeEnabled: true });
    expect(model.getRecoveryCodes()).toBeNull();

    // Two-factor is on, so signing in asks for a code. The same model then confirms with the next one.
    const signIn = await client.signInWithPassword(credentials);
    if (signIn.ok) throw new Error('the sign-in should ask for a second factor');
    expect(signIn.error.code).toBe('AUTHFN_2FA_REQUIRED');
    const challenge = await client.completeTwoFactorChallenge({
      challengeId: String(signIn.error.details?.challengeId), code: currentCode()
    });
    expect(challenge.ok).toBe(true);
    advance(stepMs);
    await model.confirm(currentCode());
    expect(model.getState()).toEqual({ step: 'recovery-codes', pending: false, error: null, mayBeEnabled: false });
    expect(model.getRecoveryCodes()).toHaveLength(2);
  });

  it.each([
    ['names the enrollment', true],
    ['does not name it', false]
  ])('never shows the recovery codes to another account when the answer %s', async (_case, nameEnrollment) => {
    const { client, model, network, currentCode } = await setup();
    network.nameEnrollment = nameEnrollment;
    expect((await client.signOut()).ok).toBe(true);
    expect((await client.signUpWithPassword({ ...credentials, email: 'other-user@example.test' })).ok).toBe(true);
    const other = createAuthFnTwoFactorEnrollmentModel(client);
    await other.start();
    const otherCode = currentCode(other.getSetup()!.secret);

    await model.confirm(otherCode);
    expect(model.getState()).toEqual({ step: 'start', pending: false, error: 'enrollment-not-found', mayBeEnabled: true });
    expect(model.getSetup()).toBeNull();
    expect(model.getRecoveryCodes()).toBeNull();
  });

  it('never shows the codes of an account that was signed in only while the secret was requested', async () => {
    const { client, model: own, network, currentCode, advance, useCookies } = await setup();
    await own.confirm(currentCode());
    expect(own.getState().step).toBe('recovery-codes');
    const account = useCookies(createCookieJar());
    expect((await client.signUpWithPassword({ ...credentials, email: 'other-user@example.test' })).ok).toBe(true);
    const otherAccount = useCookies(account);

    network.nameEnrollment = false;
    network.afterSession = () => useCookies(otherAccount);
    const model = createAuthFnTwoFactorEnrollmentModel(client);
    await model.start();
    useCookies(account);
    advance(stepMs);
    await model.confirm(currentCode());
    expect(model.getRecoveryCodes()).toBeNull();
    expect(model.getSetup()).toBeNull();
    expect(model.getState()).toEqual({ step: 'start', pending: false, error: 'request-failed', mayBeEnabled: false });
  });

  it('shows the recovery codes when the answer does not name the enrollment', async () => {
    const { model, network, currentCode } = await setup();
    network.nameEnrollment = false;
    await model.confirm(currentCode());
    expect(model.getState()).toEqual({ step: 'recovery-codes', pending: false, error: null, mayBeEnabled: false });
    expect(model.getRecoveryCodes()).toHaveLength(2);
  });

  it('ends an enrollment that was deleted elsewhere, so the user can start again', async () => {
    const { database, model, currentCode } = await setup();
    await database.deleteMany({
      model: 'two_factor_enrollments', where: [{ field: 'confirmedAt', operator: 'eq', value: null }], namespace: 'authfn'
    });
    await model.confirm(currentCode());
    expect(model.getState()).toEqual({ step: 'start', pending: false, error: 'enrollment-not-found', mayBeEnabled: false });
    await model.start();
    expect(model.getState()).toEqual({ step: 'confirm', pending: false, error: null, mayBeEnabled: false });
  });
});
