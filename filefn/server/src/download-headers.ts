/**
 * Response headers for bytes FileFn serves itself (proxy downloads of files,
 * share links and artifacts). The stored content type is whatever the uploader
 * declared, so only types a browser cannot run script from are served inline;
 * everything else is a download, with `nosniff` and a sandboxing CSP on every
 * response.
 */

import type { FileProviderContext } from '@superfunctions/files';
import { getStorageCapabilities, type StorageAdapter } from '@superfunctions/storage';
import { ErrorCodes, FileFnError } from './errors.js';
import type { createFileServiceWithDownloadReader } from './files/service.js';
import { requireVersionStorageTarget } from './files/versions.js';
import { withoutFileGeneration } from './ids.js';
import type { Logger } from './observability/logger.js';
import type { PolicyRegistry } from './policies.js';

/**
 * Content types served inline. None of them can run script in the page's
 * origin: raster images, PDF (rendered by the browser's own viewer), plain
 * text, and common audio and video.
 */
export const INLINE_SAFE_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'application/pdf',
  'text/plain',
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'audio/flac',
  'video/mp4',
  'video/webm',
  'video/ogg',
  'video/quicktime',
]);

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const TOKEN_CHAR = /[!#$%&'*+.^_`|~0-9A-Za-z-]/;

interface ParsedMediaType {
  essence: string;
  parameters: Map<string, string>;
}

/**
 * Parses one media type as RFC 9110 defines it: `type/subtype` tokens, then
 * `; name=value` parameters whose value is a token or a quoted-string
 * (quoted text and quoted pairs limited to tab and visible ASCII). Anything
 * else (a list, control characters, non-ASCII, stray text) returns null, so
 * the caller treats it as unsafe.
 */
function parseMediaType(value: string | null | undefined): ParsedMediaType | null {
  if (typeof value !== 'string') return null;
  const input = value.trim();
  const slash = input.indexOf('/');
  const semicolon = input.indexOf(';');
  const typeEnd = semicolon === -1 ? input.length : semicolon;
  if (slash <= 0 || slash > typeEnd) return null;
  const type = input.slice(0, slash);
  let subtypeEnd = typeEnd;
  // Trailing spaces or tabs before `;` (a linear scan, not a backtracking regex).
  while (subtypeEnd > slash + 1 && (input[subtypeEnd - 1] === ' ' || input[subtypeEnd - 1] === '\t')) subtypeEnd -= 1;
  const subtype = input.slice(slash + 1, subtypeEnd);
  if (!TOKEN.test(type) || !TOKEN.test(subtype)) return null;
  const parameters = new Map<string, string>();
  let i = typeEnd;
  while (i < input.length) {
    if (input[i] !== ';') return null;
    i += 1;
    while (input[i] === ' ' || input[i] === '\t') i += 1;
    // RFC 9110 allows empty parameter slots (`image/png;`, `a/b;;c=d`).
    if (i >= input.length || input[i] === ';') continue;
    const nameStart = i;
    while (i < input.length && TOKEN_CHAR.test(input[i])) i += 1;
    const name = input.slice(nameStart, i).toLowerCase();
    if (!name || input[i] !== '=') return null;
    i += 1;
    let parsedValue = '';
    if (input[i] === '"') {
      i += 1;
      let closed = false;
      while (i < input.length) {
        const code = input.charCodeAt(i);
        if (input[i] === '"') { closed = true; i += 1; break; }
        if (input[i] === '\\') {
          const next = input.charCodeAt(i + 1);
          if (!(next === 0x09 || (next >= 0x20 && next <= 0x7e))) return null;
          parsedValue += input[i + 1];
          i += 2;
          continue;
        }
        if (!(code === 0x09 || (code >= 0x20 && code <= 0x7e))) return null;
        parsedValue += input[i];
        i += 1;
      }
      if (!closed) return null;
    } else {
      const valueStart = i;
      while (i < input.length && TOKEN_CHAR.test(input[i])) i += 1;
      parsedValue = input.slice(valueStart, i);
      if (!parsedValue) return null;
    }
    while (input[i] === ' ' || input[i] === '\t') i += 1;
    if (!parameters.has(name)) parameters.set(name, parsedValue);
  }
  const essence = `${type}/${subtype}`.toLowerCase();
  return { essence: Object.hasOwn(MIME_ALIASES, essence) ? MIME_ALIASES[essence]! : essence, parameters };
}

// Common aliases of inline-safe types, mapped to their registered names.
const MIME_ALIASES: Record<string, string> = {
  'audio/mp3': 'audio/mpeg',
  'audio/x-wav': 'audio/wav',
  'audio/x-m4a': 'audio/mp4',
  'image/jpg': 'image/jpeg',
};

/** The MIME type without parameters, lower-cased, aliases resolved: `Text/HTML; charset=x` -> `text/html`. */
export function contentTypeEssence(contentType: string | null | undefined): string {
  const essence = (contentType ?? '').split(';', 1)[0].trim().toLowerCase();
  return Object.hasOwn(MIME_ALIASES, essence) ? MIME_ALIASES[essence]! : essence;
}

/**
 * The header value for an inline-safe type: its essence, plus the charset of a
 * text/plain type (needed to decode it), when the charset is a plain token.
 */
function safeInlineType(contentType: string): string {
  const parsed = parseMediaType(contentType);
  if (!parsed) return 'application/octet-stream';
  if (parsed.essence === 'text/plain') {
    const charset = parsed.parameters.get('charset');
    if (charset && /^[\x20-\x7e]{1,40}$/.test(charset)) {
      // A token charset as is; any other printable label (e.g. iso_8859-2:1987) quoted.
      const label = charset.toLowerCase();
      return /^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(label)
        ? `text/plain; charset=${label}`
        : `text/plain; charset="${label.replace(/["\\]/g, '\\$&')}"`;
    }
  }
  return parsed.essence;
}

export function isInlineSafeContentType(contentType: string | null | undefined): boolean {
  const parsed = parseMediaType(contentType);
  return parsed !== null && INLINE_SAFE_CONTENT_TYPES.has(parsed.essence);
}

// The PDF viewers in Chromium and Firefox refuse to render a document whose
// CSP includes `sandbox`, so PDF gets a CSP without it; the viewer runs the
// document outside the page's origin either way.
const SANDBOX_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";
const PDF_CSP = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; object-src 'self'";

function asciiFallbackFileName(fileName: string): string {
  // Quoted-string form for old clients: printable ASCII only, no quotes or backslashes.
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_').trim();
  return ascii.length > 0 ? ascii : 'download';
}

/** `Content-Disposition` value: RFC 6266 with an RFC 5987 `filename*` for non-ASCII names. */
/** Largest Content-Disposition value FileFn sends, so proxies with small header limits pass it. */
export const MAX_CONTENT_DISPOSITION_LENGTH = 512;

function dispositionValue(type: 'inline' | 'attachment', fileName: string): string {
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${asciiFallbackFileName(fileName)}"; filename*=UTF-8''${encoded}`;
}

/**
 * `Content-Disposition` value: RFC 6266 with an RFC 5987 `filename*` for
 * non-ASCII names. A name whose header would exceed
 * MAX_CONTENT_DISPOSITION_LENGTH is shortened at code-point boundaries,
 * keeping a short extension.
 */
export function contentDisposition(type: 'inline' | 'attachment', fileName?: string | null): string {
  if (!fileName) {
    return type;
  }
  // encodeURIComponent throws on a lone surrogate; replace it with U+FFFD.
  const wellFormed = fileName.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
  const value = dispositionValue(type, wellFormed);
  if (value.length <= MAX_CONTENT_DISPOSITION_LENGTH) return value;
  const extension = /\.[A-Za-z0-9]{1,10}$/.exec(wellFormed)?.[0] ?? '';
  // Every code point costs at least one byte of the value, so a longer stem
  // than the budget never fits; then binary-search the longest stem that does.
  const stem = Array.from(wellFormed.slice(0, wellFormed.length - extension.length)).slice(0, MAX_CONTENT_DISPOSITION_LENGTH);
  let low = 0;
  let high = stem.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (dispositionValue(type, stem.slice(0, mid).join('') + extension).length <= MAX_CONTENT_DISPOSITION_LENGTH) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  if (low === 0) return dispositionValue(type, extension || 'download');
  return dispositionValue(type, stem.slice(0, low).join('') + extension);
}

export interface DownloadHeadersInput {
  contentType: string;
  size: number;
  fileName?: string | null;
}

/** Headers for a proxied download: safe types inline, all others as an attachment. */
export function buildDownloadHeaders(input: DownloadHeadersInput): Record<string, string> {
  const inline = isInlineSafeContentType(input.contentType);
  const essence = contentTypeEssence(input.contentType);
  return {
    // A safe type is sent as its normalised essence; any other as
    // octet-stream, as signed URLs do, so no response is labelled as script
    // or markup a browser could load from this origin.
    'Content-Type': inline ? safeInlineType(input.contentType) : 'application/octet-stream',
    'Content-Length': input.size.toString(),
    'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', input.fileName),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': inline && essence === 'application/pdf' ? PDF_CSP : SANDBOX_CSP,
  };
}

