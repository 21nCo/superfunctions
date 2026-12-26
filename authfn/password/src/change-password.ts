import type {
  AuthFnEnvironment, AuthFnPasswordCompromiseChecker, AuthFnPasswordCredentialRecord,
  AuthFnPasswordHashCost, AuthFnPluginRuntimeContext, AuthFnSessionRecord, AuthFnUserRecord, AuthFnUserSession
} from 'authfn';
import type { PasswordPluginConfig } from 'authfn/plugin-types';
import { removePendingTwoFactorChallenges } from 'authfn/core/account-claim';
import { updateRowOutcome } from 'authfn/core/conditional-update';
import { resolveEnvironment } from 'authfn/core/environment';
import {
  AuthFnError, AuthFnInternalError, AuthFnInvalidCredentialsError, AuthFnNotImplementedError,
  AuthFnRateLimitedError, AuthFnSessionExpiredError, AuthFnSessionRevokedError, AuthFnUnauthenticatedError, AuthFnValidationError
} from 'authfn/core/errors';
import {
  getPasswordCredentialByUserId, isSamePasswordCredential,
  preparePasswordCredentialUpdate, signInWithPassword, verifyPassword
} from 'authfn/core/passwords';
import { createAuthFnRateLimitMiddleware } from 'authfn/core/rate-limit';
import {
  assertValidCsrf, authenticateSessionToken, getCookieSessionState, hashSecret
} from 'authfn/core/sessions';
import { findUserById, isAuthFnUserDisabled } from 'authfn/core/users';

interface AuthenticatedPasswordChangeContext {
  session: AuthFnUserSession;
  user: AuthFnUserRecord;
  runtime: AuthFnEnvironment;
}

type RuntimeConfig = AuthFnPluginRuntimeContext['config'];

/** What the guarded password write works on. */
interface CredentialWrite {
  /** The transaction the change is committed in, once it has started. */
  database: RuntimeConfig['database'];
  /** The write applies only while this credential is still stored. */
  expected: AuthFnPasswordCredentialRecord;
  /** The hash the write was asked to store. */
  passwordHash?: string;
}

export async function handleChangePassword(
  ctx: AuthFnPluginRuntimeContext,
  config: PasswordPluginConfig,
  passwordHashCost: AuthFnPasswordHashCost,
  limitAttempts: PasswordAttemptLimiter,
  request: Request
): Promise<{ passwordUpdated: true }> {
  if (!supportsTransactions(ctx.config)) throw changeUnavailable();
  const auth = await authenticatePasswordChangeRequest(ctx, request);
  const input = await readChangePasswordBody(request);
  await limitAttempts(request, auth.user.primaryEmail || auth.user.id);
  const verifiedCredential = await confirmCurrentPassword(ctx, config, request, auth.user, input.currentPassword);

  const write: CredentialWrite = { database: ctx.config.database, expected: verifiedCredential };
  const applyUpdate = await preparePasswordCredentialUpdate(
    { ...ctx.config, database: guardCredentialWrite(ctx.config, write) },
    { userId: auth.user.id, password: input.newPassword },
    {
      compromisedPasswordChecker: withSafeErrors(config.compromisedPasswordChecker, request),
      passwordHashCost,
      request,
      environment: auth.runtime,
      email: auth.user.primaryEmail,
      purpose: 'update-password'
    }
  );

  // Policy checks and hashing take time. Do not write if the session ended or
  // the password was changed or reset meanwhile.
  request.signal?.throwIfAborted();
  await assertSessionStillActive(ctx.config, auth);
  const currentCredential = await getPasswordCredentialByUserId(ctx.config, auth.user.id);
  if (!isSamePasswordCredential(verifiedCredential, currentCredential)) {
    throw new AuthFnInvalidCredentialsError('Current password is invalid');
  }
  write.expected = currentCredential;

  await commitPasswordChange(ctx.config, auth, write, applyUpdate);
  return { passwordUpdated: true };
}

/** Without transactions there are no password changes, and so none to wait for. */
export function supportsTransactions({ database }: RuntimeConfig): boolean {
  return database.capabilities?.transactions?.supported === true;
}

function changeUnavailable(): AuthFnError {
  return new AuthFnNotImplementedError('Changing the password is not available on this database');
}

/**
 * Stores the new password and ends the access gained with the old one in one
 * transaction, while the caller's session is active. All of it happens or
 * nothing does.
 */
