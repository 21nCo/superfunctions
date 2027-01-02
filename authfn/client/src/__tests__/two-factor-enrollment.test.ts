import { authFnPasswordPlugin } from '@authfn/password';
import { authFnTwoFactorPlugin } from '@authfn/two-factor';
import { describe, expect, it } from 'vitest';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { createCookieJar } from '../../../core/src/__tests__/cookie-jar.js';
import { generateTotp } from '../../../core/src/__tests__/helpers.js';
import { createAuthFnClient, createAuthFnTwoFactorEnrollmentModel } from '../index.js';
import { createTestServer } from './test-server.js';

describe('two-factor enrollment model against an AuthFn server', () => {
  it('reaches the code and recovery states, also when the confirming answer is lost', async () => {
    let now = new Date('2026-03-25T00:00:00.000Z');
    let loseAnswer = false;
    const { router } = createTestServer({
      database: memoryAdapter({ debug: false }),
      namespace: 'authfn',
      plugins: [authFnPasswordPlugin(), authFnTwoFactorPlugin()],
      pluginRuntime: {
        twoFactor: { now: () => now, recoveryCodeCount: 2, encryptionKeyResolver: () => Buffer.alloc(32, 7) }
      }
    });
    const cookies = createCookieJar();
    const client = createAuthFnClient({
      baseUrl: 'https://account.example.test/auth',
      cookieAccessor: () => cookies.header(),
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set('cookie', cookies.header());
        const response = await router.handle(new Request(String(input), { ...init, headers }));
        cookies.applySetCookies(response.headers.getSetCookie());
        if (loseAnswer) throw new Error('test-lost-answer');
        return response;
      }
    });
    const signUp = await client.signUpWithPassword({ email: 'test-user@example.test', password: 'Test-Password-Example-1!' });
    expect(signUp.ok).toBe(true);

    const model = createAuthFnTwoFactorEnrollmentModel(client);
    await model.start();
    const { secret } = model.getSetup()!;
    const currentCode = () => generateTotp(secret, now);
    const expiredCode = currentCode();
    now = new Date(now.getTime() + 300_000);
    const incorrectCode = String((Number(currentCode()) + 1) % 1_000_000).padStart(6, '0');

    for (const code of [incorrectCode, expiredCode]) {
      await model.confirm(code);
      expect(model.getState()).toEqual({ step: 'confirm', pending: false, error: 'invalid-or-expired-code' });
    }

    loseAnswer = true;
    await model.confirm(currentCode());
    expect(model.getState()).toEqual({ step: 'confirm', pending: false, error: 'request-failed' });
    loseAnswer = false;
    now = new Date(now.getTime() + 30_000);
    await model.confirm(currentCode());
    expect(model.getState()).toEqual({ step: 'recovery-codes', pending: false, error: null });
    expect(model.getRecoveryCodes()).toHaveLength(2);

    const second = createAuthFnTwoFactorEnrollmentModel(client);
    await second.start();
    expect(second.getState()).toEqual({ step: 'start', pending: false, error: 'already-enabled' });
  });
});
