export interface KeyStoreOptions {
  /**
   * The name the entries are filed under in the system's key store. The person sees it there.
   * It must not contain a dot, on any system: on Windows two services could then share one entry.
   */
  service: string;
  /** How long one call may take, in milliseconds, before it answers `locked`. Default: 60 seconds. */
  timeoutMs?: number;
}

export type KeyStoreState = { ok: true } | { ok: false; reason: 'unavailable' | 'locked' };

export interface KeyStore {
  /** Whether there is a store to use. Never writes and never throws. */
  available(): Promise<KeyStoreState>;
  /** The secret, or `null` when there is none under this name. */
  get(name: string): Promise<string | null>;
  /** Stores the secret and replaces the one that was there. */
  set(name: string, secret: string): Promise<void>;
  /** `true` when an entry was removed, `false` when there was none. */
  remove(name: string): Promise<boolean>;
  /** The names of this service's entries, sorted. */
  names(): Promise<string[]>;
}
