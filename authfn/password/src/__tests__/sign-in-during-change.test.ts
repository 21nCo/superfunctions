import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { authfn, authFnPlugins } from 'authfn';
import { dbVariants, publishedDbEntry } from '../../../core/src/__tests__/published-db.js';
import { authFnPasswordPlugin } from '../index.js';
import {
  createAccount, hookDatabase, isSignInRow, loadTwoFactorPlugin, NEW_PASSWORD, once, releaseStops, stop, workspaceInstalled,
  type DatabaseCall, type DatabaseHooks, type TestDatabase
} from './helpers.js';
import {
  BEFORE_RESET_CASES, createVerifiedAccount, DURING_RESET_CASES, expectBothFinishBeforeReset, expectBothFinishDuringReset,
  expectFailedResetChangesNothing, expectOldPasswordEnds, expectOneOfTwoResets, expectResetDone, expectSignInRefused, loadEmailOtpPlugin,
  OLD_PASSWORD_CASES, OTHER_USER, refuseTransactions, RESET_STEPS
} from './password-reset-cases.js';

/**
 * Runs on real databases, because the order depends on their row locks:
 *
 *   AUTHFN_TEST_POSTGRES_URL  an empty PostgreSQL database, with a user that may create roles
 *   AUTHFN_TEST_MYSQL_URL     an empty MySQL database, with a user that may read performance_schema.data_lock_waits
 *   AUTHFN_TEST_MYSQL_MODULE  the absolute path of an installed `mysql2` package
 *
 * The tests create the AuthFn tables, empty them before each case and drop them at the end.
 */
const DIALECTS = [
  {
    dialect: 'postgres' as const,
    url: process.env.AUTHFN_TEST_POSTGRES_URL,
    types: { string: 'text', key: 'varchar(255)', number: 'bigint', date: 'timestamptz(3)', json: 'text' },
    waiting: `select count(*) as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`
  },
  {
    dialect: 'mysql' as const,
    url: process.env.AUTHFN_TEST_MYSQL_URL,
    types: { string: 'text', key: 'varchar(255)', number: 'bigint', date: 'datetime(3)', json: 'text' },
    waiting: 'select count(distinct requesting_engine_transaction_id) as waiting from performance_schema.data_lock_waits'
  }
];

