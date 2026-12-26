import {
  createBillFnCheckout,
  type BillFnCheckout,
  type BillFnCheckoutOptions,
  type BillFnCheckoutState,
  type BillFnClient
} from '@billfn/client';
import type { Readable } from 'svelte/store';
import { toReadable } from './readable.js';

export interface BillFnCheckoutStore
  extends Readable<BillFnCheckoutState>, Pick<BillFnCheckout, 'setContact' | 'launch' | 'verifyReturn' | 'reset'> {}

/** A Svelte store over `createBillFnCheckout`. The host opens the checkout and calls `verifyReturn` on the way back. */
export function createBillFnCheckoutStore(client: BillFnClient, options?: BillFnCheckoutOptions): BillFnCheckoutStore {
  const checkout = createBillFnCheckout(client, options);
  const { setContact, launch, verifyReturn, reset } = checkout;
  return { ...toReadable(checkout), setContact, launch, verifyReturn, reset };
}
