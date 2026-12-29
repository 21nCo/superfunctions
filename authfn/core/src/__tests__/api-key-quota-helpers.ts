import { drizzle } from 'drizzle-orm/better-sqlite3';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { vi } from 'vitest';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { createBillFn, getSchema, type BillFnConfig, type BillFnPlanDefinition } from '../../../../billfn/core/src/index.js';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import type { ApiKeyQuotaAdmissionOptions } from '../core/api-key-quota-admission.js';
import type { ApiKeyAdmission, VerifiedApiKey } from '../core/api-keys.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { openMemorySqlite, postApiKeyVerification } from './api-key-helpers.js';
import { start } from './api-key-limit-helpers.js';

export const resource = 'api_requests';
export const SERVICE_ERROR = { code: 'AUTHFN_INTERNAL_ERROR', status: 500, message: 'The API key could not be admitted' };

const plan = (planKey: string, limits: Record<string, number>, refills = false): BillFnPlanDefinition => ({
  productKey: 'test-product', planKey, displayName: planKey, features: {}, prices: [], limits,
  ...(refills ? { limitRefills: { [resource]: 'calendar_month' as const } } : {})
});
const plans = [
  plan('monthly', { [resource]: 10 }, true), plan('monthly twenty', { [resource]: 20 }, true), plan('running', { [resource]: 10 }),
  plan('unlimited', { [resource]: -1 }), plan('nothing', { [resource]: 0 }), plan('other', { storage: 5 })
];

type Billing = ApiKeyQuotaAdmissionOptions['billing'];

/** What BillFn answers when it makes a reservation. */
export const GRANT = { reservationId: 'usr_test', state: 'active', repeated: false } as const;

/** Something in place of BillFn; what a test does not give is never called there. */
export const source = (reserveUsage: Billing['reserveUsage'], settle: Partial<Billing> = {}): Billing => {
  const unused = async () => { throw new Error('Not expected in this test'); };
  return { commitUsage: unused, releaseUsage: unused, getUsageQuota: unused, ...settle, reserveUsage };
};

/** BillFn's own tables on SQLite. */
export function sqliteBillingDatabase(): BillFnConfig['db'] {
  const { schemas } = getSchema();
  const tables = Object.fromEntries(schemas.map(({ modelName, fields }) => [
    modelName,
    sqliteTable(modelName, Object.fromEntries(Object.entries(fields).map(([name, { type }]) => [
      name, type === 'number' ? integer(name) : type === 'json' ? text(name, { mode: 'json' }) : text(name)
    ])))
  ]));
  const sqlite = openMemorySqlite();
  for (const { modelName, fields, indexes = [] } of schemas) {
    const columns = Object.entries(fields).map(([name, { type, required, unique }]) =>
      `"${name}" ${type === 'number' ? 'INTEGER' : 'TEXT'}${required ? ' NOT NULL' : ''}${unique ? ' UNIQUE' : ''}`);
    sqlite.exec(`CREATE TABLE "${modelName}" (${columns.join(', ')})`);
    for (const index of indexes) {
      sqlite.exec(`CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX "${index.name}" ON "${modelName}" (${index.fields.map((name) => `"${name}"`).join(', ')})`);
    }
  }
  return drizzleAdapter({ db: drizzle(sqlite, { schema: tables }), dialect: 'sqlite' }) as never;
}

/** The real BillFn, on its memory adapter unless `config` has another, with a clock of its own. */
export function billing(at = '2026-11-15T12:00:00.000Z', config: Partial<BillFnConfig> = {}) {
  let clock = Date.parse(at);
  const db = (config.db ?? memoryAdapter({ debug: false })) as ReturnType<typeof memoryAdapter>;
  const billfn = createBillFn({ catalog: { plans }, now: () => new Date(clock), ...config, db: db as never });
  const calls = vi.spyOn(billfn, 'getUsageQuota');
  const reserves = vi.spyOn(billfn, 'reserveUsage');
  let grants = 0;
  return {
    billfn, calls, reserves, db,
    /** The status of every reservation, the oldest first. */
    holds: async () => (await db.findMany<{ status: string }>({ model: 'usageReservations', where: [], namespace: 'billfn' })).map(({ status }) => status),
    to: (iso: string) => { clock = Date.parse(iso); },
    entitle: (planKey: string, owner: string, type: 'user' | 'organization' = 'user', expiresAt = '2027-06-01T00:00:00.000Z') =>
      billfn.services.grants.create({
        billingAccountId: `ba_${type}_${owner}`, planKey, kind: 'comp', expiresAt,
        subject: type === 'user' ? { principalId: owner } : { tenantId: owner },
        operator: { id: `test-operator-${grants += 1}`, type: 'service' }
      }),
    use: (principalId: string, amount: number) => billfn.recordUsage({ subject: { principalId }, resource, amount })
  };
}

export const keyOf = (userId: string | null, externalIdentity: string | null = null): VerifiedApiKey =>
  ({ keyId: 'key_test', userId, externalIdentity, expiresAt: null });

/** A server whose keys are checked by `step`; `check` gives the code, `post` the answer of the route. */
export async function serve(step: ApiKeyAdmission, cache = false) {
  const context = await start(cache);
  const config: AuthFnRuntimeConfig = { ...context.config, apiKeyAdmission: step };
  return {
    ...context, config,
    check: (secret: string) => context.verify(secret, config),
    async post(secret: string) {
      const { status, body, text } = await postApiKeyVerification(
        config, { authorization: `Bearer ${context.rootSecret}` }, JSON.stringify({ secret })
      );
      return { status, code: body.data?.code ?? body.error?.code ?? body.code, text, body };
    }
  };
}
