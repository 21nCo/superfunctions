import type { AuthFnRuntimeConfig } from '../types.js';

/** Whether the database says it can save several changes as one step. Starting one can still fail. */
export function supportsTransactions({ database }: Pick<AuthFnRuntimeConfig, 'database'>): boolean {
  return database.capabilities?.transactions?.supported === true;
}
