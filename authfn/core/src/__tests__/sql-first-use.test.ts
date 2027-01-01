import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authFnMultiRegionEnvironment, authFnMultiRegionPlugin } from '@authfn/multi-region';
import { authFnNativeHandoffPlugin } from '@authfn/native-handoff';
import { authFnPasswordPlugin } from '@authfn/password';
import { authFnSocialOAuthPlugin } from '@authfn/social-oauth';
import type { TableSchema } from '../../../../packages/db/src/adapter/types.js';
import { liveSqlCases, openLiveSqlDatabase, type LiveSqlDatabase } from '../../../../packages/db/test-support/live-sql.js';
import { DbAdapterOAuthStateStore } from '../../../../packages/oauth-storage/src/adapters/db.js';
import { authfn } from '../index.js';
import { dbVariants, publishedDbEntry } from './published-db.js';
import { cookieHeaderFromSetCookies, createGithubFetcher } from './social-test-fixtures.js';

const origin = 'https://us.account.example.com';
const app = authfn({
  namespace: 'authfn',
  plugins: [authFnPasswordPlugin(), authFnMultiRegionPlugin(), authFnNativeHandoffPlugin(), authFnSocialOAuthPlugin()]
});
// A child table of the app, filled once per consumed state.
const children: TableSchema = {
  modelName: 'app_children',
  fields: {
    id: { type: 'string', required: true, maxLength: 191 },
    stateId: { type: 'string', required: true, fieldName: 'state_id', maxLength: 191 }
  }
};
const timeout = 40_000;

