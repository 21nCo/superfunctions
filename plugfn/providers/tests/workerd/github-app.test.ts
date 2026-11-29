import { createExecutionContext, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CredentialMinterError, ScopeNotGrantable } from '@plugfn/core/credentials';
import { createGitHubAppMinter, pemToPkcs8 } from '../../src/github-app/index.js';
import {
  controlledBody,
  EXPIRES_AT,
  fakeInstallationToken,
  generateTestAppKeys,
  NOW_MS,
  NOW_SECONDS,
  RECORDED_ERRORS,
  recordedAccessToken,
  recordingFetch,
  verifyJwt,
  type TestAppKeys,
} from '../github-app/helpers.js';

let keys: TestAppKeys;

beforeAll(async () => {
  keys = await generateTestAppKeys();
});

const SCOPE = { repositories: ['app', 'lib'], permissions: { contents: 'read', issues: 'write' } } as const;

describe('GitHub App minter on workerd', () => {
  it('runs on the Workers runtime', () => {
    expect(navigator.userAgent).toBe('Cloudflare-Workers');
  });

  for (const format of ['pkcs1', 'pkcs8'] as const) {
    it(`mints and revokes with a ${format.toUpperCase()} key, signing the App JWT with WebCrypto`, async () => {
      const privateKey = format === 'pkcs1' ? keys.pkcs1Pem : keys.pkcs8Pem;
      expect(pemToPkcs8(privateKey).format).toBe(format);
      const token = fakeInstallationToken(1);
      const recorder = recordingFetch([{ status: 201, body: recordedAccessToken(token) }, { status: 204 }, { status: 401, body: RECORDED_ERRORS.revoked401 }]);
      const minter = createGitHubAppMinter({ appId: 12345, privateKey, fetch: recorder.fetch, now: () => NOW_MS });

      const minted = await minter.mint({ installation: 42, scope: SCOPE, ttl: 3600 });
      expect(minted.secret).toBe(token);
      expect(minted.expiresAt.toISOString()).toBe(new Date(EXPIRES_AT).toISOString());

      const decoded = await verifyJwt(recorder.calls[0]!.headers.authorization!.replace(/^Bearer /, ''), keys.publicKey);
      expect(decoded.valid).toBe(true);
      expect(decoded.header.alg).toBe('RS256');
      expect(decoded.claims.iat).toBe(NOW_SECONDS - 60);
      expect((decoded.claims.exp as number) - (decoded.claims.iat as number)).toBeLessThanOrEqual(600);
      expect(JSON.parse(recorder.calls[0]!.body!)).toEqual({ repositories: ['app', 'lib'], permissions: { contents: 'read', issues: 'write' } });

      await minter.revoke(minted.revokeHandle);
      await minter.revoke(minted.revokeHandle);
      expect(recorder.calls.map((call) => call.method)).toEqual(['POST', 'DELETE']);
      expect(JSON.stringify(minted.revokeHandle)).not.toContain(token);
    });
  }

  it('maps a recorded 422 to ScopeNotGrantable without the JWT in the error', async () => {
    let jwt = '';
    const minter = createGitHubAppMinter({
      appId: 12345,
      privateKey: keys.pkcs1Pem,
      now: () => NOW_MS,
      fetch: (async (_input: unknown, init?: RequestInit) => {
        jwt = (init!.headers as Record<string, string>).authorization!.replace(/^Bearer /, '');
        return new Response(JSON.stringify({ ...RECORDED_ERRORS[422], message: `${RECORDED_ERRORS[422].message} ${jwt}` }), { status: 422 });
      }) as typeof fetch,
    });
    const error = await minter.mint({ installation: 42, scope: SCOPE, ttl: 3600 }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ScopeNotGrantable);
    expect(error).toBeInstanceOf(CredentialMinterError);
    expect(`${(error as Error).message} ${JSON.stringify(error)} ${String((error as Error).stack)}`).not.toContain(jwt);
  });

  it('rejects a same-key mint in a later HTTP invocation at its own POST deadline when the first invocation ended before headers', async () => {
    expect(await (await SELF.fetch('https://worker.test/setup')).text()).toBe('ready');
    // The first invocation sends the POST and returns before GitHub answers; its own deadline timer belongs to that request.
    expect(await (await SELF.fetch('https://worker.test/mint?wait=dispatch')).text()).toBe('dispatched');
    // Move the hold clock to a second before the POST deadline instead of waiting for it.
    expect(await (await SELF.fetch('https://worker.test/advance?ms=59000')).text()).toBe('1');
    const second = SELF.fetch('https://worker.test/mint').then((response) => response.text());
    const outcome = await Promise.race([second, new Promise((resolve) => setTimeout(() => resolve('still pending'), 10_000))]);
    expect(outcome).toBe('mint_outcome_unknown');
    // No second POST for the key while a token from the first may be live.
    expect(await (await SELF.fetch('https://worker.test/advance?ms=0')).text()).toBe('1');
  });

  it('settles a revoke in a later HTTP invocation at the DELETE deadline when the first invocation ended before GitHub answered, and retries after it', async () => {
    expect(await (await SELF.fetch('https://worker.test/setup?grant')).text()).toBe('ready');
    expect(await (await SELF.fetch('https://worker.test/mint-handle')).text()).toBe('minted');
    // The first invocation sends the DELETE and returns; GitHub never answers it.
    expect(await (await SELF.fetch('https://worker.test/revoke?wait=dispatch')).text()).toBe('dispatched');
    // Move the hold clock to a second before that DELETE's deadline instead of waiting for it.
    await SELF.fetch('https://worker.test/advance?ms=9000');
    const second = SELF.fetch('https://worker.test/revoke').then((response) => response.text());
    const outcome = await Promise.race([second, new Promise((resolve) => setTimeout(() => resolve('still pending'), 10_000))]);
    expect(outcome).toBe('provider_unavailable');
    expect(await (await SELF.fetch('https://worker.test/deletes')).text()).toBe('1');
    // Past the deadline a revoke sends a new DELETE, which GitHub answers.
    const third = SELF.fetch('https://worker.test/revoke').then((response) => response.text());
    expect(await Promise.race([third, new Promise((resolve) => setTimeout(() => resolve('still pending'), 10_000))])).toBe('revoked');
    expect(await (await SELF.fetch('https://worker.test/revoke')).text()).toBe('revoked');
    expect(await (await SELF.fetch('https://worker.test/deletes')).text()).toBe('2');
  });

  it('records a revoke DELETE answered 204 after its deadline when the invocation that sent it returned at once, passing waitUntil', async () => {
    expect(await (await SELF.fetch('https://worker.test/setup?late')).text()).toBe('ready');
    expect(await (await SELF.fetch('https://worker.test/mint-handle?keyed')).text()).toBe('minted');
    // The invocation sends the DELETE and returns; GitHub answers it 204 half a second after its 10-second deadline.
    expect(await (await SELF.fetch('https://worker.test/revoke?wait=dispatch')).text()).toBe('dispatched');
    await new Promise((resolve) => setTimeout(resolve, 11_500));
    // The token is revoked: a same-key mint does not replay its credential, but sends a new POST.
    expect(await (await SELF.fetch('https://worker.test/mint')).text()).toBe('minted');
    expect(await (await SELF.fetch('https://worker.test/advance?ms=0')).text()).toBe('2');
    // A later revoke of the handle resolves without another DELETE.
    expect(await (await SELF.fetch('https://worker.test/revoke')).text()).toBe('revoked');
    expect(await (await SELF.fetch('https://worker.test/deletes')).text()).toBe('1');
  });

  describe('a 201 body that arrives after the handler returned', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('is still read and its token revoked through ctx.waitUntil', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const token = fakeInstallationToken(3);
      const body = controlledBody();
      const calls: { method: string; authorization: string | undefined }[] = [];
      const ctx = createExecutionContext();
      const minter = createGitHubAppMinter({
        appId: 12345,
        privateKey: keys.pkcs8Pem,
        now: () => NOW_MS,
        waitUntil: (task) => ctx.waitUntil(task),
        fetch: (async (_input: unknown, init?: RequestInit) => {
          calls.push({ method: init!.method!, authorization: (init!.headers as Record<string, string>).authorization });
          return init!.method === 'POST' ? new Response(body.stream, { status: 201 }) : new Response(null, { status: 204 });
        }) as typeof fetch,
      });
      // The handler answers as soon as mint gives up on the body.
      const handler = minter.mint({ installation: 42, scope: SCOPE, ttl: 3600 }).then(
        () => new Response('minted'),
        (error: CredentialMinterError) => new Response(error.code, { status: 502 }),
      );
      await body.pulled;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await (await handler).text()).toBe('mint_outcome_unknown');
      body.push(JSON.stringify(recordedAccessToken(token)));
      await waitOnExecutionContext(ctx);
      expect(calls.map((call) => [call.method, call.authorization === `Bearer ${token}`])).toEqual([
        ['POST', false],
        ['DELETE', true],
      ]);
    });

    it('is still revoked when the handler returns at its own deadline, before the minter gives up on the body', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const token = fakeInstallationToken(4);
      const body = controlledBody();
      const events: string[] = [];
      const ctx = createExecutionContext();
      const minter = createGitHubAppMinter({
        appId: 12345,
        privateKey: keys.pkcs8Pem,
        now: () => NOW_MS,
        waitUntil: (task) => ctx.waitUntil(task),
        fetch: (async (_input: unknown, init?: RequestInit) => {
          const bearer = (init!.headers as Record<string, string>).authorization === `Bearer ${token}`;
          events.push(`${init!.method!}${bearer ? ' with the token' : ''}`);
          return init!.method === 'POST' ? new Response(body.stream, { status: 201 }) : new Response(null, { status: 204 });
        }) as typeof fetch,
      });
      // The handler answers at its own 2-second deadline, while mint still waits for the 201 body.
      const deadline = new Promise<Response>((resolve) => setTimeout(() => resolve(new Response('deadline', { status: 504 })), 2_000));
      const handler = Promise.race([minter.mint({ installation: 42, scope: SCOPE, ttl: 3600 }).then(() => new Response('minted')), deadline]);
      await body.pulled;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await (await handler).text()).toBe('deadline');
      // The request is over: only work registered with ctx.waitUntil keeps running.
      const requestDone = waitOnExecutionContext(ctx).then(() => events.push('waitUntil settled'));
      await vi.advanceTimersByTimeAsync(9_000);
      body.push(JSON.stringify(recordedAccessToken(token)));
      await requestDone;
      expect(events).toEqual(['POST', 'DELETE with the token', 'waitUntil settled']);
    });
  });
});
