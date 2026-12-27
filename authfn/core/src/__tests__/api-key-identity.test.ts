import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it } from 'vitest';
import { authFnApiKeyPlugin } from '@authfn/api-keys';
import type { TableSchema } from '@superfunctions/db';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
// Not commands/generate.js: the release job installs only this package's dependencies, and that file loads the CLI's.
import { generateDrizzleMigration } from '../../../../packages/cli/src/utils/generators.js';
import { introspectSQLite } from '../../../../packages/cli/src/utils/introspection.js';
import { createMigrationPlan, diffTables } from '../../../../packages/cli/src/utils/schema-diff.js';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import {
  authenticateApiKey,
  createApiKey,
  createApiKeyCredentialPlacementSource,
  findApiKeyById,
  listApiKeysForUser
} from '../core/api-keys.js';
import { createInMemoryAuthFnPlacementDirectory } from '../core/gateway-routing.js';
import { createAuthFnPlacementContextIssuer } from '../core/placement-context.js';
import { hashSecret } from '../core/sessions.js';
import { createUser } from '../core/users.js';
import { AUTHFN_SCHEMA_VERSION, getSchema, type AuthFnRuntimeConfig } from '../index.js';
import { authFnSqliteSchema } from './sqlite/fixture.js';
import { createTestServer } from './test-server.js';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const LEGACY_SECRET = 'ak_test-legacy-secret';
const NEW_FIELDS = ['displayPrefix', 'enabled', 'externalIdentity', 'rateLimit', 'rateLimitWindowSeconds'];
const EXTERNAL_IDENTITY_INDEX = 'idx_authfn_api_keys_external_identity_created_at';

function createConfig(database: AuthFnRuntimeConfig['database'] = memoryAdapter({ debug: false })): AuthFnRuntimeConfig {
  return { database, namespace: 'authfn', plugins: [authFnApiKeyPlugin()] };
}

async function setup() {
  const config = createConfig();
  const ada = await createUser(config, { primaryEmail: 'ada@example.com' });
  const bob = await createUser(config, { primaryEmail: 'bob@example.com' });
  const issue = (userId: string | null, externalIdentity?: string) =>
    createApiKey(config, { userId, name: 'test-key', externalIdentity });
  const setEnabled = (keyId: string, enabled: unknown) => config.database.update({
    model: 'api_keys', namespace: 'authfn',
    where: [{ field: 'id', operator: 'eq', value: keyId }],
    data: { enabled }
  });
  return { config, ada, bob, issue, setEnabled };
}

function bearer(secret: string): Request {
  return new Request('https://account.example.com/auth/session', { headers: { authorization: `Bearer ${secret}` } });
}

