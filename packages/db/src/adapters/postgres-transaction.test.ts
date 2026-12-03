import { expect, it } from 'vitest';
import { ConstraintViolationError } from '../adapter/errors.js';
import { drizzleAdapter } from './drizzle/index.js';
import { runPostgresTransaction } from './postgres-transaction.js';

// Match the public shape of a wrapper from another copy of Drizzle.
class DrizzleQueryError extends Error {
  readonly query = 'INSERT INTO reservations';
  readonly params = ['test-reservation'];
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

it('recognizes a postgres-js conflict wrapped by a different Drizzle copy', async () => {
  const cause = uniqueViolation('constraint_name');
  const wrapped = new DrizzleQueryError('insert failed', { cause });
  const adapter = drizzleAdapter({
    dialect: 'postgres',
    db: { transaction: () => Promise.reject(wrapped) },
  });
  const result = adapter.transaction(async () => {});
  await expect(result).rejects.toBeInstanceOf(ConstraintViolationError);
  await expect(result).rejects.toMatchObject({ constraint: 'test_reservation_unique', cause: wrapped });
});