export { buildDownloadRangeHeaders } from './range.js';

/**
 * Extra `signDownloadUrl` input for a stored object: a safe type is signed with
 * its own essence, any other with `application/octet-stream`, so a storage
 * domain related to the app never renders an uploader's HTML or SVG.
 */
export function signedDownloadConstraints(
  contentType: string | null | undefined,
): { constraints: { responseContentType: string } } {
  // Always explicit: with dedup a version can point at an object stored earlier
  // under another (possibly unsafe) type, so the object's own type is never used.
  return {
    constraints: {
      responseContentType: isInlineSafeContentType(contentType) ? safeInlineType(contentType as string) : 'application/octet-stream',
    },
  };
}

/** A download descriptor as FileFn's download routes return it. */
export interface DownloadDescriptor {
  url: string;
  headers?: Record<string, string>;
}

/**
 * A signed storage descriptor identifies the resolved file and version.
 * `source: 'proxy'` means storage cannot sign. Every `describe` response
 * uses `Cache-Control: no-store`.
 */
export type DownloadMountDescriptor =
  | ({ source: 'signed'; fileId: string; versionId: string } & DownloadDescriptor)
  | { source: 'proxy' };

/** Minimal file record shape returned by `DownloadMountFiles.getFile`. */
export interface DownloadMountFileRecord {
  currentVersionId: string;
}

