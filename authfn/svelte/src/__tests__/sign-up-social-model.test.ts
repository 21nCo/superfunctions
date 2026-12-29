import {
  createAuthFnClient,
  createAuthFnRegionalClient,
  createBrowserHandoff,
  createMemoryHandoffStore,
  createRegionalHandoffExchange,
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
const socialStartResponse = () => Response.json({ ok: true, requestId, data: { redirectTo: providerUrl } });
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
  const handoffStore = createMemoryHandoffStore();
  const handoff = createBrowserHandoff({ allowedOrigins: [appOrigin], store: handoffStore, exchange });
  const onHandoff = vi.fn<AuthFnSignUpSocialOptions['onHandoff']>();
  const onRedirect = vi.fn<AuthFnSignUpSocialOptions['onRedirect']>();
  const social = { providers: ['google'], handoff, returnTo, startSocialSignIn: client.startSocialSignIn, onRedirect, onHandoff } as const;
  const newStore = () => createAuthFnSignUpStore(client, { onOnboarding, social });
  const store = newStore();

  function requestedCallback() {
    const [, request] = fetch.mock.lastCall!;
    return new URL(JSON.parse(String(request?.body)).returnTo);
  }

  async function startSocial() {
    store.selectProvider('google');
    fetch.mockResolvedValueOnce(socialStartResponse());
    await store.startSocialSignIn();
    return requestedCallback();
  }

  return { store, fetch, exchange, handoff, handoffStore, onRedirect, onHandoff, onOnboarding, newStore, startSocial, requestedCallback };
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
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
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

  it.each([
    ['AUTHFN_ACCOUNT_ALREADY_EXISTS', 'account-conflict'],
    ['AUTHFN_EMAIL_NOT_VERIFIED', 'email-not-verified']
  ])('maps %s to the actionable sign-up error', async (code, error) => {
    const { store, fetch, onOnboarding } = setup();
    fetch.mockResolvedValueOnce(Response.json({
      ok: false, requestId, error: { code, message: 'Test sign-up error', retryable: false }
    }, { status: 403 }));
    await store.submitPassword(credentials);
    expect(get(store)).toMatchObject({ step: 'password', pending: false, error });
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

  it('cancels while the handoff is being created and retires it before it can start', async () => {
    const { store, handoff, fetch, exchange, onRedirect } = setup();
    const begun = await handoff.begin({ returnTo });
    const creating = deferred<void>();
    const finishCreation = deferred<Awaited<ReturnType<typeof handoff.begin>>>();
    vi.spyOn(handoff, 'begin').mockImplementationOnce(() => {
      creating.resolve();
      return finishCreation.promise;
    });
    store.selectProvider('google');
    const start = store.startSocialSignIn();
    await creating.promise;
    const cancel = store.cancelSocialHandoff();
    finishCreation.resolve(begun);
    await Promise.all([start, cancel]);
    expect(get(store)).toMatchObject({ step: 'handoff-cancelled', pending: false });
    expect(fetch).not.toHaveBeenCalled();
    expect(onRedirect).not.toHaveBeenCalled();
    expect(await handoff.complete(addHandoffCode(new URL(begun.start.returnTo)))).toMatchObject({
      status: 'failed', reason: 'already-used'
    });
    expect(exchange).not.toHaveBeenCalled();
  });

  it('cancels an in-flight start and ignores its response after a fresh attempt', async () => {
    const { store, fetch, exchange, handoff, onRedirect, requestedCallback, startSocial } = setup();
    const requested = deferred<void>();
    const response = deferred<Response>();
    fetch.mockImplementationOnce(() => {
      requested.resolve();
      return response.promise;
    });
    store.selectProvider('google');
    const start = store.startSocialSignIn();
    await requested.promise;
    const cancelled = addHandoffCode(requestedCallback());
    await store.cancelSocialHandoff();
    expect(get(store)).toMatchObject({ step: 'handoff-cancelled', pending: false });
    expect(await handoff.complete(cancelled)).toMatchObject({ status: 'failed', reason: 'already-used' });

    await startSocial();
    response.resolve(socialStartResponse());
    await start;
    expect(onRedirect).toHaveBeenCalledExactlyOnceWith(providerUrl);
    expect(get(store)).toMatchObject({ step: 'awaiting-handoff', pending: false });
    expect(exchange).not.toHaveBeenCalled();
  });

  it('onboards a matching return before the redirect callback settles', async () => {
    const { store, onRedirect, requestedCallback, onOnboarding, startSocial } = setup();
    onRedirect.mockImplementationOnce(async () => {
      await store.completeSocialHandoff(addHandoffCode(requestedCallback()));
      throw new Error('test-late-navigation-error');
    });
    await startSocial();
    expect(onOnboarding).toHaveBeenCalledTimes(1);
    expect(get(store)).toMatchObject({ step: 'signed-up', pending: false, error: null });
  });

  it('retires the handoff while the app redirect is still settling', async () => {
    const { store, onRedirect, exchange, handoff, startSocial } = setup();
    const navigating = deferred<void>();
    const finishNavigation = deferred<void>();
    onRedirect.mockImplementationOnce(() => {
      navigating.resolve();
      return finishNavigation.promise;
    });
    const start = startSocial();
    await navigating.promise;
    await store.cancelSocialHandoff();
    finishNavigation.resolve();
    const callback = addHandoffCode(await start);
    expect(get(store)).toMatchObject({ step: 'handoff-cancelled', pending: false });
    expect(await handoff.complete(callback)).toMatchObject({ status: 'failed', reason: 'already-used' });
    expect(exchange).not.toHaveBeenCalled();
  });

  it('retires a failed redirect after a concurrent return leaves the handoff usable', async () => {
    const { store, handoff, onRedirect, onHandoff, requestedCallback, startSocial } = setup();
    const navigating = deferred<void>();
    const finishNavigation = deferred<void>();
    const finishCallback = deferred<void>();
    onRedirect.mockImplementationOnce(() => {
      navigating.resolve();
      return finishNavigation.promise;
    });
    onHandoff.mockReturnValueOnce(finishCallback.promise);
    const start = startSocial();
    await navigating.promise;
    const callback = addHandoffCode(requestedCallback());
    const foreign = new URL(callback);
    foreign.hostname = 'other.example.test';
    const complete = store.completeSocialHandoff(foreign);
    finishNavigation.reject(new Error('test-navigation-error'));
    await start;
    finishCallback.resolve();
    await complete;
    expect(onHandoff).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', reason: 'origin-mismatch' }));
    expect(get(store)).toMatchObject({ step: 'provider-selected', pending: false, error: 'redirect-failed' });
    expect(await handoff.complete(callback)).toMatchObject({ status: 'failed', reason: 'already-used' });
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

  it('retires a handoff cancelled before its return claims the stored record', async () => {
    const { store, handoff, exchange, onHandoff, startSocial } = setup();
    const callback = addHandoffCode(await startSocial());
    const read = deferred<void>();
    const completeHandoff = handoff.complete;
    vi.spyOn(handoff, 'complete').mockImplementationOnce(async (...args) => {
      await read.promise;
      return completeHandoff(...args);
    });

    const complete = store.completeSocialHandoff(callback);
    await store.cancelSocialHandoff();
    read.resolve();
    await complete;

    expect(get(store)).toMatchObject({ step: 'handoff-cancelled', pending: false });
    expect(await completeHandoff(callback)).toMatchObject({ status: 'failed', reason: 'already-used' });
    expect(exchange).not.toHaveBeenCalled();
    expect(onHandoff).not.toHaveBeenCalled();
  });

  it('ignores a successful exchange from a cancelled return after starting a new handoff', async () => {
    const { store, exchange, onHandoff, onOnboarding, startSocial } = setup();
    const callback = addHandoffCode(await startSocial());
    const exchanging = deferred<void>();
    const finishExchange = deferred<void>();
    const exchangeHandoff = exchange.getMockImplementation()!;
    exchange.mockImplementationOnce(async (...args) => {
      exchanging.resolve();
      await finishExchange.promise;
      return exchangeHandoff(...args);
    });

    const complete = store.completeSocialHandoff(callback);
    await exchanging.promise;
    await store.cancelSocialHandoff();
    const cancelled = get(store);
    const retry = await startSocial();
    finishExchange.resolve();
    await exchange.mock.results[0]!.value;
    await complete;

    expect(cancelled).toMatchObject({ step: 'handoff-cancelled', pending: false });
    expect(get(store)).toMatchObject({ step: 'awaiting-handoff', pending: false, error: null });
    expect(onHandoff).not.toHaveBeenCalled();
    expect(onOnboarding).not.toHaveBeenCalled();
    await store.completeSocialHandoff(addHandoffCode(retry));
    expect(onOnboarding).toHaveBeenCalledTimes(1);
  });

  it('keeps a password retry in its region after a cancelled social exchange succeeds', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const clientOptions = { fetch };
    const resolveBaseUrl = (region: string) => `https://${region}.example.test/auth`;
    const regionalClient = createAuthFnRegionalClient({ defaultRegionId: 'us', resolveBaseUrl, clientOptions });
    const socialClient = createAuthFnClient({ ...clientOptions, baseUrl: resolveBaseUrl('eu') });
    const exchange = vi.fn(createRegionalHandoffExchange({ regionalClient, resolveBaseUrl, clientOptions }));
    const handoff = createBrowserHandoff({
      allowedOrigins: [appOrigin],
      store: createMemoryHandoffStore(),
      exchange
    });
    const onOnboarding = vi.fn();
    const onHandoff = vi.fn();
    const store = createAuthFnSignUpStore(regionalClient, {
      onOnboarding,
      social: {
        providers: ['google'], handoff, returnTo, regionId: 'eu',
        startSocialSignIn: socialClient.startSocialSignIn, onRedirect: vi.fn(), onHandoff
      }
    });

    fetch.mockResolvedValueOnce(socialStartResponse());
    store.selectProvider('google');
    await store.startSocialSignIn();
    const callback = new URL(JSON.parse(String(fetch.mock.lastCall?.[1]?.body)).returnTo);
    const exchanging = deferred<string>();
    const exchangeResponse = deferred<Response>();
    fetch.mockImplementationOnce((url) => {
      exchanging.resolve(String(url));
      return exchangeResponse.promise;
    });
    const complete = store.completeSocialHandoff(addHandoffCode(callback));
    const exchangeUrl = await exchanging.promise;
    await store.cancelSocialHandoff();

    fetch.mockResolvedValueOnce(Response.json({ ok: true, requestId, data: { regionId: 'us', continueLocally: true } }))
      .mockResolvedValueOnce(Response.json({ ok: true, requestId, data: { session } }));
    store.selectProvider(null);
    await store.submitPassword(credentials);
    const passwordUrl = String(fetch.mock.lastCall?.[0]);
    exchangeResponse.resolve(Response.json({
      ok: true, requestId,
      data: {
        session: { ...session, id: 'test-social-session', methods: ['oauth-google'] },
        handoff: {
          type: 'session-token', token: 'test-session-token', sessionId: 'test-social-session',
          regionId: 'eu', expiresAt: null
        }
      }
    }));
    await exchange.mock.results[0]!.value;
    await complete;

    fetch.mockResolvedValueOnce(Response.json({ ok: true, requestId, data: { session } }));
    await regionalClient.getSession();
    expect(exchangeUrl).toBe(`${resolveBaseUrl('eu')}/social/handoff/exchange`);
    expect(passwordUrl).toBe(`${resolveBaseUrl('us')}/sign-up/password`);
    expect(onOnboarding).toHaveBeenCalledExactlyOnceWith(session);
    expect(onHandoff).not.toHaveBeenCalled();
    expect(String(fetch.mock.lastCall?.[0])).toBe(`${resolveBaseUrl('us')}/session`);
  });

  it('retires a cancelled fresh return without exchanging its code', async () => {
    const { exchange, handoff, handoffStore, newStore, onHandoff, onOnboarding, startSocial } = setup();
    const callback = addHandoffCode(await startSocial());
    const readStarted = deferred<void>();
    const finishRead = deferred<void>();
    const read = handoffStore.get;
    vi.spyOn(handoffStore, 'get').mockImplementationOnce(async (key) => {
      readStarted.resolve();
      await finishRead.promise;
      return read(key);
    });

    const returnedStore = newStore();
    const complete = returnedStore.completeSocialHandoff(callback);
    await readStarted.promise;
    await returnedStore.cancelSocialHandoff();
    finishRead.resolve();
    await complete;

    expect(get(returnedStore)).toMatchObject({ step: 'handoff-cancelled', pending: false });
    expect(exchange).not.toHaveBeenCalled();
    expect(await handoff.complete(callback)).toMatchObject({ status: 'failed', reason: 'already-used' });
    expect(onHandoff).not.toHaveBeenCalled();
    expect(onOnboarding).not.toHaveBeenCalled();
  });

  it('allows a password retry after cancelling a stalled exchange in a fresh store', async () => {
    const { exchange, fetch, handoff, newStore, onHandoff, onOnboarding, startSocial } = setup();
    const callback = addHandoffCode(await startSocial());
    const exchanging = deferred<void>();
    const stalled = deferred<Awaited<ReturnType<AuthFnBrowserHandoffExchange>>>();
    exchange.mockImplementationOnce(() => {
      exchanging.resolve();
      return stalled.promise;
    });

    const returnedStore = newStore();
    const complete = returnedStore.completeSocialHandoff(callback);
    await exchanging.promise;
    await returnedStore.cancelSocialHandoff();
    await vi.waitFor(() => expect(get(returnedStore)).toMatchObject({ step: 'handoff-cancelled', pending: false }));
    await complete;

    expect(await handoff.complete(callback)).toMatchObject({ status: 'failed', reason: 'already-used' });
    fetch.mockResolvedValueOnce(Response.json({ ok: true, requestId, data: { session } }));
    returnedStore.selectProvider(null);
    await returnedStore.submitPassword(credentials);
    expect(get(returnedStore)).toMatchObject({ step: 'signed-up', pending: false });
    expect(onOnboarding).toHaveBeenCalledExactlyOnceWith(session);
    expect(onHandoff).not.toHaveBeenCalled();
  });

  it('skips onboarding when the app is already handling a return at cancellation', async () => {
    const { store, onHandoff, onOnboarding, startSocial } = setup();
    const callback = addHandoffCode(await startSocial());
    const handling = deferred<void>();
    const finishHandling = deferred<void>();
    onHandoff.mockImplementationOnce(() => {
      handling.resolve();
      return finishHandling.promise;
    });

    const complete = store.completeSocialHandoff(callback);
    await handling.promise;
    await store.cancelSocialHandoff();
    finishHandling.resolve();
    await complete;

    expect(get(store)).toMatchObject({ step: 'handoff-cancelled', pending: false });
    expect(onOnboarding).not.toHaveBeenCalled();
  });

  it.each(['resolves', 'rejects'] as const)('blocks retry until the cancelled app handler %s', async (outcome) => {
    const { store, fetch, onHandoff, onOnboarding, startSocial } = setup();
    const callback = addHandoffCode(await startSocial());
    const handling = deferred<void>();
    const finishHandling = deferred<void>();
    onHandoff.mockImplementationOnce(async () => {
      await store.cancelSocialHandoff();
      handling.resolve();
      return finishHandling.promise;
    });

    const complete = store.completeSocialHandoff(callback);
    await handling.promise;
    const cancelled = get(store);
    fetch.mockResolvedValue(socialStartResponse());
    await store.startSocialSignIn();
    store.selectProvider(null);
    await store.submitPassword(credentials);
    const requestsWhileHandling = fetch.mock.calls.length;

    if (outcome === 'rejects') finishHandling.reject(new Error('test-handler-error'));
    else finishHandling.resolve();
    await complete;

    expect(cancelled).toMatchObject({ step: 'handoff-cancelled', pending: true });
    expect(requestsWhileHandling).toBe(1);
    expect(get(store)).toMatchObject({ step: 'handoff-cancelled', pending: false, error: null });
    expect(onOnboarding).not.toHaveBeenCalled();
    await store.completeSocialHandoff(addHandoffCode(await startSocial()));
    expect(onOnboarding).toHaveBeenCalledTimes(1);
  });

  it('allows a new attempt when the app rejects a completed handoff', async () => {
    const { store, exchange, onHandoff, onOnboarding, startSocial } = setup();
    onHandoff.mockRejectedValueOnce(new Error('test-app-handoff-error'));
    await store.completeSocialHandoff(addHandoffCode(await startSocial()));
    expect(get(store)).toMatchObject({ step: 'provider-selected', pending: false, error: 'handoff-callback-failed' });
    expect(onOnboarding).not.toHaveBeenCalled();

    await store.completeSocialHandoff(addHandoffCode(await startSocial()));
    expect(exchange).toHaveBeenCalledTimes(2);
    expect(onOnboarding).toHaveBeenCalledTimes(1);
  });

  it.each(['resolves', 'rejects'] as const)('keeps sign-up locked when social onboarding %s after cancellation', async (outcome) => {
    const { store, fetch, onOnboarding, startSocial } = setup();
    const callback = addHandoffCode(await startSocial());
    const entered = deferred<void>();
    const finish = deferred<void>();
    onOnboarding.mockImplementationOnce(async () => {
      await store.cancelSocialHandoff();
      entered.resolve();
      return finish.promise;
    });

    const complete = store.completeSocialHandoff(callback);
    await entered.promise;
    const duringOnboarding = get(store);
    const requestsBeforeRetry = fetch.mock.calls.length;
    store.selectProvider(null);
    await store.submitPassword(credentials);
    if (outcome === 'resolves') finish.resolve();
    else finish.reject(new Error('test-onboarding-error'));
    await complete;

    expect(duringOnboarding).toMatchObject({ step: 'awaiting-handoff', pending: true });
    expect(fetch).toHaveBeenCalledTimes(requestsBeforeRetry);
    expect(onOnboarding).toHaveBeenCalledTimes(1);
    expect(get(store)).toMatchObject({
      step: 'signed-up', pending: false, error: outcome === 'rejects' ? 'onboarding-failed' : null
    });
  });

  it('uses the original callback URL when a pending subscriber clears its fragment', async () => {
    const { store, onHandoff, onOnboarding, startSocial } = setup();
    const callback = addHandoffCode(await startSocial());
    const unsubscribe = store.subscribe(({ pending }) => {
      if (pending) callback.hash = '';
    });

    await store.completeSocialHandoff(callback);
    unsubscribe();

    expect(onHandoff).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed', cleanUrl: returnTo }));
    expect(onOnboarding).toHaveBeenCalledTimes(1);
    expect(get(store)).toMatchObject({ step: 'signed-up', pending: false });
  });

  it('returns to password sign-up when a fresh store cannot hand off a second factor', async () => {
    const { onHandoff, onOnboarding, newStore, startSocial } = setup();
    const callback = await startSocial();
    callback.search = new URLSearchParams({
      authfnCode: 'AUTHFN_2FA_REQUIRED', challengeId: 'test-challenge', primaryMethod: 'oauth-google'
    }).toString();
    onHandoff.mockRejectedValueOnce(new Error('test-app-handoff-error'));

    const returnedStore = newStore();
    await returnedStore.completeSocialHandoff(callback);

    expect(get(returnedStore)).toEqual({
      step: 'password', pending: false, provider: null, error: 'handoff-callback-failed'
    });
    expect(onOnboarding).not.toHaveBeenCalled();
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

  it('keeps a pending handoff when malformed input is rejected before claiming it', async () => {
    const { store, onOnboarding, startSocial } = setup();
    const callback = addHandoffCode(await startSocial());
    await store.completeSocialHandoff('test-invalid-url');
    expect(get(store)).toMatchObject({ step: 'awaiting-handoff', error: 'handoff-failed' });
    await store.completeSocialHandoff(callback);
    expect(onOnboarding).toHaveBeenCalledTimes(1);
  });

  it('unlocks a consumed handoff after provider denial and lets the user retry', async () => {
    const { store, onHandoff, onOnboarding, exchange, startSocial } = setup();
    const denied = await startSocial();
    denied.searchParams.set('auth_error', 'test-provider-denied');
    await store.completeSocialHandoff(denied);
    expect(onHandoff).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', reason: 'provider-error' }));
    expect(get(store)).toMatchObject({ step: 'provider-selected', pending: false, error: 'handoff-failed' });

    const retry = addHandoffCode(await startSocial());
    await store.completeSocialHandoff(retry);
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(onOnboarding).toHaveBeenCalledTimes(1);
  });

  it('keeps the app in control after a second-factor return in the starting model', async () => {
    const { store, startSocial } = setup();
    const callback = await startSocial();
    callback.search = new URLSearchParams({
      authfnCode: 'AUTHFN_2FA_REQUIRED', challengeId: 'test-challenge', primaryMethod: 'oauth-google'
    }).toString();
    await store.completeSocialHandoff(callback);
    store.selectProvider(null);
    expect(get(store)).toEqual({ step: 'two-factor-required', provider: null, pending: false, error: null });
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
