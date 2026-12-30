import { randomUUID } from 'node:crypto';
import { KeyStoreError } from './errors.js';
import { checkName, checkSecret, checkService, checkTimeout, defaultTimeoutMs } from './input.js';
import type { Library, NativeEntry, NativeKeyring } from './library.js';
import type { KeyStore, KeyStoreOptions } from './types.js';

export function createKeyStore(options: KeyStoreOptions, library: Library): KeyStore {
  const { service, timeoutMs = defaultTimeoutMs } = options;
  checkService(service);
  checkTimeout(timeoutMs);

  function entry(native: NativeKeyring, name: string): NativeEntry {
    try {
      return new native.AsyncEntry(service, name, { linux: { store: 'secret-service' } });
    } catch {
      // On Linux this connects to the Secret Service, and does nothing else that can fail.
      throw new KeyStoreError(library.platform === 'linux' ? 'unavailable' : 'failed');
    }
  }

  /** Asks for an entry that cannot be there. This needs a store, writes nothing and opens no window. */
  async function probe(native: NativeKeyring): Promise<void> {
    await entry(native, `secfn-keychain-probe-${randomUUID()}`).getPassword();
  }

  return {
    async available() {
      try {
        await library.run(timeoutMs, (native) => probe(native));
        return { ok: true };
      } catch (error) {
        const reason = error instanceof KeyStoreError ? error.reason : 'failed';
        return { ok: false, reason: reason === 'locked' || reason === 'refused' ? 'locked' : 'unavailable' };
      }
    },
    async get(name) {
      checkName(name);
      return library.run(timeoutMs, async (native) => (await entry(native, name).getPassword()) ?? null);
    },
    async set(name, secret) {
      checkName(name);
      checkSecret(secret, library.platform);
      await library.run(timeoutMs, async (native) => { await entry(native, name).setPassword(secret); });
    },
    async remove(name) {
      checkName(name);
      return library.run(timeoutMs, (native) => entry(native, name).deletePassword());
    },
    async names() {
      return library.run(timeoutMs, async (native, inTime) => {
        // On macOS the library lists nothing, without an error, when there is no keychain.
        await probe(native);
        // The list can open windows. Nobody waits for it any more when the time was over during the probe.
        if (!inTime()) throw new KeyStoreError('locked');
        const found = await native.findCredentialsAsync(service);
        // The library lists the secrets too. Only the names leave this function.
        return [...new Set(found.map(({ account }) => account))].sort();
      });
    },
  };
}
