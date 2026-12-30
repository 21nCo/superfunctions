import { KeyStoreError, type KeyStoreReason } from './errors.js';
import { checkName, checkSecret } from './input.js';
import type { KeyStore } from './types.js';

export type KeyStoreOperation = 'available' | 'get' | 'set' | 'remove' | 'names';

export interface MemoryKeyStoreOptions {
  /** What the store holds at the start. */
  entries?: Record<string, string>;
  /** Called before every operation. A reason makes that operation fail with it. */
  fail?: (operation: KeyStoreOperation, name?: string) => KeyStoreReason | undefined;
}

/** A key store in memory, for tests of programs that use `openKeyStore`. */
export function createMemoryKeyStore({ entries = {}, fail }: MemoryKeyStoreOptions = {}): KeyStore {
  const stored = new Map<string, string>();
  for (const [name, secret] of Object.entries(entries)) {
    checkName(name);
    checkSecret(secret);
    stored.set(name, secret);
  }
  const before = (...call: [operation: KeyStoreOperation, name?: string]) => {
    const reason = fail?.(...call);
    if (reason) throw new KeyStoreError(reason);
  };
  return {
    async available() {
      const reason = fail?.('available');
      if (!reason) return { ok: true };
      return { ok: false, reason: reason === 'locked' || reason === 'refused' ? 'locked' : 'unavailable' };
    },
    async get(name) {
      checkName(name);
      before('get', name);
      return stored.get(name) ?? null;
    },
    async set(name, secret) {
      checkName(name);
      checkSecret(secret);
      before('set', name);
      stored.set(name, secret);
    },
    async remove(name) {
      checkName(name);
      before('remove', name);
      return stored.delete(name);
    },
    async names() {
      before('names');
      return [...stored.keys()].sort();
    },
  };
}
