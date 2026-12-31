import {
  createBillFnSubscriptionSummary,
  type BillFnClient,
  type BillFnSubscriptionSummary,
  type BillFnSubscriptionSummaryState
} from '@billfn/client';
import type { Readable } from 'svelte/store';
import { toReadable } from './readable.js';

export interface BillFnSubscriptionSummaryStore
  extends Readable<BillFnSubscriptionSummaryState>,
    Pick<BillFnSubscriptionSummary, 'refresh' | 'change' | 'clearChange' | 'reset'> {}

/** A Svelte store over `createBillFnSubscriptionSummary`. Call `refresh()` to load it. */
export function createBillFnSubscriptionSummaryStore(client: BillFnClient): BillFnSubscriptionSummaryStore {
  const summary = createBillFnSubscriptionSummary(client);
  const { refresh, change, clearChange, reset } = summary;
  return { ...toReadable(summary), refresh, change, clearChange, reset };
}
