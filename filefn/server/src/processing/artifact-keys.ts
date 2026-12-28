/**
 * Storage keys and limits for artifacts a processor generates.
 *
 * A processor proposes a `storageKey`, which is validated before anything is
 * written, but the server stores the object under a key of its own, bound to
 * the namespace, the file's tenant and owner, the file, its source version,
 * the processor instance and the kind (see `versionBoundArtifactKey`). The key
 * has a bounded length, so a long source key cannot push it past a storage
 * limit, and no two of those scopes share it, even when their sources share
 * one object (deduplicated uploads). The prefix is reserved: `importObject`
 * refuses a key under it, so an imported object is never overwritten by a
 * generated one.
 */

import { createHash } from 'node:crypto';
import { INLINE_SAFE_CONTENT_TYPES, contentTypeEssence } from '../download-headers.js';
import { unsafeStorageKeyReason } from '../policies.js';
import { isValidMimeTypeDeclaration } from '../upload-sessions/input.js';

/** Reserved key prefix of generated artifact objects. */
export const GENERATED_ARTIFACT_KEY_PREFIX = 'filefn/generated-artifacts/';

/** Longest artifact kind a processor may emit, in characters. */
export const MAX_ARTIFACT_KIND_LENGTH = 64;

/**
 * Kinds the render resolver reads as images (`render-full` is stored for a later change). Such an artifact must
 * have an image type FileFn serves inline (see `INLINE_SAFE_CONTENT_TYPES`), so a result never stores active
 * content such as SVG or HTML as an image. Case, aliases such as `image/jpg` and parameters are not compared.
 */
export const RASTER_ARTIFACT_KINDS: readonly string[] = ['thumbnail-small', 'thumbnail-medium', 'thumbnail-large', 'render-full'];

/** True when `mimeType` is an image type FileFn serves inline. */
export function isInlineRasterMimeType(mimeType: string): boolean {
  const essence = contentTypeEssence(mimeType);
  return essence.startsWith('image/') && INLINE_SAFE_CONTENT_TYPES.has(essence);
}

/** True when `value` is a media type declaration with the grammar upload validation requires. */
export function hasValidMediaType(value: string): boolean {
  return isValidMimeTypeDeclaration(value);
}

/**
 * True for a key inside the reserved generated-artifact namespace. Repeated
 * separators are collapsed first, as the local storage adapter resolves them.
 */
export function isGeneratedArtifactKey(key: string): boolean {
  // Backslashes and case are folded too: Windows and case-insensitive volumes resolve them to the same object.
  return `${key.replace(/\\/g, '/').split('/').filter(Boolean).join('/').toLowerCase()}/`.startsWith(GENERATED_ARTIFACT_KEY_PREFIX);
}

/** Crockford base32, lowercase, matching the alphabet of generated FileFn IDs. */
const ID_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

/** `length` (at most 32) ID characters derived from `parts`, five digest bits each. */
export function derivedIdSuffix(parts: (string | number | null)[], length = 20): string {
  // JSON keeps the parts apart whatever characters they contain.
  const digest = createHash('sha256').update(JSON.stringify(parts)).digest();
  let suffix = '';
  for (let index = 0; index < length; index += 1) {
    suffix += ID_ALPHABET[digest[index] & 31];
  }
  return suffix;
}

/**
 * What `key` adds to the source's key or to that key without its extension, the two forms the bundled processors
 * build on, or `undefined` when it is not built on either. A letter or digit right after it starts another name.
 * When no file name is left to compare (`/` from `/.png`), only the endings the bundled processors append count:
 * `-<label>.<extension>`, or `.<extension>` after the whole key.
 */
function suffixAfterSource(key: string, sourceKey: string): { base: string; suffix: string } | undefined {
  for (const base of [sourceKey, sourceKey.replace(/\.[^/.]+$/, '')]) {
    if (base === '' || !key.startsWith(base)) continue;
    const suffix = key.slice(base.length);
    const built = base.endsWith('/')
      ? /^-[^/]+\.[^/.]+$/.test(suffix) || (base === sourceKey && /^\.[^/.]+$/.test(suffix))
      : !/^[\p{L}\p{N}]/u.test(suffix);
    if (built) return { base, suffix };
  }
  return undefined;
}

/** Why the key a processor proposes is refused, or `undefined` when it is accepted. */
export function refusedProcessorKeyReason(key: string, sourceKey: string): string | undefined {
  const derived = suffixAfterSource(key, sourceKey);
  let checked = key;
  if (derived && unsafeStorageKeyReason(sourceKey) !== null) {
    // An imported source may have a key FileFn would not create (`/a.png`). A key built on it is checked only
    // from where it leaves the source's key.
    checked = `${derived.base.endsWith('/') ? 'source/' : 'source'}${derived.suffix}`;
  }
  const unsafe = unsafeStorageKeyReason(checked);
  if (unsafe !== null) return unsafe;
  // Only a key built on a source imported under the prefix before it was reserved may be there.
  if (isGeneratedArtifactKey(key) && !(derived && isGeneratedArtifactKey(sourceKey))) return 'reserved namespace';
  return undefined;
}

/** What a generated artifact's key is bound to, from FileFn's own records, its configuration or the host, never from processor output. */
export interface ArtifactKeyScope {
  namespace: string;
  /** Null when the file has no tenant. */
  tenantId: string | null;
  /** From the file's row, or from the host when a standalone service has none. */
  ownerId: string;
  fileId: string;
  versionId: string;
  /** The source version's stored mark. Legacy and standalone sources can have none. */
  generationId?: string | null;
  processor: string;
  /** 1-based position among the configured processors with that name. */
  instance: number;
}

/**
 * The key a generated artifact is stored under: `art_v2` and 32 characters
 * derived from its scope and kind, the kind for readability (letters, digits,
 * `_` and `-` only, at most 64 characters) and the extension of the
 * processor's own file name (letters and digits only, at most 10), kept for
 * download file names. Earlier keys have exactly 20 characters after `art_`,
 * so the two forms never overlap; an object stored under an earlier key is
 * still read through the key its row names. The same scope, kind and file
 * extension always give the same key, so a retry replaces its own object.
 */
export function versionBoundArtifactKey(scope: ArtifactKeyScope, kind: string, processorKey: string): string {
  const id = derivedIdSuffix([
    'artifact-key-v2',
    scope.namespace,
    scope.tenantId,
    scope.ownerId,
    scope.fileId,
    scope.versionId,
    scope.processor,
    scope.instance,
    kind,
    ...(scope.generationId == null ? [] : [scope.generationId]),
  ], 32);
  const extension = /\.[A-Za-z0-9]{1,10}$/.exec(processorKey.split('/').pop() ?? '')?.[0] ?? '';
  const label = kind.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, MAX_ARTIFACT_KIND_LENGTH);
  return `${GENERATED_ARTIFACT_KEY_PREFIX}art_v2${id}-${label}${extension}`;
}