/** Minimal version record shape returned by `DownloadMountFiles.getVersion`. */
export interface DownloadMountVersionRecord {
  fileId: string;
  versionId: string;
  /** Whether the storage holding this version can stream it through `getDownloadStream`. */
  canStream: boolean;
}

/**
 * File and version access for downloads. Each call authorises the caller in
 * `ctx`. `fileFn.services.downloads` implements this interface for FileFn files.
 */
export interface DownloadMountFiles<Ctx> {
  getFile(fileId: string, ctx: Ctx): Promise<DownloadMountFileRecord>;
  /** Looks up the requested version (the current one by default) and rejects if it is missing. */
  getVersion(fileId: string, versionId: string | undefined, ctx: Ctx): Promise<DownloadMountVersionRecord>;
  /** A custom mount source can use the disposition hint. FileFn's storage signer only sets the response content type. */
  getDownloadUrl(
    fileId: string,
    versionId: string | undefined,
    ctx: Ctx,
    options?: { disposition: 'inline' | 'attachment' },
  ): Promise<DownloadMountDescriptor>;
  /** Opens the bytes for the authorized file and version and returns their IDs. */
  getDownloadStream(fileId: string, versionId: string | undefined, ctx: Ctx): Promise<DownloadHeadersInput & {
    fileId: string;
    versionId: string;
    stream: ReadableStream;
  }>;
}

/**
 * The `DownloadMountFiles` behind `fileFn.services.downloads`. It signs with
 * the storage adapter itself, so the branch that makes a descriptor states its
 * `source`, and reads capabilities for the version's storage target: a routed
 * adapter has every method even when that target cannot stream or sign.
 */
