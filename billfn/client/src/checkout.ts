import type { BillFnCreateCheckoutResponseData, BillFnVerifyCheckoutResponseData } from '@billfn/core';
import { err, type Envelope } from '@superfunctions/envelope';
import { createModelState, invalidResponse } from './state.js';
import type { BillFnClient, BillFnClientErrorEnvelope } from './types.js';

const ADDRESS_FIELDS = ['country', 'state', 'city', 'street', 'zipcode'] as const;
const CONTACT_FIELDS = ['email', 'name', ...ADDRESS_FIELDS] as const;

export type BillFnBillingContactField = (typeof CONTACT_FIELDS)[number];
export type BillFnBillingContact = Partial<Record<BillFnBillingContactField, string>>;
export type BillFnBillingContactErrors = Partial<Record<BillFnBillingContactField, 'missing' | 'invalid'>>;

/**
 * - `contact_required`: `contactErrors` names the fields to correct; nothing was sent.
 * - `launching`: the checkout is being created.
 * - `ready`: the checkout exists; the host opens its `checkoutUrl` or runs its `clientAction`.
 * - `duplicate`: refused, because this model already has a checkout or an unsettled return, or because the server
 *   answered `BILLFN_CHECKOUT_NOT_AVAILABLE`. With `checkout.singleOpenCheckout` enabled, a second Dodo checkout
 *   request while the account has a reservation returns HTTP 409 with that code, the reserved checkout ID,
 *   and its link when available. Check entitlements before launching and use `changeSubscription` for an
 *   existing recurring subscription.
 * - `failed`: the checkout was not created; `checkout` holds the error envelope.
 */
export type BillFnCheckoutLaunchStatus = 'idle' | 'contact_required' | 'launching' | 'ready' | 'duplicate' | 'failed';

/**
 * - `succeeded`: paid.
 * - `pending`: not paid or not confirmed yet; verify again later.
 * - `stale`: the checkout expired, is unknown, or was paid but the account has no access now.
 * - `failed`: the payment failed.
 * - `unverified`: the check itself failed, so the payment's outcome is unknown; `verification` holds the error envelope.
 */
export type BillFnCheckoutReturnStatus =
  | 'idle' | 'verifying' | 'succeeded' | 'pending' | 'stale' | 'failed' | 'unverified';

export interface BillFnCheckoutState {
  /** A copy: only `setContact` changes what a launch sends. */
  contact: Readonly<BillFnBillingContact>;
  /** Set by a launch with an incomplete contact, and kept current by `setContact` until it is complete. */
  contactErrors: Readonly<BillFnBillingContactErrors>;
  launchStatus: BillFnCheckoutLaunchStatus;
  /** The open checkout, or the envelope of the launch that was refused or failed. */
  checkout: Envelope<BillFnCreateCheckoutResponseData> | null;
  returnStatus: BillFnCheckoutReturnStatus;
  /** The last `verifyCheckout` response. */
  verification: Envelope<BillFnVerifyCheckoutResponseData> | null;
}

export interface BillFnCheckoutOptions {
  /** The contact fields to ask for before a launch. By default none: the server or the provider supplies the contact. */
  requiredContact?: readonly BillFnBillingContactField[];
}

export type BillFnCheckoutLaunchInput = Omit<Parameters<BillFnClient['createCheckout']>[0], 'customer'>;
export type BillFnCheckoutReturnInput = Parameters<BillFnClient['verifyCheckout']>[0];

export interface BillFnCheckout {
  getState(): BillFnCheckoutState;
  /** Calls the listener on every state change; returns the unsubscribe function. */
  subscribe(listener: (state: BillFnCheckoutState) => void): () => void;
  /** Merges fields into the contact, which stays in memory until a launch sends it. */
  setContact(change: BillFnBillingContact): void;
  /**
   * Creates a checkout with the entered contact. The host navigates: open the checkout only when the result is ok.
   *
   * It sends nothing and returns `BILLFN_CHECKOUT_NOT_AVAILABLE` while a checkout is being created, is open, or has a
   * return that is not settled, so a second click cannot open a second payment. Each return blocks until the
   * latest verification of that same checkout settles it. This covers one model: it does not see a checkout from another tab
   * or before a page reload. `reset()` gives up the open checkout and the unsettled returns.
   */
  launch(input: BillFnCheckoutLaunchInput): Promise<Envelope<BillFnCreateCheckoutResponseData>>;
  /**
   * Verifies a checkout the customer returned from, also on a page that did not launch it. When calls overlap, only
   * the latest one sets `returnStatus` and `verification`; an earlier one for another checkout can still release that
   * checkout for the next launch.
   */
  verifyReturn(input: BillFnCheckoutReturnInput): Promise<Envelope<BillFnVerifyCheckoutResponseData>>;
  /** Forgets the contact, the checkout and the return, for example when the account changes. Late replies are ignored. */
  reset(): void;
}