async function commitPasswordChange(
  config: RuntimeConfig,
  auth: AuthenticatedPasswordChangeContext,
  write: CredentialWrite,
  applyUpdate: () => Promise<AuthFnPasswordCredentialRecord>
): Promise<void> {
  const progress = { started: false, finished: false };
  try {
    await config.database.transaction(async (trx) => {
      progress.started = true;
      write.database = trx as unknown as RuntimeConfig['database'];
      const inTransaction = { ...config, database: write.database };
      // The credential goes first: two changes of one account then wait for
      // each other here instead of deadlocking on each other's sessions, and
      // the last check of a password sign-in waits for the commit.
      await applyUpdate();
      await endOtherAccess(inTransaction, auth);
      // Last, so nothing but the commit comes after the session is checked.
      await holdActiveSession(inTransaction, auth);
      progress.finished = true;
    });
  } catch (error) {
    // Some drivers refuse transactions that their adapter says it supports.
    if (!progress.started) throw changeUnavailable();
    if (progress.finished) return confirmCommit(config, write);
    if (error instanceof AuthFnError) throw error;
    throw new AuthFnInternalError('Password could not be updated');
  }
}

/** The commit reported an error, but may have gone through. The stored password tells. */
async function confirmCommit(config: RuntimeConfig, { expected, passwordHash }: CredentialWrite): Promise<void> {
  let stored: AuthFnPasswordCredentialRecord | null | undefined;
  try {
    await lockStoredPassword(config, expected);
    stored = await getPasswordCredentialByUserId(config, expected.userId);
  } catch {
    // Reported below: the outcome is not known.
  }
  if (stored && stored.passwordHash === passwordHash) return;
  if (stored?.passwordHash === expected.passwordHash) throw new AuthFnInternalError('Password could not be updated');
  throw new AuthFnInternalError(
    'The password change could not be confirmed. The new password may be active',
    { passwordMayHaveChanged: true }
  );
}

/**
 * Takes the lock on a stored password, which an open password change holds
 * until it ends. A read after this sees what that change stored. A change that
 * starts later ends every session and two-factor challenge stored before this.
 * The write stores the user id that is already there, so no column changes.
 */
export async function lockStoredPassword(
  config: RuntimeConfig,
  credential: AuthFnPasswordCredentialRecord
): Promise<void> {
  await config.database.updateMany({
    model: 'password_credentials',
    where: [{ field: 'id', operator: 'eq', value: credential.id }],
    data: { userId: credential.userId },
    namespace: config.namespace ?? 'authfn'
  });
}

/** Locks the caller's session row while it is active, so it cannot end before the transaction does. */
async function holdActiveSession(
  config: RuntimeConfig,
  auth: AuthenticatedPasswordChangeContext
): Promise<void> {
  const now = new Date();
  const outcome = await updateRowOutcome(config, 'sessions', auth.session.id, [
    { field: 'userId', operator: 'eq', value: auth.user.id },
    { field: 'revokedAt', operator: 'eq', value: null },
    { field: 'expiresAt', operator: 'gt', value: now }
  ], { updatedAt: now });
  // Names the reason when the session ended, and refuses a disabled user.
  await assertSessionStillActive(config, auth);
  if (outcome === 'not-applied') throw new AuthFnSessionRevokedError();
}

/** As after a reset, sessions and unfinished sign-ins from before stop working; the caller's session stays. */
async function endOtherAccess(config: RuntimeConfig, auth: AuthenticatedPasswordChangeContext): Promise<void> {
  // The challenges go first: a two-factor sign-in stores its session before its
  // last look at the challenge, so the session is there to end, or is refused.
  await removePendingTwoFactorChallenges(config, auth.user.id);
  const now = new Date();
  await config.database.updateMany({
    model: 'sessions',
    where: [
      { field: 'userId', operator: 'eq', value: auth.user.id },
      { field: 'id', operator: 'ne', value: auth.session.id },
      { field: 'revokedAt', operator: 'eq', value: null }
    ],
    data: { revokedAt: now, updatedAt: now },
    namespace: config.namespace ?? 'authfn'
  });
}

/** Counts one password attempt of an account, named by its email address. */
export type PasswordAttemptLimiter = (request: Request, identifier: string) => Promise<void>;

/** Whether the core rate limiter counts in this process instead of in a shared store. */
export function countsPasswordAttemptsLocally(config: RuntimeConfig): boolean {
  const { rateLimit, stores } = config;
  if (!rateLimit?.enabled) return false;
  const mode = rateLimit.mode ?? (stores?.atomicKv ? 'strict' : stores?.kv ? 'best-effort' : 'local');
  return mode === 'local' || (mode === 'best-effort' && !stores?.kv);
}

/**
 * Counts current-password attempts as password sign-ins of the same account
 * (the `password` rate limit), because both reveal whether a guess is right.
 * With a shared store the two routes share their counters. Local counters
 * belong to one limiter, so then the sign-in route counts here as well.
 */