describe('api key schema v5 migration', () => {
  const current = getSchema({ plugins: [authFnApiKeyPlugin()] });

  /** The same tables as schema v4 declared them. */
  function v4Tables(): TableSchema[] {
    return current.schemas.map((table) => table.modelName !== 'api_keys' ? table : {
      ...table,
      fields: Object.fromEntries(Object.entries(table.fields).filter(([name]) => !NEW_FIELDS.includes(name))),
      indexes: table.indexes?.filter(({ name }) => name !== EXTERNAL_IDENTITY_INDEX)
    });
  }

  async function migrate(sqlite: Database.Database, version: number, currentVersion: number, tables: TableSchema[]) {
    const currentTables = await introspectSQLite({
      all: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).all(...params)
    }, 'authfn_');
    const diffs = diffTables(tables, currentTables, 'authfn');
    const plan = createMigrationPlan('authfn', currentVersion, version, diffs);
    sqlite.exec(generateDrizzleMigration(plan, tables, 'sqlite').content);
    return diffs;
  }

  it('keeps a key created before the migration authenticating after it', async () => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.exec('CREATE TABLE _superfunctions_schema_versions (namespace TEXT PRIMARY KEY, version INTEGER NOT NULL, applied_at INTEGER, updated_at INTEGER)');
      await migrate(sqlite, 4, 0, v4Tables());
      const at = NOW.getTime();
      sqlite.prepare('INSERT INTO authfn_users (id, primary_email, created_at, updated_at) VALUES (?, ?, ?, ?)')
        .run('user_legacy', 'legacy@example.com', at, at);
      sqlite.prepare('INSERT INTO authfn_api_keys (id, user_id, name, secret_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('key_legacy', 'user_legacy', 'legacy', hashSecret(LEGACY_SECRET), at, at);

      const diffs = await migrate(sqlite, AUTHFN_SCHEMA_VERSION, 4, current.schemas);
      expect(diffs).toEqual([expect.objectContaining({
        tableName: 'authfn_api_keys',
        action: 'alter',
        missingColumns: expect.arrayContaining(['display_prefix', 'enabled', 'external_identity', 'rate_limit', 'rate_limit_window_seconds']),
        columnChanges: []
      })]);
      expect(sqlite.prepare('SELECT version FROM _superfunctions_schema_versions WHERE namespace = ?').pluck().get('authfn')).toBe(5);

      const config = createConfig(drizzleAdapter({
        db: drizzle(sqlite, { schema: authFnSqliteSchema }),
        dialect: 'sqlite'
      }));
      await expect(authenticateApiKey(config, LEGACY_SECRET)).resolves.toMatchObject({
        type: 'api-key', actorId: 'user_legacy', credential: { type: 'api-key', id: 'key_legacy' }
      });
      const issued = await createApiKey(config, { userId: 'user_legacy', name: 'new', externalIdentity: 'org_test' });
      await expect(authenticateApiKey(config, issued.secret)).resolves.toMatchObject({ actorId: 'user_legacy' });
      const listed = await listApiKeysForUser(config, 'user_legacy');
      expect(listed.find(({ id }) => id === 'key_legacy')).toMatchObject({
        externalIdentity: null, displayPrefix: null, enabled: true
      });
      expect(listed.find(({ id }) => id === issued.keyId)).toMatchObject({
        externalIdentity: 'org_test', displayPrefix: issued.record.displayPrefix, enabled: true
      });
    } finally {
      sqlite.close();
    }
  });

  it('adds the new fields to a schema override written for an earlier version', () => {
    const override = v4Tables().filter(({ modelName }) => modelName === 'api_keys');
    override[0]!.fields.enabled = { type: 'boolean', required: false, fieldName: 'is_enabled' };
    const schema = getSchema({ plugins: [authFnApiKeyPlugin({ schema: override })] });
    const fields = schema.schemas.find(({ modelName }) => modelName === 'api_keys')!.fields;
    expect(Object.keys(fields)).toEqual(expect.arrayContaining(NEW_FIELDS));
    expect(fields.enabled!.fieldName).toBe('is_enabled');
  });
});

describe('api key external identity', () => {
  it('is shared by several keys of one owner and scoped to that owner', async () => {
    const { config, ada, bob, issue } = await setup();
    const first = await issue(ada.id, 'org_shared');
    const second = await issue(ada.id, 'org_shared');
    await issue(ada.id, 'org_other');
    await issue(ada.id);
    const foreign = await issue(bob.id, 'org_shared');
    await issue(null, 'org_shared');

    const ids = async (userId: string) =>
      (await listApiKeysForUser(config, userId, { externalIdentity: 'org_shared' })).map(({ id }) => id).sort();
    expect(await ids(ada.id)).toEqual([first.keyId, second.keyId].sort());
    expect(await ids(bob.id)).toEqual([foreign.keyId]);
    expect(await listApiKeysForUser(config, ada.id)).toHaveLength(4);
    for (const key of [first, second]) {
      await expect(authenticateApiKey(config, key.secret)).resolves.toMatchObject({ actorId: ada.id });
    }
  });

  it('matches exactly when the database compares without case', async () => {
    const { config, ada, issue } = await setup();
    const key = await issue(ada.id, 'org_a');
    await issue(ada.id, 'org_A');
    // MySQL's default collation returns both rows for either identity.
    const database: AuthFnRuntimeConfig['database'] = {
      ...config.database,
      findMany: (params) => config.database.findMany({
        ...params, where: params.where?.filter(({ field }) => field !== 'externalIdentity')
      })
    };
    const listed = await listApiKeysForUser({ ...config, database }, ada.id, { externalIdentity: 'org_a' });
    expect(listed.map(({ id }) => id)).toEqual([key.keyId]);
  });

  it.each([[''], ['  '], ['org\0test'], ['org\uD83D'], ['x'.repeat(256)], [null], [7]])('rejects %j and stores nothing', async (value) => {
    const { config, ada, issue } = await setup();
    const refused = { code: 'AUTHFN_VALIDATION_ERROR' };
    await expect(issue(ada.id, value as string)).rejects.toMatchObject(refused);
    await expect(listApiKeysForUser(config, ada.id, { externalIdentity: value as string })).rejects.toMatchObject(refused);
    await expect(config.database.count({ model: 'api_keys', namespace: 'authfn' })).resolves.toBe(0);
  });
});