/** New objects on every call, so that no contact is shared between models or survives a reset. */
function createInitialState(): BillFnCheckoutState {
  return {
    contact: {}, contactErrors: {}, launchStatus: 'idle', checkout: null, returnStatus: 'idle', verification: null
  };
}

/** Billing-contact, checkout-launch and checkout-return state and actions over a client, for any UI framework. */
export function createBillFnCheckout(
  client: Pick<BillFnClient, 'createCheckout' | 'verifyCheckout'>,
  options: BillFnCheckoutOptions = {}
): BillFnCheckout {
  const { getState, subscribe, update } = createModelState(createInitialState());
  const requiredContact = options.requiredContact ?? [];
  // Never handed out: a host that writes into a snapshot must not change what a launch sends.
  let contact: BillFnBillingContact = {};
  // The launch guard, also never handed out: writing into a snapshot must not let a second launch through.
  let launching = false;
  let held: { checkoutSessionId: string; checkout: Envelope<BillFnCreateCheckoutResponseData> } | null = null;
  let resets = 0;
  let latestReturn = 0;
  // The checkouts whose return is not settled, each with its latest verification: an earlier one may be out of date, so
  // it settles nothing. `returnStatus` shows only the latest verification of all.
  const unsettledReturns = new Map<string, number>();

  return {
    getState,
    subscribe,
    setContact(change) {
      contact = { ...contact, ...change };
      if (getState().launchStatus !== 'contact_required') return update({ contact: { ...contact } });
      const contactErrors = findContactErrors(contact, requiredContact);
      const launchStatus = hasErrors(contactErrors) ? 'contact_required' : 'idle';
      update({ contact: { ...contact }, contactErrors, launchStatus });
    },
    async launch(input) {
      if (launching) return checkoutOpen();
      if (held || unsettledReturns.size > 0) {
        const refusal = checkoutOpen();
        update({ launchStatus: 'duplicate', checkout: held ? held.checkout : refusal });
        return refusal;
      }
      const contactErrors = findContactErrors(contact, requiredContact);
      if (hasErrors(contactErrors)) {
        update({ contactErrors, launchStatus: 'contact_required', checkout: null });
        return err({
          code: 'BILLFN_CONTACT_REQUIRED',
          message: 'The billing contact is incomplete',
          status: 400,
          retryable: false,
          details: { fields: contactErrors }
        });
      }
      const startedAt = resets;
      // Built before the update: a subscriber can change the contact or reset the model during it.
      const request = { ...input, customer: toCustomer(contact) };
      launching = true;
      update({ contactErrors, launchStatus: 'launching', checkout: null, returnStatus: 'idle', verification: null });
      if (startedAt !== resets) return checkoutReset();
      const reply = await settle(() => client.createCheckout(request));
      // A reset may mean another account: its host must not open this checkout.
      if (startedAt !== resets) return checkoutReset();
      launching = false;
      const checkout = toUsableCheckout(reply);
      if (checkout.ok) held = { checkoutSessionId: checkout.data.checkoutSession.checkoutSessionId, checkout };
      const refused = !checkout.ok && checkout.error.code === 'BILLFN_CHECKOUT_NOT_AVAILABLE';
      update({ checkout, launchStatus: checkout.ok ? 'ready' : refused ? 'duplicate' : 'failed' });
      return checkout;
    },
    async verifyReturn(input) {
      const returnId = ++latestReturn;
      const startedAt = resets;
      const { checkoutSessionId } = input;
      unsettledReturns.set(checkoutSessionId, returnId);
      update({ returnStatus: 'verifying' });
      // A subscriber can reset the model during the update: the checkout is then given up, so nothing is sent.
      if (startedAt !== resets) return checkoutReset();
      const reply = await settle(() => client.verifyCheckout(input));
      const verification = reply.ok && !reply.data?.checkoutSession?.status ? invalidResponse('verification') : reply;
      if (startedAt !== resets) return verification;
      const returnStatus = toReturnStatus(verification);
      const settled = returnStatus !== 'pending' && returnStatus !== 'unverified'
        && unsettledReturns.get(checkoutSessionId) === returnId;
      if (settled) unsettledReturns.delete(checkoutSessionId);
      // A settled return closes its own open checkout, or clears a refusal that no other return still causes.
      const freed = settled && (held
        ? held.checkoutSessionId === checkoutSessionId
        : unsettledReturns.size === 0 && getState().launchStatus === 'duplicate');
      if (freed) held = null;
      // Also when a check of another checkout overtook this one: the state then keeps showing that later return.
      const shown = returnId === latestReturn;
      if (shown || freed) {
        update({
          ...(shown ? { returnStatus, verification } : {}),
          ...(freed ? { launchStatus: 'idle', checkout: null } : {})
        });
      }
      return verification;
    },
    reset() {
      resets += 1;
      launching = false;
      held = null;
      unsettledReturns.clear();
      contact = {};
      update(createInitialState());
    }
  };
}