for (const { dialect, url, types, waiting, source, published } of DIALECTS.flatMap((entry) => dbVariants.map((variant) => ({ ...entry, ...variant })))) {
  describe.runIf(url && workspaceInstalled)(`password sign-in beside a password change on ${dialect} (${source})`, { timeout: 60_000 }, () => {
    let db: any;
    let sql: any;
    const tables: string[] = [];
    let schemas: ReturnType<ReturnType<typeof authfn>['getSchema']>['schemas'];
    const hooks: DatabaseHooks = {};
    let database: TestDatabase;
    /** PostgreSQL only: runs on connections with these settings. */
    let withSettings: (settings: Record<string, string>, run: (database: TestDatabase) => Promise<void>) => Promise<void>;

    const execute = (text: string) => sql.raw(text).execute(db);
    const quote = (name: string) => dialect === 'mysql' ? `\`${name}\`` : `"${name}"`;
    const lockWaits = async () => Number((await execute(waiting)).rows[0].waiting);
    const waitForLockWaits = (count: number) => expect.poll(lockWaits, { timeout: 20_000, interval: 50 }).toBe(count);

    beforeAll(async () => {
      const kysely = await import('kysely');
      const { kyselyAdapter } = published ? await import(/* @vite-ignore */ publishedDbEntry('adapters'))
        : await import('../../../../packages/db/src/adapters/kysely/index.js');
      sql = kysely.sql;
      if (dialect === 'postgres') {
        const { default: pg } = await import('pg');
        const connect = (options?: string) =>
          new kysely.Kysely<any>({ dialect: new kysely.PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 6, options }) }) });
        db = connect();
        withSettings = async (settings, run) => {
          const connection = connect(Object.entries(settings).map(([name, value]) => `-c ${name}=${value.replaceAll(' ', '\\ ')}`).join(' '));
          try {
            // `options` in the test URL would replace these settings.
            for (const [name, value] of Object.entries(settings)) {
              expect((await kysely.sql`select current_setting(${name}) as ${kysely.sql.ref(name)}`.execute(connection)).rows).toEqual([{ [name]: value }]);
            }
            await run(adapterFor(connection));
          } finally {
            await connection.destroy();
          }
        };
      } else {
        const mysql = await import(/* @vite-ignore */ `${process.env.AUTHFN_TEST_MYSQL_MODULE}/index.js`);
        const pool = (mysql.default ?? mysql).createPool({ uri: url, connectionLimit: 6, timezone: 'Z' });
        db = new kysely.Kysely({ dialect: new kysely.MysqlDialect({ pool }) });
      }
      ({ schemas } = authfn({
        namespace: 'authfn',
        // The email codes of a password reset have a table of their own.
        plugins: authFnPlugins(authFnPasswordPlugin(), await loadTwoFactorPlugin(), await loadEmailOtpPlugin())
      }).getSchema());
      for (const { modelName, fields, indexes = [] } of schemas) {
        const indexed = new Set(['id', ...indexes.flatMap((index) => index.fields)]);
        const columns = Object.entries(fields).map(([name, { type }]) =>
          `${quote(name)} ${indexed.has(name) && type === 'string' ? types.key : types[type as 'string']}`);
        await execute(`create table ${quote(modelName)} (${columns.join(', ')}, primary key (${quote('id')}))`);
        tables.push(modelName);
        for (const [position, { fields: on, unique }] of indexes.entries()) {
          await execute(`create ${unique ? 'unique ' : ''}index ${modelName}_${position} on ${quote(modelName)} (${on.map(quote).join(', ')})`);
        }
      }
      const adapterFor = (connection: typeof db) => hookDatabase(kyselyAdapter({
        db: connection,
        dialect,
        schema: Object.fromEntries(tables.map((name) => [name, name])),
        // Kysely sends values to the driver as they are, so JSON is stored as text.
        adapterSchema: schemas.map((table) => ({
          ...table,
          fields: Object.fromEntries(Object.entries(table.fields).map(([name, field]) =>
            [name, field.type === 'json' ? { ...field, jsonStorageType: 'json-text' as const } : field]))
        }))
      }), hooks) as unknown as TestDatabase;
      database = adapterFor(db);
    });
    beforeEach(async () => {
      delete hooks.before;
      delete hooks.after;
      delete hooks.afterRead;
      for (const name of tables) await execute(`delete from ${quote(name)}`);
    });
    afterEach(releaseStops);
    afterAll(async () => {
      for (const name of tables) await execute(`drop table ${quote(name)}`);
      await db?.destroy();
    });

    describe.each([{ secondFactor: false }, { secondFactor: true }])('with a second factor: $secondFactor', ({ secondFactor }) => {
      type Account = Awaited<ReturnType<typeof createAccount>>;
      const expectNothingLeft = async (account: Account) => {
        expect(await account.otherActiveSessions()).toEqual([]);
        expect(await account.waitingChallenges()).toBe(0);
      };
      const expectRefused = async (account: Account, signIn: ReturnType<Account['signIn']>) => {
        const { status, body } = await signIn;
        expect(status).toBe(401);
        expect(body.error.code).toBe('AUTHFN_INVALID_CREDENTIALS');
        await expectNothingLeft(account);
      };

      it('ends a sign-in that checked the password before the change started', async () => {
        const account = await createAccount(database, { secondFactor });
        const signedIn = await account.signIn();
        expect(signedIn.body).toMatchObject(secondFactor ? { error: { code: 'AUTHFN_2FA_REQUIRED' } } : { ok: true });
        expect(await account.otherActiveSessions()).toHaveLength(secondFactor ? 0 : 1);
        expect(await account.waitingChallenges()).toBe(secondFactor ? 1 : 0);

        expect((await account.change()).status).toBe(200);
        await expectNothingLeft(account);
        if (secondFactor) {
          expect((await account.complete(signedIn.body.error.details.challengeId)).status).toBeGreaterThanOrEqual(400);
          await expectNothingLeft(account);
        }
      });

      it.each(['before the change starts', 'while the change is open'])(
        'refuses a sign-in that is stored %s and checks the password while the change is open',
        async (stored) => {
          const account = await createAccount(database, { secondFactor });
          const signInRow = stop();
          const commit = stop();
          const storedFirst = stored === 'before the change starts';
          if (storedFirst) hooks.after = once(isSignInRow, signInRow.here);
          else hooks.before = once(isSignInRow, signInRow.here);
          const signIn = account.signIn();
          await signInRow.reached;

          hooks.before = once(({ method }) => method === 'commit', commit.here);
          const change = account.change();
          await commit.reached;
          signInRow.release();
          // Everything is written but the commit, and the sign-in waits for it.
          await waitForLockWaits(1);
          commit.release();

          expect((await change).status).toBe(200);
          await expectRefused(account, signIn);
        }
      );

      it('refuses a sign-in that checks the password after the commit', async () => {
        const account = await createAccount(database, { secondFactor });
        const signInRow = stop();
        hooks.before = once(isSignInRow, signInRow.here);
        const signIn = account.signIn();
        await signInRow.reached;
        expect((await account.change()).status).toBe(200);
        signInRow.release();
        await expectRefused(account, signIn);
      });

      it('lets two sign-ins that wait for the same lock succeed, and changes no column', async () => {
        const account = await createAccount(database, { secondFactor });
        const before = await account.credential();
        const signIns = await db.transaction().execute(async (trx: any) => {
          await trx.selectFrom('password_credentials').selectAll().forUpdate().execute();
          const started = [account.signIn(), account.signIn()];
          await waitForLockWaits(2);
          return { started };
        });
        for (const { status, body } of await Promise.all<Awaited<ReturnType<Account['signIn']>>>(signIns.started)) {
          if (secondFactor) expect(body.error.code).toBe('AUTHFN_2FA_REQUIRED');
          else expect(status).toBe(200);
        }
        expect(await account.credential()).toEqual(before);
      });
    });

    describe('completing the second factor', () => {
      const challengedAccount = async () => {
        const account = await createAccount(database, { secondFactor: true });
        const { challengeId } = (await account.signIn()).body.error.details;
        return { ...account, complete: () => account.complete(challengeId) };
      };
      /** Starts the change and stops it at the first matching write. */
      const changeUpTo = async (account: { change: () => Promise<{ status: number }> }, matches: (call: DatabaseCall) => boolean) => {
        const point = stop();
        hooks.before = once(matches, point.here);
        const change = account.change();
        await point.reached;
        return { change, release: point.release };
      };
      const isCommit = ({ method }: DatabaseCall) => method === 'commit';

      it('works as before without a change, and changes no other column of the challenge', async () => {
        const account = await challengedAccount();
        expect((await account.complete()).status).toBe(200);
        expect(await account.otherActiveSessions()).toHaveLength(1);
        const [challenge] = await database.findMany<Record<string, unknown>>({ model: 'two_factor_challenges', namespace: 'authfn', where: [] });
        expect(challenge!.updatedAt).toEqual(challenge!.consumedAt);
      });

      it('ends the session when the code is sent before the change starts', async () => {
        const account = await challengedAccount();
        expect((await account.complete()).status).toBe(200);
        expect((await account.change()).status).toBe(200);
        expect(await account.otherActiveSessions()).toEqual([]);
      });

      it('ends the session when the code is sent while the change is open and has not removed the challenge', async () => {
        const account = await challengedAccount();
        const { change, release } = await changeUpTo(account, ({ method, model }) =>
          method === 'deleteMany' && model === 'two_factor_challenges');
        expect((await account.complete()).status).toBe(200);
        expect(await account.otherActiveSessions()).toHaveLength(1);
        release();
        expect((await change).status).toBe(200);
        expect(await account.otherActiveSessions()).toEqual([]);
      });

      it('refuses a code that is sent while the change is open and has removed the challenge', async () => {
        const account = await challengedAccount();
        const { change, release } = await changeUpTo(account, isCommit);
        const completion = account.complete();
        await waitForLockWaits(1);
        release();
        expect((await change).status).toBe(200);
        expect((await completion).status).toBe(400);
        expect(await account.otherActiveSessions()).toEqual([]);
      });

      it('refuses an accepted code whose session is stored while the change is open and has removed the challenge', async () => {
        const account = await challengedAccount();
        const sessionRow = stop();
        hooks.before = once(isSignInRow, sessionRow.here);
        const completion = account.complete();
        await sessionRow.reached;
        const { change, release } = await changeUpTo(account, isCommit);
        sessionRow.release();
        await waitForLockWaits(1);
        release();
        expect((await change).status).toBe(200);
        const { status, body } = await completion;
        expect(status).toBe(404);
        expect(body.error.code).toBe('AUTHFN_NOT_FOUND');
        expect(await account.otherActiveSessions()).toEqual([]);
      });

      it('refuses a code after the commit, also when it was accepted before', async () => {
        const account = await challengedAccount();
        const sessionRow = stop();
        hooks.before = once(isSignInRow, sessionRow.here);
        const completion = account.complete();
        await sessionRow.reached;
        expect((await account.change()).status).toBe(200);
        sessionRow.release();
        expect((await completion).status).toBe(404);
        expect((await account.complete()).status).toBe(404);
        expect(await account.otherActiveSessions()).toEqual([]);
      });
    });

    it.each(RESET_STEPS)('password reset of an unconfirmed email rolls back when it fails as it $step', async ({ matches }) => {
      await expectFailedResetChangesNothing(database, matches, { emailConfirmed: false });
    });

    describe('a password reset of a verified email', () => {
      it.each(RESET_STEPS)('changes nothing when the reset fails as it $step', async ({ matches }) => {
        await expectFailedResetChangesNothing(database, matches);
      });

      it.each(RESET_STEPS)('changes nothing for an account without a password when the reset fails as it $step', async ({ matches }) => {
        await expectFailedResetChangesNothing(database, matches, { storedPassword: false });
      });

      it('still resets the password when the database refuses to start a transaction', async () => {
        const account = await createVerifiedAccount(database, { secondFactor: true });
        await account.signIn();
        hooks.before = refuseTransactions;
        expect((await account.reset()).status).toBe(200);
        await expectResetDone(account);
      });

      it.runIf(dialect === 'postgres')('works for a database user who may not change the id of a code', async () => {
        // Roles belong to the whole server, so each run has its own.
        const role = `authfn_test_limited_${randomUUID().slice(0, 8)}`;
        await execute(`create role ${role}`);
        try {
          // Without it only a superuser may take the role.
          await execute(`grant ${role} to current_user`);
          await execute(`grant usage on schema public to ${role}`);
          await execute(`grant select, insert, update, delete on all tables in schema public to ${role}`);
          await execute(`revoke update on otp_challenges from ${role}`);
          const { fields } = schemas.find(({ modelName }) => modelName === 'otp_challenges')!;
          await execute(`grant update (${Object.keys(fields).filter((name) => name !== 'id').map(quote).join(', ')}) on otp_challenges to ${role}`);
          await withSettings({ role }, async (limited) => {
            const account = await createVerifiedAccount(limited, { secondFactor: true });
            await account.signIn();
            expect((await account.reset()).status).toBe(200);
            await expectResetDone(account);
          });
        } finally {
          await execute(`drop owned by ${role}`);
          await execute(`drop role ${role}`);
        }
      });

      /** Resolves once the sign-in waits for the reset, or has its answer. */
      const settled = async (signIn: Promise<unknown>) => {
        let answered = false;
        const stopWaiting = () => { answered = true; };
        signIn.then(stopWaiting, stopWaiting);
        await expect.poll(async () => answered || await lockWaits() > 0, { timeout: 20_000, interval: 50 }).toBe(true);
      };

      it.each(RESET_STEPS.flatMap((point, position) => [false, true].flatMap((storesRowThere) => [false, true].map((secondFactor) => ({
        ...point, passwordSaved: position > 1, secondFactor, storesRowThere, signIn: storesRowThere ? 'stores its row' : 'starts'
      })))).filter(({ always, secondFactor }) => always || secondFactor))(
        'leaves nothing of an old-password sign-in that $signIn right before the reset $step (second factor: $secondFactor)',
        async ({ matches, passwordSaved, secondFactor, storesRowThere }) => {
          const account = await createVerifiedAccount(database, { secondFactor });
          const signInRow = stop();
          const resetPoint = stop();
          let signIn: ReturnType<typeof account.signIn> | undefined;
          if (storesRowThere) {
            hooks.before = once(isSignInRow, signInRow.here);
            signIn = account.signIn();
            await signInRow.reached;
          }
          hooks.before = once(matches, resetPoint.here);
          const reset = account.reset();
          const reachedFirst = await Promise.race([resetPoint.reached.then(() => 'the point'), reset.then(() => 'the end')]);
          expect(reachedFirst).toBe('the point');
          signInRow.release();
          signIn ??= account.signIn();
          await settled(signIn);
          resetPoint.release();

          expect((await reset).status).toBe(200);
          const { status, body } = await signIn;
          // Only a sign-in that ends before the new password is saved is accepted, and the reset ends it.
          if (passwordSaved) expect(body.error.code).toBe('AUTHFN_INVALID_CREDENTIALS');
          else if (secondFactor) expect(body.error.code).toBe('AUTHFN_2FA_REQUIRED');
          else expect(status).toBe(200);
          expect(await account.activeSessions()).toEqual([]);
          expect(await account.waitingChallenges()).toBe(0);
        }
      );

      // The reset does not depend on the default. The other one does: the database may refuse it after it waited for the reset.
      describe.runIf(dialect === 'postgres')('where repeatable read is the default of the database', () => {
        const besideReset = (run: (options: { account: Awaited<ReturnType<typeof createVerifiedAccount>>; hooks: DatabaseHooks; settled: typeof settled; answers: number[] }) => Promise<void>) =>
          withSettings({ default_transaction_isolation: 'repeatable read' }, async (repeatable) => {
            const account = await createVerifiedAccount(repeatable, { emailOtpPlugin: await loadEmailOtpPlugin() });
            expect((await account.requestSignInCode()).status).toBe(200);
            await run({ account, hooks, settled, answers: [200, 401, 500, 503] });
            expect(await account.activeSessions()).toEqual([]);
          });

        // An email code still signs in once the reset has ended the sessions.
        it.each(DURING_RESET_CASES.filter(({ other, step }) => other !== 'an email code sign-in' || step !== 'commits'))(
          'resets the password beside $other that $does right before the reset $step',
          async (options) => { await besideReset((beside) => expectBothFinishDuringReset({ ...options, ...beside })); }
        );

        it.each(BEFORE_RESET_CASES)('resets the password when it starts as $other $point', async (options) => {
          await besideReset((beside) => expectBothFinishBeforeReset({ ...options, ...beside }));
        });

        describe.each([{ secondFactor: false }, { secondFactor: true }])(
          'with an adapter that cannot ask for another level (second factor: $secondFactor)',
          ({ secondFactor }) => {
            const codeSignIns = <T extends { other: string }>(cases: T[]) => cases.filter(({ other }) => other === 'an email code sign-in');
            const besideCodeSignIn = (
              { start }: Pick<(typeof DURING_RESET_CASES)[number], 'start'>,
              run: (options: { account: Awaited<ReturnType<typeof createVerifiedAccount>>; hooks: DatabaseHooks; settled: typeof settled; start: typeof start }) => Promise<void>
            ) => withSettings({ default_transaction_isolation: 'repeatable read' }, async (repeatable) => {
              const fixed = new Proxy(repeatable, {
                get(target, property) {
                  const value: any = Reflect.get(target, property);
                  if (property !== 'capabilities') return value;
                  return { ...value, transactions: { ...value.transactions, configurableIsolation: false, isolation: undefined } };
                }
              });
              const account = await createVerifiedAccount(fixed, { secondFactor, emailOtpPlugin: await loadEmailOtpPlugin() });
              expect((await account.requestSignInCode()).status).toBe(200);
              let signedIn: Awaited<ReturnType<typeof start>> | undefined;
              await run({ account, hooks, settled, start: async (holder) => signedIn = await start(holder) });
              await expectSignInRefused(account, signedIn!, secondFactor);
            });

            it.each(codeSignIns(DURING_RESET_CASES))('ends $other that $does right before the reset $step', async (options) => {
              await besideCodeSignIn(options, (beside) => expectBothFinishDuringReset({ ...options, ...beside, answers: [secondFactor ? 401 : 200] }));
            });

            it.each(codeSignIns(BEFORE_RESET_CASES))('ends $other that $point as the reset starts', async (options) => {
              await besideCodeSignIn(options, (beside) => expectBothFinishBeforeReset({ ...options, ...beside, answers: [secondFactor ? 401 : 200] }));
            });
          }
        );
      });

      it.each(OLD_PASSWORD_CASES)(
        'ends an old-password sign-in that $signInStep when the reset $until (stored password: $storedPassword, second factor: $secondFactor)',
        async (options) => { await expectOldPasswordEnds({ ...options, database, hooks, settled }); }
      );

      it.each(RESET_STEPS)(
        'keeps the password of one successful reset when a second one runs as the first $step, for an account without a password',
        async ({ matches }) => { await expectOneOfTwoResets({ database, hooks, settled, matches }); }
      );

      describe.each([{ foreignKey: false }, { foreignKey: true }])('with a foreign key from sessions to users: $foreignKey', ({ foreignKey }) => {
        const constraint = quote('test_sessions_user');
        beforeAll(async () => {
          if (foreignKey) await execute(`alter table ${quote('sessions')} add constraint ${constraint} foreign key (${quote('userId')}) references ${quote('users')} (${quote('id')}) on delete cascade`);
        });
        afterAll(async () => {
          if (foreignKey) await execute(`alter table ${quote('sessions')} drop constraint ${constraint}`);
        });

        it.each([[false, false], [true, false], [true, true]].flatMap(([first, second]) =>
          RESET_STEPS.map((point) => ({ ...point, first: first!, second: second! }))))(
          'resets two accounts side by side that both stop before the reset $step (stored passwords: $first, $second)',
          async ({ matches, first, second }) => {
            const accounts = [];
            for (const [email, stored] of [['first@example.test', first], ['second@example.test', second]] as const) {
              const account = await createVerifiedAccount(database, { secondFactor: true, email });
              await account.signIn();
              if (!stored) await account.removeStoredPassword();
              accounts.push(account);
            }
            let arrived = 0;
            const both = stop();
            hooks.before = (call) => {
              if (!matches(call)) return;
              arrived += 1;
              return both.here();
            };
            const resets = accounts.map((account) => account.reset());
            await expect.poll(async () => arrived === 2 || await lockWaits() > 0, { timeout: 20_000, interval: 50 }).toBe(true);
            both.release();
            expect((await Promise.all(resets)).map(({ status }) => status)).toEqual([200, 200]);
            expect(await accounts[0]!.activeSessions()).toEqual([]);
            expect(await accounts[0]!.waitingChallenges()).toBe(0);
            for (const account of accounts) {
              expect((await account.signIn()).status).toBe(401);
              expect((await account.signIn(NEW_PASSWORD)).body.error.code).toBe('AUTHFN_2FA_REQUIRED');
            }
          }
        );

        const accountWithBothSignIns = async (sessions: number, ofOthers: number) => {
          const account = await createVerifiedAccount(database, { emailOtpPlugin: await loadEmailOtpPlugin() });
          expect((await account.requestSignInCode()).status).toBe(200);
          const user = await db.selectFrom('users').selectAll().executeTakeFirstOrThrow();
          const session = await db.selectFrom('sessions').selectAll().executeTakeFirstOrThrow();
          await db.insertInto('users').values({ ...user, id: OTHER_USER, primaryEmail: 'other@example.test' }).execute();
          const copies = (count: number, userId: string) => Array.from({ length: count }, (_, position) =>
            ({ ...session, userId, id: `test-${userId}-${position}`, tokenHash: `test-hash-${userId}-${position}` }));
          const rows = [...copies(sessions - 1, user.id), ...copies(ofOthers, OTHER_USER)];
          if (rows.length > 0) await db.insertInto('sessions').values(rows).execute();
          // The database chooses between an index and the whole table by these figures.
          await execute(dialect === 'mysql' ? 'analyze table sessions' : 'analyze sessions');
          return account;
        };

        describe.each([[1, 0], [3, 0], [20, 200], [20, 0]])('with %i sessions of the account and %i of others', (sessions, ofOthers) => {
          it.each(DURING_RESET_CASES)('finishes $other that $does right before the reset $step', async (options) => {
            await expectBothFinishDuringReset({ ...options, account: await accountWithBothSignIns(sessions, ofOthers), hooks, settled });
          });

          it.each(BEFORE_RESET_CASES)('finishes a reset that starts as $other $point', async (options) => {
            await expectBothFinishBeforeReset({ ...options, account: await accountWithBothSignIns(sessions, ofOthers), hooks, settled });
          });
        });
      });
    });
  });
}