describe('api key display prefix', () => {
  it.each([[undefined, 'ak'], ['sk_live', 'sk_live']])('is stored and returned for prefix %j but never authenticates', async (secretPrefix, expected) => {
    const { config, ada } = await setup();
    const auth = createTestServer(config);
    const key = await createApiKey(config, { userId: ada.id, name: 'test-key' }, { secretPrefix });
    const displayPrefix = key.record.displayPrefix!;

    expect(displayPrefix).toBe(key.secret.slice(0, expected.length + 7));
    expect(key.secret.length - displayPrefix.length).toBe(26);
    expect((await findApiKeyById(config, key.keyId))?.displayPrefix).toBe(displayPrefix);
    expect((await listApiKeysForUser(config, ada.id))[0]).toMatchObject({ displayPrefix });

    await expect(authenticateApiKey(config, displayPrefix)).resolves.toBeNull();
    await expect(auth.provider.authenticate(bearer(displayPrefix))).resolves.toBeNull();
    await expect(auth.provider.authenticate(bearer(key.secret))).resolves.toMatchObject({ type: 'api-key' });
  });
});

describe('api key enabled flag', () => {
  // Some SQL drivers return 0 and 1 for a boolean column.
  it.each([[false], [0]])('refuses a key stored with %j on every path until it is enabled again', async (disabled) => {
    const { config, ada, issue, setEnabled } = await setup();
    const key = await issue(ada.id);
    const issuer = createAuthFnPlacementContextIssuer({
      config,
      regionId: 'test-region',
      placementDirectory: createInMemoryAuthFnPlacementDirectory([{
        identityKey: ada.id, regionId: 'test-region',
        epoch: 1, state: 'active', updatedAt: NOW.toISOString()
      }]),
      identityKeyForUserId: (userId) => userId,
      publicAuthority: 'https://account.example.com',
      audiences: ['test-audience'],
      subjectSecret: 'test-subject-secret-with-enough-length'
    });

    await setEnabled(key.keyId, disabled);
    await expect(authenticateApiKey(config, key.secret)).resolves.toBeNull();
    await expect(issuer.derive(bearer(key.secret))).rejects.toMatchObject({ code: 'AUTHFN_UNAUTHENTICATED' });
    expect((await findApiKeyById(config, key.keyId))?.lastUsedAt).toBeNull();
    expect((await listApiKeysForUser(config, ada.id))[0]!.enabled).toBe(false);

    await setEnabled(key.keyId, true);
    await expect(authenticateApiKey(config, key.secret)).resolves.toMatchObject({ actorId: ada.id });
    await expect(issuer.derive(bearer(key.secret))).resolves.toMatchObject({ actorType: 'api-key' });
  });

  it('keeps a disabled key live for placement backfill, so enabling it again still routes', async () => {
    const { config, ada, issue, setEnabled } = await setup();
    const key = await issue(ada.id);
    await setEnabled(key.keyId, false);
    const statuses: string[] = [];
    for await (const { status } of createApiKeyCredentialPlacementSource(config).scan({ now: NOW, pageSize: 10 })) {
      statuses.push(status);
    }
    expect(statuses).toEqual(['live']);
  });
});
