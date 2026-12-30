import { KeyStoreError, type KeyStoreReason } from './errors.js';

/** The part of `@napi-rs/keyring` this package uses. */
export interface NativeKeyring {
  AsyncEntry: new (service: string, name: string, options: { linux: { store: 'secret-service' } }) => NativeEntry;
  findCredentialsAsync(service: string): Promise<{ account: string }[]>;
}

export interface NativeEntry {
  getPassword(): Promise<string | null | undefined>;
  setPassword(secret: string): Promise<void>;
  deletePassword(): Promise<boolean>;
}

/**
 * The library reports every failure with the same code, so its fixed texts are the only way to tell failures apart.
 * They come from macOS (`SecCopyErrorMessageString`) and from the Rust crates behind `@napi-rs/keyring` 2.1. A text
 * that is not here, or that stands for more than one situation, is `failed`. In particular macOS -25293 is reported
 * for a wrong password, for a locked keychain and for an entry of another program, and -25308 for each of the last
 * two when no window can be shown. A refusal while macOS replaces an entry is lost in the library: it then tries to add
 * the entry and reports only that it already exists.
 *
 * `package.json` names one exact version of the library, because another one can change these texts. Check them, and
 * what `null` and `false` stand for, before moving to a newer version.
 */
const reasons = new Map<string, KeyStoreReason>([
  // macOS
  ['User canceled the operation.', 'refused'], // -128
  ['A default keychain could not be found.', 'unavailable'], // -25307
  ['No keychain is available. You may need to restart your computer.', 'unavailable'], // -25291
  ['The specified keychain could not be found.', 'unavailable'], // -25294
  ['The specified keychain is not a valid keychain file.', 'unavailable'], // -25295
  // Windows: a sign-in without a credential store, such as a network sign-in
  ['Windows ERROR_NO_SUCH_LOGON_SESSION', 'unavailable'],
  // Linux
  ['Secret Service: unlock prompt was dismissed', 'refused'],
  ['Secret Service: object locked', 'locked'],
  ['No DBus session or Secret Service provider found', 'unavailable'],
  // Linux, names() only: it uses another crate
  ['SS error: prompt dismissed', 'refused'],
  ['SS Error: object locked', 'locked'],
  ['no secret service provider or dbus session found', 'unavailable'],
]);

const lockedErrorName = 'org.freedesktop.Secret.Error.IsLocked';

/** The reason behind a library error. Nothing else of that error leaves this function. */
export function reasonOf(error: unknown): KeyStoreReason {
  try {
    let current = error;
    for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
      const text = current.message;
      for (const [known, reason] of reasons) {
        if (text === known || text.endsWith(`: ${known}`)) return reason;
      }
      if (text.includes(lockedErrorName)) return 'locked';
      current = current.cause;
    }
  } catch {
    // An error whose properties cannot be read says nothing.
  }
  return 'failed';
}

/** One turn with the native library. `inTime` turns false when the caller has already been told `locked`. */
type Call<T> = (native: NativeKeyring, inTime: () => boolean) => Promise<T>;

/**
 * Loads the native library at the first call and passes one call at a time to it. A call that waits for an answer
 * from the person cannot be stopped. So after its time is over, every call answers `locked` until it has ended.
 */
export class Library {
  #native: Promise<NativeKeyring> | undefined;
  #turn: Promise<void> = Promise.resolve();
  #overdue = false;

  constructor(
    readonly platform: NodeJS.Platform,
    private readonly load: () => Promise<NativeKeyring>,
  ) {}

  async run<T>(timeoutMs: number, call: Call<T>): Promise<T> {
    if (this.#overdue) throw new KeyStoreError('locked');
    const before = this.#turn;
    let next!: () => void;
    this.#turn = new Promise((resolve) => { next = resolve; });
    try {
      await before;
      if (this.#overdue) throw new KeyStoreError('locked');
      return await this.#limited(timeoutMs, call, await this.#loaded());
    } finally {
      next();
    }
  }

  async #loaded(): Promise<NativeKeyring> {
    if (!['darwin', 'linux', 'win32'].includes(this.platform)) throw new KeyStoreError('unavailable');
    try {
      return await (this.#native ??= this.load());
    } catch {
      throw new KeyStoreError('unavailable');
    }
  }

  #limited<T>(timeoutMs: number, call: Call<T>, native: NativeKeyring): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#overdue = true;
        reject(new KeyStoreError('locked'));
      }, timeoutMs);
      const ended = () => {
        clearTimeout(timer);
        this.#overdue = false;
      };
      // After a time-out the promise is settled, so a late value or error is dropped here.
      (async () => call(native, () => !this.#overdue))().then(
        (value) => { ended(); resolve(value); },
        (error: unknown) => {
          ended();
          reject(error instanceof KeyStoreError ? error : new KeyStoreError(reasonOf(error)));
        },
      );
    });
  }
}
