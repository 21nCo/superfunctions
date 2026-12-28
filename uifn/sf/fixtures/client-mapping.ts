/**
 * Maps the prototype AuthFn and BillFn models in `src/` to the real `@authfn/client` and `@billfn/client`.
 * Notes and destination paths are in `../MIGRATION.md`; `src/client-mapping.test.ts` runs every call.
 */
import type {
  AuthFnClient, AuthFnErrorEnvelope, AuthFnSession, AuthFnSessionEnvelope, AuthFnVerifyOtpEnvelope,
} from '@authfn/client';
import type { BillFnClient, BillFnClientErrorEnvelope } from '@billfn/client';
import type { BillFnCreateCheckoutResponse, BillFnEntitlementsResponse, BillFnVerifyCheckoutResponse } from '@billfn/core';
import type * as Patterns from '@uifn/patterns';
import type { AuthFnClient as PrototypeAuthFnClient } from '../src/authfn';
import type { BillFnClient as PrototypeBillFnClient } from '../src/billfn';

/** One fixture per client call: the arguments, the request it sends and the success envelope. */
type CallFixtures<TClient> = {
  [K in keyof TClient]?: TClient[K] extends ((...args: infer A) => Promise<infer R>) | undefined
    ? { request: `${'GET' | 'POST' | 'DELETE'} /${string}`; envelope: string; args: A; reply: Extract<R, { ok: true }> }
    : never;
};

const fake = (...parts: string[]) => parts.join('-');
const email = ['demo', 'example.invalid'].join('@');
const at = '2026-06-27T12:00:00.000Z';
const later = '2026-07-27T12:00:00.000Z';
const requestId = 'req_demo_1';
const meta = { timestamp: at };

const session: AuthFnSession = {
  id: 'session_demo_1', type: 'session', subject: { actorId: 'user_demo_1', actorType: 'user', email },
  actorType: 'user', actorId: 'user_demo_1', resourceIds: [], methods: ['password'], scopes: ['*'],
  primaryEmail: email, expiresAt: later,
};
const signedIn = { ok: true, data: { session }, requestId } as const;
const codeSignedIn = { ok: true, data: { session: { ...session, methods: ['email-otp'] } }, requestId } satisfies AuthFnSessionEnvelope;
/** The server also sends `delegated` and one count per installed plugin, beyond the client type. */
const deletion = { deleted: true, delegated: false, userId: 'user_demo_1', primaryEmail: email, counts: { users: 1, sessions: 1 } } as const;
const otpSent = { ok: true, data: { challengeId: 'challenge_demo_1', sent: true }, requestId } as const;

