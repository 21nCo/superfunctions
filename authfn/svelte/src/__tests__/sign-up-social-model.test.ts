import {
  createAuthFnClient,
  createBrowserHandoff,
  createMemoryHandoffStore,
  type AuthFnBrowserHandoffExchange,
  type AuthFnSession,
  type AuthFnSignUpSocialOptions,
  type AuthFnSignUpState
} from '@authfn/client';
import { get } from 'svelte/store';
import { describe, expect, it, vi } from 'vitest';
import { createAuthFnSignUpStore } from '../index.js';

const appOrigin = 'https://app.example.test';
const returnTo = `${appOrigin}/onboarding`;
const providerUrl = 'https://provider.example.test/authorize';
const requestId = 'test-request';
const credentials = { email: 'test-user@example.test', password: 'test-password' };
const session = {
  id: 'test-session', type: 'session', actorId: 'test-user', actorType: 'user',
  subject: { actorId: 'test-user', actorType: 'user' }, resourceIds: [], methods: ['password']
} satisfies AuthFnSession;

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = createAuthFnClient({ baseUrl: `${appOrigin}/auth`, fetch });
  const onOnboarding = vi.fn<(session: AuthFnSession) => Promise<void> | void>();
  const exchange = vi.fn<AuthFnBrowserHandoffExchange>().mockResolvedValue({
    ok: true,
    requestId,
    data: {
      session: { ...session, methods: ['oauth-google'] },
      handoff: { type: 'session-token', token: 'test-session-token', sessionId: session.id, regionId: null, expiresAt: null }
    }
  });
  const handoff = createBrowserHandoff({ allowedOrigins: [appOrigin], store: createMemoryHandoffStore(), exchange });
  const onHandoff = vi.fn<AuthFnSignUpSocialOptions['onHandoff']>();
  const onRedirect = vi.fn<AuthFnSignUpSocialOptions['onRedirect']>();
  const social = { providers: ['google'], handoff, returnTo, startSocialSignIn: client.startSocialSignIn, onRedirect, onHandoff } as const;
  const newStore = () => createAuthFnSignUpStore(client, { onOnboarding, social });
  const store = newStore();

  async function startSocial() {
    store.selectProvider('google');
    fetch.mockResolvedValueOnce(Response.json({ ok: true, requestId, data: { redirectTo: providerUrl } }));
    await store.startSocialSignIn();
    const [, request] = fetch.mock.lastCall!;
    return new URL(JSON.parse(String(request?.body)).returnTo);
  }

  return { store, fetch, exchange, handoff, onRedirect, onHandoff, onOnboarding, newStore, startSocial };
}

