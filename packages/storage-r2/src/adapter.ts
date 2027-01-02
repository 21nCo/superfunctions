import {
  assertMultipartParts,
  assertValidSignedUrlExpiry,
  createNotFoundError,
  createStorageError,
  decodeXml,
  isMissingObjectResponse,
} from '@superfunctions/storage/internal/errors';
import type {
  SignedUrlConstraints,
  StorageAdapter,
  StorageAdapterCapabilities,
} from '@superfunctions/storage';
import {
  bindingStat,
  createBindingUploadStream,
  createProxyMultipart,
  putBindingObject,
  type ProxyMultipart,
  type R2BucketBinding,
  type R2CheckedWriteBinding,
  type R2ObjectStat,
  type R2PutObjectInput,
} from './binding.js';
import {
  encodeRfc3986,
  encodeS3Key,
  presignUrl,
  sha256Hex,
  signRequest,
  type SigV4Credentials,
  type SigV4Scope,
} from './sigv4.js';

export type R2Fetch = (input: string, init: RequestInit) => Promise<Response>;

interface R2Credentials {
  /** Cloudflare account ID; selects `https://<accountId>[.<jurisdiction>].r2.cloudflarestorage.com`. */
  accountId: string;
  bucket: string;
  /** R2 S3-API token access key ID. */
  accessKeyId: string;
  /** R2 S3-API token secret access key. */
  secretAccessKey: string;
}

interface R2S3Options {
  jurisdiction?: 'eu' | 'fedramp';
  /**
   * Override the S3 API endpoint (for example a local S3-compatible server in
   * tests). Requests use path-style addressing: `<endpoint>/<bucket>/<key>`.
   */
  endpoint?: string;
  /** SigV4 signing region. R2 uses `auto`. */
  region?: string;
  /** Custom fetch implementation. Defaults to the global `fetch`, resolved per call. */
  fetch?: R2Fetch;
  /** Retry policy for transient failures. Defaults to 3 attempts. `deleteObject` repeats only a refused request. */
  retry?: R2RetryOptions;
}

type R2S3Config = Partial<R2Credentials> & R2S3Options;

export interface R2StorageConfig extends R2Credentials, R2S3Options {
  binding?: R2BucketBinding;
  checkedWrites?: false;
}

export type R2BindingStorageConfig = R2S3Options & {
  [Field in keyof R2Credentials]?: never;
} & { binding: R2BucketBinding; checkedWrites?: false };

/** Explicitly opts a full R2 binding into SHA-256 checks and atomic create-only writes. */
export type R2CheckedWriteStorageConfig = (
  Omit<R2StorageConfig, 'binding' | 'checkedWrites'> |
  Omit<R2BindingStorageConfig, 'binding' | 'checkedWrites'>
) & { binding: R2CheckedWriteBinding; checkedWrites: true };

/**
 * Bounded retry for transient failures: network errors (including a response
 * body that fails mid-read), HTTP 5xx and 429, S3 throttling and timeout error
 * codes, and a completion that reports such an error inside a 200 response.
 * `deleteObject` repeats only what R2 refused, with HTTP 429 or a throttling
 * code: after any other failure the first request may still be under way.
 * Each attempt is signed afresh. Delays use full jitter: a random wait up to
 * `baseDelayMs * 2^(attempt - 1)` (five times the base for 429 and 503),
 * capped at `maxDelayMs`.
 */
export interface R2RetryOptions {
  /** Total attempts per request, including the first. Defaults to 3; 1 disables retries. */
  maxAttempts?: number;
  /** Defaults to 100 ms. */
  baseDelayMs?: number;
  /** Defaults to 20 000 ms. */
  maxDelayMs?: number;
}

/**
 * An S3 API error response. `name` is the S3 error code when the response
 * carried one (for example `NoSuchUpload`), and the HTTP status is exposed as
 * both `statusCode` and `$metadata.httpStatusCode` like AWS SDK errors.
 *
 * `Key` and `UploadId` are the object and multipart upload the response names:
 * `undefined` when it names none, and `null` when that is not certain: it
 * cannot be read, the response names another bucket, it names anything while
 * its code cannot be read, or it names none and its code is not plain text
 * (for example CDATA). Never take `null` as an answer
 * about the object or upload you asked for.
 *
 * `resultUnknown` is set by `deleteObject` only. `true`: R2 may have carried
 * out the delete or may still do so. `false`: R2 refused every request of the
 * call. A network error or abort that `deleteObject` rethrows carries `true`
 * as well, unless the error object takes no new field.
 */
