import { Library } from './library.js';
import { createKeyStore } from './store.js';
import type { KeyStore, KeyStoreOptions } from './types.js';

export { KeyStoreError, type KeyStoreReason } from './errors.js';
export type { KeyStore, KeyStoreOptions, KeyStoreState } from './types.js';

// One for the whole process: the system shows one window at a time, whatever the service.
const library = new Library(process.platform, () => import('@napi-rs/keyring'));

/** Opens the entries of one service in the system's key store. Nothing is loaded before the first call. */
export function openKeyStore(options: KeyStoreOptions): KeyStore {
  return createKeyStore(options, library);
}