export function createFileDownloads(config: Pick<
  ReturnType<typeof createFileServiceWithDownloadReader>, 'readFileForDownload' | 'readVersionForDownload'
> & {
  storage: StorageAdapter;
  policies: Pick<PolicyRegistry, 'get'>;
  logger?: Logger;
  signedUrlTtlSeconds?: number;
}): DownloadMountFiles<FileProviderContext> {
  const { readFileForDownload, readVersionForDownload, storage, policies, logger, signedUrlTtlSeconds = 900 } = config;

  /** The authorised version (the current one by default) and what its storage target can do. */
  async function resolveVersion(fileId: string, versionId: string | undefined, ctx: FileProviderContext) {
    const { file, version } = await readVersionForDownload(fileId, versionId, ctx);
    const target = requireVersionStorageTarget(storage, version, policies.get(file.policy), logger);
    return {
      fileId: file.fileId,
      versionId: version.versionId,
      storageKey: version.storageKey,
      mimeType: version.mimeType,
      size: version.size,
      fileName: file.name,
      target,
      capabilities: getStorageCapabilities(storage, target),
    };
  }

  return {
    async getFile(fileId, ctx) {
      return withoutFileGeneration(await readFileForDownload(fileId, ctx));
    },
    async getVersion(fileId, versionId, ctx) {
      const version = await resolveVersion(fileId, versionId, ctx);
      return {
        fileId: version.fileId,
        versionId: version.versionId,
        canStream: Boolean(storage.openDownloadStream) && version.capabilities.proxyStreamingDownload !== false,
      };
    },
    async getDownloadStream(fileId, versionId, ctx) {
      const version = await resolveVersion(fileId, versionId, ctx);
      if (!storage.openDownloadStream || version.capabilities.proxyStreamingDownload === false) {
        throw new Error('Storage adapter does not support streaming');
      }
      const stream = await storage.openDownloadStream({ key: version.storageKey, target: version.target });
      return {
        fileId: version.fileId,
        versionId: version.versionId,
        stream: stream as unknown as ReadableStream,
        contentType: version.mimeType,
        size: version.size,
        fileName: version.fileName,
      };
    },
    async getDownloadUrl(fileId, versionId, ctx) {
      const version = await resolveVersion(fileId, versionId, ctx);
      if (!version.capabilities.signedDownloadUrls || !storage.signDownloadUrl) return { source: 'proxy' };
      const { url, headers } = await storage.signDownloadUrl({
        key: version.storageKey,
        target: version.target,
        expiresInSeconds: signedUrlTtlSeconds,
        ...signedDownloadConstraints(version.mimeType),
      });
      return { source: 'signed', fileId: version.fileId, versionId: version.versionId, url, headers };
    },
  };
}

/** What a mount reports to the host. Only controlled fields and messages are emitted; credentials are never included. */
export interface DownloadMountDiagnostic {
  operation: 'describe' | 'proxy';
  /** `signed`: a storage URL; `proxy`: the host's proxy; `error`: the request or stream failed. */
  outcome: 'signed' | 'proxy' | 'error';
  /** Why a proxy URL was given instead of signing, or why the request or stream failed. */
  reason?: string;
  /**
   * The requested file and version IDs. They are redacted until authorization
   * confirms both IDs for this caller.
   */
  fileId: string;
  versionId?: string;
  /** The host's own ID for the request; the caller's `requestId` is never reported. */
  correlationId?: string;
  status?: number;
  code?: string;
  message?: string;
}

