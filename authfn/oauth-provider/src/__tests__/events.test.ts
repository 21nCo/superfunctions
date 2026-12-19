import { describe, expect, it } from 'vitest';
import { hashSecret } from 'authfn/core/sessions';
import {
  acknowledgeOAuthLifecycleEvents,
  disconnectOAuthClient,
  readOAuthLifecycleEvents,
  verifyOAuthAccessToken,
  type OAuthLifecycleEvent,
  type OAuthStore
} from '../index.js';
import { MEMOTRON, RFC6749_CLIENT, RFC6749_BASIC, setupProvider } from './harness.js';

type Provider = Awaited<ReturnType<typeof setupProvider>>;
type Tokens = { access_token: string; refresh_token: string };

const EVENTS = 'oauth_provider_events';

/** A host's own audit ledger: keyed by event ID, so a redelivery changes nothing. */
function createFakeSink() {
  const ledger = new Map<string, OAuthLifecycleEvent>();
  let outage = false;
  return {
    ledger,
    setOutage: (value: boolean) => { outage = value; },
    write: (event: OAuthLifecycleEvent) => {
      if (outage) throw new Error('audit sink unavailable');
      ledger.set(event.id, structuredClone(event));
    }
  };
}

/** One delivery pass through the public interface: page, persist, acknowledge. */
async function deliver(store: OAuthStore, sink: ReturnType<typeof createFakeSink>, provider: Provider, limit = 2) {
  let after: string | undefined;
  do {
    const page = await readOAuthLifecycleEvents(store, { after, limit, now: provider.now });
    for (const event of page.events) sink.write(event);
    await acknowledgeOAuthLifecycleEvents(store, page.events.map((event) => event.id));
    after = page.nextCursor ?? undefined;
  } while (after);
}

/** Every committed, unacknowledged event, without acknowledging. */
async function readAll(store: OAuthStore, provider: Provider): Promise<OAuthLifecycleEvent[]> {
  const events: OAuthLifecycleEvent[] = [];
  let after: string | undefined;
  do {
    const page = await readOAuthLifecycleEvents(store, { after, limit: 3, now: provider.now });
    events.push(...page.events);
    after = page.nextCursor ?? undefined;
  } while (after);
  return events;
}

const kinds = (events: OAuthLifecycleEvent[]) => events.map((event) => event.kind);

