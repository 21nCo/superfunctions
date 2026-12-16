import { describe, expect, it } from 'vitest';
import { createUser } from 'authfn/core/users';
import { hashSecret } from 'authfn/core/sessions';
import { claimDecision, createDeviceCode } from '../device/store.js';
import {
  eraseOAuthUserData,
  disconnectOAuthClient,
  OAuthUserDeletedError,
  verifyOAuthAccessToken
} from '../index.js';
import {
  claimCode,
  createGrantWithCode,
  findCode,
  readGeneration,
  recordConsent,
  stageTokens,
  findGrant
} from '../store.js';
import { MEMOTRON, RFC6749_CLIENT, setupProvider } from './harness.js';

type Provider = Awaited<ReturnType<typeof setupProvider>>;

const MODELS = [
  'oauth_provider_grants',
  'oauth_provider_codes',
  'oauth_provider_tokens',
  'oauth_provider_consents',
  'oauth_provider_disconnects',
  'oauth_provider_device_codes',
  'oauth_provider_events'
];

/** Rows of every user-scoped model that name `userId`. */
async function rowsFor(provider: Provider, userId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const model of MODELS) {
    const rows = await provider.database.findMany({
      model,
      where: [{ field: 'userId', operator: 'eq', value: userId }],
      namespace: 'authfn'
    });
    counts[model] = rows.length;
  }
  return counts;
}

const total = (counts: Record<string, number>) => Object.values(counts).reduce((sum, count) => sum + count, 0);

/** A second user with working tokens, issued through the store. */
async function enrollOtherUser(provider: Provider) {
  const store = { database: provider.database };
  const other = await createUser(provider.coreConfig, { primaryEmail: 'other@example.com' });
  const { code } = await createGrantWithCode(store, {
    clientId: RFC6749_CLIENT.clientId,
    userId: other.id,
    resource: MEMOTRON,
    scopes: ['memotron:read'],
    redirectUri: RFC6749_CLIENT.redirectUris[0],
    codeChallenge: 'test-challenge',
    now: provider.now()
  });
  const record = (await findCode(store, code))!;
  const grant = (await findGrant(store, record.grantId))!;
  const { tokens, claimId } = await stageTokens(store, grant, grant.scopes, provider.now(), record.id);
  expect(await claimCode(store, record.id, provider.now(), claimId)).toBe(true);
  await recordConsent(store, {
    userId: other.id,
    clientId: RFC6749_CLIENT.clientId,
    resource: MEMOTRON,
    scopes: ['memotron:read'],
    generation: await readGeneration(store, { userId: other.id, clientId: RFC6749_CLIENT.clientId, resource: MEMOTRON }),
    now: provider.now()
  });
  return { other, accessToken: tokens.accessToken };
}

/** Gives the signed-in user every kind of provider row, and an undecided device request nobody owns. */
async function enrollEverything(provider: Provider) {
  const store = { database: provider.database };
  const tokens = await provider.obtainTokens();
  // A pending authorization: consent given and a code issued, not yet exchanged.
  const pending = (await provider.authorize()).searchParams.get('code')!;
  await disconnectOAuthClient(store, {
    userId: provider.user.id, clientId: 'mcp-host', resource: MEMOTRON, now: provider.now
  });
  const approved = await createDeviceCode(store, {
    clientId: RFC6749_CLIENT.clientId, resource: MEMOTRON, scopes: ['memotron:read'], now: provider.now()
  });
  const record = await provider.database.findOne<{ id: string }>({
    model: 'oauth_provider_device_codes', where: [], namespace: 'authfn'
  });
  await claimDecision(store, record!.id, { decision: 'approved', userId: provider.user.id, now: provider.now() });
  // A device code the user denied is theirs too.
  const denied = await createDeviceCode(store, {
    clientId: RFC6749_CLIENT.clientId, resource: MEMOTRON, scopes: ['memotron:read'], now: provider.now()
  });
  const deniedRow = await provider.database.findOne<{ id: string }>({
    model: 'oauth_provider_device_codes',
    where: [{ field: 'deviceCodeHash', operator: 'eq', value: hashSecret(denied.deviceCode) }],
    namespace: 'authfn'
  });
  await claimDecision(store, deniedRow!.id, { decision: 'denied', userId: provider.user.id, now: provider.now() });
  const unowned = await createDeviceCode(store, {
    clientId: RFC6749_CLIENT.clientId, resource: MEMOTRON, scopes: ['memotron:read'], now: provider.now()
  });
  return { tokens, pending, approved, unowned };
}

const deleteAccount = (provider: Provider) =>
  provider.handle('/auth/account', {
    method: 'DELETE',
    headers: { cookie: provider.cookie, 'x-authfn-csrf': provider.session.csrfToken }
  });