export interface DownloadMountOptions<Ctx> {
  files: DownloadMountFiles<Ctx>;
  /**
   * The host's proxy route for a file or version, e.g.
   * `/files/proxy/files/:fileId/download?disposition=inline`; the host's proxy
   * applies the disposition. An omitted version lets the route resolve the
   * current version at fetch time. Pass the host-authenticated request and
   * its disposition to `proxy` when the URL is fetched.
   */
  proxyUrl(fileId: string, versionId: string | undefined, disposition: 'inline' | 'attachment'): string;
  /**
   * Set only when the storage signer is known to serve downloads safely from
   * an origin isolated from the app while honouring FileFn's
   * `signedDownloadConstraints` (forcing `application/octet-stream` for
   * non-inline-safe types). When `false` (the default), every `describe`
   * descriptor points at `proxyUrl`, so the host's proxy enforces
   * `Content-Disposition`, `X-Content-Type-Options: nosniff` and the
   * sandboxing CSP. Attachment descriptors additionally require
   * `signerEnforcesAttachment: true`. Default false.
   */
  signerGuaranteesSafeHeaders?: boolean;
  /**
   * Set only when the storage signer also enforces `Content-Disposition: attachment`
   * for attachment downloads (for example through a custom `files.getDownloadUrl`
   * that applies `options.disposition`, or storage metadata that forces
   * attachment delivery). FileFn's own `services.downloads` passes
   * only `responseContentType`, not `Content-Disposition`, so leaving this
   * `false` (the default) routes omitted and explicit `attachment` descriptors
   * through `proxyUrl` even when `signerGuaranteesSafeHeaders` is `true`. Has
   * no effect while `signerGuaranteesSafeHeaders` is `false`. Default false.
   */
  signerEnforcesAttachment?: boolean;
  /** Receives diagnostics per request (and on mid-stream proxy failure), with no credentials. */
  onDiagnostic?: (diagnostic: DownloadMountDiagnostic) => void;
}

export interface DownloadMountRequest<Ctx> {
  fileId: string;
  versionId?: string;
  /** The caller as the host authenticated it, never as the request claims. */
  ctx: Ctx;
  /** `inline` for previews in the page; `attachment` (the default) for downloads. */
  disposition?: 'inline' | 'attachment';
  /** Echoed to the caller in the response body only. */
  requestId?: string;
  /**
   * Reported in diagnostics. Generate it on the host (for example with
   * `crypto.randomUUID()`), never from a request header. Letters, digits, `_`
   * and `-`, at most 64 characters; anything else is reported as `[REDACTED]`.
   */
  correlationId?: string;
}

const REDACTED = '[REDACTED]';
const PLAIN_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Any ID of a file or version that exists; a client-chosen file ID has up to 69 characters. */
const STORED_ID = /^[A-Za-z0-9_-]{1,69}$/;

type DescribeRequestMetadata = Pick<DownloadMountRequest<unknown>, 'fileId' | 'versionId' | 'correlationId' | 'requestId'>;

/** An identifier as diagnostics may carry it: whole when it matches, else redacted. */
function reportedId(value: string, allowed: RegExp): string {
  return typeof value === 'string' && allowed.test(value) ? value : REDACTED;
}

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set(Object.values(ErrorCodes));

const CONTROLLED_ERROR_MESSAGES: Record<string, string> = {
  [ErrorCodes.AUTH_REQUIRED]: 'Authentication required',
  [ErrorCodes.FORBIDDEN]: 'Access denied',
  [ErrorCodes.NOT_FOUND]: 'Resource not found',
  [ErrorCodes.RATE_LIMITED]: 'Rate limit exceeded',
  [ErrorCodes.INVALID_FILE_ID]: 'Invalid file ID',
  [ErrorCodes.INVALID_REQUEST]: 'Invalid request',
  [ErrorCodes.SHARE_EXPIRED]: 'Share link has expired',
  [ErrorCodes.SHARE_REVOKED]: 'Share link has been revoked',
  [ErrorCodes.SHARE_DOWNLOADS_EXCEEDED]: 'Share link download limit exceeded',
  [ErrorCodes.SHARE_NOT_FOUND]: 'Share link not found',
  [ErrorCodes.PERMISSION_NOT_FOUND]: 'Permission not found',
};

interface FailureShape {
  status: number;
  code: string;
  message: string;
}

function asFileFnError(error: unknown): { code: string; status: number } | null {
  if (error instanceof FileFnError) {
    return { code: error.code, status: error.status };
  }
  if (error instanceof Error && error.name === 'FileFnError') {
    const candidate = error as { code?: unknown; status?: unknown };
    if (typeof candidate.code === 'string' && typeof candidate.status === 'number') {
      return { code: candidate.code, status: candidate.status };
    }
  }
  return null;
}

