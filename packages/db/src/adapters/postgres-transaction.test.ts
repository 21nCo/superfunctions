import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { ConstraintViolationError } from '../adapter/errors.js';
import { drizzleAdapter } from './drizzle/index.js';
import { runPostgresTransaction } from './postgres-transaction.js';

// Match the query wrapper even when a separate bundle renames its class.
class BundledQueryFailure extends Error {
  constructor(readonly query: string, readonly params: string[], cause: unknown) {
    super(`Failed query: ${query}\nparams: ${params}`, { cause });
  }
}

function uniqueViolation(field: 'constraint' | 'constraint_name') {
  return Object.assign(new Error('duplicate reservation'), {
    code: '23505',
    severity: 'ERROR',
    [field]: 'test_reservation_unique',
  });
}

it('preserves the node-postgres SQLSTATE in the native cause', async () => {
  const driverError = uniqueViolation('constraint');
  const result = runPostgresTransaction(() => Promise.reject(driverError));
  await expect(result).rejects.toBeInstanceOf(ConstraintViolationError);
  await expect(result).rejects.toMatchObject({ constraint: 'test_reservation_unique', cause: driverError });
});

it.each(['local realm', 'foreign realm'])('recognizes a bundled Drizzle conflict in a %s', async (realm) => {
  const cause = uniqueViolation('constraint_name');
  const local = new BundledQueryFailure('INSERT INTO reservations', ['test-reservation'], cause);
  const wrapped = realm === 'local realm' ? local : runInNewContext(
    'Object.assign(new Error(message, { cause }), { query, params })',
    { message: local.message, query: local.query, params: local.params, cause },
  );
  const adapter = drizzleAdapter({
    dialect: 'postgres',
    db: { transaction: () => Promise.reject(wrapped) },
  });
  const result = adapter.transaction(async () => {});
  await expect(result).rejects.toBeInstanceOf(ConstraintViolationError);
  await expect(result).rejects.toMatchObject({ constraint: 'test_reservation_unique', cause: wrapped });
});