for (const { entry, source, published } of liveSqlCases.flatMap((entry) => dbVariants.map((variant) => ({ entry, ...variant })))) {
  describe.runIf(entry.available)(`AuthFn on ${entry.name} (${source})`, () => {
    let live: LiveSqlDatabase;
    let auth: ReturnType<typeof app.createServer>;

    beforeAll(async () => {
      const adapters = published ? publishedDbEntry('adapters') : undefined;
      live = await openLiveSqlDatabase(entry, 'authfn', [...app.getSchema().schemas as TableSchema[], children], undefined, adapters);
      auth = app.createServer({
        database: live.adapter,
        environment: authFnMultiRegionEnvironment({
          regions: [{ regionId: 'us-east-1', authority: origin, hosts: ['us.account.example.com'] }]
        }),
        pluginRuntime: {
          socialOAuth: {
            fetcher: createGithubFetcher(),
            providers: { github: { clientId: 'test-github-client-id', clientSecret: 'test-github-client-secret' } }
          }
        }
      } as never);
    }, 90_000);
    afterAll(async () => { await live?.close(); }, 90_000);

    const post = (path: string, body: unknown = {}, token?: string) => auth.router.handle(new Request(`${origin}/auth${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body)
    }));
    const authenticate = (token: string) =>
      auth.provider.authenticate(new Request(origin, { headers: { authorization: `Bearer ${token}` } }));
    async function startSocial(): Promise<() => Promise<Response>> {
      const start = await post('/social/start', { provider: 'github', callbackMode: 'json', handoffMode: 'session-token' });
      const { data, error } = await start.json();
      expect(start.status, JSON.stringify(error)).toBe(200);
      const params = new URLSearchParams({ code: 'test-provider-code', state: data.stateId });
      const cookie = cookieHeaderFromSetCookies(start.headers.getSetCookie());
      return () => auth.router.handle(new Request(`${origin}/auth/social/callback/github?${params}`, { headers: { cookie } }));
    }
    async function signUp(email: string): Promise<string> {
      const response = await post('/sign-up/password', { email, password: 'Test-passphrase-123!', sessionMode: 'hybrid' });
      const { data, error } = await response.json();
      expect(response.status, JSON.stringify(error)).toBe(200);
      return data.token;
    }

    it('signs in on the first social callback and refuses a repeat', async () => {
      const callback = await startSocial();
      const first = await callback();
      const body = await first.json();
      expect(first.status, JSON.stringify(body.error)).toBe(200);
      expect(await authenticate(body.data.handoff.token)).toMatchObject({ primaryEmail: 'ada@example.com', methods: ['oauth-github'] });

      const repeat = await callback();
      expect(repeat.status).toBe(409);
      expect(await repeat.json()).toMatchObject({ ok: false, error: { code: 'AUTHFN_OAUTH_STATE_REPLAYED' } });
    }, timeout);

    it('signs in exactly one of two social callbacks at the same time', async () => {
      const callback = await startSocial();
      const responses = await Promise.all([callback(), callback()]);
      expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    }, timeout);

    it('exchanges a native handoff code once', async () => {
      const token = await signUp('native@example.com');
      const start = await post('/handoff/native/start', {}, token);
      const { code } = (await start.json()).data;
      const exchange = () => post('/handoff/native/exchange', { code, device: { platform: 'ios' } });
      const responses = await Promise.all([exchange(), exchange()]);
      expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
      const { data } = await responses.find(({ status }) => status === 200)!.json();
      expect(await authenticate(data.token)).toMatchObject({ primaryEmail: 'native@example.com' });
      expect((await exchange()).status).toBe(409);
      expect(await live.db.selectFrom('authfn_native_handoff_codes').select('consumed_at').execute()).toEqual([{ consumed_at: expect.any(Date) }]);
    }, timeout);

    it('consumes a web handoff code once', async () => {
      const token = await signUp('web@example.com');
      const start = await post('/handoff/web/start', { returnTo: '/app' }, token);
      const { consumeUrl } = (await start.json()).data;
      const consume = () => auth.router.handle(new Request(consumeUrl));
      const responses = await Promise.all([consume(), consume()]);
      expect(responses.map(({ status }) => status).sort()).toEqual([302, 409]);
      expect(responses.find(({ status }) => status === 302)!.headers.get('location')).toBe('/app');
      expect((await consume()).status).toBe(409);
    }, timeout);

    describe("inside an app's own transaction", () => {
      const stateStore = (adapter: unknown) => new DbAdapterOAuthStateStore(adapter as never, 'oauth_states');
      const now = () => new Date().toISOString();
      async function putState(stateId: string): Promise<void> {
        await stateStore(live.adapter).put({
          stateId, providerId: 'github', intentId: 'test-intent', requestedScopes: [], redirectUri: `${origin}/callback`, createdAt: now(),
          expiresAt: new Date(Date.now() + 600_000).toISOString()
        });
      }
      const countChildren = (adapter: { count(params: any): Promise<number> }, stateId: string) =>
        adapter.count({ model: 'app_children', where: [{ field: 'stateId', operator: 'eq', value: stateId }] });

      it('consumes the OAuth state once', async () => {
        await putState('app-transaction');
        const consume = () => live.adapter.transaction((transaction) => stateStore(transaction).consume('app-transaction', now()));
        expect(await consume()).toMatchObject({ stateId: 'app-transaction', consumedAt: expect.any(String) });
        expect(await consume()).toBeNull();
      }, timeout);

      // MySQL transactions are Repeatable Read by default. On PostgreSQL this
      // schedule ends in a serialization error, with or without an adapter.
      it.runIf(entry.dialect === 'mysql')('sees the child row committed while the write waited for the state', async () => {
        await putState('app-child');
        let holderHasRow!: () => void;
        const held = new Promise<void>((resolve) => { holderHasRow = resolve; });
        let release!: () => void;
        const released = new Promise<void>((resolve) => { release = resolve; });
        const holder = live.db.transaction().execute(async (transaction) => {
          await transaction.updateTable('authfn_oauth_states').set({ provider_id: 'github-held' }).where('state_id', '=', 'app-child').execute();
          await transaction.insertInto('authfn_app_children').values({ id: 'holder', state_id: 'app-child' }).execute();
          holderHasRow();
          await released;
        });
        // Stops at once when the holder fails before it has the row.
        await Promise.race([held, holder]);
        let seen: number | undefined;
        const waiting = live.adapter.transaction(async (transaction) => {
          const consumed = await stateStore(transaction).consume('app-child', now());
          seen = await countChildren(transaction, 'app-child');
          if (seen === 0) await transaction.create({ model: 'app_children', data: { id: 'waiter', stateId: 'app-child' } });
          return consumed;
        });
        try {
          const waits = expect.poll(async () => {
            // Only the update of this test: the database is its own.
            const { rows } = await sql`select trx_id from information_schema.innodb_trx
              join information_schema.processlist on id = trx_mysql_thread_id
              where trx_state = 'LOCK WAIT' and db = database() and trx_query like 'update%authfn_oauth_states%'`.execute(live.db);
            return rows.length;
            // InnoDB refreshes innodb_trx only when nobody has read it for 100 ms.
          }, { interval: 250, timeout: 10_000, message: 'the write waits for the holder' }).toBe(1);
          await Promise.race([waits, waiting.then(() => { throw new Error('the write did not wait for the holder'); })]);
          expect(seen).toBeUndefined();
        } finally {
          release();
          // The write ends before the connections close, also when the check above failed.
          await Promise.allSettled([holder, waiting]);
        }
        await holder;
        const consumed = await waiting;
        expect(seen).toBe(1);
        expect(await countChildren(live.adapter, 'app-child')).toBe(1);
        expect(consumed).toMatchObject({ stateId: 'app-child', providerId: 'github-held' });
      }, timeout);
    });
  });
}
