import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { registerSqliteSweepTests } from './sweep-expired.fixture.mjs';

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('.ts') && specifier.startsWith('.') && specifier.endsWith('.js')) {
      return nextResolve(specifier.slice(0, -3) + '.ts', context);
    }
    return nextResolve(specifier, context);
  },
});
const sqlKv = await import('./index.ts');
hooks.deregister();

registerSqliteSweepTests(test, () => new DatabaseSync(':memory:'), sqlKv);
