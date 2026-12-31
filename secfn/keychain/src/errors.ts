/** Why the system's key store did not do what was asked. */
export type KeyStoreReason = 'unavailable' | 'locked' | 'refused' | 'failed';

const messages: Record<KeyStoreReason, string> = {
  unavailable: 'This computer has no key store that can be used.',
  locked: 'The key store is locked or did not answer in time.',
  refused: 'Access to the key store was refused.',
  failed: 'The key store could not do this.',
};

/**
 * The only error this package throws. Its message is fixed text. It never carries a secret, a name, or the message
 * or cause of the native library's error.
 */
export class KeyStoreError extends Error {
  readonly reason: KeyStoreReason;

  constructor(reason: KeyStoreReason, message: string = messages[reason]) {
    super(message);
    this.reason = reason;
  }
}

// On the prototype, as for built-in errors, so that `name` is not an own property of every error.
Object.defineProperty(KeyStoreError.prototype, 'name', { value: 'KeyStoreError', configurable: true, writable: true });