export const authfnCalls = {
  getSession: { request: 'GET /session', envelope: 'AuthFnSessionEnvelope', args: [], reply: signedIn },
  getEnvironment: {
    request: 'GET /environment', envelope: 'AuthFnSuccessEnvelope<AuthFnEnvironment>', args: [],
    reply: { ok: true, requestId, data: {
      issuer: 'https://example.invalid', baseUrl: 'https://example.invalid/auth', regionId: null,
      cookie: { prefix: 'authfn', domain: null, secure: true, sameSite: 'lax', path: '/', sessionCookieName: '__Secure-authfn.session', csrfCookieName: 'authfn.csrf' },
      oauth: {},
    } },
  },
  getAccountDetails: {
    request: 'GET /account', envelope: 'AuthFnAccountDetailsEnvelope', args: [],
    reply: { ok: true, requestId, data: {
      user: { id: 'user_demo_1', primaryEmail: email, emailVerifiedAt: at, metadata: { displayName: 'Demo User' }, createdAt: at, updatedAt: at },
      hasPassword: true, twoFactorEnabled: false,
      oauthAccounts: [{ id: 'oauth_demo_1', provider: 'github', email, profile: { name: 'Demo User' }, createdAt: at, updatedAt: at }],
      methods: { password: true, emailOtp: true, oauth: ['github'], twoFactor: false },
    } },
  },
  deleteAccount: {
    request: 'DELETE /account', envelope: 'AuthFnDeleteAccountEnvelope', args: [],
    reply: { ok: true, requestId, data: deletion },
  },
  signUpWithPassword: {
    request: 'POST /sign-up/password', envelope: 'AuthFnSessionEnvelope',
    args: [{ email, password: fake('test', 'password') }], reply: signedIn,
  },
  signInWithPassword: {
    request: 'POST /sign-in/password', envelope: 'AuthFnSessionEnvelope',
    args: [{ email, password: fake('test', 'password') }], reply: signedIn,
  },
  sendOtp: { request: 'POST /otp/send', envelope: 'AuthFnOtpEnvelope', args: [{ purpose: 'sign-in', email }], reply: otpSent },
  /** `sign-in` and `sign-up` answer with a session; other purposes answer `{ verified: true }`. */
  verifyOtp: {
    request: 'POST /otp/verify', envelope: 'AuthFnSessionEnvelope | AuthFnVerifyOtpEnvelope',
    args: [{ purpose: 'sign-in', email, code: fake('test', 'code') }], reply: codeSignedIn,
  },
  startSocialSignIn: {
    request: 'POST /social/start', envelope: 'AuthFnSuccessEnvelope',
    args: [{ provider: 'github', returnTo: 'https://example.invalid/welcome' }],
    reply: { ok: true, requestId, data: { provider: 'github', redirectTo: 'https://example.invalid/authorize', stateId: 'state_demo_1', expiresAt: later } },
  },
  exchangeSocialHandoff: {
    request: 'POST /social/handoff/exchange', envelope: 'AuthFnSuccessEnvelope',
    args: [{ code: 'QQQQQQQQ', verifier: 'ZZZZZZZZ' }],
    reply: { ok: true, requestId, data: { session: { ...session, methods: ['oauth-github'] }, handoff: {
      type: 'session-token', token: fake('test', 'session', 'token'), sessionId: session.id, regionId: null, expiresAt: later,
    } } },
  },
  startPasswordReset: { request: 'POST /password/reset/start', envelope: 'AuthFnOtpEnvelope', args: [{ email }], reply: otpSent },
  completePasswordReset: {
    request: 'POST /password/reset/complete', envelope: 'AuthFnSuccessEnvelope',
    args: [{ email, code: fake('test', 'code'), newPassword: fake('test', 'new', 'password') }],
    reply: { ok: true, requestId, data: { passwordUpdated: true } },
  },
  signOut: {
    request: 'POST /sign-out', envelope: 'AuthFnSuccessEnvelope', args: [{ allSessions: false }],
    reply: { ok: true, requestId, data: { revoked: true, allSessions: false } },
  },
  listSessions: {
    request: 'GET /sessions', envelope: 'AuthFnListSessionsEnvelope', args: [],
    reply: { ok: true, requestId, data: { sessions: [session], currentSessionId: session.id } },
  },
  revokeSession: {
    request: 'POST /sessions/session_demo_2/revoke', envelope: 'AuthFnSuccessEnvelope', args: [{ sessionId: 'session_demo_2' }],
    reply: { ok: true, requestId, data: { revoked: true, sessionId: 'session_demo_2' } },
  },
  listApiKeys: {
    request: 'GET /api-keys', envelope: 'AuthFnSuccessEnvelope', args: [],
    reply: { ok: true, requestId, data: { keys: [{ id: 'key_demo_1', name: 'Demo key', scopes: [], createdAt: at, lastUsedAt: null, revokedAt: null, expiresAt: null }] } },
  },
  createApiKey: {
    request: 'POST /api-keys', envelope: 'AuthFnSuccessEnvelope', args: [{ name: 'Demo key' }],
    reply: { ok: true, requestId, data: { keyId: 'key_demo_1', secret: fake('test', 'api', 'key'), secretReturnedOnce: true } },
  },
  revokeApiKey: {
    request: 'DELETE /api-keys/key_demo_1', envelope: 'AuthFnSuccessEnvelope', args: [{ keyId: 'key_demo_1' }],
    reply: { ok: true, requestId, data: { revoked: true, keyId: 'key_demo_1' } },
  },
  enableTwoFactor: {
    request: 'POST /2fa/enroll', envelope: 'AuthFnSuccessEnvelope', args: [],
    reply: { ok: true, requestId, data: {
      enrollmentId: 'enrollment_demo_1', secret: fake('test', 'totp', 'secret'),
      otpauthUri: 'otpauth://totp/demo', recoveryCodes: [fake('test', 'recovery', 'code')],
    } },
  },
  confirmTwoFactor: {
    request: 'POST /2fa/confirm', envelope: 'AuthFnSuccessEnvelope', args: [{ code: fake('test', 'code') }],
    reply: { ok: true, requestId, data: { enabled: true, enrollmentId: 'enrollment_demo_1', sessionMethods: ['password', 'two-factor'] } },
  },
  completeTwoFactorChallenge: {
    request: 'POST /2fa/challenge', envelope: 'AuthFnSuccessEnvelope',
    args: [{ challengeId: 'challenge_demo_1', code: fake('test', 'code') }],
    reply: { ok: true, requestId, data: { twoFactorSatisfied: true, session: { ...session, methods: ['password', 'two-factor'] } } },
  },
  disableTwoFactor: {
    request: 'POST /2fa/disable', envelope: 'AuthFnSuccessEnvelope', args: [{ code: fake('test', 'code') }],
    reply: { ok: true, requestId, data: { disabled: true } },
  },
  disconnectSocialAccount: {
    request: 'POST /social/disconnect/github', envelope: 'AuthFnSuccessEnvelope', args: [{ provider: 'github' }],
    reply: { ok: true, requestId, data: { disconnected: true, provider: 'github' } },
  },
} satisfies CallFixtures<AuthFnClient>;

