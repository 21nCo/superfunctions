import { expect } from 'vitest';
import {
  createAccount, hookDatabase, isSignInRow, NEW_PASSWORD, once, stop,
  type DatabaseCall, type DatabaseHooks, type TestDatabase
} from './helpers.js';

const TABLES = ['users', 'password_credentials', 'sessions', 'two_factor_enrollments', 'two_factor_challenges'];

const isCall = (method: DatabaseCall['method'], model?: string) => (call: DatabaseCall) =>
  call.method === method && call.model === model;

/** From its source, like the two-factor plugin in `helpers.ts`. */
export const loadEmailOtpPlugin = async () => (await import('../../../email-otp/src/index.js')).authFnEmailOtpPlugin();

/** What a password reset of a verified email does in its transaction, in this order. */
export const RESET_STEPS = [
  {
    step: 'starts its transaction',
    matches: (call: DatabaseCall) => call.inTransaction === true && isCall('updateMany', 'otp_challenges')(call),
    always: true
  },
  {
    step: 'saves the password',
    matches: ({ method, model }: DatabaseCall) => model === 'password_credentials' && (method === 'update' || method === 'create'),
    always: true
  },
  // Only with the two-factor plugin.
  { step: 'removes the unfinished sign-ins', matches: isCall('deleteMany', 'two_factor_challenges'), always: false },
  { step: 'ends the sessions', matches: isCall('updateMany', 'sessions'), always: true },
  { step: 'commits', matches: isCall('commit'), always: true }
];

/** An account whose email is verified. */
export function createVerifiedAccount(database: TestDatabase, options: Parameters<typeof createAccount>[1]) {
  return createResetAccount(database, options, true);
}

async function createResetAccount(database: TestDatabase, options: Parameters<typeof createAccount>[1], emailConfirmed: boolean) {
  const account = await createAccount(database, { passwordHashCost: 'legacy', ...options });
  if (emailConfirmed) {
    await database.updateMany({ model: 'users', namespace: 'authfn', where: [], data: { emailVerifiedAt: new Date() } });
  }
  const read = async (model: string) => (await database.findMany<Record<string, unknown>>({ model, namespace: 'authfn', where: [] }))
    .sort((left, right) => String(left.id).localeCompare(String(right.id)));
  return {
    ...account,
    tables: async () => Object.fromEntries(await Promise.all(TABLES.map(async (model) => [model, await read(model)] as const))),
    activeSessions: async () => (await read('sessions')).filter((session) => !session.revokedAt)
  };
}

/** Resets the password while this step fails once, and expects every row to stay as it was. */
export async function expectFailedResetChangesNothing(
  database: TestDatabase,
  matches: (call: DatabaseCall) => boolean,
  { storedPassword = true, emailConfirmed = true } = {}
) {
  const hooks: DatabaseHooks = {};
  const account = await createResetAccount(hookDatabase(database, hooks), { secondFactor: true }, emailConfirmed);
  // A second session is stored by a completed sign-in, and one more sign-in waits for its code.
  await account.complete((await account.signIn()).body.error.details.challengeId);
  await account.signIn();
  if (!storedPassword) await account.removeStoredPassword();
  const before = await account.tables();
  expect(before.sessions).toHaveLength(2);
  expect(before.two_factor_challenges.filter(({ consumedAt }) => !consumedAt)).toHaveLength(1);
  expect(before.password_credentials).toHaveLength(storedPassword ? 1 : 0);
  expect(await account.activeSessions()).toHaveLength(2);

  let failed = false;
  hooks.before = once(matches, () => {
    failed = true;
    throw new Error('test-step-failed');
  });
  expect((await account.reset()).status).toBe(500);
  expect(failed).toBe(true);
  expect(await account.tables()).toEqual(before);

  // A new code works once the database does.
  expect((await account.reset()).status).toBe(200);
  await expectOnlyNewPassword(account, emailConfirmed);
}

export async function expectUnconfirmedResetDone(database: TestDatabase) {
  const account = await createResetAccount(database, { secondFactor: true }, false);
  expect(await account.isSignedIn()).toBe(true);
  await account.signIn();
  expect(await account.waitingChallenges()).toBe(1);
  expect((await account.reset()).status).toBe(200);
  await expectOnlyNewPassword(account, false);
}

/** As `expectOnlyNewPassword`, for an account with a second factor. */
export async function expectResetDone(account: Awaited<ReturnType<typeof createVerifiedAccount>>) {
  await expectOnlyNewPassword(account, true);
}

/** A `before` hook that fails every transaction before anything runs in it. */
export const refuseTransactions = ({ method }: DatabaseCall) => {
  if (method === 'transaction') throw new Error('test-transaction-refused');
};

const isLastLock = isCall('updateMany', 'password_credentials');

