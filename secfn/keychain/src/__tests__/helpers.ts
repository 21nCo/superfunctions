import { Library, type NativeKeyring } from '../library.js';
import { createKeyStore } from '../store.js';

/** A made-up library over a map, which counts its calls and can be told to fail, to wait or to hang. */
export function fakeKeyring(platform: NodeJS.Platform = 'darwin') {
  const entries = new Map<string, string>();
  const state = {
    entries,
    /** Every call that reached the library, such as `get a-name`. */
    calls: [] as string[],
    options: [] as unknown[],
    loads: 0,
    running: 0,
    mostAtOnce: 0,
    /** Runs inside a call, before it does its work. */
    during: undefined as ((operation: string) => Promise<void> | void) | undefined,
    construct: undefined as (() => void) | undefined,
  };
  async function call<T>(operation: string, work: () => T): Promise<T> {
    state.calls.push(operation);
    state.running += 1;
    state.mostAtOnce = Math.max(state.mostAtOnce, state.running);
    try {
      await Promise.resolve();
      await state.during?.(operation);
      return work();
    } finally {
      state.running -= 1;
    }
  }
  const id = (service: string, name: string) => JSON.stringify([service, name]);
  const native: NativeKeyring = {
    AsyncEntry: class {
      constructor(private readonly service: string, private readonly name: string, options: unknown) {
        state.options.push(options);
        state.construct?.();
      }
      getPassword() {
        return call(`get ${this.name}`, () => entries.get(id(this.service, this.name)) ?? null);
      }
      setPassword(secret: string) {
        return call(`set ${this.name}`, () => { entries.set(id(this.service, this.name), secret); });
      }
      deletePassword() {
        return call(`remove ${this.name}`, () => entries.delete(id(this.service, this.name)));
      }
    },
    findCredentialsAsync: (service) => call('list', () => [...entries].flatMap(([key, password]) => {
      const [owner, account] = JSON.parse(key) as [string, string];
      return owner === service ? [{ account, password }] : [];
    })),
  };
  const library = new Library(platform, async () => {
    state.loads += 1;
    return native;
  });
  return {
    ...state,
    state,
    library,
    open: (options: { service?: string; timeoutMs?: number } = {}) => createKeyStore({ service: 'test-service', ...options }, library),
  };
}

/** An error as the library throws it: a fixed code, and the reason as text here and in its cause. */
export function libraryError(prefix: string, text: string): Error {
  const cause = Object.assign(new Error(text), { code: 'GenericFailure' });
  return Object.assign(new Error(`${prefix}: ${text}`, { cause }), { code: 'GenericFailure' });
}