const billingAccount = { id: 'account_demo_1', ownerType: 'user', ownerId: 'user_demo_1', createdAt: at, updatedAt: at } as const;
const price = {
  priceId: 'price_demo_pro', provider: 'dodo', providerProductId: 'product_demo_pro',
  currency: 'USD', amount: 2000, kind: 'subscription', interval: 'month',
} as const;
const applePrice = { ...price, priceId: 'price_demo_pro_apple', provider: 'apple', providerProductId: 'demo.pro.monthly' } as const;
const planSummary = { productKey: 'demo', planKey: 'pro', displayName: 'Pro' };
const plan = { ...planSummary, features: { export: true }, limits: { reports: 25 }, prices: [{ ...price }, { ...applePrice }] };
const subscription = {
  id: 'subscription_demo_1', billingAccountId: billingAccount.id, planKey: 'pro', priceId: price.priceId, provider: 'dodo',
  status: 'active', currentPeriodStart: at, currentPeriodEnd: later, autoRenew: true, createdAt: at, updatedAt: at,
} as const;
const entitlements = {
  id: 'entitlement_demo_1', billingAccountId: billingAccount.id, planKey: 'pro', status: 'active',
  features: plan.features, limits: plan.limits, effectiveAt: at, createdAt: at, updatedAt: at,
} as const;
const checkoutSession = {
  checkoutSessionId: 'checkout_demo_1', billingAccountId: billingAccount.id, planKey: 'pro', priceId: price.priceId,
  provider: 'dodo', providerCheckoutId: 'provider_checkout_demo_1', status: 'requires_action',
  checkoutUrl: 'https://example.invalid/pay', createdAt: at, updatedAt: at,
} as const;
const applied = { subscription, entitlements, operationStatus: 'applied' } as const;

