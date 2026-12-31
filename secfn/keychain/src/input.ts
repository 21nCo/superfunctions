import { KeyStoreError } from './errors.js';

export const defaultTimeoutMs = 60_000;
/** The longest service or name, in UTF-8 bytes. Windows allows 513 bytes for a user name; the others have no limit. */
export const maxLabelBytes = 255;
/** One Windows credential holds 2,560 bytes, and the library stores a string as UTF-16. */
export const maxWindowsSecretLength = 1_280;

// The longest delay a Node timer takes; a longer one would fire at once.
const maxTimeoutMs = 2 ** 31 - 1;
const control = /\p{Cc}/u;
// With the `u` flag this matches only a surrogate without its partner, which no store gives back unchanged.
const loneSurrogate = /\p{Cs}/u;

function checkLabel(kind: 'service' | 'name', value: unknown): void {
  if (typeof value !== 'string' || value === '') throw new KeyStoreError('failed', `The ${kind} must be a text that is not empty.`);
  if (control.test(value) || loneSurrogate.test(value)) {
    throw new KeyStoreError('failed', `The ${kind} contains a character that is not allowed.`);
  }
  if (Buffer.byteLength(value, 'utf8') > maxLabelBytes) {
    throw new KeyStoreError('failed', `The ${kind} is longer than ${maxLabelBytes} bytes.`);
  }
}

export function checkService(service: unknown): void {
  checkLabel('service', service);
  // Windows files an entry as `<name>.<service>`, so with a dot here two services could share one entry. Refused on
  // every system, so that a program does not find out only on Windows.
  if ((service as string).includes('.')) {
    throw new KeyStoreError('failed', 'The service must not contain a dot, because on Windows two services could then share one entry.');
  }
}

export function checkName(name: unknown): void {
  checkLabel('name', name);
}

export function checkSecret(secret: unknown, platform?: NodeJS.Platform): void {
  if (typeof secret !== 'string' || secret === '') throw new KeyStoreError('failed', 'The secret must be a text that is not empty.');
  if (loneSurrogate.test(secret)) throw new KeyStoreError('failed', 'The secret is not valid Unicode text.');
  if (platform === 'win32' && secret.length > maxWindowsSecretLength) {
    throw new KeyStoreError('failed', `The secret is longer than the ${maxWindowsSecretLength} characters one Windows credential holds.`);
  }
}

export function checkTimeout(timeoutMs: unknown): void {
  if (typeof timeoutMs !== 'number' || !(timeoutMs > 0 && timeoutMs <= maxTimeoutMs)) {
    throw new KeyStoreError('failed', `timeoutMs must be a number above 0 and at most ${maxTimeoutMs}.`);
  }
}