export function createPasswordAttemptLimiter(ctx: AuthFnPluginRuntimeContext): PasswordAttemptLimiter {
  const originals = new WeakMap<Request, Request>();
  // Created on first use, so listing the routes does not need a complete config.
  let middleware: ReturnType<typeof createAuthFnRateLimitMiddleware>;
  return async (request, identifier) => {
    const rateLimit = ctx.config.rateLimit;
    if (!rateLimit?.enabled) return;
    middleware ??= createAuthFnRateLimitMiddleware({
      ...ctx.config,
      rateLimit: {
        ...rateLimit,
        // The host's resolver must see the request it received, and runs on its own object.
        resolveClientIp: rateLimit.resolveClientIp && ((counted) => rateLimit.resolveClientIp?.(originals.get(counted) ?? counted))
      }
    });
    const counted = new Request(new URL('/sign-in/password', request.url), {
      method: 'POST',
      body: JSON.stringify({ email: identifier })
    });
    originals.set(counted, request);
    try {
      await middleware?.(counted, {} as never, async () => new Response(null));
    } catch (error) {
      if (!(error instanceof AuthFnRateLimitedError)) throw error;
      throw new AuthFnRateLimitedError(undefined, { ...error.details, path: new URL(request.url).pathname });
    }
  };
}

/** A checker's own error may quote the password, so only its type gets out. */
function withSafeErrors(
  checker: AuthFnPasswordCompromiseChecker | undefined,
  request: Request
): AuthFnPasswordCompromiseChecker | undefined {
  return checker && (async (input) => {
    try {
      return await checker(input);
    } catch (error) {
      request.signal?.throwIfAborted();
      if (!(error instanceof AuthFnError)) throw new AuthFnInternalError('New password could not be checked');
      throw new AuthFnError(error.code, 'New password was not accepted', {
        status: error.status,
        retryable: error.retryable,
        details: { field: 'password' }
      });
    }
  });
}

/**
 * The database for the core update primitive, which writes by user id alone.
 * Here its write applies only while the expected credential is still stored.
 */
function guardCredentialWrite(config: RuntimeConfig, write: CredentialWrite): RuntimeConfig['database'] {
  const guarded: Pick<RuntimeConfig['database'], 'findOne' | 'update'> = {
    // Read before the transaction. The guarded write is then the first statement
    // in it, so nothing in it relies on a read from before the lock was taken.
    findOne: async <T>() => write.expected as T,
    update: async <T>({ data }: Parameters<RuntimeConfig['database']['update']>[0]) => {
      const { passwordHash } = data as { passwordHash: string };
      write.passwordHash = passwordHash;
      const { database, expected } = write;
      // Database errors may quote the hash they were given, so none is passed on.
      const outcome = await updateRowOutcome({ ...config, database }, 'password_credentials', expected.id, [
        { field: 'passwordHash', operator: 'eq', value: expected.passwordHash }
      ], data).catch(() => { throw new AuthFnInternalError('Password could not be updated'); });
      // Some adapters cannot tell whether the write applied; the row can.
      const applied = outcome === 'unknown'
        ? (await getPasswordCredentialByUserId({ ...config, database }, expected.userId))?.passwordHash === passwordHash
        : outcome === 'applied';
      if (!applied) throw new AuthFnInvalidCredentialsError('Current password is invalid');
      return { ...expected, ...data } as T;
    }
  };
  return guarded as RuntimeConfig['database'];
}

async function authenticatePasswordChangeRequest(
  ctx: AuthFnPluginRuntimeContext,
  request: Request
): Promise<AuthenticatedPasswordChangeContext> {
  // Same rules as authenticateAccountRequest in core, but each refusal keeps its
  // own typed error: a request carrying the session cookie never falls back to
  // its bearer token, and API keys never count.
  const cookieState = await getCookieSessionState(ctx.config, request, { touch: false });
  if (hasCookieNamed(request, cookieState.cookiePolicy.sessionCookieName) || cookieState.sessionToken) {
    if (cookieState.failureReason === 'revoked') throw new AuthFnSessionRevokedError();
    if (cookieState.failureReason === 'expired') throw new AuthFnSessionExpiredError();
    if (!cookieState.session || cookieState.session.type !== 'session' || !cookieState.sessionRecord || !cookieState.user) {
      throw new AuthFnUnauthenticatedError();
    }
    assertValidCsrf(request, cookieState);
    return { session: cookieState.session, user: cookieState.user, runtime: cookieState.runtime };
  }

  const bearerToken = readBearerToken(request);
  if (!bearerToken) throw new AuthFnUnauthenticatedError();

  const session = await authenticateSessionToken(ctx.config, bearerToken, request);
  if (session && session.type === 'session') {
    const user = await findUserById(ctx.config, session.actorId);
    if (!user) throw new AuthFnUnauthenticatedError();
    if (isAuthFnUserDisabled(user)) throw new AuthFnSessionRevokedError();
    return { session, user, runtime: await resolveEnvironment(ctx.config, request) };
  }

  const record = await ctx.config.database.findOne<AuthFnSessionRecord>({
    model: 'sessions',
    where: [{ field: 'tokenHash', operator: 'eq', value: hashSecret(bearerToken) }],
    namespace: ctx.namespace
  });
  await assertSessionRecordActive(ctx.config, record);
  throw new AuthFnUnauthenticatedError();
}

