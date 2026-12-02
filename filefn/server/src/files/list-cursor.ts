/**
 * Sealed list continuations (FILE-99). When a list request stops on a row the
 * caller can't list (a custom authorizer denied it, or the store matched it
 * but FileFn's read rules don't), the next request must resume after that row
 * without the cursor naming it. The continuation carries the row's keyset
 * position `(updatedAt, fileId)` encrypted and authenticated with AES-256-GCM
 * under a key derived from the host's `listCursorKey`, bound to the caller's
 * tenant and principal. Web Crypto only, so it runs on Node and Workers.
 */

import { webcrypto as nodeWebCrypto } from 'node:crypto';

/**
 * The runtime's Web Crypto: the global one (Node 19+, Workers, Bun, Deno), or
 * `node:crypto`'s on Node 18, where `globalThis.crypto` is absent by default.
 * FileFn imports `node:crypto` elsewhere already (`ids.ts`), so Workers need
 * `nodejs_compat` either way.
 */
function webCrypto(): typeof globalThis.crypto {
  return globalThis.crypto ?? (nodeWebCrypto as unknown as typeof globalThis.crypto);
}

/** A host secret of at least `MIN_LIST_CURSOR_KEY_BYTES` bytes (a string counts its UTF-8 bytes). */
export type ListCursorKey = string | Uint8Array;

export const MIN_LIST_CURSOR_KEY_BYTES = 32;

/** Marks a sealed continuation; tuple cursors are base64url JSON and never contain `.`. */
const SEALED_PREFIX = 'lc1.';
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Longest sealed cursor accepted: a 256-character file ID and a 64-character timestamp, JSON-escaped, sealed. */
const MAX_SEALED_LENGTH = 2_048;
const HKDF_INFO = 'filefn list cursor v1';

export interface SealedPosition {
  updatedAt: string;
  fileId: string;
}

export interface ListCursorSealer {
  /** Seals `position` for the caller `binding` names. */
  seal(position: SealedPosition, binding: string): Promise<string>;
  /** The position `cursor` seals for `binding`, or null when it is not a sealed cursor this key made for that caller. */
  open(cursor: string, binding: string): Promise<SealedPosition | null>;
}

export function isSealedListCursor(cursor: string): boolean {
  return cursor.startsWith(SEALED_PREFIX);
}

function keyBytes(key: ListCursorKey): Uint8Array<ArrayBuffer> {
  if (typeof key === 'string') return new TextEncoder().encode(key);
  // A copy, so a host reusing its buffer can't change the key later.
  if (key instanceof Uint8Array) return new Uint8Array(key);
  throw new TypeError('listCursorKey must be a string or a Uint8Array');
}

export function createListCursorSealer(key: ListCursorKey): ListCursorSealer {
  const material = keyBytes(key);
  if (material.byteLength < MIN_LIST_CURSOR_KEY_BYTES) {
    throw new TypeError(`listCursorKey must be at least ${MIN_LIST_CURSOR_KEY_BYTES} bytes`);
  }
  const encoder = new TextEncoder();
  let derived: ReturnType<typeof globalThis.crypto.subtle.deriveKey> | undefined;

  function aesKey() {
    const { subtle } = webCrypto();
    derived ??= subtle.importKey('raw', material, 'HKDF', false, ['deriveKey']).then((base) => subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: encoder.encode(HKDF_INFO) },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    ));
    return derived;
  }

  return {
    async seal(position, binding) {
      const iv = webCrypto().getRandomValues(new Uint8Array(IV_BYTES));
      const plaintext = encoder.encode(JSON.stringify([position.updatedAt, position.fileId]));
      const sealed = await webCrypto().subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(binding) },
        await aesKey(),
        plaintext,
      );
      const out = new Uint8Array(IV_BYTES + sealed.byteLength);
      out.set(iv);
      out.set(new Uint8Array(sealed), IV_BYTES);
      return SEALED_PREFIX + Buffer.from(out).toString('base64url');
    },

    async open(cursor, binding) {
      if (!isSealedListCursor(cursor) || cursor.length > MAX_SEALED_LENGTH) return null;
      const bytes = Buffer.from(cursor.slice(SEALED_PREFIX.length), 'base64url');
      if (bytes.byteLength <= IV_BYTES + TAG_BYTES) return null;
      try {
        const plaintext = await webCrypto().subtle.decrypt(
          { name: 'AES-GCM', iv: bytes.subarray(0, IV_BYTES), additionalData: encoder.encode(binding) },
          await aesKey(),
          bytes.subarray(IV_BYTES),
        );
        const decoded = JSON.parse(new TextDecoder().decode(plaintext)) as unknown;
        if (
          Array.isArray(decoded) && decoded.length === 2
          && typeof decoded[0] === 'string' && typeof decoded[1] === 'string'
        ) {
          return { updatedAt: decoded[0], fileId: decoded[1] };
        }
      } catch {
        // Another key, another caller, or a changed cursor: not ours to resume.
      }
      return null;
    },
  };
}
