import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authfn, authFnPlugins } from 'authfn';
import { dbVariants, publishedDbEntry } from '../../../core/src/__tests__/published-db.js';
import { authFnPasswordPlugin } from '../index.js';
import { hookDatabase, loadTwoFactorPlugin, once, releaseStops, workspaceInstalled, type DatabaseHooks, type TestDatabase } from './helpers.js';
import {
  BEFORE_RESET_CASES, createVerifiedAccount, DURING_RESET_CASES, expectBothFinishBeforeReset, expectBothFinishDuringReset, expectFailedResetChangesNothing,
  expectOldPasswordEnds, expectOneOfTwoResets, expectResetDone, loadEmailOtpPlugin, OLD_PASSWORD_CASES, RESET_STEPS
} from './password-reset-cases.js';

describe.runIf(workspaceInstalled).each(dbVariants)('password reset of a verified email on a SQLite file in WAL mode ($source)', { timeout: 60_000 }, ({ published }) => {
  const hooks: DatabaseHooks = {};
  let directory: string;
  let database: TestDatabase;
  /** The connection of the server, one of a second server, and one of another process. */
  let db: any;
  let secondDb: any;
  let other: any;
  const onSecondServer = new AsyncLocalStorage<true>();

  beforeEach(async () => {
    delete hooks.before;
    delete hooks.after;
    delete hooks.afterRead;
    directory = mkdtempSync(join(tmpdir(), 'authfn-password-reset-'));
    const file = join(directory, 'authfn.db');
    const { default: Sqlite } = await import('better-sqlite3');
    const { Kysely, SqliteDialect } = await import('kysely');
    const { kyselyAdapter } = published ? await import(/* @vite-ignore */ publishedDbEntry('adapters'))
      : await import('../../../../packages/db/src/adapters/kysely/index.js');
    const own = new Sqlite(file);
    db = new Kysely({ dialect: new SqliteDialect({ database: own }) });
    secondDb = new Kysely({ dialect: new SqliteDialect({ database: new Sqlite(file, { timeout: 0 }) }) });
    expect(own.pragma('journal_mode = WAL', { simple: true })).toBe('wal');
    // Both run in this thread, so waiting for a lock could never end well.
    other = new Sqlite(file, { timeout: 0 });

    const { schemas } = authfn({
      namespace: 'authfn',
      plugins: authFnPlugins(authFnPasswordPlugin(), await loadTwoFactorPlugin(), await loadEmailOtpPlugin())
    }).getSchema();
    for (const { modelName, fields, indexes = [] } of schemas) {
      own.exec(`create table "${modelName}" (${Object.keys(fields).map((name) => `"${name}"`).join(', ')}, primary key ("id"))`);
      for (const [position, { fields: on, unique }] of indexes.entries()) {
        own.exec(`create ${unique ? 'unique ' : ''}index "${modelName}_${position}" on "${modelName}" (${on.map((name) => `"${name}"`).join(', ')})`);
      }
    }
    own.exec('create table other_rows (id integer primary key)');
    // SQLite has no type for dates or JSON.
    const storage: Record<string, object> = { date: { dateStorageType: 'epoch-ms-integer' }, json: { jsonStorageType: 'json-text' } };
    const adapter = (connection: typeof db): any => kyselyAdapter({
      db: connection,
      dialect: 'sqlite',
      schema: Object.fromEntries(schemas.map(({ modelName }) => [modelName, modelName])),
      adapterSchema: schemas.map((table) => ({
        ...table,
        fields: Object.fromEntries(Object.entries(table.fields).map(([name, field]) => [name, { ...field, ...storage[field.type as string] }]))
      }))
    });
    const [first, second] = [adapter(db), adapter(secondDb)];
    database = hookDatabase(new Proxy(first, {
      get: (_, property) => Reflect.get(onSecondServer.getStore() ? second : first, property)
    }), hooks);
  }, 60_000);
  afterEach(async () => {
    releaseStops();
    other?.close();
    await db?.destroy();
    await secondDb?.destroy();
    rmSync(directory, { recursive: true, force: true });
  });

  it.each(RESET_STEPS)('password reset of an unconfirmed email rolls back when it fails as it $step', async ({ matches }) => {
    await expectFailedResetChangesNothing(database, matches, { emailConfirmed: false });
  });

  it.each([true, false])('succeeds when another connection writes while the reset is open (stored password: %s)', async (storedPassword) => {
    const account = await createVerifiedAccount(database, { secondFactor: true });
    await account.signIn();
    if (!storedPassword) await account.removeStoredPassword();
    let outcome = 'not tried';
    hooks.before = once(RESET_STEPS.find(({ step }) => step === 'saves the password')!.matches, () => {
      try {
        other.exec('insert into other_rows default values');
        outcome = 'written';
      } catch (error) {
        // The reset holds the write lock, so the other connection has to wait.
        outcome = (error as { code: string }).code;
      }
    });
    expect((await account.reset()).status).toBe(200);
    expect(outcome).not.toBe('not tried');
    await expectResetDone(account);
  });

  /** The sign-in has its answer, or waits for the connection the reset holds. */
  const settled = async (signIn: Promise<unknown>) => {
    await Promise.race([signIn, new Promise((resolve) => setTimeout(resolve, 100))]);
  };

  it.each(OLD_PASSWORD_CASES.flatMap((options) => [false, true].map((secondServer) => ({ ...options, secondServer }))))(
    'ends an old-password sign-in that $signInStep when the reset $until (stored password: $storedPassword, second factor: $secondFactor, second server: $secondServer)',
    async ({ secondServer, ...options }) => {
      await expectOldPasswordEnds({
        ...options, database, hooks, settled,
        ...(secondServer && {
          signInAs: <T>(run: () => T) => onSecondServer.run(true, run),
          // Without waiting for the write lock, its writes fail while the reset is open.
          answers: [200, 401, 500, 503]
        })
      });
    }
  );

  it.each(RESET_STEPS)(
    'keeps the password of one successful reset when a second one runs as the first $step, for an account without a password',
    async ({ matches }) => { await expectOneOfTwoResets({ database, hooks, settled, matches }); }
  );

  const accountWithBothSignIns = async () => {
    const account = await createVerifiedAccount(database, { emailOtpPlugin: await loadEmailOtpPlugin() });
    expect((await account.requestSignInCode()).status).toBe(200);
    return account;
  };

  it.each(DURING_RESET_CASES.flatMap((options) => [false, true].map((secondServer) => ({ ...options, secondServer }))))(
    'finishes $other that $does right before the reset $step (second server: $secondServer)',
    async ({ secondServer, ...options }) => {
      await expectBothFinishDuringReset({
        ...options, account: await accountWithBothSignIns(), hooks, settled,
        ...(secondServer && {
          startAs: <T>(run: () => T) => onSecondServer.run(true, run),
          // Without waiting for the write lock, its writes fail while the reset is open.
          answers: [200, 401, 500, 503]
        })
      });
    }
  );

  it.each(BEFORE_RESET_CASES)('finishes a reset that starts as $other $point', async (options) => {
    await expectBothFinishBeforeReset({ ...options, account: await accountWithBothSignIns(), hooks, settled });
  });
});