function findContactErrors(
  contact: BillFnBillingContact,
  required: readonly BillFnBillingContactField[]
): BillFnBillingContactErrors {
  const errors: BillFnBillingContactErrors = {};
  // Providers drop an address without its country.
  const hasAddress = ADDRESS_FIELDS.some((field) => contact[field]?.trim());
  for (const field of CONTACT_FIELDS) {
    const value = contact[field]?.trim();
    if (!value && (required.includes(field) || (field === 'country' && hasAddress))) errors[field] = 'missing';
    if (value && field === 'email' && !/^[^\s@]+@[^\s@]+$/.test(value)) errors.email = 'invalid';
  }
  return errors;
}

function hasErrors(errors: BillFnBillingContactErrors): boolean {
  return Object.keys(errors).length > 0;
}

/** Undefined without any value: even an empty `customer` would replace the contact the server resolves. */
function toCustomer(contact: BillFnBillingContact): Parameters<BillFnClient['createCheckout']>[0]['customer'] {
  const pick = (fields: readonly BillFnBillingContactField[]) =>
    Object.fromEntries(fields.flatMap((field) => {
      const value = contact[field]?.trim();
      return value ? [[field, value]] : [];
    }));
  const billing = pick(ADDRESS_FIELDS);
  const customer = { ...pick(['email', 'name']), ...(Object.keys(billing).length > 0 ? { billing } : {}) };
  return Object.keys(customer).length > 0 ? customer : undefined;
}

/** A client that throws must not leave a launch or a return unsettled. */
async function settle<T>(request: () => Promise<Envelope<T>>): Promise<Envelope<T>> {
  try {
    return await request();
  } catch (error) {
    return err({
      code: 'BILLFN_NETWORK_ERROR',
      message: error instanceof Error ? error.message : 'BillFn request failed before a response was received',
      status: 503,
      retryable: true
    });
  }
}

function toUsableCheckout(reply: Envelope<BillFnCreateCheckoutResponseData>): Envelope<BillFnCreateCheckoutResponseData> {
  if (!reply.ok) return reply;
  const session = reply.data?.checkoutSession;
  if (!session?.checkoutSessionId) return invalidResponse('checkout');
  // A provider can answer without a page or an action to open; as `ready` it would only block the next launch. A
  // `pending` one still counts as open: its payment may be in progress, and a new launch could charge twice.
  const canOpen = session.status !== 'requires_action' || session.checkoutUrl || session.clientAction;
  if (session.status !== 'failed' && session.status !== 'expired' && canOpen) return reply;
  return err({
    code: 'BILLFN_PROVIDER_ERROR',
    message: 'The provider did not open the checkout',
    status: 502,
    retryable: true,
    details: { checkoutStatus: session.status }
  });
}

function toReturnStatus(verification: Envelope<BillFnVerifyCheckoutResponseData>): BillFnCheckoutReturnStatus {
  if (!verification.ok) {
    // Providers report a checkout without a finished payment as a conflict with this detail.
    if (verification.error.details?.checkoutStatus === 'pending') return 'pending';
    // Core uses the same code when the plan left the catalog or the provider returned no transaction; the checkout may
    // then be paid. Only the message tells them apart, so any other wording stays unverified and blocks a new launch.
    const { code, message } = verification.error;
    return code === 'BILLFN_NOT_FOUND' && message === 'Checkout session not found' ? 'stale' : 'unverified';
  }
  const { checkoutSession, subscription, entitlements } = verification.data;
  switch (checkoutSession.status) {
    case 'succeeded':
      // An old return link: the purchase was paid once, but has ended or was refunded.
      return entitlements?.status === 'inactive' ? 'stale' : 'succeeded';
    case 'failed':
      // Apple reports a paid subscription that has since expired as a failed checkout.
      return subscription?.status === 'expired' ? 'stale' : 'failed';
    case 'expired':
      return 'stale';
    default:
      return 'pending';
  }
}

function checkoutReset(): BillFnClientErrorEnvelope {
  return err({ code: 'BILLFN_CHECKOUT_RESET', message: 'The checkout was reset', status: 409, retryable: false });
}

function checkoutOpen(): BillFnClientErrorEnvelope {
  return err({
    code: 'BILLFN_CHECKOUT_NOT_AVAILABLE',
    message: 'Another checkout is still open',
    status: 409,
    retryable: false,
    details: { reason: 'checkout_open' }
  });
}