async function assertSessionStillActive(
  config: RuntimeConfig,
  auth: AuthenticatedPasswordChangeContext
): Promise<void> {
  const record = await config.database.findOne<AuthFnSessionRecord>({
    model: 'sessions',
    where: [{ field: 'id', operator: 'eq', value: auth.session.id }],
    namespace: config.namespace ?? 'authfn'
  });
  if (!record || record.userId !== auth.user.id) throw new AuthFnUnauthenticatedError();
  await assertSessionRecordActive(config, record);
}

async function assertSessionRecordActive(
  config: RuntimeConfig,
  record: AuthFnSessionRecord | null
): Promise<void> {
  if (!record) throw new AuthFnUnauthenticatedError();
  if (record.revokedAt) throw new AuthFnSessionRevokedError();
  if (new Date(record.expiresAt).getTime() <= Date.now()) throw new AuthFnSessionExpiredError();
  const user = await findUserById(config, record.userId);
  if (!user) throw new AuthFnUnauthenticatedError();
  if (isAuthFnUserDisabled(user)) throw new AuthFnSessionRevokedError();
}

async function readChangePasswordBody(
  request: Request
): Promise<{ currentPassword: string; newPassword: string }> {
  // The rate limiter hands the request to the host's client-IP resolver, which may read it.
  const raw = await request.clone().text();
  if (!raw) throw new AuthFnValidationError('Current password is required', { field: 'currentPassword' });

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Do not include JSON.parse's error text in details because it may quote raw password fragments.
    throw new AuthFnValidationError('Request body must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AuthFnValidationError('Request body must be a JSON object');
  }

  const body = parsed as Record<string, unknown>;
  if (typeof body.currentPassword !== 'string' || body.currentPassword.length === 0) {
    throw new AuthFnValidationError('Current password is required', { field: 'currentPassword' });
  }
  if (typeof body.newPassword !== 'string' || body.newPassword.length === 0) {
    throw new AuthFnValidationError('New password is required', { field: 'newPassword' });
  }
  return { currentPassword: body.currentPassword, newPassword: body.newPassword };
}

async function confirmCurrentPassword(
  ctx: AuthFnPluginRuntimeContext,
  config: PasswordPluginConfig,
  request: Request,
  user: AuthFnUserRecord,
  currentPassword: string
): Promise<AuthFnPasswordCredentialRecord> {
  const existingCredential = await getPasswordCredentialByUserId(ctx.config, user.id);
  if (!existingCredential) throw new AuthFnInvalidCredentialsError('Current password is invalid');

  // Sign-in verification also accepts legacy over-limit passwords when configured.
  // 'legacy' cost here only prevents a rehash of the hash about to be replaced.
  if (user.primaryEmail && user.primaryEmail.includes('@')) {
    try {
      const verified = await signInWithPassword(
        ctx.config,
        { email: user.primaryEmail, password: currentPassword },
        { allowLegacyLongPasswords: config.allowLegacyLongPasswords, passwordHashCost: 'legacy', request }
      );
      if (verified.user.id !== user.id) throw new AuthFnInvalidCredentialsError('Current password is invalid');
      return verified.credential;
    } catch (error) {
      if (error instanceof AuthFnInvalidCredentialsError) {
        throw new AuthFnInvalidCredentialsError('Current password is invalid');
      }
      throw error;
    }
  }

  const valid = await verifyPassword(currentPassword, existingCredential.passwordHash, request.signal);
  if (!valid) throw new AuthFnInvalidCredentialsError('Current password is invalid');
  return existingCredential;
}

function hasCookieNamed(request: Request, name: string): boolean {
  const header = request.headers.get('cookie');
  return Boolean(header && header.split(';').some((part) => part.split('=')[0]?.trim() === name));
}

function readBearerToken(request: Request): string | null {
  const authorization = request.headers.get('authorization')?.trim();
  if (!authorization?.startsWith('Bearer ')) return null;
  const token = authorization.slice('Bearer '.length).trim();
  return token.length > 0 ? token : null;
}
