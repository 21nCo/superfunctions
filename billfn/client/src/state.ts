import type { BillFnCatalog, BillFnPlanDefinition, BillFnSubscription } from '@billfn/core';
import { err, type Envelope } from '@superfunctions/envelope';
import type { BillFnClientErrorEnvelope } from './types.js';

// What the framework-neutral models share. The package does not export this file.

/** The state container behind each model. */
export function createModelState<T extends object>(initial: T) {
  const listeners = new Set<(state: T) => void>();
  let state = initial;
  return {
    getState: () => state,
    subscribe(listener: (state: T) => void): () => void {
      // A wrapper per subscription, so one listener subscribed twice unsubscribes independently.
      const entry = (next: T) => listener(next);
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
      };
    },
    update(change: Partial<T>): void {
      state = { ...state, ...change };
      for (const listener of [...listeners]) listener(state);
    }
  };
}

/** For a success reply that lacks its data. */
export function invalidResponse(resource: string): BillFnClientErrorEnvelope {
  return err({
    code: 'BILLFN_INVALID_RESPONSE',
    message: `BillFn returned an unusable ${resource} response`,
    status: 500,
    retryable: false
  });
}

/** A client that throws must not leave a request of a model unsettled. */
export async function settle<T>(request: () => Promise<Envelope<T>>): Promise<Envelope<T>> {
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

/** A success reply can still lack its data; it must become an error envelope, not leave a refresh unsettled. */
export function toUsableCatalog(reply: Envelope<BillFnCatalog>): Envelope<BillFnCatalog> {
  if (!reply.ok) return reply;
  const plans = reply.data?.plans;
  const usable = Array.isArray(plans)
    && plans.every((plan) => Array.isArray(plan?.prices) && plan.prices.every((price) => price !== null));
  return usable ? reply : invalidResponse('catalog');
}

/** Identifies a subject by its query, whatever order its fields are in. */
export function toSubjectKey(query: Record<string, string>): string {
  return JSON.stringify(Object.keys(query).sort().map((key) => [key, query[key]]));
}

/**
 * Whether a subscription record is a one-time purchase. As in BillFn core, the kind recorded on the purchase wins over
 * the catalog's. An older purchase whose price left the catalog has neither: it is a one-time purchase if it does not
 * renew and has no period end.
 */
export function isOneTimePurchase(plans: BillFnPlanDefinition[], subscription: BillFnSubscription): boolean {
  const recordedKind = subscription.metadata?.billfnPriceKind;
  const kind = recordedKind === 'one_time' || recordedKind === 'subscription'
    ? recordedKind
    : plans
      .find((plan) => plan.planKey === subscription.planKey)
      ?.prices.find((price) => price.priceId === subscription.priceId && price.provider === subscription.provider)?.kind;
  return kind ? kind === 'one_time' : subscription.autoRenew === false && !subscription.currentPeriodEnd;
}