export const billfnCalls = {
  getCatalog: { request: 'GET /catalog', envelope: 'Envelope<BillFnCatalog>', args: [], reply: { ok: true, meta, data: { plans: [plan] } } },
  getEntitlements: {
    request: 'GET /entitlements', envelope: 'BillFnEntitlementsResponse', args: [],
    reply: { ok: true, meta, data: { billingAccount, entitlements, subscription, grants: [] } },
  },
  getUsage: {
    request: 'GET /usage', envelope: 'BillFnUsageResponse', args: [],
    reply: { ok: true, meta, data: { billingAccount, usage: [{ resource: 'reports', current: 3, limit: 25 }] } },
  },
  createCheckout: {
    request: 'POST /checkouts', envelope: 'BillFnCreateCheckoutResponse', args: [{ planKey: 'pro', provider: 'dodo', priceId: price.priceId }],
    reply: { ok: true, meta, data: { checkoutSession, billingAccount, plan: planSummary, trialApplied: false } },
  },
  verifyCheckout: {
    request: 'POST /checkouts/verify', envelope: 'BillFnVerifyCheckoutResponse', args: [{ checkoutSessionId: 'checkout_demo_1' }],
    reply: { ok: true, meta, data: { checkoutSession: { ...checkoutSession, status: 'succeeded' }, subscription, entitlements } },
  },
  changeSubscription: {
    request: 'POST /subscriptions/change', envelope: 'BillFnChangeSubscriptionResponse',
    args: [{ subscriptionId: subscription.id, targetPriceId: price.priceId }],
    reply: { ok: true, meta, data: { ...applied, changeRequest: {
      id: 'change_demo_1', billingAccountId: billingAccount.id, subscriptionId: subscription.id, provider: 'dodo',
      currentPriceId: 'price_demo_starter', targetPriceId: price.priceId, effectiveAt: 'immediate',
      prorationBehavior: 'provider_default', status: 'applied', operationStatus: 'applied', createdAt: at, updatedAt: at,
    } } },
  },
  cancelSubscription: {
    request: 'POST /subscriptions/cancel', envelope: 'BillFnCancelSubscriptionResponse', args: [{ subscriptionId: subscription.id }],
    reply: { ok: true, meta, data: { ...applied, subscription: { ...subscription, autoRenew: false } } },
  },
  resumeSubscription: {
    request: 'POST /subscriptions/resume', envelope: 'BillFnResumeSubscriptionResponse', args: [{ subscriptionId: subscription.id }],
    reply: { ok: true, meta, data: applied },
  },
  restorePurchases: {
    request: 'POST /purchases/restore', envelope: 'BillFnRestorePurchasesResponse',
    args: [{ planKey: 'pro', provider: 'apple', purchaseReference: 'purchase_demo_1' }],
    reply: { ok: true, meta, data: { subscription: { ...subscription, provider: 'apple', priceId: applePrice.priceId }, entitlements } },
  },
} satisfies CallFixtures<BillFnClient>;

type AuthFnCall = keyof typeof authfnCalls;
type BillFnCall = keyof typeof billfnCalls;