export class R2RequestError extends Error {
  readonly statusCode: number;
  readonly $metadata: { httpStatusCode: number; requestId?: string };
  readonly Key?: string | null;
  readonly UploadId?: string | null;
  declare readonly resultUnknown?: boolean;

  constructor(
    operation: string,
    statusCode: number,
    s3Code?: string,
    s3Message?: string,
    requestId?: string,
    identifiers: { Key?: string | null; UploadId?: string | null } = {}
  ) {
    const code = s3Code ? ' ' + s3Code : '';
    const detail = s3Message ? ': ' + s3Message : '';
    super(`R2 ${operation} failed with HTTP ${statusCode}${code}${detail}`);
    this.name = s3Code ?? 'R2RequestError';
    this.statusCode = statusCode;
    this.$metadata = { httpStatusCode: statusCode, requestId };
    this.Key = identifiers.Key;
    this.UploadId = identifiers.UploadId;
  }
}

export interface R2StorageAdapter extends StorageAdapter {
  capabilities: StorageAdapterCapabilities & {
    proxyMultipart: boolean;
    storedChecksums: boolean;
    conditionalWrites: boolean;
    listObjects: boolean;
  };
  proxyMultipart?: ProxyMultipart;
  statObject(input: { key: string; target?: string }): Promise<R2ObjectStat>;
  putObject?(input: R2PutObjectInput): Promise<R2ObjectStat>;
  getObject?(input: { key: string; range?: { start: number; endInclusive: number } }):
    Promise<R2ObjectStat & { body: ReadableStream<Uint8Array> }>;
  listObjects?(input: { prefix?: string; cursor?: string; limit?: number }):
    Promise<{ keys: string[]; cursor?: string }>;
}

const CAPABILITIES: R2StorageAdapter['capabilities'] = {
  signedUploadUrls: true,
  signedDownloadUrls: true,
  multipart: true,
  proxyMultipart: false,
  storedChecksums: false,
  conditionalWrites: false,
  listObjects: false,
  proxyStreamingUpload: false,
  proxyStreamingDownload: true,
};

const XML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => XML_ESCAPES[char]);
}

