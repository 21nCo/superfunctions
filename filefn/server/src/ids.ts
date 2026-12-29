import { createHash, randomBytes, randomFillSync } from 'node:crypto';

/** Prefixes of the opaque identifiers FileFn generates. */
export type FileFnIdPrefix = 'upl' | 'file' | 'ver' | 'art';

/** Crockford base32, lowercase: 32 symbols, so `byte & 31` maps uniformly. */
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const RANDOM_LENGTH = 20;
// Any letter case: storage on a case-insensitive file system would resolve a
// re-cased key to the same object.
const VERSION_ID_IN_KEY = new RegExp(`ver_[${ALPHABET}]{${RANDOM_LENGTH}}`, 'i');
const CLAIM_NONCE_BYTES = 6;
const STITCH_SUFFIX = '.c';
const STITCH_KEY = new RegExp(`\\${STITCH_SUFFIX}[0-9a-f]{${CLAIM_NONCE_BYTES * 2}}$`, 'i');

/**
 * Whether a storage key contains a version ID `generateFileFnId` made. The key
 * of every session that allocated its version at init does (init refuses a
 * custom path that leaves it out), and so do the part and stitched keys derived
 * from it. IDs in the earlier `<time36>_<random36>` format are not matched:
 * ordinary names fit that shape, and the expiry sweep never deletes the final
 * objects of the sessions that used them.
 */
export function containsFileFnVersionId(key: string): boolean {
  return VERSION_ID_IN_KEY.test(key);
}

/** The nonce of one completion claim, which names the object a repeated completion stitches. */
export function generateClaimNonce(): string {
  return randomBytes(CLAIM_NONCE_BYTES).toString('hex');
}

/** The key a repeated completion of a proxy upload stitches its object into. */
export function stitchKey(storageKey: string, nonce: string): string {
  return `${storageKey}${STITCH_SUFFIX}${nonce}`;
}

/** Whether a storage key ends like a stitched object's, whatever key it was derived from. */
export function isStitchKey(key: string): boolean {
  return STITCH_KEY.test(key);
}

/**
 * Whether this key has the shape of an upload's own key, which `importObject`
 * refuses to import anew. Upload cleanup deletes only such keys: an import of
 * another key could start between its reference lookup and the delete, so all
 * others are kept, even one `importObject` refuses for another reason. The key
 * of a session from before server 0.4.1 may have no such version ID, and its
 * unused objects then stay in storage.
 */
export function isUploadKey(key: string): boolean {
  return containsFileFnVersionId(key) || isStitchKey(key);
}

/**
 * Whether an upload key ends like a proxy upload's part (`<key>.part<n>`), as a
 * final object whose file name ends that way also does. `importObject` never
 * writes a version for such a key, not even to finish an earlier import, so
 * part cleanup has only finished imports to look for (`findImportedKeys`).
 */
export function isUploadPartKey(key: string): boolean {
  return isUploadKey(key) && /\.part\d+$/i.test(key);
}

/**
 * Stable `<prefix>_<20 base32 chars>` ID of one imported object (its
 * `storageRef`), the format `generateFileFnId` produces, so every import of the
 * object names the same version (and, without a caller file ID, the same file).
 * Every release with `importObject` derives it this way: stored rows depend on it.
 */
export function deriveImportId(prefix: 'file' | 'ver', ref: string): string {
  const digest = createHash('sha256').update(`filefn-import\u0000${prefix}\u0000${ref}`).digest();
  let suffix = '';
  for (let index = 0; index < RANDOM_LENGTH; index += 1) {
    suffix += ALPHABET[digest[index] & 31];
  }
  return `${prefix}_${suffix}`;
}

/**
 * Generates an opaque `<prefix>_<random>` identifier from the `node:crypto`
 * CSPRNG (`randomFillSync`). It does not depend on a global Web Crypto object,
 * so it works on Node 18 (where `globalThis.crypto` is absent by default), Bun,
 * Deno and Workers with `nodejs_compat`, the same requirement as FileFn's
 * other Node `crypto` imports.
 *
 * The random part is 20 base32 characters (100 bits). The whole ID stays under
 * 32 characters, the length FileFn's log redactor treats as a secret, so IDs
 * stay readable in logs and events. IDs are opaque: IDs issued by earlier
 * versions (`<prefix>_<time36>_<random36>`) stay valid.
 */
export function generateFileFnId(prefix: FileFnIdPrefix): string {
  return `${prefix}_${randomIdSuffix()}`;
}

const LEGACY_GENERATION_PREFIX = 'gen_legacy_';

export function generateFileGenerationId(legacy = false): string {
  return `${legacy ? LEGACY_GENERATION_PREFIX : 'gen_'}${randomIdSuffix()}`;
}

/** An unstamped row can acquire a legacy mark without changing its identity. */
export function matchesFileGeneration(expected: string | null, actual: string | null | undefined): boolean {
  return expected === null
    ? actual == null || actual.startsWith(LEGACY_GENERATION_PREFIX)
    : expected === actual;
}

/** Strip the internal columns from stored rows before returning them to callers. */
export function withoutFileGeneration<T extends object>(row: T): Omit<T, 'generationId' | 'storageTarget'> {
  if (!('generationId' in row) && !('storageTarget' in row)) return row;
  const { generationId: _generationId, storageTarget: _storageTarget, ...result } = row as T & {
    generationId?: unknown;
    storageTarget?: unknown;
  };
  return result;
}

function randomIdSuffix(): string {
  const bytes = new Uint8Array(RANDOM_LENGTH);
  randomFillSync(bytes);
  let random = '';
  for (const byte of bytes) {
    random += ALPHABET[byte & 31];
  }
  return random;
}
