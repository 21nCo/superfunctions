import { webcrypto } from 'node:crypto';
import type { AuthFnApiKeyRecord } from '../types.js';

/**
 * Marks a reservation of AuthFn's quota step, so that BillFn's ID in it is encrypted before anybody gets it. It is on
 * the reservation itself: a step that passes that object on, or a spread of it, keeps it.
 * @internal
 */
export const QUOTA_HOLD = Symbol.for('authfn.apiKeyAdmission.quotaHold');

const PREFIX = 'authfn_usage_v1.';
const PURPOSE = 'authfn:api-key-usage-handle:v1';
const MAX_LENGTH = 256;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

type HandleKey = Pick<AuthFnApiKeyRecord, 'id' | 'userId' | 'externalIdentity' | 'secretHash'>;

/**
 * The cipher of a handle: AES-256-GCM of Web Crypto, with a random 96-bit nonce for each handle. The key comes from the
 * API key's stored hash through HKDF-SHA-256 with a fixed purpose, so the hash itself is never a cipher key. The
 * purpose, the API key's ID, its owner and its tenant are authenticated too: a key that is moved leaves its holds behind.
 * `AesGcmTokenCipher` of `@superfunctions/oauth-storage` authenticates nothing but its text. A handle is the prefix, then nonce, ciphertext and tag in base64url.
 *
 * It is encrypted and not only signed: who has an API key's secret can work out its stored hash, and could sign
 * BillFn's ID from the handle of another key again for their own.
 */
async function cipherOf({ id, userId, externalIdentity, secretHash }: HandleKey) {
  const bytes = (text: string) => new TextEncoder().encode(text);
  const material = await webcrypto.subtle.importKey('raw', bytes(secretHash), 'HKDF', false, ['deriveKey']);
  const key = await webcrypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: bytes(PURPOSE) },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
  const additionalData = bytes(JSON.stringify([PURPOSE, id, userId ?? null, externalIdentity ?? null]));
  return { key, algorithm: (iv: Uint8Array<ArrayBuffer>) => ({ name: 'AES-GCM', iv, additionalData }) };
}

/**
 * Turns BillFn's reservation ID into the handle that only this API key opens.
 * @internal
 */
export async function sealUsageHandle(apiKey: HandleKey, reservationId: string): Promise<string> {
  const { key, algorithm } = await cipherOf(apiKey);
  const nonce = webcrypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = await webcrypto.subtle.encrypt(algorithm(nonce), key, new TextEncoder().encode(reservationId));
  const handle = PREFIX + Buffer.concat([nonce, new Uint8Array(sealed)]).toString('base64url');
  if (handle.length > MAX_LENGTH) throw new TypeError('The reservation ID is too long for a handle');
  return handle;
}

/**
 * BillFn's reservation ID, or null for anything but an unchanged handle of this API key.
 * @internal
 */
export async function openUsageHandle(apiKey: HandleKey, handle: unknown): Promise<string | null> {
  if (typeof handle !== 'string' || handle.length > MAX_LENGTH || !handle.startsWith(PREFIX)) return null;
  const text = handle.slice(PREFIX.length);
  const sealed = new Uint8Array(Buffer.from(text, 'base64url'));
  // Decoding skips what is no base64url, so only the one spelling of these bytes counts.
  if (sealed.length <= NONCE_BYTES + TAG_BYTES || Buffer.from(sealed).toString('base64url') !== text) return null;
  // Outside the catch: a platform that cannot do this is a failure, not a wrong handle.
  const { key, algorithm } = await cipherOf(apiKey);
  try {
    const id = await webcrypto.subtle.decrypt(algorithm(sealed.slice(0, NONCE_BYTES)), key, sealed.slice(NONCE_BYTES));
    return new TextDecoder().decode(id);
  } catch {
    return null;
  }
}
