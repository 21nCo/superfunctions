import { describe, expect, it } from 'vitest';
import { publishedDbEntry } from './published-db.js';

describe('AuthFn adapters resolve to the installed @superfunctions/db 0.4.4', () => {
  it.each([
    ['adapters', 'kyselyAdapter'],
    ['adapters', 'prismaAdapter'],
    ['adapters/drizzle', 'drizzleAdapter'],
    ['adapters/sql-kv', 'createSqlAtomicKVStore']
  ] as const)('loads %s for %s', async (entry, adapter) => {
    const file = publishedDbEntry(entry);
    const exports = await import(/* @vite-ignore */ file);
    expect(exports[adapter]).toBeTypeOf('function');
  });
});