/** Where a sign-in with the old password can stop, in this order. */
const SIGN_IN_STEPS: Record<string, (hooks: DatabaseHooks, here: () => unknown) => void> = {
  'has read the password': (hooks, here) => {
    let done = false;
    hooks.afterRead = (model) => {
      if (done || model !== 'password_credentials') return;
      done = true;
      return here();
    };
  },
  'is about to store its row': (hooks, here) => { hooks.before = once(isSignInRow, here); },
  'has stored its row': (hooks, here) => { hooks.after = once(isSignInRow, here); },
  'is about to check the password a last time': (hooks, here) => { hooks.before = once(isLastLock, here); },
  'has locked the password for its last check': (hooks, here) => { hooks.after = once(isLastLock, here); },
  'has checked the password a last time': (hooks, here) => {
    hooks.after = once(isLastLock, () => SIGN_IN_STEPS['has read the password']!(hooks, here));
  }
};

/** Each stop of the sign-in, with a reset that runs to its end there, or stops at one of its own steps while the sign-in goes on. */
export const OLD_PASSWORD_CASES = ['has not started', ...Object.keys(SIGN_IN_STEPS)].flatMap((signInStep) =>
  [undefined, ...RESET_STEPS].flatMap((resetStep) => [true, false].flatMap((storedPassword) => [false, true].map((secondFactor) => ({
    signInStep, resetStep, storedPassword, secondFactor, until: resetStep ? `stops as it ${resetStep.step}` : 'is finished'
  }))))
).filter(({ signInStep, resetStep, secondFactor }) =>
  resetStep ? resetStep.always || secondFactor : signInStep !== 'has not started');

/** After both are done, nothing of a sign-in with the old password works beside a reset. */
export async function expectOldPasswordEnds({ database, hooks, settled, signInStep, resetStep, storedPassword, secondFactor, signInAs = (run) => run(), answers = [200, 401] }:
  (typeof OLD_PASSWORD_CASES)[number] & {
    database: TestDatabase;
    hooks: DatabaseHooks;
    /** Resolves once the sign-in waits for the reset, or has its answer. */
    settled: (signIn: Promise<unknown>) => Promise<void>;
    /** Runs the sign-in elsewhere, such as on another connection. */
    signInAs?: <T>(run: () => T) => T;
    answers?: number[];
  }) {
  const account = await createVerifiedAccount(database, { secondFactor });
  const signInPoint = stop();
  const resetPoint = stop();
  let signIn: ReturnType<typeof account.signIn> | undefined;
  if (signInStep !== 'has not started') {
    SIGN_IN_STEPS[signInStep]!(hooks, signInPoint.here);
    signIn = signInAs(() => account.signIn());
    await signInPoint.reached;
  }
  // The password is gone by the time the reset starts, also when the sign-in has read it.
  if (!storedPassword) await account.removeStoredPassword();
  if (resetStep) hooks.before = once(resetStep.matches, resetPoint.here);
  const reset = account.reset();
  if (resetStep) {
    expect(await Promise.race([resetPoint.reached.then(() => 'the point'), reset.then(() => 'the end')])).toBe('the point');
  } else {
    expect((await reset).status).toBe(200);
  }
  signInPoint.release();
  signIn ??= signInAs(() => account.signIn());
  await settled(signIn);
  resetPoint.release();

  expect((await reset).status).toBe(200);
  const { status, body } = await signIn;
  expect(answers).toContain(status);
  const challengeId = body.error?.details?.challengeId;
  if (challengeId) expect((await account.complete(challengeId)).status).toBeGreaterThanOrEqual(400);
  await expectOnlyNewPassword(account, secondFactor);
}

const SECOND_PASSWORD = 'test-second-password-03';

/** Two resets with two codes for an account without a password: the second is requested and used while the first is open. */
export async function expectOneOfTwoResets({ database, hooks, settled, matches }: {
  database: TestDatabase;
  hooks: DatabaseHooks;
  /** Resolves once the second reset waits for the first, or has its answer. */
  settled: (reset: Promise<unknown>) => Promise<void>;
  /** Where the first reset stops. */
  matches: (call: DatabaseCall) => boolean;
}) {
  const account = await createVerifiedAccount(database, { secondFactor: true });
  await account.signIn();
  await account.removeStoredPassword();
  const point = stop();
  hooks.before = once(matches, point.here);
  const first = account.reset(NEW_PASSWORD);
  await point.reached;
  const second = account.reset(SECOND_PASSWORD);
  await settled(second);
  point.release();
  const resets = [
    { password: NEW_PASSWORD, status: (await first).status },
    { password: SECOND_PASSWORD, status: (await second).status }
  ];

  expect(await database.findMany({ model: 'password_credentials', namespace: 'authfn', where: [] })).toHaveLength(1);
  expect(await account.activeSessions()).toEqual([]);
  expect(await account.waitingChallenges()).toBe(0);
  const accepted = [];
  for (const { password, status } of resets) {
    if ((await account.signIn(password)).body.error.code === 'AUTHFN_2FA_REQUIRED') accepted.push(status);
  }
  expect(accepted).toEqual([200]);

  const third = 'test-third-password-04';
  expect((await account.reset(third)).status).toBe(200);
  expect((await account.signIn(third)).body.error.code).toBe('AUTHFN_2FA_REQUIRED');
  for (const { password } of resets) expect((await account.signIn(password)).status).toBe(401);
}