/**
 * A known FileFn error keeps its HTTP status and stable code with a controlled
 * message; anything else becomes a generic 500. Untrusted error text and
 * details are never echoed to the caller or diagnostics, so storage or signer
 * credentials cannot leak through them.
 */
function failureOf(error: unknown): FailureShape {
  let fileFnError: ReturnType<typeof asFileFnError> = null;
  try {
    fileFnError = asFileFnError(error);
  } catch {
    // Upstream error properties may throw when read. Use the generic failure.
  }
  if (fileFnError && KNOWN_ERROR_CODES.has(fileFnError.code)) {
    const status =
      Number.isInteger(fileFnError.status) && fileFnError.status >= 400 && fileFnError.status <= 599
        ? fileFnError.status
        : 500;
    return {
      status,
      code: fileFnError.code,
      message: CONTROLLED_ERROR_MESSAGES[fileFnError.code] ?? 'Download request failed',
    };
  }
  return { status: 500, code: 'FILEFN_DOWNLOAD_UNAVAILABLE', message: 'The download is unavailable' };
}

/**
 * Authorises the caller and verifies that the requested version (the file's
 * current one when `versionId` is omitted) exists, before anything is signed
 * or streamed. Returns the verified version ID and its streaming capability as values.
 */
async function authorizeDownloadTarget<Ctx>(
  files: DownloadMountFiles<Ctx>,
  fileId: string,
  versionId: string | undefined,
  ctx: Ctx,
): Promise<Pick<DownloadMountVersionRecord, 'versionId' | 'canStream'>> {
  if (typeof fileId !== 'string' || !fileId) {
    throw new FileFnError(ErrorCodes.INVALID_FILE_ID, 'Invalid file ID', 400);
  }
  const targetVersionId = versionId === undefined ? (await files.getFile(fileId, ctx)).currentVersionId : versionId;
  if (typeof targetVersionId !== 'string' || !targetVersionId) {
    throw new FileFnError(ErrorCodes.NOT_FOUND, 'Version not found', 404);
  }
  const version = await files.getVersion(fileId, targetVersionId, ctx);
  if (!version || version.fileId !== fileId || version.versionId !== targetVersionId) {
    throw new FileFnError(ErrorCodes.NOT_FOUND, 'Version not found', 404);
  }
  return { versionId: targetVersionId, canStream: version.canStream };
}

const typedArrayTag = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag)!.get!;

function guardDownloadStream(
  reader: ReadableStreamDefaultReader<unknown>,
  onStreamError: (error: unknown) => FileFnError,
): ReadableStream<Uint8Array> {
  let active: ReadableStreamDefaultReader<unknown> | null = reader;
  let cancelled = false;
  let reported = false;

  const release = (target: ReadableStreamDefaultReader<unknown> | null) => {
    if (!target) return;
    try {
      target.releaseLock();
    } catch {
      // Reader may already be released or awaiting cancellation.
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const current = active;
      if (!current || cancelled) return;
      try {
        const { done, value } = await current.read();
        if (cancelled) return;
        if (done) {
          active = null;
          release(current);
          controller.close();
          return;
        }
        // The intrinsic checks the typed array's brand, including across realms.
        if (typedArrayTag.call(value) !== 'Uint8Array') {
          void current.cancel().catch(() => {});
          throw new TypeError('Download stream must yield Uint8Array chunks');
        }
        controller.enqueue(value as Uint8Array);
      } catch (error) {
        active = null;
        release(current);
        if (cancelled) return;
        const sanitized = reported
          ? new FileFnError('FILEFN_DOWNLOAD_UNAVAILABLE', 'The download is unavailable', 500)
          : ((reported = true), onStreamError(error));
        // Response headers are already committed: terminate the body with a
        // controlled error instead of exposing the raw storage error or
        // silently truncating the response.
        controller.error(sanitized);
      }
    },
    async cancel(reason) {
      cancelled = true;
      const current = active;
      active = null;
      if (!current) return;
      try {
        await current.cancel(reason);
      } catch {
        // Ignore upstream cancel failures when the consumer aborts.
      } finally {
        release(current);
      }
    },
  });
}