describe.each([['memory', false], ['SQL', true]])('OAuth lifecycle events (%s)', (_, sql) => {
  it('records the five transitions, each once, and a host copies them into its own ledger', async () => {
    const provider = await setupProvider({ sql });
    const store = { database: provider.database };
    const sink = createFakeSink();

    // Consent granted, then a rotation, then reuse of the spent refresh token.
    const issued = await provider.obtainTokens();
    const rotated = await (await provider.refresh(issued.refresh_token)).json() as Tokens;
    expect((await provider.refresh(issued.refresh_token)).status).toBe(400);
    // Repeated reuse revokes nothing more, so records nothing more.
    expect((await provider.refresh(issued.refresh_token)).status).toBe(400);
    expect(rotated.access_token).toBeDefined();

    // Access token revocation, repeated: one event.
    const second = await provider.obtainTokens();
    expect((await provider.revoke(second.access_token)).status).toBe(200);
    expect((await provider.revoke(second.access_token)).status).toBe(200);
    // Refresh token revocation revokes the grant: one event, also when repeated.
    expect((await provider.revoke(second.refresh_token)).status).toBe(200);
    expect((await provider.revoke(second.refresh_token)).status).toBe(200);

    // Disconnect: both grants are already revoked, but it ends the recorded
    // consent. Repeated, it finds nothing to end.
    const triple = { userId: provider.user.id, clientId: RFC6749_CLIENT.clientId, resource: MEMOTRON, now: provider.now };
    expect(await disconnectOAuthClient(store, triple)).toBe(0);
    expect(await disconnectOAuthClient(store, triple)).toBe(0);

    const first = await readAll(store, provider);
    // By ID: staging order, except that a disconnect's ID starts with the time of the generation it superseded.
    expect(kinds(first)).toEqual([
      'oauth.consent.revoked',
      'oauth.consent.granted',
      'oauth.refresh.rotated',
      'oauth.refresh.reuse_detected',
      'oauth.consent.granted',
      'oauth.token.revoked',
      'oauth.token.revoked'
    ]);
    // Stable IDs and content across repeated reads.
    expect(await readAll(store, provider)).toEqual(first);
    expect(first.find((event) => event.kind === 'oauth.token.revoked' && event.tokenKind === 'access')).toBeDefined();
    expect(first.find((event) => event.kind === 'oauth.token.revoked' && event.tokenKind === 'refresh')).toBeDefined();
    for (const event of first) {
      expect(event).toMatchObject({ userId: provider.user.id, clientId: RFC6749_CLIENT.clientId, resource: MEMOTRON });
      expect(event.occurredAt).toBeInstanceOf(Date);
      expect(event.grantId === null).toBe(event.kind.startsWith('oauth.consent.'));
    }

    await deliver(store, sink, provider);
    expect([...sink.ledger.values()]).toEqual(first);
    expect(await readAll(store, provider)).toEqual([]);
  });

  it('keeps credentials, hashes, codes, secrets and request data out of every event', async () => {
    const provider = await setupProvider({ sql });
    const store = { database: provider.database };
    const callback = await provider.authorize();
    const code = callback.searchParams.get('code')!;
    const issued = await (await provider.exchange(code)).json() as Tokens;
    const rotated = await (await provider.refresh(issued.refresh_token)).json() as Tokens;
    await provider.refresh(issued.refresh_token);
    const again = await provider.obtainTokens();
    await provider.revoke(again.access_token);
    await provider.revoke(again.refresh_token);
    await disconnectOAuthClient(store, { userId: provider.user.id, clientId: RFC6749_CLIENT.clientId, resource: MEMOTRON });

    const events = await readAll(store, provider);
    expect(new Set(kinds(events)).size).toBe(5);
    const serialized = JSON.stringify(events);
    const secrets = [
      code, issued.access_token, issued.refresh_token, rotated.access_token, rotated.refresh_token,
      again.access_token, again.refresh_token, RFC6749_CLIENT.clientSecret!, RFC6749_BASIC,
      provider.session.sessionToken, provider.session.csrfToken, provider.cookie, 'xyz'
    ];
    for (const secret of secrets) {
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain(hashSecret(secret));
    }
    for (const event of events) {
      expect(Object.keys(event).sort()).toEqual(
        ['clientId', 'grantId', 'id', 'kind', 'occurredAt', 'resource', 'tokenKind', 'userId']
      );
    }
  });

  it('records nothing for denied, rejected or failed requests', async () => {
    const provider = await setupProvider({ sql });
    const store = { database: provider.database };

    // A denied authorization.
    expect((await provider.getAuthorize(provider.authorizeQuery())).status).toBe(200);
    const params = provider.consents[provider.consents.length - 1].params;
    expect((await provider.decide({ ...params }, 'deny')).status).toBe(200);
    // Rejected refresh and revocation requests.
    expect((await provider.refresh('test-unknown-refresh-token')).status).toBe(400);
    expect((await provider.revoke('test-unknown-access-token')).status).toBe(200);
    expect(await disconnectOAuthClient(store, { userId: provider.user.id, clientId: 'test-unused-client', resource: MEMOTRON })).toBe(0);
    expect(await readAll(store, provider)).toEqual([]);

    // A rotation whose claim fails is not committed: no event, and the retry records one.
    const issued = await provider.obtainTokens();
    await acknowledgeOAuthLifecycleEvents(store, (await readAll(store, provider)).map((event) => event.id));
    provider.control.failNext('oauth_provider_tokens', ({ data }) => data?.rotatedAt !== undefined, 'updateManyRejected');
    expect((await provider.refresh(issued.refresh_token)).status).toBe(500);
    expect(await readAll(store, provider)).toEqual([]);
    expect((await provider.refresh(issued.refresh_token)).status).toBe(200);
    expect(kinds(await readAll(store, provider))).toEqual(['oauth.refresh.rotated']);

    // A failed event write fails the revocation before anything changes.
    const revocable = await provider.obtainTokens();
    await acknowledgeOAuthLifecycleEvents(store, (await readAll(store, provider)).map((event) => event.id));
    provider.control.failNext(EVENTS, ({ data }) => data?.kind === 'oauth.token.revoked');
    expect((await provider.revoke(revocable.access_token)).status).toBe(500);
    expect(await verifyOAuthAccessToken(store, revocable.access_token, { resource: MEMOTRON, now: provider.now })).not.toBeNull();
    expect(await readAll(store, provider)).toEqual([]);
  });

  it('settles from the commit row when the writer stops after its commit, and a lost acknowledgement counts', async () => {
    const provider = await setupProvider({ sql });
    const store = { database: provider.database };
    const issued = await provider.obtainTokens();
    await acknowledgeOAuthLifecycleEvents(store, (await readAll(store, provider)).map((event) => event.id));

    // The rotation commits but the writer's own settlement fails.
    provider.control.failNext(EVENTS, ({ data }) => data?.committedAt !== undefined, 'updateManyRejected');
    const rotated = await (await provider.refresh(issued.refresh_token)).json() as Tokens;
    expect(rotated.refresh_token).toBeDefined();
    expect(kinds(await readAll(store, provider))).toEqual(['oauth.refresh.rotated']);

    // The claim commits but its acknowledgement is lost: the read-back decides,
    // and the committed rotation is recorded once.
    provider.control.failNext('oauth_provider_tokens', ({ data }) => data?.rotatedAt !== undefined, 'updateMany');
    expect((await provider.refresh(rotated.refresh_token)).status).toBe(200);
    expect(kinds(await readAll(store, provider))).toEqual(['oauth.refresh.rotated', 'oauth.refresh.rotated']);
  });

  it('records no grant of consent for an approval that fails or is withdrawn', async () => {
    const provider = await setupProvider({ sql });
    const store = { database: provider.database };
    const consentRows = () => provider.database.findMany({ model: 'oauth_provider_consents', namespace: 'authfn' });
    const approve = async () => {
      expect((await provider.getAuthorize(provider.authorizeQuery())).status).toBe(200);
      return provider.decide({ ...provider.consents[provider.consents.length - 1].params }, 'approve');
    };

    // The approval fails before it issues its code.
    provider.control.failNext('oauth_provider_grants', () => true);
    expect((await approve()).status).toBe(500);
    expect(await readAll(store, provider)).toEqual([]);
    expect(await consentRows()).toEqual([]);

    // The approval's own commit point, its event, fails: withdrawn, no code, no consent.
    provider.control.failNext(EVENTS, ({ data }) => data?.committedAt !== undefined, 'updateManyRejected');
    const withdrawn = await (await approve()).json() as { data: { redirectTo: string } };
    expect(new URL(withdrawn.data.redirectTo).searchParams.get('error')).toBe('access_denied');
    expect(await readAll(store, provider)).toEqual([]);
    expect(await consentRows()).toEqual([]);

    // A failed approval keeps the consent the user gave before.
    await provider.authorize({ scope: 'memotron:read' });
    await acknowledgeOAuthLifecycleEvents(store, (await readAll(store, provider)).map((event) => event.id));
    provider.control.failNext('oauth_provider_grants', () => true);
    expect((await approve()).status).toBe(500);
    expect((await consentRows()).map((row) => (row as { scopes: string[] }).scopes)).toEqual([['memotron:read']]);
    expect(await readAll(store, provider)).toEqual([]);
    await disconnectOAuthClient(store, { userId: provider.user.id, clientId: RFC6749_CLIENT.clientId, resource: MEMOTRON });
    await acknowledgeOAuthLifecycleEvents(store, (await readAll(store, provider)).map((event) => event.id));

    // Disconnected while the approval runs: it is withdrawn, the disconnect is recorded.
    const reached = provider.control.arm('oauth_provider_codes');
    const approval = approve();
    await reached;
    await disconnectOAuthClient(store, { userId: provider.user.id, clientId: RFC6749_CLIENT.clientId, resource: MEMOTRON });
    provider.control.release();
    const body = await (await approval).json() as { data: { redirectTo: string } };
    expect(new URL(body.data.redirectTo).searchParams.get('error')).toBe('access_denied');
    expect(kinds(await readAll(store, provider))).toEqual(['oauth.consent.revoked']);
  });

  it('records a disconnect that ends an authorization made while it read', async () => {
    const provider = await setupProvider({ sql });
    const store = { database: provider.database };
    const triple = { userId: provider.user.id, clientId: RFC6749_CLIENT.clientId, resource: MEMOTRON };
    // Nothing to end when the disconnect reads; an approval stands before its generation write.
    const reached = provider.control.arm('oauth_provider_disconnects');
    const disconnect = disconnectOAuthClient({ database: provider.control.database }, triple);
    await reached;
    const issued = await provider.obtainTokens();
    provider.control.release();
    expect(await disconnect).toBe(1);
    expect((await provider.introspect(issued.access_token)).body).toEqual({ active: false });
    expect(kinds(await readAll(store, provider)).sort()).toEqual(['oauth.consent.granted', 'oauth.consent.revoked']);
  });

  it('records a disconnect once, also when concurrent, retried or left unsettled by its writer', async () => {
    const provider = await setupProvider({ sql });
    const store = { database: provider.database };
    const triple = { userId: provider.user.id, clientId: RFC6749_CLIENT.clientId, resource: MEMOTRON };
    await provider.obtainTokens();
    await acknowledgeOAuthLifecycleEvents(store, (await readAll(store, provider)).map((event) => event.id));

    // Two concurrent disconnects of the same generation share one event.
    const counts = await Promise.all([disconnectOAuthClient(store, triple), disconnectOAuthClient(store, triple)]);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(kinds(await readAll(store, provider))).toEqual(['oauth.consent.revoked']);
    await acknowledgeOAuthLifecycleEvents(store, (await readAll(store, provider)).map((event) => event.id));

    // A disconnect whose writer cannot settle its event: a read settles it from the moved generation.
    await provider.obtainTokens();
    await acknowledgeOAuthLifecycleEvents(store, (await readAll(store, provider)).map((event) => event.id));
    provider.control.failNext(EVENTS, ({ data }) => data?.committedAt !== undefined, 'updateManyRejected');
    expect(await disconnectOAuthClient({ database: provider.control.database }, triple)).toBe(1);
    const stored = await provider.database.findMany<{ kind: string; committedAt: Date | null }>({ model: EVENTS, namespace: 'authfn' });
    expect(stored.map((row) => [row.kind, row.committedAt ?? null])).toEqual([['oauth.consent.revoked', null]]);
    // A retry finds nothing left to end.
    expect(await disconnectOAuthClient(store, triple)).toBe(0);
    expect(kinds(await readAll(store, provider))).toEqual(['oauth.consent.revoked']);
  });

  it('lets a repeated revocation answer 200 without an event when the events table fails', async () => {
    const provider = await setupProvider({ sql });
    const store = { database: provider.database };
    const issued = await provider.obtainTokens();
    // A live grant: a failed event write fails the revocation before anything changes.
    provider.control.failNext(EVENTS, () => true);
    expect((await provider.revoke(issued.refresh_token)).status).toBe(500);
    expect((await provider.introspect(issued.access_token)).body.active).toBe(true);
    expect((await provider.revoke(issued.refresh_token)).status).toBe(200);
    // The grant is already revoked: a failed event write does not fail the retry, which records nothing.
    provider.control.failNext(EVENTS, () => true);
    expect((await provider.revoke(issued.refresh_token)).status).toBe(200);
    expect(kinds(await readAll(store, provider))).toEqual(['oauth.consent.granted', 'oauth.token.revoked']);
  });

  it('records one transition for concurrent requests', async () => {
    const provider = await setupProvider({ sql });
    const store = { database: provider.database };
    const issued = await provider.obtainTokens();
    await acknowledgeOAuthLifecycleEvents(store, (await readAll(store, provider)).map((event) => event.id));

    const responses = await Promise.all([provider.refresh(issued.refresh_token), provider.refresh(issued.refresh_token)]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
    expect(kinds(await readAll(store, provider)).sort()).toEqual(['oauth.refresh.reuse_detected', 'oauth.refresh.rotated']);
    await acknowledgeOAuthLifecycleEvents(store, (await readAll(store, provider)).map((event) => event.id));

    const access = await provider.obtainTokens();
    await acknowledgeOAuthLifecycleEvents(store, (await readAll(store, provider)).map((event) => event.id));
    await Promise.all([provider.revoke(access.access_token), provider.revoke(access.access_token)]);
    expect(kinds(await readAll(store, provider))).toEqual(['oauth.token.revoked']);
  });

  it('resumes delivery after an audit sink outage without losing or duplicating events', async () => {
    const provider = await setupProvider({ sql });
    const store = { database: provider.database };
    const sink = createFakeSink();
    const issued = await provider.obtainTokens();
    await provider.refresh(issued.refresh_token);
    await provider.refresh(issued.refresh_token);

    sink.setOutage(true);
    await expect(deliver(store, sink, provider)).rejects.toThrow('audit sink unavailable');
    expect(sink.ledger.size).toBe(0);

    sink.setOutage(false);
    await deliver(store, sink, provider);
    // A redelivery of the same IDs (an acknowledgement lost) changes nothing.
    const delivered = [...sink.ledger.values()];
    for (const event of delivered) sink.write(event);
    expect(kinds([...sink.ledger.values()])).toEqual(['oauth.consent.granted', 'oauth.refresh.rotated', 'oauth.refresh.reuse_detected']);
    expect(await readAll(store, provider)).toEqual([]);
  });

  it('bounds and validates reads', async () => {
    const provider = await setupProvider({ sql });
    const store = { database: provider.database };
    await provider.obtainTokens();
    await provider.obtainTokens();
    const page = await readOAuthLifecycleEvents(store, { limit: 1, now: provider.now });
    expect(page.events).toHaveLength(1);
    expect(page.nextCursor).toBe(page.events[0].id);
    const next = await readOAuthLifecycleEvents(store, { after: page.nextCursor!, limit: 1, now: provider.now });
    expect(next.events[0].id > page.events[0].id).toBe(true);
    for (const limit of [0, 501, 1.5]) {
      await expect(readOAuthLifecycleEvents(store, { limit })).rejects.toThrow(RangeError);
    }
  });
});

describe('durable store', () => {
  it('keeps an event with its transition across a restart', async () => {
    const provider = await setupProvider({ sql: true });
    const issued = await provider.obtainTokens();
    await provider.refresh(issued.refresh_token);
    // Another server instance on the same database, and a host reading it directly.
    const restarted = provider.instance();
    const revoked = await restarted('/auth/oauth/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: RFC6749_BASIC },
      body: new URLSearchParams({ token: issued.access_token })
    });
    expect(revoked.status).toBe(200);
    const events = await readAll({ database: provider.database }, provider);
    expect(kinds(events)).toEqual(['oauth.consent.granted', 'oauth.refresh.rotated', 'oauth.token.revoked']);
  });
});
