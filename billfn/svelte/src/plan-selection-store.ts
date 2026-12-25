import {
  createBillFnPlanSelection,
  type BillFnClient,
  type BillFnPlanSelection,
  type BillFnPlanSelectionOptions,
  type BillFnPlanSelectionState
} from '@billfn/client';
import { readable, type Readable } from 'svelte/store';

export interface BillFnPlanSelectionStore
  extends Readable<BillFnPlanSelectionState>, Pick<BillFnPlanSelection, 'refresh' | 'select' | 'clear'> {}

/** A Svelte store over `createBillFnPlanSelection`. Call `refresh()` to load it. */
export function createBillFnPlanSelectionStore(
  client: BillFnClient,
  options?: BillFnPlanSelectionOptions
): BillFnPlanSelectionStore {
  const { getState, subscribe, refresh, select, clear } = createBillFnPlanSelection(client, options);
  const store = readable(getState(), (set) => {
    set(getState());
    return subscribe(set);
  });
  return { subscribe: store.subscribe, refresh, select, clear };
}