/** The two handlers of a download mount, for callers the host authenticated as `Ctx`. */
export interface DownloadMount<Ctx> {
  describe(request: DownloadMountRequest<Ctx>): Promise<Response>;
  proxy(request: DownloadMountRequest<Ctx>): Promise<Response>;
}

/**
 * Request handlers a host mounts on its own download routes. `describe`
 * answers with FileFn's descriptor envelope (`{ ok, data: { url, headers? },
 * requestId }`); `proxy` streams the bytes with `buildDownloadHeaders`.
 *
 * - Unless `signerGuaranteesSafeHeaders` is set, every descriptor points at
 *   the host's hardened proxy (both default `attachment` and `inline`).
 * - Default and explicit `attachment` descriptors also point at the host's
 *   proxy unless `signerEnforcesAttachment` is set alongside
 *   `signerGuaranteesSafeHeaders`.
 * - Nothing is signed or streamed until the caller is authorised and the
 *   requested version (the current one by default) is found. The signed
 *   descriptor and stream result must identify that file and version.
 * - A proxy descriptor is issued only if the version checked at describe time
 *   can stream; otherwise the request fails as unavailable. See `proxyUrl` for
 *   how the host handles an omitted version when the URL is fetched.
 * - Every `describe` response is sent with `no-store`: a signed URL is a
 *   credential, and so may be the URL the host's `proxyUrl` returns.
 * - Failures answer with the stable FileFn status and code, or a generic 500,
 *   and emit only controlled messages in responses, stream errors and
 *   diagnostics so storage or signer credentials never leak. Identifiers
 *   taken from the request are validated before they reach a diagnostic.
 */