function addHandoffCode(url: URL) {
  const fragment = new URLSearchParams(url.hash.slice(1));
  fragment.set('handoff', 'code');
  fragment.set('token', 'test-provider-code');
  url.hash = fragment.toString();
  return url;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('AuthFn sign-up and social store', () => {
  it('sends one password request and stays locked through onboarding', async () => {
    const { store, fetch, onOnboarding } = setup();
    const response = deferred<Response>();
    const enteredOnboarding = deferred<void>();
    const endOnboarding = deferred<void>();
    fetch.mockReturnValueOnce(response.promise);
    onOnboarding.mockImplementation(() => {
      enteredOnboarding.resolve();
      return endOnboarding.promise;
    });

    const submit = store.submitPassword({ ...credentials, email: ` ${credentials.email} ` });
    expect(get(store)).toMatchObject({ step: 'password', pending: true });
    await store.submitPassword(credentials);
    response.resolve(Response.json({ ok: true, requestId, data: { session } }));
    await enteredOnboarding.promise;
    await store.submitPassword(credentials);
    endOnboarding.resolve();
    await submit;
    await store.submitPassword(credentials);

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, request] = fetch.mock.lastCall!;
    expect(new URL(String(url)).pathname).toBe('/auth/sign-up/password');
    expect(JSON.parse(String(request?.body))).toEqual({ ...credentials, sessionMode: 'cookie' });
    expect(onOnboarding).toHaveBeenCalledExactlyOnceWith(session);
    expect(get(store)).toEqual({ step: 'signed-up', pending: false, provider: null, error: null });
  });

  it('validates password input and exposes only fixed errors when sign-up fails', async () => {
    const { store, fetch, onOnboarding } = setup();
    await store.submitPassword({ ...credentials, email: 'bad-address' });
    expect(get(store).error).toBe('invalid-email');
    await store.submitPassword({ ...credentials, password: '' });
    expect(get(store).error).toBe('missing-password');
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(Response.json({
      ok: false, requestId, error: { code: 'AUTHFN_CONFLICT', message: credentials.email, retryable: false }
    }, { status: 409 }));
    await store.submitPassword(credentials);
    expect(get(store)).toEqual({ step: 'password', pending: false, provider: null, error: 'account-conflict' });
    expect(onOnboarding).not.toHaveBeenCalled();
  });

  it('selects configured providers and retires a cancelled handoff', async () => {
    const { store, fetch, exchange, onRedirect, onHandoff, onOnboarding, newStore, startSocial } = setup();
    const snapshots: AuthFnSignUpState[] = [];
    const unsubscribe = store.subscribe((state) => snapshots.push(state));
    store.selectProvider('github');
    await store.startSocialSignIn();
    expect(get(store)).toMatchObject({ error: 'provider-unavailable', provider: null });
    expect(fetch).not.toHaveBeenCalled();

    const callback = addHandoffCode(await startSocial());
    expect(snapshots).toContainEqual({ step: 'provider-selected', pending: false, provider: 'google', error: null });
    expect(get(store).step).toBe('awaiting-handoff');
    expect(onRedirect).toHaveBeenCalledExactlyOnceWith(providerUrl);
    await store.cancelSocialHandoff();
    expect(get(store)).toEqual({ step: 'handoff-cancelled', pending: false, provider: 'google', error: null });
    await store.completeSocialHandoff(callback);
    expect(onHandoff).not.toHaveBeenCalled();

    // A late return in a fresh model also has no verifier left to exchange.
    const returnedStore = newStore();
    await returnedStore.completeSocialHandoff(callback);
    expect(get(returnedStore).error).toBe('handoff-failed');
    expect(onHandoff).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', reason: 'already-used' }));
    expect(exchange).not.toHaveBeenCalled();
    expect(onOnboarding).not.toHaveBeenCalled();
    expect(JSON.stringify(snapshots)).not.toContain('test-provider-code');
    expect(JSON.stringify(snapshots)).not.toContain(new URLSearchParams(callback.hash.slice(1)).get('authfn_handoff'));
    unsubscribe();
  });

  it('retires a handoff if navigation throws and allows a new start', async () => {
    const { store, handoff, exchange, onRedirect, startSocial } = setup();
    onRedirect.mockRejectedValueOnce(new Error('test-navigation-error'));
    const abandoned = addHandoffCode(await startSocial());
    expect(get(store)).toMatchObject({ step: 'provider-selected', error: 'redirect-failed' });
    expect(await handoff.complete(abandoned)).toMatchObject({ status: 'failed', reason: 'already-used' });
    expect(exchange).not.toHaveBeenCalled();
    const retry = await startSocial();
    const previousId = new URLSearchParams(abandoned.hash.slice(1)).get('authfn_handoff');
    expect(new URLSearchParams(retry.hash.slice(1)).get('authfn_handoff')).not.toBe(previousId);
    expect(get(store)).toMatchObject({ step: 'awaiting-handoff', error: null });
  });

  it('ignores another handoff while one is pending and lets the correct return onboard', async () => {
    const { store, exchange, handoff, onHandoff, onOnboarding, startSocial } = setup();
    const callback = addHandoffCode(await startSocial());
    const other = await handoff.begin({ returnTo });
    await store.completeSocialHandoff(addHandoffCode(new URL(other.start.returnTo)));
    expect(get(store)).toMatchObject({ step: 'awaiting-handoff', error: null });
    expect(exchange).not.toHaveBeenCalled();
    expect(onHandoff).not.toHaveBeenCalled();

    const completed = store.completeSocialHandoff(callback);
    await store.completeSocialHandoff(callback);
    await completed;
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(onHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'completed', cleanUrl: returnTo }));
    expect(onHandoff.mock.invocationCallOrder[0]).toBeLessThan(onOnboarding.mock.invocationCallOrder[0]);
    expect(onOnboarding).toHaveBeenCalledExactlyOnceWith({ ...session, methods: ['oauth-google'] });
    expect(get(store)).toEqual({ step: 'signed-up', provider: 'google', pending: false, error: null });
  });

  it('does not retire a pending handoff when the same ID returns on the wrong origin', async () => {
    const { store, onOnboarding, startSocial } = setup();
    const callback = addHandoffCode(await startSocial());
    const foreign = new URL(callback);
    foreign.hostname = 'other.example.test';
    await store.completeSocialHandoff(foreign);
    expect(get(store)).toMatchObject({ step: 'awaiting-handoff', error: 'handoff-failed' });
    await store.completeSocialHandoff(callback);
    expect(onOnboarding).toHaveBeenCalledTimes(1);
  });

  it('hands a second-factor return to the app without onboarding or showing challenge details', async () => {
    const { onHandoff, onOnboarding, exchange, newStore, startSocial } = setup();
    const callback = await startSocial();
    callback.search = new URLSearchParams({
      authfnCode: 'AUTHFN_2FA_REQUIRED', challengeId: 'test-challenge', primaryMethod: 'oauth-google'
    }).toString();
    const returnedStore = newStore();
    await returnedStore.completeSocialHandoff(callback);
    expect(onHandoff).toHaveBeenCalledWith(expect.objectContaining({
      status: 'two-factor-required', challengeId: 'test-challenge', cleanUrl: returnTo
    }));
    expect(get(returnedStore)).toEqual({ step: 'two-factor-required', provider: null, pending: false, error: null });
    expect(exchange).not.toHaveBeenCalled();
    expect(onOnboarding).not.toHaveBeenCalled();
  });

  it('keeps the signed-up state when onboarding fails and prevents another request', async () => {
    const { store, fetch, onOnboarding } = setup();
    fetch.mockResolvedValueOnce(Response.json({ ok: true, requestId, data: { session } }));
    onOnboarding.mockRejectedValue(new Error('test-onboarding-error'));
    await store.submitPassword(credentials);
    await store.submitPassword(credentials);
    expect(get(store)).toMatchObject({ step: 'signed-up', error: 'onboarding-failed' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