type Verified = Awaited<ReturnType<typeof createVerifiedAccount>>;

/** What can run beside a reset, and where it stores its first row. */
const BESIDE_RESET = [
  { other: 'a password sign-in', start: (account: Verified) => account.signIn(), writes: isSignInRow, answers: [200, 401] },
  { other: 'an email code sign-in', start: (account: Verified) => account.signInWithCode(), writes: isSignInRow, answers: [200] },
  { other: 'a password change', start: (account: Verified) => account.change(), writes: isCall('transaction'), answers: [200, 401] }
];
type Beside = (typeof BESIDE_RESET)[number];
interface BesideRun {
  account: Verified;
  hooks: DatabaseHooks;
  settled: (run: Promise<unknown>) => Promise<void>;
}

/** The reset stops at one of its steps, and the other one starts there or stores its first row there. */
export const DURING_RESET_CASES = BESIDE_RESET.flatMap((beside) => [false, true].flatMap((writesThere) =>
  RESET_STEPS.filter(({ always }) => always).map((point) => ({
    ...beside, ...point, writesThere, does: writesThere ? 'writes' : 'starts'
  }))));

export async function expectBothFinishDuringReset({ account, hooks, settled, start, writes, answers, matches, writesThere, startAs = (run) => run() }:
  (typeof DURING_RESET_CASES)[number] & BesideRun & {
    /** Runs the other one elsewhere, such as on another connection. */
    startAs?: <T>(run: () => T) => T;
  }) {
  const otherPoint = stop();
  const resetPoint = stop();
  let other: ReturnType<Beside['start']> | undefined;
  if (writesThere) {
    hooks.before = once(writes, otherPoint.here);
    other = startAs(() => start(account));
    await otherPoint.reached;
  }
  hooks.before = once(matches, resetPoint.here);
  const reset = account.reset();
  await resetPoint.reached;
  otherPoint.release();
  other ??= startAs(() => start(account));
  await settled(other);
  resetPoint.release();
  expect((await reset).status).toBe(200);
  expect(answers).toContain((await other).status);
  expect((await account.signIn()).status).toBe(401);
}

/** The other one stops, and the reset starts there. */
export const BEFORE_RESET_CASES = [
  ...BESIDE_RESET.slice(0, 2).map((beside) => ({ ...beside, point: 'has stored its session', when: 'after' as const, at: isSignInRow })),
  { ...BESIDE_RESET[2]!, point: 'ends the sessions', when: 'before' as const, at: isCall('updateMany', 'sessions') },
  { ...BESIDE_RESET[2]!, point: 'commits', when: 'before' as const, at: isCall('commit') }
];

export async function expectBothFinishBeforeReset({ account, hooks, settled, start, answers, when, at }:
  (typeof BEFORE_RESET_CASES)[number] & BesideRun) {
  const otherPoint = stop();
  hooks[when] = once(at, otherPoint.here);
  const other = start(account);
  await otherPoint.reached;
  const reset = account.reset();
  await settled(reset);
  otherPoint.release();
  expect((await reset).status).toBe(200);
  expect(answers).toContain((await other).status);
  expect((await account.activeSessions()).filter(({ userId }) => userId !== OTHER_USER)).toEqual([]);
  expect((await account.signIn()).status).toBe(401);
}

/** After a reset neither an earlier session nor this sign-in is accepted, also when it still waits for its second factor. */
export async function expectSignInRefused(account: Verified, { body }: Awaited<ReturnType<Verified['signIn']>>, secondFactor: boolean) {
  expect(await account.isSignedIn()).toBe(false);
  if (secondFactor) expect((await account.complete(body.error.details.challengeId)).status).toBe(404);
  else expect(await account.isSignedIn(body.data.token)).toBe(false);
}

/** The user the sessions of others belong to. */
export const OTHER_USER = 'test-other-user';

/** Nothing from before works, the old password does not, and the new one does. */
async function expectOnlyNewPassword(account: Awaited<ReturnType<typeof createVerifiedAccount>>, secondFactor: boolean) {
  expect(await account.activeSessions()).toEqual([]);
  expect(await account.waitingChallenges()).toBe(0);
  expect((await account.signIn()).status).toBe(401);
  const { status, body } = await account.signIn(NEW_PASSWORD);
  if (secondFactor) expect(body.error.code).toBe('AUTHFN_2FA_REQUIRED');
  else expect(status).toBe(200);
}
