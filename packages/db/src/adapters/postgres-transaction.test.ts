import { expect, it } from 'vitest';
import { ConstraintViolationError } from '../adapter/errors.js';
import { runPostgresTransaction } from './postgres-transaction.js';

class QueryError extends Error {}

it.each(['constraint', 'constraint_name'])('preserves SQLSTATE for the %s driver field', async (field) => {
  const original = Object.assign(new Error('duplicate reservation'), {
    code: '23505',
    severity: 'ERROR',
    [field]: 'test_reservation_unique',
  });
  const driverError = field === 'constraint' ? original : new QueryError('insert failed', { cause: original });
  const result = runPostgresTransaction(() => Promise.reject(driverError), QueryError);

  await expect(result).rejects.toBeInstanceOf(ConstraintViolationError);
  await expect(result).rejects.toMatchObject({ constraint: 'test_reservation_unique', cause: driverError });
});
