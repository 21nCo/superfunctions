import {
  createBillFnPlanSelection,
  type BillFnClient,
  type BillFnPlanSelection,
  type BillFnPlanSelectionOptions,
  type BillFnPlanSelectionState
} from '@billfn/client';
import type { Readable } from 'svelte/store';
import { toReadable } from './readable.js';

export interface BillFnPlanSelectionStore
  extends Readable<BillFnPlanSelectionState>, Pick<BillFnPlanSelection, 'refresh' | 'select' | 'clear'> {}

/** A Svelte store over `createBillFnPlanSelection`. Call `refresh()` to load it. */
export function createBillFnPlanSelectionStore(
  client: BillFnClient,
  options?: BillFnPlanSelectionOptions
): BillFnPlanSelectionStore {
  const selection = createBillFnPlanSelection(client, options);
  const { refresh, select, clear } = selection;
  return { ...toReadable(selection), refresh, select, clear };
}