// Tags, matched at one position. An attribute value cannot contain `<`, so a
// quote that is never closed ends the match at the next tag.
const XML_OPEN_TAG =
  /<((?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*))(?:\s+[^\s=<>"'/]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*(\/?)>/y;
const XML_CLOSE_TAG = /<\/((?:[A-Za-z_][\w.-]*:)?[A-Za-z_][\w.-]*)\s*>/y;
const XML_CDATA = '<![CDATA[';
// The first `Code` tag anywhere, with its value when that is plain text.
const XML_PLAIN_CODE =
  /<(?:[A-Za-z_][\w.-]*:)?Code(?:\s[^>]*)?>(?:([^<]*)<\/(?:[A-Za-z_][\w.-]*:)?Code\s*>)?/;
const XML_SECTIONS = [[XML_CDATA, ']]>'], ['<!--', '-->'], ['<?', '?>'], ['<!DOCTYPE', '>']] as const;
// A declaration whose encoding is not plainly UTF-8, which every answer is decoded as.
const XML_OTHER_ENCODING = /^\s*<\?xml\s[^<]*?\bencoding\s*=(?!\s*(["'])utf-8\1)/i;

interface XmlElement {
  tag: string;
  name: string;
  text: string;
  hasChildren: boolean;
  unreadable: boolean;
}

// Every character XML 1.0 does not allow, written out or as a reference.
const XML_FORBIDDEN = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const XML_REFERENCE = /&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g;

/**
 * True when written-out characters (text or CDATA) have no single reading: XML
 * forbids one, a carriage return stands for a line feed, or U+FFFD may replace
 * bytes that were not UTF-8. A name that really holds U+FFFD is not told apart
 * from that and stays unconfirmed; only `&#xFFFD;` is certain.
 */
function hasUnclearCharacter(characters: string): boolean {
  return XML_FORBIDDEN.test(characters) || /[\r\uFFFD]/.test(characters);
}

/** True when a "&" starts no valid reference. Stricter than `decodeXml`, which also takes `&#X41;`. */
function hasUnknownReference(raw: string): boolean {
  const withoutReferences = raw.replace(XML_REFERENCE, (reference) => {
    const character = decodeXml(reference);
    return character === reference || XML_FORBIDDEN.test(character) ? reference : '';
  });
  return withoutReferences.includes('&');
}

/** True when text outside CDATA has no single reading. */
function isUnreadable(raw: string): boolean {
  return hasUnknownReference(raw) || raw.includes(']]>') || hasUnclearCharacter(raw);
}

/** True when an attribute of an opening tag cannot be read. `]]>` and a carriage return are allowed there. */
function hasUnreadableAttribute(openTag: string): boolean {
  return hasUnknownReference(openTag) || hasUnclearCharacter(openTag.replaceAll('\r', ' '));
}

/** True when XML does not allow this comment, processing instruction or DOCTYPE inside an element. */
function isMisplacedSection(start: string, content: string): boolean {
  if (XML_FORBIDDEN.test(content)) return true;
  if (start === '<!--') return content.includes('--') || content.endsWith('-');
  return start !== '<?' || !/^(?!xml(?:\s|$))[a-z_:][\w.:-]*(?:\s|$)/i.test(content);
}

interface S3Document {
  /**
   * Text of the first non-empty `name` element, preferring a direct child of
   * the `Error` (or root) element. The `Code` of an `Error` is only ever its
   * own: a nested one may be about another object or upload.
   */
  text(name: string): string | undefined;
  /**
   * What direct children of the `Error` element say `name` is: `undefined`
   * when no element has that name, and `null` when they are empty, nested,
   * unreadable or contradictory, or only another element holds one. Also `null` when the
   * document has elements but no `Error`, breaks off, is malformed or holds
   * more than one root or an `Error` after the first, since another part could
   * name something else. Also `null` when the document declares an encoding
   * other than UTF-8, the `Error` tag is unreadable or a child of `Error` has
   * another prefix than it.
   */
  identifier(name: string): string | null | undefined;
}

/** Read an S3 response in one forward pass, stopping at the first malformed tag. */
function readS3Document(xml: string): S3Document {
  const anywhere = new Map<string, string>();
  const direct = new Map<string, string | null>();
  const names = new Set<string>();
  const unreadable = new Set<string>();
  const open: XmlElement[] = [];
  let owner: XmlElement | undefined;
  let ownerClosed = false;
  let single = !XML_OTHER_ENCODING.test(xml);

  function close(element: XmlElement): void {
    const { name, text, hasChildren } = element;
    if (element === owner) ownerClosed = true;
    const value = (!hasChildren && text) || null;
    if (value !== null && !anywhere.has(name)) anywhere.set(name, value);
    if (open.length > 0 && open[open.length - 1] === owner) {
      direct.set(name, direct.has(name) && direct.get(name) !== value ? null : value);
      if (element.unreadable) unreadable.add(name);
    }
  }

  /** Text outside the root element means this is not one XML document. */
  function addText(text: string, isTextUnreadable: boolean): void {
    const element = open[open.length - 1];
    if (element) {
      element.text += text;
      element.unreadable ||= isTextUnreadable;
    } else if (text.trim()) single = false;
  }

  /** Read the markup at `at` and return the position after it, or -1 when it is malformed. */
  function readMarkup(at: number): number {
    const parent = open[open.length - 1];
    const section = XML_SECTIONS.find(([start]) => xml.startsWith(start, at));
    if (section) {
      const [start, end] = section;
      const endAt = xml.indexOf(end, at + start.length);
      if (endAt < 0) return -1;
      const content = xml.slice(at + start.length, endAt);
      if (start === XML_CDATA) addText(content, hasUnclearCharacter(content));
      else addText('', isMisplacedSection(start, content));
      return endAt + end.length;
    }
    XML_CLOSE_TAG.lastIndex = XML_OPEN_TAG.lastIndex = at;
    const closing = XML_CLOSE_TAG.exec(xml);
    if (closing) {
      if (parent?.tag !== closing[1]) return -1;
      open.pop();
      close(parent);
      return XML_CLOSE_TAG.lastIndex;
    }
    const opening = XML_OPEN_TAG.exec(xml);
    if (!opening) return -1;
    const [, tag, name, selfClosing] = opening;
    const element: XmlElement = { tag, name, text: '', hasChildren: false, unreadable: hasUnreadableAttribute(opening[0]) };
    names.add(name);
    if (parent) parent.hasChildren = true;
    if (ownerClosed && (!parent || name === 'Error')) single = false;
    if (name === 'Error' && element.unreadable) single = false;
    if (parent?.name === 'Error' && tag.slice(0, -name.length) !== parent.tag.slice(0, -'Error'.length)) single = false;
    if (!owner || (name === 'Error' && owner.name !== 'Error')) {
      owner = element;
      direct.clear();
      unreadable.clear();
    }
    if (selfClosing) close(element);
    else open.push(element);
    return XML_OPEN_TAG.lastIndex;
  }

  let at = 0;
  while (at >= 0 && at < xml.length) {
    const next = xml.indexOf('<', at);
    const textEnd = next < 0 ? xml.length : next;
    const raw = xml.slice(at, textEnd);
    addText(decodeXml(raw), isUnreadable(raw));
    at = next < 0 ? textEnd : readMarkup(next);
  }
  const complete = at >= 0 && open.length === 0 && single;

  return {
    text: (name) => direct.get(name) ?? (name === 'Code' && owner?.name === 'Error' ? undefined : anywhere.get(name)),
    identifier: (name) => {
      if (!complete || (owner && owner.name !== 'Error') || unreadable.has(name)) return null;
      return direct.has(name) || !names.has(name) ? direct.get(name) : null;
    },
  };
}

/** Local name of the document's root element, without its namespace prefix. */
function xmlRootName(xml: string): string | undefined {
  // Skip a BOM, the XML declaration, processing instructions, comments, a
  // doctype and whitespace (S3 pads slow completions with spaces).
  const body = xml.replace(/^\uFEFF?(?:\s|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)*/i, '');
  return /^<(?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)[\s/>]/.exec(body)?.[1];
}

// S3 error codes that say the request was refused, not carried out.
const THROTTLING_CODES = new Set([
  'SlowDown',
  'Throttling',
  'ThrottlingException',
  'ThrottledException',
  'RequestThrottled',
  'RequestThrottledException',
  'RequestLimitExceeded',
  'TooManyRequests',
  'TooManyRequestsException',
]);

// S3 error codes worth retrying whatever the HTTP status (the SDK's throttling
// and transient codes, plus the server-side codes S3 can embed in a 200).
const RETRYABLE_CODES = new Set([
  ...THROTTLING_CODES,
  'InternalError',
  'ServiceUnavailable',
  'RequestTimeout',
  'RequestTimeoutException',
]);

function resolveRetry(options: R2RetryOptions | undefined): Required<R2RetryOptions> {
  // Per-field defaults, so an explicit `undefined` still means "use the default".
  const retry = {
    maxAttempts: options?.maxAttempts ?? 3,
    baseDelayMs: options?.baseDelayMs ?? 100,
    maxDelayMs: options?.maxDelayMs ?? 20_000,
  };
  if (!Number.isInteger(retry.maxAttempts) || retry.maxAttempts < 1) {
    throw createStorageError('R2 retry.maxAttempts must be a positive integer', 'STORAGE_CONFIG_INVALID');
  }
  for (const field of ['baseDelayMs', 'maxDelayMs'] as const) {
    if (!Number.isFinite(retry[field]) || retry[field] < 0) {
      throw createStorageError(`R2 retry.${field} must be a non-negative number`, 'STORAGE_CONFIG_INVALID');
    }
  }
  return retry;
}

function isAbortError(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'AbortError';
}

function trimTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end--;
  return path.slice(0, end);
}

function resolveEndpoint(config: R2S3Config): string {
  if (config.endpoint) {
    const url = new URL(config.endpoint);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw createStorageError('R2 endpoint must be an http(s) URL', 'STORAGE_CONFIG_INVALID');
    }
    return `${url.origin}${trimTrailingSlashes(url.pathname)}`;
  }
  if (!/^[A-Za-z0-9-]+$/.test(config.accountId ?? '')) {
    throw createStorageError('R2 accountId must be a non-empty account ID', 'STORAGE_CONFIG_INVALID');
  }
  return config.jurisdiction
    ? `https://${config.accountId}.${config.jurisdiction}.r2.cloudflarestorage.com`
    : `https://${config.accountId}.r2.cloudflarestorage.com`;
}

function assertValidKey(key: string): string {
  if (typeof key !== 'string' || key.length === 0) {
    throw createStorageError('Object key must be a non-empty string', 'STORAGE_KEY_INVALID');
  }
  // fetch() resolves `.` and `..` path segments (even percent-encoded ones), so
  // such a key would address a different object than the one that was signed.
  if (key.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw createStorageError('Object key must not contain "." or ".." path segments', 'STORAGE_KEY_INVALID');
  }
  try {
    return encodeS3Key(key);
  } catch {
    throw createStorageError('Object key must be valid Unicode', 'STORAGE_KEY_INVALID');
  }
}

function emptyStream(): ReadableStream {
  return new ReadableStream({
    start(controller) {
      controller.close();
    },
  });
}

/** Cloudflare R2 storage via a Workers binding, the SigV4 S3 API, or both. */
export function createR2StorageAdapter(
  config: R2StorageConfig | R2BindingStorageConfig | R2CheckedWriteStorageConfig,
): R2StorageAdapter {
  const { binding } = config;
  if (binding === undefined) return createS3Adapter(config);
  if (!binding || !(['head', 'get', 'put', 'delete', 'createMultipartUpload'] as const).every(
    (method) => typeof binding[method] === 'function'
  )) {
    throw createStorageError('R2 binding must be an R2Bucket', 'STORAGE_CONFIG_INVALID');
  }

  let s3: StorageAdapter | undefined;
  if (config.bucket !== undefined || config.accessKeyId !== undefined ||
      config.secretAccessKey !== undefined || config.accountId !== undefined) {
    if (typeof config.accountId !== 'string' || config.accountId.length === 0) {
      throw createStorageError('R2 accountId is required with signing credentials', 'STORAGE_CONFIG_INVALID');
    }
    s3 = createS3Adapter(config);
  }
  const unsupported = async (): Promise<never> => {
    throw createStorageError('R2 signing requires S3 API credentials', 'STORAGE_CAPABILITY_UNSUPPORTED');
  };
  const proxyMultipart = typeof binding.resumeMultipartUpload === 'function'
    ? createProxyMultipart(binding, assertValidKey)
    : undefined;
  const checkedWrites = config.checkedWrites === true;
  const get = async ({ key, range }: { key: string; range?: { start: number; endInclusive: number } }) => {
    assertValidKey(key);
    const options = range
      ? { range: { offset: range.start, length: range.endInclusive - range.start + 1 } }
      : undefined;
    const object = await binding.get(key, options);
    if (!object) throw createNotFoundError();
    const { body } = object;
    // The native getter checks the stream brand and preserves its lock state.
    Reflect.get(ReadableStream.prototype, 'locked', body);
    return { object, body: body as ReadableStream<Uint8Array> };
  };

  return {
    name: 'r2',
    capabilities: {
      signedUploadUrls: s3 !== undefined,
      signedDownloadUrls: s3 !== undefined,
      multipart: s3 !== undefined,
      proxyMultipart: proxyMultipart !== undefined,
      storedChecksums: checkedWrites,
      conditionalWrites: checkedWrites,
      listObjects: typeof binding.list === 'function',
      proxyStreamingUpload: true,
      proxyStreamingDownload: true,
    },
    signUploadUrl: s3?.signUploadUrl ?? unsupported,
    signDownloadUrl: s3?.signDownloadUrl ?? unsupported,
    proxyMultipart,
    createMultipartUpload: s3?.createMultipartUpload ?? unsupported,
    signMultipartUploadPartUrl: s3?.signMultipartUploadPartUrl ?? unsupported,
    completeMultipartUpload: s3?.completeMultipartUpload ?? unsupported,
    abortMultipartUpload: s3?.abortMultipartUpload ?? unsupported,

    async statObject({ key }) {
      assertValidKey(key);
      const object = await binding.head(key);
      if (!object) throw createNotFoundError(undefined, key);
      return bindingStat(key, object);
    },

    async putObject(input) {
      assertValidKey(input.key);
      if (!checkedWrites && (input.sha256 !== undefined || input.ifAbsent === true)) {
        throw createStorageError('R2 binding checked writes are not enabled', 'STORAGE_CAPABILITY_UNSUPPORTED');
      }
      return putBindingObject(binding, input, checkedWrites);
    },

    async getObject(input) {
      const { object, body } = await get(input);
      try {
        return { ...bindingStat(input.key, object), body };
      } catch (error) {
        await body.cancel().catch(() => {});
        throw error;
      }
    },

    async listObjects({ prefix, cursor, limit }) {
      if (!binding.list) throw createStorageError('R2 binding cannot list objects', 'STORAGE_CAPABILITY_UNSUPPORTED');
      const page = await binding.list({ prefix, cursor, limit });
      return { keys: page.objects.map(({ key }) => key), ...(page.truncated && { cursor: page.cursor }) };
    },

    async deleteObject({ key }) {
      assertValidKey(key);
      await binding.delete(key);
    },

    async openUploadStream({ key, contentType }) {
      assertValidKey(key);
      return createBindingUploadStream(binding, key, contentType);
    },

    async openDownloadStream(input) {
      return (await get(input)).body;
    },
  };
}

function createS3Adapter(config: R2S3Config): R2StorageAdapter {
  function required(field: 'bucket' | 'accessKeyId' | 'secretAccessKey'): string {
    const value = config[field];
    if (typeof value !== 'string' || value.length === 0) {
      throw createStorageError(`R2 ${field} is required`, 'STORAGE_CONFIG_INVALID');
    }
    return value;
  }
  const bucket = required('bucket');
  const credentials: SigV4Credentials = {
    accessKeyId: required('accessKeyId'),
    secretAccessKey: required('secretAccessKey'),
  };
  const baseUrl = `${resolveEndpoint(config)}/${encodeRfc3986(bucket)}`;
  const scope: SigV4Scope = { region: config.region ?? 'auto', service: 's3' };
  const doFetch: R2Fetch = config.fetch ?? ((input, init) => fetch(input, init));
  const retry = resolveRetry(config.retry);

  function objectUrl(key: string, query: Array<[string, string]> = []): string {
    const path = `${baseUrl}/${assertValidKey(key)}`;
    if (query.length === 0) return path;
    return `${path}?${query
      .map(([name, value]) => (value === '' ? encodeRfc3986(name) : `${encodeRfc3986(name)}=${encodeRfc3986(value)}`))
      .join('&')}`;
  }

  /** `noCodeMessage` describes a response that carries neither an S3 code nor a message. */
  function toError(operation: string, response: Response, text: string, noCodeMessage?: string): R2RequestError {
    const document = readS3Document(text);
    const code = document.text('Code');
    const otherBucket = ['Bucket', 'BucketName'].some((name) => {
      const named = document.identifier(name);
      return named !== undefined && named !== bucket;
    });
    // A code without one reading confirms nothing, so no name in the answer counts, nor a missing one beside it.
    // Without any code, the error claims nothing and may say what it names.
    const isCodeUnclear = code !== undefined && document.identifier('Code') === null &&
      ['Key', 'UploadId', 'Bucket', 'BucketName'].some((name) => document.identifier(name) !== undefined);
    // Without a name, only a plain code speaks for the object or upload of this request.
    const isPlainCode = code === undefined || decodeXml(XML_PLAIN_CODE.exec(text)?.[1] ?? '') === code;
    const identify = (name: string): string | null | undefined => {
      const named = document.identifier(name);
      return otherBucket || isCodeUnclear || (named === undefined && !isPlainCode) ? null : named;
    };
    return new R2RequestError(
      operation,
      response.status,
      code,
      document.text('Message') ?? (code ? undefined : noCodeMessage),
      response.headers.get('x-amz-request-id') ?? document.text('RequestId'),
      { Key: identify('Key'), UploadId: identify('UploadId') }
    );
  }

  interface SendOptions {
    headers?: Record<string, string>;
    body?: string;
    /** Read a successful response's body inside the retry loop and return it as `text`. */
    readBody?: boolean;
    /** Also retry a 200 whose body is an S3 error document with a retryable code. Implies `readBody`. */
    inspectOkBody?: boolean;
    /**
     * Repeat only a request that R2 refused, and mark a transport failure with
     * `resultUnknown`. For a request that must not arrive late.
     */
    onlyRetryRefused?: boolean;
  }

  interface SendResult {
    response: Response;
    /**
     * The body, read inside the retry loop. Set for every non-2xx response and
     * for a 2xx response when `readBody` or `inspectOkBody` is set; otherwise
     * the body is left unread for the caller.
     */
    text?: string;
  }

  function isRetryable(response: Response, text: string | undefined, inspectOkBody: boolean): boolean {
    if (response.status >= 500 || response.status === 429) return true;
    if (response.ok ? !inspectOkBody : response.status === 404) return false;
    const body = text ?? '';
    if (response.ok && xmlRootName(body) !== 'Error') return false;
    return RETRYABLE_CODES.has(readS3Document(body).text('Code') ?? '');
  }

  /** True when a failed response says that R2 refused the request for its rate. A timeout or an unclear code does not. */
  function isThrottled({ status }: Response, text = ''): boolean {
    return status === 429 || (status !== 408 && THROTTLING_CODES.has(readS3Document(text).identifier('Code') ?? ''));
  }

  /** True when a failed response says that R2 did not carry out the request. */
  function isRefused(response: Response, text = ''): boolean {
    const { status } = response;
    return isThrottled(response, text) ||
      (status >= 300 && status < 500 && status !== 408 && !RETRYABLE_CODES.has(readS3Document(text).text('Code') ?? ''));
  }

  function backoff(attempt: number, status?: number): Promise<void> {
    const base = status === 429 || status === 503 ? retry.baseDelayMs * 5 : retry.baseDelayMs;
    const delay = Math.random() * Math.min(retry.maxDelayMs, base * 2 ** (attempt - 1));
    return new Promise((resolve) => setTimeout(resolve, delay));
  }

  /**
   * Sign and send a request, retrying transient failures. Every part of the
   * response the adapter consumes itself (status, headers, and the body of an
   * error or of a `readBody` request) is read inside the loop, so a connection
   * that drops while a body is streaming is retried like any network error.
   * Only a successful response whose body belongs to the caller leaves the
   * loop unread. Returns the first non-retryable response, or the last one
   * once attempts run out; a transport failure on the last attempt, or any
   * abort, is thrown. With `onlyRetryRefused`, so is every transport failure.
   */
  async function send(method: string, url: string, options: SendOptions = {}): Promise<SendResult> {
    const payloadHash = options.body === undefined ? undefined : await sha256Hex(options.body);
    const inspectOkBody = options.inspectOkBody ?? false;
    const readOkBody = inspectOkBody || (options.readBody ?? false);
    for (let attempt = 1; ; attempt += 1) {
      const lastAttempt = attempt >= retry.maxAttempts;
      // Sign each attempt so a retry after a long backoff carries a fresh date.
      const headers = await signRequest(credentials, scope, { method, url, headers: options.headers, payloadHash });
      let response: Response;
      let text: string | undefined;
      try {
        response = await doFetch(url, { method, headers, body: options.body });
        // Error documents and the results the adapter parses are small.
        if (readOkBody || !response.ok) text = await response.text();
      } catch (error) {
        if (options.onlyRetryRefused) {
          // `Reflect.set` leaves a frozen error as it is. The caller gets the error `fetch` raised either way.
          if (typeof error === 'object' && error !== null) Reflect.set(error, 'resultUnknown', true);
          throw error;
        }
        if (lastAttempt || isAbortError(error)) throw error;
        await backoff(attempt);
        continue;
      }
      const mayRepeat = options.onlyRetryRefused
        ? !response.ok && isThrottled(response, text)
        : isRetryable(response, text, inspectOkBody);
      if (lastAttempt || !mayRepeat) {
        return { response, text };
      }
      await backoff(attempt, response.status);
    }
  }

  async function sendOk(operation: string, method: string, url: string, options?: SendOptions): Promise<SendResult> {
    const result = await send(method, url, options);
    if (!result.response.ok) {
      throw toError(operation, result.response, result.text ?? '');
    }
    return result;
  }

  async function presign(
    method: string,
    url: string,
    expiresInSeconds: number,
    headers?: Record<string, string>
  ): Promise<string> {
    assertValidSignedUrlExpiry(expiresInSeconds);
    return presignUrl(credentials, scope, { method, url, headers, expiresInSeconds });
  }

  function constraintHeaders(constraints: SignedUrlConstraints | undefined): Record<string, string> {
    const headers: Record<string, string> = {};
    if (constraints?.contentType) headers['content-type'] = constraints.contentType;
    if (constraints?.contentLength !== undefined) headers['content-length'] = String(constraints.contentLength);
    return headers;
  }

  async function probeMissingObject(url: string, key: string): Promise<void> {
    let confirmed = false;
    try {
      const method = 'GET';
      const headers = await signRequest(credentials, scope, { method, url, headers: { range: 'bytes=0-0' } });
      const response = await doFetch(url, { method, headers, redirect: 'manual', signal: AbortSignal.timeout(5000) });
      if (response.status === 404 && response.body) {
        confirmed = await isMissingObjectResponse(response.body, bucket, key, true);
      } else {
        void response.body?.cancel().catch(() => undefined);
        if (response.ok || response.status === 416) return;
      }
    } catch {
      // A failed probe leaves the original miss unnamed.
    }
    throw createNotFoundError(undefined, confirmed ? key : undefined);
  }

  return {
    name: 'r2',
    capabilities: { ...CAPABILITIES },

    async statObject({ key }): Promise<R2ObjectStat> {
      const url = objectUrl(key);
      let head = await send('HEAD', url);
      if (head.response.status === 404) {
        await probeMissingObject(url, key);
        head = await send('HEAD', url);
      }
      const { response, text } = head;
      if (response.status === 404) throw createNotFoundError();
      if (!response.ok) {
        throw toError('HeadObject', response, text ?? '');
      }
      const lastModified = response.headers.get('last-modified');
      const lastModifiedDate = lastModified ? new Date(lastModified) : undefined;
      return {
        key,
        size: Number(response.headers.get('content-length') ?? 0),
        contentType: response.headers.get('content-type') ?? undefined,
        etag: response.headers.get('etag') ?? undefined,
        lastModifiedAt:
          lastModifiedDate && !Number.isNaN(lastModifiedDate.getTime()) ? lastModifiedDate.toISOString() : undefined,
      };
    },

    async deleteObject(input: { key: string }): Promise<void> {
      const { response, text } = await send('DELETE', objectUrl(input.key), { onlyRetryRefused: true });
      if (!response.ok) {
        throw Object.assign(toError('DeleteObject', response, text ?? ''), { resultUnknown: !isRefused(response, text) });
      }
      await response.body?.cancel();
    },

    async signUploadUrl(input: {
      key: string;
      expiresInSeconds: number;
      constraints?: SignedUrlConstraints;
    }): Promise<{ url: string; headers?: Record<string, string> }> {
      const url = await presign(
        'PUT',
        objectUrl(input.key),
        input.expiresInSeconds,
        constraintHeaders(input.constraints)
      );
      return input.constraints?.contentType
        ? { url, headers: { 'Content-Type': input.constraints.contentType } }
        : { url };
    },

    async signDownloadUrl(input: {
      key: string;
      expiresInSeconds: number;
      constraints?: { responseContentType?: string };
    }): Promise<{ url: string; headers?: Record<string, string> }> {
      const query: Array<[string, string]> = input.constraints?.responseContentType
        ? [['response-content-type', input.constraints.responseContentType]]
        : [];
      return { url: await presign('GET', objectUrl(input.key, query), input.expiresInSeconds) };
    },

    async createMultipartUpload(input: {
      key: string;
      contentType?: string;
      metadata?: Record<string, string>;
    }): Promise<{ uploadId: string }> {
      const headers: Record<string, string> = {};
      if (input.contentType) headers['content-type'] = input.contentType;
      for (const [name, value] of Object.entries(input.metadata ?? {})) {
        headers[`x-amz-meta-${name.toLowerCase()}`] = value;
      }
      const { response, text = '' } = await sendOk(
        'CreateMultipartUpload',
        'POST',
        objectUrl(input.key, [['uploads', '']]),
        { headers, readBody: true }
      );
      if (xmlRootName(text) === 'Error') {
        throw toError('CreateMultipartUpload', response, text);
      }
      const uploadId = readS3Document(text).text('UploadId');
      if (!uploadId) {
        throw new R2RequestError(
          'CreateMultipartUpload',
          response.status,
          undefined,
          'response has no UploadId',
          response.headers.get('x-amz-request-id') ?? undefined
        );
      }
      return { uploadId };
    },

    async signMultipartUploadPartUrl(input: {
      key: string;
      uploadId: string;
      partNumber: number;
      expiresInSeconds: number;
      constraints?: SignedUrlConstraints;
    }): Promise<{ url: string; headers?: Record<string, string> }> {
      const headers: Record<string, string> = {};
      if (input.constraints?.contentLength !== undefined) {
        headers['content-length'] = String(input.constraints.contentLength);
      }
      const url = await presign(
        'PUT',
        objectUrl(input.key, [
          ['partNumber', String(input.partNumber)],
          ['uploadId', input.uploadId],
        ]),
        input.expiresInSeconds,
        headers
      );
      return { url };
    },

    async completeMultipartUpload(input: {
      key: string;
      uploadId: string;
      parts: Array<{ partNumber: number; etag: string }>;
    }): Promise<void> {
      assertMultipartParts(input.parts);
      const body =
        '<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
        [...input.parts]
          .sort((a, b) => a.partNumber - b.partNumber)
          .map((part) => `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${escapeXml(part.etag)}</ETag></Part>`)
          .join('') +
        '</CompleteMultipartUpload>';
      const { response, text = '' } = await sendOk(
        'CompleteMultipartUpload',
        'POST',
        objectUrl(input.key, [['uploadId', input.uploadId]]),
        { headers: { 'content-type': 'application/xml' }, body, inspectOkBody: true }
      );
      // S3 can report a failed completion inside a 200 response, so only a
      // CompleteMultipartUploadResult document counts as success.
      if (xmlRootName(text) !== 'CompleteMultipartUploadResult') {
        throw toError('CompleteMultipartUpload', response, text, 'response is not a CompleteMultipartUploadResult');
      }
    },

    async abortMultipartUpload(input: { key: string; uploadId: string }): Promise<void> {
      const { response } = await sendOk(
        'AbortMultipartUpload',
        'DELETE',
        objectUrl(input.key, [['uploadId', input.uploadId]])
      );
      await response.body?.cancel();
    },

    async openDownloadStream(input: {
      key: string;
      range?: { start: number; endInclusive: number };
    }): Promise<ReadableStream> {
      const headers: Record<string, string> = {};
      if (input.range) headers.range = `bytes=${input.range.start}-${input.range.endInclusive}`;
      // Ask for the stored bytes as-is. An object uploaded with a
      // Content-Encoding (for example gzip) would otherwise be decoded by
      // fetch, so the stream would not match the stored size or byte ranges.
      const { response, text } = await send(
        'GET',
        objectUrl(input.key, [['response-content-encoding', 'identity']]),
        { headers }
      );
      if (response.status === 404) {
        throw createNotFoundError();
      }
      if (!response.ok) {
        throw toError('GetObject', response, text ?? '');
      }
      return response.body ?? emptyStream();
    },
  };
}