export function createDownloadMount<Ctx>(options: DownloadMountOptions<Ctx>): DownloadMount<Ctx> {
  const {
    files,
    proxyUrl,
    signerGuaranteesSafeHeaders = false,
    signerEnforcesAttachment = false,
    onDiagnostic,
  } = options;

  /** `verified` is true once the file and version are known to exist for this caller. */
  function report(
    { fileId, versionId, correlationId }: DescribeRequestMetadata,
    verified: boolean,
    event: Omit<DownloadMountDiagnostic, 'fileId' | 'versionId' | 'correlationId'>,
  ): void {
    if (!onDiagnostic) return;
    const diagnostic: DownloadMountDiagnostic = {
      ...event,
      fileId: verified ? reportedId(fileId, STORED_ID) : REDACTED,
      versionId: versionId === undefined ? undefined : (verified ? reportedId(versionId, STORED_ID) : REDACTED),
      correlationId: correlationId ? reportedId(correlationId, PLAIN_ID) : undefined,
    };
    try {
      const sent: unknown = onDiagnostic(diagnostic);
      // An async sink that rejects must never cause an unhandled rejection.
      if (sent && typeof (sent as PromiseLike<unknown>).then === 'function') {
        (sent as PromiseLike<unknown>).then(undefined, () => {});
      }
    } catch {
      // A failing diagnostics sink never changes the response.
    }
  }

  function failed(
    operation: DownloadMountDiagnostic['operation'],
    metadata: DescribeRequestMetadata,
    error: unknown,
    { reason, verified = false }: { reason?: string; verified?: boolean } = {},
  ): Response {
    const failure = failureOf(error);
    report(metadata, verified, { operation, outcome: 'error', reason, ...failure });
    const { status, ...body } = failure;
    return Response.json(
      { ok: false, error: body, requestId: metadata.requestId },
      { status, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  return {
    async describe(request: DownloadMountRequest<Ctx>): Promise<Response> {
      const { fileId, versionId, ctx, requestId, correlationId } = request;
      const metadata = { fileId, versionId, requestId, correlationId };
      const disposition = request.disposition === 'inline' ? 'inline' : 'attachment';
      let verified = false;
      try {
        const { versionId: targetVersionId, canStream } = await authorizeDownloadTarget(files, fileId, versionId, ctx);
        verified = true;
        // Why the host's proxy serves this download; undefined to use the signer.
        let proxyReason: string | undefined;
        let descriptor: DownloadDescriptor | undefined;
        if (!signerGuaranteesSafeHeaders) {
          // No URL is minted by a signer that cannot guarantee safe headers.
          proxyReason = 'signer-headers-unverified';
        } else if (disposition === 'attachment' && !signerEnforcesAttachment) {
          // FileFn signs responseContentType only, not Content-Disposition.
          proxyReason = 'signer-attachment-unverified';
        } else {
          const resolved = await files.getDownloadUrl(fileId, targetVersionId, ctx, { disposition });
          if (resolved.source === 'signed') {
            if (resolved.fileId !== fileId || resolved.versionId !== targetVersionId) {
              return failed('describe', metadata, undefined, { reason: 'descriptor-target-mismatch', verified });
            }
            const { url, headers } = resolved;
            descriptor = { url, ...(headers ? { headers } : {}) };
          } else if (resolved.source === 'proxy') {
            proxyReason = 'storage-cannot-sign';
          } else {
            // An untyped host left `source` out: refuse instead of guessing.
            return failed('describe', metadata, undefined, { reason: 'descriptor-source-missing', verified });
          }
        }
        if (!descriptor) {
          // A proxy URL is only useful when the version's storage can stream it.
          if (canStream !== true) {
            return failed('describe', metadata, undefined, { reason: 'storage-cannot-stream', verified });
          }
          descriptor = { url: proxyUrl(fileId, versionId, disposition) };
        }
        if (typeof descriptor.url !== 'string' || !descriptor.url.trim()) {
          return failed('describe', metadata, undefined, { reason: 'descriptor-url-invalid', verified });
        }
        report(metadata, verified, { operation: 'describe', outcome: proxyReason ? 'proxy' : 'signed', reason: proxyReason });
        return Response.json(
          { ok: true, data: descriptor, requestId },
          // Signed or built by the host, the URL may carry a credential.
          { status: 200, headers: { 'Cache-Control': 'no-store' } },
        );
      } catch (error) {
        return failed('describe', metadata, error, { verified });
      }
    },

    async proxy(request: DownloadMountRequest<Ctx>): Promise<Response> {
      const { fileId, versionId, ctx, requestId, correlationId, disposition } = request;
      const metadata = { fileId, versionId, requestId, correlationId };
      let verified = false;
      let openedStream: ReadableStream | undefined;
      let openedReader: ReadableStreamDefaultReader<unknown> | undefined;
      try {
        const { versionId: targetVersionId, canStream } = await authorizeDownloadTarget(files, fileId, versionId, ctx);
        verified = true;
        if (canStream !== true) {
          return failed('proxy', metadata, undefined, { reason: 'storage-cannot-stream', verified });
        }
        const result = await files.getDownloadStream(fileId, targetVersionId, ctx);
        openedStream = result.stream;
        if (result.fileId !== fileId || result.versionId !== targetVersionId) {
          return failed('proxy', metadata, undefined, { reason: 'stream-target-mismatch', verified });
        }
        const { contentType, size, fileName } = result;
        const headers = buildDownloadHeaders({ contentType, size, fileName });
        // Inline only when asked for and the type is safe; a download by default.
        if (disposition !== 'inline') {
          headers['Content-Disposition'] = contentDisposition('attachment', fileName);
        }
        openedReader = openedStream.getReader();
        const stream = guardDownloadStream(openedReader, (error) => {
          const failure = failureOf(error);
          report(metadata, verified, { operation: 'proxy', outcome: 'error', reason: 'stream-error', ...failure });
          return new FileFnError(failure.code, failure.message, failure.status);
        });
        const response = new Response(stream, {
          status: 200,
          headers: { ...headers, 'Cache-Control': 'private, no-cache' },
        });
        openedStream = undefined;
        openedReader = undefined;
        report(metadata, verified, { operation: 'proxy', outcome: 'proxy' });
        return response;
      } catch (error) {
        return failed('proxy', metadata, error, { verified });
      } finally {
        try {
          if (openedReader) {
            void openedReader.cancel().catch(() => {});
            openedReader.releaseLock();
          } else if (openedStream && typeof openedStream.cancel === 'function') {
            void openedStream.cancel().catch(() => {});
          }
        } catch {
          // Best-effort cleanup of an unreturned stream.
        }
      }
    },
  };
}