/** Other successful answers screens have to handle. */
export const variantFixtures = {
  signedOut: { calls: ['getSession'], reply: { ok: true, data: { session: null }, requestId } satisfies AuthFnSessionEnvelope },
  /** The signed-in user verifying their own email. */
  emailVerified: {
    calls: ['verifyOtp'],
    args: [{ purpose: 'verify-email', email, code: fake('test', 'code'), requireAccountHolder: true }] satisfies Parameters<AuthFnClient['verifyOtp']>,
    reply: { ok: true, data: { verified: true }, requestId } satisfies AuthFnVerifyOtpEnvelope,
  },
  /** A subscription that ended: no `subscription`, and the snapshot keeps its plan key but is `inactive`. */
  endedSubscription: {
    calls: ['getEntitlements'],
    reply: { ok: true, meta, data: {
      billingAccount, entitlements: { ...entitlements, status: 'inactive', features: {}, limits: {} }, subscription: null, grants: [],
    } } satisfies BillFnEntitlementsResponse,
  },
  noBilling: {
    calls: ['getEntitlements'],
    reply: { ok: true, meta, data: { billingAccount, entitlements: null, subscription: null, grants: [] } } satisfies BillFnEntitlementsResponse,
  },
  /** A declined payment is still `ok: true`: `checkoutSession.status` says whether the customer paid. */
  checkoutFailed: {
    calls: ['verifyCheckout'],
    reply: { ok: true, meta, data: {
      checkoutSession: { ...checkoutSession, status: 'failed' },
      subscription: { ...subscription, status: 'failed', autoRenew: false },
      entitlements: { ...entitlements, status: 'inactive', features: {}, limits: {} },
    } } satisfies BillFnVerifyCheckoutResponse,
  },
  /**
   * Apple has no checkout URL: the app buys natively, passing `appAccountToken` as the StoreKit purchase option,
   * then verifies with `payload.transactionId`. Verification refuses a transaction without that token.
   */
  appleCheckout: {
    calls: ['createCheckout'],
    args: [{ planKey: 'pro', provider: 'apple', priceId: applePrice.priceId }] satisfies Parameters<BillFnClient['createCheckout']>,
    reply: { ok: true, meta, data: {
      checkoutSession: {
        checkoutSessionId: 'checkout_demo_2', billingAccountId: billingAccount.id, planKey: 'pro', priceId: applePrice.priceId,
        provider: 'apple', status: 'requires_action', createdAt: at, updatedAt: at,
        clientAction: {
          type: 'apple-purchase', productId: applePrice.providerProductId,
          metadata: { appAccountToken: '00000000-0000-4000-8000-000000000001' },
        },
      },
      billingAccount, plan: planSummary, trialApplied: false,
    } } satisfies BillFnCreateCheckoutResponse,
  },
} satisfies Record<string, { calls: (AuthFnCall | BillFnCall)[]; args?: unknown[]; reply: unknown }>;

const authError = (code: string, details?: Record<string, unknown>, retryable = false): AuthFnErrorEnvelope => ({
  ok: false, error: { code, message: 'Demo failure', retryable, ...(details ? { details } : {}) }, requestId,
});
const billError = (code: string, status: number, details?: Record<string, unknown>): BillFnClientErrorEnvelope => ({
  ok: false, error: { code, message: 'Demo failure', status, retryable: false, ...(details ? { details } : {}) }, meta,
});
type ErrorFixture =
  | { calls: AuthFnCall[]; status: number; reply: AuthFnErrorEnvelope }
  | { calls: BillFnCall[]; status: number; reply: BillFnClientErrorEnvelope };