describe.each([{ sql: false }, { sql: true }])('account deletion erases OAuth provider data (sql: $sql)', ({ sql }) => {
  it('stops every credential and leaves no row naming the user, keeping other users and clients', async () => {
    const provider = await setupProvider({ sql, device: {} });
    const store = { database: provider.database };
    const { other, accessToken: otherToken } = await enrollOtherUser(provider);
    const { tokens, pending } = await enrollEverything(provider);
    expect(await verifyOAuthAccessToken(store, tokens.access_token, { resource: MEMOTRON, now: provider.now })).not.toBeNull();
    const before = await rowsFor(provider, provider.user.id);
    expect(Object.values(before).every((count) => count > 0)).toBe(true);

    const response = await deleteAccount(provider);
    expect(response.status).toBe(200);

    expect(total(await rowsFor(provider, provider.user.id))).toBe(0);
    expect((await provider.introspect(tokens.access_token)).body).toEqual({ active: false });
    expect(await verifyOAuthAccessToken(store, tokens.access_token, { resource: MEMOTRON, now: provider.now })).toBeNull();
    expect((await provider.refresh(tokens.refresh_token)).status).toBe(400);
    expect((await provider.exchange(pending)).status).toBe(400);

    // The other user and the shared client registration and unowned device request are untouched.
    expect(await verifyOAuthAccessToken(store, otherToken, { resource: MEMOTRON, now: provider.now })).not.toBeNull();
    expect((await rowsFor(provider, other.id))['oauth_provider_consents']).toBe(1);
    const devices = await provider.database.findMany<{ userId?: string | null }>({
      model: 'oauth_provider_device_codes', where: [], namespace: 'authfn'
    });
    expect(devices).toHaveLength(1);
    expect(devices[0].userId ?? null).toBeNull();
  });

  it('is repeatable and converges after a storage error', async () => {
    const provider = await setupProvider({ sql, device: {} });
    await enrollEverything(provider);
    provider.control.failNext('oauth_provider_codes', () => true, 'deleteMany');

    // A failed sweep does not fail the deletion; it leaves rows that are already dead.
    expect((await deleteAccount(provider)).status).toBe(200);
    expect(total(await rowsFor(provider, provider.user.id))).toBeGreaterThan(0);

    const store = { database: provider.database };
    await eraseOAuthUserData(store, provider.user.id);
    expect(total(await rowsFor(provider, provider.user.id))).toBe(0);
    await eraseOAuthUserData(store, provider.user.id);
    expect(total(await rowsFor(provider, provider.user.id))).toBe(0);
  });

  it('undoes a disconnect record or a rejected token write that lands after the deletion', async () => {
    const provider = await setupProvider({ sql });
    const store = { database: provider.control.database };
    const reached = provider.control.arm('oauth_provider_disconnects');
    const disconnect = disconnectOAuthClient(store, {
      userId: provider.user.id, clientId: RFC6749_CLIENT.clientId, resource: MEMOTRON, now: provider.now
    });
    await reached;
    expect((await deleteAccount(provider)).status).toBe(200);
    provider.control.release();
    await expect(disconnect).rejects.toBeInstanceOf(OAuthUserDeletedError);
    expect(total(await rowsFor(provider, provider.user.id))).toBe(0);

    // The access token row commits after the deletion, then its write reports an error.
    const other = await setupProvider({ sql });
    const code = (await other.authorize()).searchParams.get('code')!;
    const staging = other.control.arm('oauth_provider_tokens');
    other.control.failNext('oauth_provider_tokens', (params) => params.data?.kind === 'access', 'createCommitted');
    const exchange = other.exchange(code);
    await staging;
    expect((await deleteAccount(other)).status).toBe(200);
    other.control.release();
    expect((await exchange).status).toBe(400);
    expect(total(await rowsFor(other, other.user.id))).toBe(0);
  });

  it('undoes a token, consent or code write that lands after the deletion', async () => {
    const provider = await setupProvider({ sql });
    const store = { database: provider.control.database };
    const code = (await provider.authorize()).searchParams.get('code')!;

    const reached = provider.control.arm('oauth_provider_tokens');
    const exchange = provider.exchange(code);
    await reached;
    expect((await deleteAccount(provider)).status).toBe(200);
    provider.control.release();
    expect((await exchange).status).toBe(400);
    expect(total(await rowsFor(provider, provider.user.id))).toBe(0);

    // An approval's first write is its lifecycle event, staged before the consent row.
    const consentReached = provider.control.arm('oauth_provider_events', 'create', ({ data }) => data?.kind === 'oauth.consent.granted');
    const consent = recordConsent(store, {
      userId: provider.user.id,
      clientId: RFC6749_CLIENT.clientId,
      resource: MEMOTRON,
      scopes: ['memotron:read'],
      generation: 'initial',
      now: provider.now()
    });
    await consentReached;
    provider.control.release();
    await expect(consent).rejects.toBeInstanceOf(OAuthUserDeletedError);
    expect(total(await rowsFor(provider, provider.user.id))).toBe(0);

    // The grant is written while the user exists; the code lands after the deletion.
    const live = await setupProvider({ sql });
    const codeReached = live.control.arm('oauth_provider_codes');
    const issued = createGrantWithCode({ database: live.control.database }, {
      clientId: RFC6749_CLIENT.clientId,
      userId: live.user.id,
      resource: MEMOTRON,
      scopes: ['memotron:read'],
      redirectUri: RFC6749_CLIENT.redirectUris[0],
      codeChallenge: 'test-challenge',
      now: live.now()
    });
    await codeReached;
    expect((await deleteAccount(live)).status).toBe(200);
    live.control.release();
    await expect(issued).rejects.toBeInstanceOf(OAuthUserDeletedError);
    expect(total(await rowsFor(live, live.user.id))).toBe(0);

    // An approval whose grant lands after the deletion redirects with access_denied.
    const approving = await setupProvider({ sql });
    await approving.getAuthorize(approving.authorizeQuery());
    const prompt = approving.consents[approving.consents.length - 1];
    const grantReached = approving.control.arm('oauth_provider_grants');
    const decided = approving.decide({ ...prompt.params }, 'approve');
    await grantReached;
    expect((await deleteAccount(approving)).status).toBe(200);
    approving.control.release();
    const body = await (await decided).json() as { data: { redirectTo: string } };
    expect(new URL(body.data.redirectTo).searchParams.get('error')).toBe('access_denied');
    expect(total(await rowsFor(approving, approving.user.id))).toBe(0);
  });
});
