/**
 * Storage keys and limits for artifacts a processor generates.
 *
 * A processor proposes a `storageKey`, but the server stores the object under
 * a key of its own: one per (file, version, kind), built from the artifact's
 * derived ID. The key has a fixed length, so a long source key cannot push it
 * past a storage limit, and no two versions or kinds share it, even when their
 * sources share one object (deduplicated uploads). The prefix is reserved:
 * `importObject` refuses a key under it, so an imported object is never
 * overwritten by a generated one.
 */

/** Reserved key prefix of generated artifact objects. */
export const GENERATED_ARTIFACT_KEY_PREFIX = 'filefn/generated-artifacts/';

/** Longest artifact kind a processor may emit, in characters. */
export const MAX_ARTIFACT_KIND_LENGTH = 64;

/** Longest media type an artifact may declare, as for an upload. */
export const MAX_ARTIFACT_MIME_TYPE_LENGTH = 1024;

/** Kinds the render resolver reads as images, and the media types such an artifact may have (exactly, with no parameters). */
export const RASTER_ARTIFACT_KINDS: readonly string[] = ['thumbnail-small', 'thumbnail-medium', 'thumbnail-large', 'render-full'];
export const RASTER_ARTIFACT_MIME_TYPES: readonly string[] = ['image/webp', 'image/png', 'image/jpeg'];

// The RFC 9110 token alphabet, as upload validation accepts it.
const MEDIA_TYPE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** True when the media type part of `value` (before any `;`) is a valid `type/subtype`. */
export function hasValidMediaType(value: string): boolean {
  return value.length <= MAX_ARTIFACT_MIME_TYPE_LENGTH && MEDIA_TYPE.test(value.split(';')[0].trim());
}

/**
 * True for a key inside the reserved generated-artifact namespace. Repeated
 * separators are collapsed first, as the local storage adapter resolves them.
 */
export function isGeneratedArtifactKey(key: string): boolean {
  return `${key.split('/').filter(Boolean).join('/')}/`.startsWith(GENERATED_ARTIFACT_KEY_PREFIX);
}

/**
 * The key a generated artifact is stored under: its derived ID (unique to the
 * file, version and kind), the kind for readability (letters, digits, `_` and
 * `-` only, at most 64 characters) and the processor's own extension (letters
 * and digits only, at most 10), kept for download file names.
 */
export function generatedArtifactKey(artifactId: string, kind: string, processorKey: string): string {
  const extension = /\.[A-Za-z0-9]{1,10}$/.exec(processorKey.split('/').pop() ?? '')?.[0] ?? '';
  const label = kind.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, MAX_ARTIFACT_KIND_LENGTH);
  return `${GENERATED_ARTIFACT_KEY_PREFIX}${artifactId}-${label}${extension}`;
}