/** Failures screens have to tell apart, with the calls that return them. Every call can also return `*_NETWORK_ERROR`. */
export const errorFixtures: Record<string, ErrorFixture> = {
  /** A pending second factor is an error envelope; a social redirect reports it in the return URL instead. */
  twoFactorRequired: { calls: ['signInWithPassword'], status: 401, reply: authError('AUTHFN_2FA_REQUIRED', {
    challengeId: 'challenge_demo_1', primaryMethod: 'password', expiresAt: later, availableMethods: ['totp', 'recovery-code'],
  }) },
  twoFactorRequiredAfterCode: { calls: ['verifyOtp'], status: 401, reply: authError('AUTHFN_2FA_REQUIRED', {
    challengeId: 'challenge_demo_1', primaryMethod: 'email-otp', expiresAt: later, availableMethods: ['totp', 'recovery-code'],
  }) },
  invalidCredentials: { calls: ['signInWithPassword'], status: 401, reply: authError('AUTHFN_INVALID_CREDENTIALS') },
  /** From `signUpWithPassword` when it would add a password to an unverified account. */
  emailNotVerified: { calls: ['signInWithPassword', 'signUpWithPassword'], status: 403, reply: authError('AUTHFN_EMAIL_NOT_VERIFIED') },
  /** From `verifyOtp` when a `sign-up` code is for an email that already has an account. */
  accountExists: { calls: ['signUpWithPassword', 'verifyOtp'], status: 409, reply: authError('AUTHFN_CONFLICT') },
  invalidInput: { calls: ['signUpWithPassword', 'completePasswordReset'], status: 400, reply: authError('AUTHFN_VALIDATION_ERROR') },
  otpInvalid: { calls: ['verifyOtp', 'completePasswordReset'], status: 400, reply: authError('AUTHFN_OTP_INVALID') },
  otpExpired: { calls: ['verifyOtp', 'completePasswordReset'], status: 400, reply: authError('AUTHFN_OTP_EXPIRED') },
  otpSpent: { calls: ['verifyOtp', 'completePasswordReset'], status: 409, reply: authError('AUTHFN_OTP_REPLAYED') },
  /** Too many wrong codes, or the optional HTTP limiter, which can refuse any route. */
  rateLimited: {
    calls: [
      'signUpWithPassword', 'signInWithPassword', 'sendOtp', 'verifyOtp', 'startPasswordReset', 'completePasswordReset',
      'startSocialSignIn', 'completeTwoFactorChallenge', 'confirmTwoFactor', 'disableTwoFactor',
    ],
    status: 429, reply: authError('AUTHFN_RATE_LIMITED', { resetAt: later }, true),
  },
  /** A wrong code or verifier. Start the social sign-in again, as for a used or expired code. */
  handoffCodeInvalid: {
    calls: ['exchangeSocialHandoff'], status: 400,
    reply: { ok: false, error: {
      code: 'AUTHFN_OAUTH_STATE_INVALID', message: 'AuthFn request failed (400)', retryable: false, details: { status: 400 },
    }, requestId },
  },
  handoffCodeUsed: {
    calls: ['exchangeSocialHandoff'], status: 409,
    reply: { ok: false, error: {
      code: 'AUTHFN_OAUTH_STATE_REPLAYED', message: 'AuthFn request failed (409)', retryable: false, details: { status: 409 },
    }, requestId },
  },
  /** The client rewrites this call's errors: a fixed message, and `details` keeps `status` and a few fields per code. */
  handoffRateLimited: {
    calls: ['exchangeSocialHandoff'], status: 429,
    reply: { ok: false, error: {
      code: 'AUTHFN_RATE_LIMITED', message: 'AuthFn request failed (429)', retryable: true, details: { status: 429, resetAt: later },
    }, requestId },
  },
  twoFactorInvalidCode: {
    calls: ['completeTwoFactorChallenge', 'confirmTwoFactor', 'disableTwoFactor'], status: 400, reply: authError('AUTHFN_2FA_INVALID_CODE'),
  },
  /** `verifyOtp` returns it only with `requireAccountHolder`. */
  unauthenticated: {
    calls: [
      'getAccountDetails', 'deleteAccount', 'verifyOtp', 'listSessions', 'revokeSession', 'listApiKeys', 'createApiKey',
      'revokeApiKey', 'disconnectSocialAccount', 'enableTwoFactor', 'confirmTwoFactor', 'disableTwoFactor',
    ],
    status: 401, reply: authError('AUTHFN_UNAUTHENTICATED'),
  },
  /** Sign in again, as for `AUTHFN_UNAUTHENTICATED`. */
  sessionRevoked: {
    calls: [
      'listSessions', 'revokeSession', 'listApiKeys', 'createApiKey', 'revokeApiKey', 'disconnectSocialAccount',
      'enableTwoFactor', 'confirmTwoFactor', 'disableTwoFactor',
    ],
    status: 401, reply: authError('AUTHFN_SESSION_REVOKED'),
  },
  sessionExpired: {
    calls: [
      'listSessions', 'revokeSession', 'listApiKeys', 'createApiKey', 'revokeApiKey', 'disconnectSocialAccount',
      'enableTwoFactor', 'confirmTwoFactor', 'disableTwoFactor',
    ],
    status: 401, reply: authError('AUTHFN_SESSION_EXPIRED'),
  },
  csrfInvalid: {
    calls: [
      'signOut', 'revokeSession', 'createApiKey', 'revokeApiKey', 'disconnectSocialAccount', 'deleteAccount',
      'enableTwoFactor', 'confirmTwoFactor', 'disableTwoFactor',
    ],
    status: 403, reply: authError('AUTHFN_CSRF_INVALID'),
  },
  reauthenticationRequired: { calls: ['createApiKey'], status: 403, reply: authError('AUTHFN_REAUTHENTICATION_REQUIRED') },
  /** `getEntitlements` without a signed-in subject; `getCatalog` needs none. */
  subjectRequired: { calls: ['getEntitlements'], status: 400, reply: billError('BILLFN_VALIDATION_ERROR', 400) },
  priceNotEligible: { calls: ['createCheckout', 'changeSubscription'], status: 403, reply: billError('BILLFN_PRICE_NOT_ELIGIBLE', 403) },
  providerUnsupported: { calls: ['restorePurchases'], status: 501, reply: billError('BILLFN_PROVIDER_UNSUPPORTED', 501) },
  /** Retry `verifyCheckout` after the customer pays. */
  checkoutUnpaid: { calls: ['verifyCheckout'], status: 409, reply: billError('BILLFN_CONFLICT', 409, { checkoutStatus: 'pending' }) },
};

