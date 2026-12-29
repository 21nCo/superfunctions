import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach } from 'vitest';
import { authFnApiKeyPlugin, type ApiKeyPluginConfig } from '@authfn/api-keys';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { createApiKey } from '../core/api-keys.js';
import { issueSessionCookies } from '../core/cookies.js';
import { createInMemoryAuthFnPlacementDirectory } from '../core/gateway-routing.js';
import { createAuthFnPlacementContextIssuer } from '../core/placement-context.js';
import { issueSession } from '../core/sessions.js';
import { createUser } from '../core/users.js';
import type { AuthFnRuntimeConfig, AuthFnServer } from '../index.js';
import { authFnSqliteSchema, migrationStatements } from './sqlite/fixture.js';
import { createTestServer } from './test-server.js';

export const NOW = new Date('2026-12-01T00:00:00.000Z');

/** Signs the user in and returns a caller of the `/auth/api-keys` routes. `init.headers` replace the defaults. */
export async function signInToApiKeys(config: AuthFnRuntimeConfig, user: { id: string; primaryEmail?: string }) {
  const auth = createTestServer(config);
  const issued = await issueSession(config, {}, {
    request: new Request('https://account.example.com/auth/session'),
    userId: user.id,
    primaryEmail: user.primaryEmail,
    methods: ['password']
  });
  const cookie = Object.values(issueSessionCookies(issued.cookiePolicy!, issued.sessionToken, issued.csrfToken))
    .map((value) => value.slice(0, value.indexOf(';'))).join('; ');
  return async (path: string, init: RequestInit = {}) => {
    const response = await auth.router.handle(new Request(`https://account.example.com/auth/api-keys${path}`, {
      ...init,
      headers: { cookie, 'content-type': 'application/json', 'x-authfn-csrf': issued.csrfToken, ...init.headers }
    }));
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) };
  };
}

const servers = new WeakMap<AuthFnRuntimeConfig, AuthFnServer>();

/** One server per config, as in a process: what a server remembers lasts from call to call. */
export function serverOf(config: AuthFnRuntimeConfig): AuthFnServer {
  if (!servers.has(config)) servers.set(config, createTestServer(config));
  return servers.get(config)!;
}

/** Calls `POST /auth/api-keys/verify` as a machine does: no cookie, the caller's key in the Authorization header. */
export async function postApiKeyVerification(config: AuthFnRuntimeConfig, headers: Record<string, string>, body: string) {
  const response = await serverOf(config).router.handle(new Request('https://account.example.com/auth/api-keys/verify', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-request-id': 'test-request', ...headers }, body
  }));
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, body: JSON.parse(text) };
}

export type TestDatabase = AuthFnRuntimeConfig['database'];
export type Setup = Awaited<ReturnType<typeof setup>>;

const open: Database.Database[] = [];
afterEach(() => open.splice(0).forEach((sqlite) => sqlite.close()));

/** The connection behind the last SQLite database of the test, for a row no adapter would write. */
export const openSqlite = () => open[open.length - 1]!;

/** An empty SQLite database that is closed after the test. */
export function openMemorySqlite(): Database.Database {
  const sqlite = new Database(':memory:');
  open.push(sqlite);
  return sqlite;
}

export function createDatabase(kind: 'memory' | 'sqlite'): TestDatabase {
  if (kind === 'memory') return memoryAdapter({ debug: false });
  const sqlite = openMemorySqlite();
  migrationStatements.forEach((statement) => sqlite.exec(statement));
  return drizzleAdapter({ db: drizzle(sqlite, { schema: authFnSqliteSchema }), dialect: 'sqlite' });
}

/** What `setup` configures by default; `api-key-verify-cache.test.ts` turns the cache on and runs other files' tests again. */
export const setupDefaults = { apiKeyVerificationCache: false };

/** A runtime with two users, the plugin routes, the provider and a placement-context issuer on one clock. */
export async function setup(options: { database?: TestDatabase; plugin?: ApiKeyPluginConfig } = {}) {
  const clock = { value: NOW.getTime() };
  const now = () => new Date(clock.value);
  const events: Array<Record<string, any>> = [];
  const config: AuthFnRuntimeConfig = {
    database: options.database ?? createDatabase('memory'),
    namespace: 'authfn',
    scopes: { docs: ['read', 'write'] },
    apiKeyVerificationCache: setupDefaults.apiKeyVerificationCache,
    plugins: [authFnApiKeyPlugin(options.plugin)],
    pluginRuntime: { apiKey: { now } },
    observability: { events: { emit: async (event: Record<string, any>) => { events.push(event); } } } as never
  };
  const ada = await createUser(config, { primaryEmail: 'ada@example.com' });
  const bob = await createUser(config, { primaryEmail: 'bob@example.com' });
  const issue = (userId: string | null, expiresAt?: Date) => createApiKey(
    config,
    { userId, name: 'test-key', scopes: ['docs:read'], metadata: { team: 'one' }, expiresAt },
    { now }
  );
  const auth = createTestServer(config);
  const authenticate = (secret: string) => auth.provider.authenticate(
    new Request('https://account.example.com/demo', { headers: { authorization: `Bearer ${secret}` } })
  );
  const issuer = createAuthFnPlacementContextIssuer({
    config,
    regionId: 'test-region',
    placementDirectory: createInMemoryAuthFnPlacementDirectory([{
      identityKey: ada.id, regionId: 'test-region', epoch: 1, state: 'active', updatedAt: NOW.toISOString()
    }]),
    identityKeyForUserId: (userId) => userId,
    publicAuthority: 'https://account.example.com',
    audiences: ['test-audience'],
    subjectSecret: 'test-subject-secret-with-enough-length'
  });
  const derive = (secret: string) => issuer.derive(
    new Request('https://account.example.com/demo', { headers: { authorization: `Bearer ${secret}` } })
  );
  return { config, clock, events, ada, bob, issue, authenticate, derive };
}

/** Runs `effect` right before or after the next write, as a concurrent request could. */
export function aroundNextWrite(
  { config }: Setup,
  when: 'before' | 'after',
  effect: () => Promise<unknown>,
  methods: ReadonlyArray<'create' | 'update' | 'updateMany'> = ['update', 'updateMany']
): AuthFnRuntimeConfig {
  let pending = true;
  const database = new Proxy(config.database, {
    get(target, property) {
      const method = methods.find((name) => name === property);
      if (!method) return Reflect.get(target, property);
      return async (params: never) => {
        const run = pending;
        pending = false;
        if (run && when === 'before') await effect();
        const result = await target[method](params);
        if (run && when === 'after') await effect();
        return result;
      };
    }
  });
  return { ...config, database };
}