type Action<TCall> = { calls: TCall[]; fixture: string } | { unsupported: string };

const BILL_39 = 'No Dodo portal session call (BILL-39).';
const NO_INVOICES = 'No invoice listing or download call.';

/** Every prototype client method, mapped to real calls; `fixture` is its existing `*.fixture.json`. */
export const authfnActions: Record<keyof PrototypeAuthFnClient, Action<AuthFnCall>> = {
  /** Call `getAccountDetails` only when `getSession` returns a session. */
  getAuthPanelData: { calls: ['getSession', 'getAccountDetails'], fixture: 'authfn-auth-panel' },
  /** `exchangeSocialHandoff` is only for the handoff-code flow; an ordinary redirect sets cookies. */
  signIn: { calls: ['startSocialSignIn', 'exchangeSocialHandoff'], fixture: 'authfn-auth-panel' },
  signOut: { calls: ['signOut'], fixture: 'authfn-auth-panel' },
  switchAccount: { unsupported: 'No client call; the app signs out and signs in again.' },
  listApiKeys: { calls: ['listApiKeys'], fixture: 'authfn-api-key-table' },
  createApiKey: { calls: ['createApiKey'], fixture: 'authfn-api-key-table' },
  revokeApiKey: { calls: ['revokeApiKey'], fixture: 'authfn-api-key-table' },
  listSessions: { calls: ['listSessions'], fixture: 'authfn-session-list' },
  revokeSession: { calls: ['revokeSession'], fixture: 'authfn-session-list' },
  getUserProfile: { calls: ['getAccountDetails'], fixture: 'authfn-user-profile-card' },
  updateProfile: { unsupported: 'No client call or server route updates a profile.' },
};

export const billfnActions: Record<keyof PrototypeBillFnClient, Action<BillFnCall>> = {
  /** For a signed-out visitor call only `getCatalog`. */
  listPlans: { calls: ['getCatalog', 'getEntitlements'], fixture: 'billfn-billing-plan-cards' },
  /** New subscribers check out; subscribers change their subscription. */
  selectPlan: { calls: ['createCheckout', 'verifyCheckout', 'changeSubscription'], fixture: 'billfn-billing-plan-cards' },
  getSubscription: { calls: ['getEntitlements', 'getCatalog', 'getUsage'], fixture: 'billfn-subscription-status-panel' },
  cancelSubscription: { calls: ['cancelSubscription', 'resumeSubscription'], fixture: 'billfn-subscription-status-panel' },
  manageSubscription: { unsupported: BILL_39 },
  listInvoices: { unsupported: NO_INVOICES },
  downloadInvoice: { unsupported: NO_INVOICES },
};

/** Screen actions that have no prototype method. */
export const unsupportedActions = {
  passkeys: 'No passkey or WebAuthn call or route.',
  passwordChange: 'No signed-in password change call (AUTH-193).',
};

/** Where a prototype field comes from: `call:path` into that reply, or why it has no source. */
type FieldSources<T> = Record<keyof T, `${AuthFnCall | BillFnCall}:${string}` | { unsupported: string }>;
const NO_SOURCE = { unsupported: 'Not returned by the client.' };
const HOST = { unsupported: 'Host-owned display text.' };
const HOST_PROVIDERS = { unsupported: 'Host-owned list; `getEnvironment` returns only environment-level overrides.' };

export const prototypeFields = {
  AuthPanelData: {
    user: 'getSession:data.session',
    providers: HOST_PROVIDERS,
  } satisfies FieldSources<Patterns.AuthPanelData>,
  AuthPanelUser: {
    id: 'getSession:data.session.actorId',
    name: 'getAccountDetails:data.user.metadata.displayName',
    email: 'getSession:data.session.primaryEmail',
  } satisfies FieldSources<NonNullable<Patterns.AuthPanelData['user']>>,
  AuthPanelProvider: {
    id: HOST_PROVIDERS,
    label: HOST,
    connected: 'getAccountDetails:data.oauthAccounts[].provider',
  } satisfies FieldSources<Patterns.AuthPanelData['providers'][number]>,
  ApiKeyRecord: {
    id: 'listApiKeys:data.keys[].id',
    name: 'listApiKeys:data.keys[].name',
    prefix: NO_SOURCE,
    createdAt: 'listApiKeys:data.keys[].createdAt',
    lastUsedAt: 'listApiKeys:data.keys[].lastUsedAt',
  } satisfies FieldSources<Patterns.ApiKeyRecord>,
  SessionRecord: {
    id: 'listSessions:data.sessions[].id',
    device: NO_SOURCE,
    location: NO_SOURCE,
    current: 'listSessions:data.currentSessionId',
    lastActiveAt: NO_SOURCE,
  } satisfies FieldSources<Patterns.SessionRecord>,
  UserProfileData: {
    id: 'getAccountDetails:data.user.id',
    name: 'getAccountDetails:data.user.metadata.displayName',
    email: 'getAccountDetails:data.user.primaryEmail',
    avatarUrl: NO_SOURCE,
  } satisfies FieldSources<Patterns.UserProfileData>,
  BillingPlanRecord: {
    id: 'getCatalog:data.plans[].planKey',
    name: 'getCatalog:data.plans[].displayName',
    price: 'getCatalog:data.plans[].prices[].amount',
    /** Only while `entitlements.status` is not `inactive`. */
    current: 'getEntitlements:data.entitlements.planKey',
    features: 'getCatalog:data.plans[].features',
  } satisfies FieldSources<Patterns.BillingPlanRecord>,
  SubscriptionStatusData: {
    planName: 'getCatalog:data.plans[].displayName',
    status: 'getEntitlements:data.subscription.status',
    renewalDate: 'getEntitlements:data.subscription.currentPeriodEnd',
  } satisfies FieldSources<Patterns.SubscriptionStatusData>,
  InvoiceRecord: {
    id: { unsupported: NO_INVOICES },
    number: { unsupported: NO_INVOICES },
    amount: { unsupported: NO_INVOICES },
    status: { unsupported: NO_INVOICES },
    issuedAt: { unsupported: NO_INVOICES },
  } satisfies FieldSources<Patterns.InvoiceRecord>,
};
