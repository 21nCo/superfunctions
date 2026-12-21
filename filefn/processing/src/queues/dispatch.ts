/**
 * Workers-safe HTTP client for dispatching queued FileFn processing envelopes
 * (`FILE-6`/`FILE-9`) to the processing container's `POST /jobs` route.
 *
 * Has no runtime or Node built-in dependencies so a Cloudflare Worker can
 * import it from `@filefn/processing/queues/dispatch` (or
 * `@filefn/processing/queues/cloudflare`) without bundling the image and OCR
 * processors the package root exports.
 */

export const DEFAULT_CONTAINER_BASE_URL = 'http://container';
export const DEFAULT_DISPATCH_RETRY_DELAY_SECONDS = 30;
export const MAX_DISPATCH_RETRY_DELAY_SECONDS = 86_400;
export const MAX_DISPATCH_ATTEMPTS = 1_000_000;
export const DEFAULT_DISPATCH_MAX_BODY_BYTES = 256 * 1024;
export const DEFAULT_DISPATCH_MAX_RESPONSE_BYTES = 64 * 1024;
export const MAX_JOB_FIELD_LENGTH = 512;

const MIN_BODY_BYTES = 1_024;
const MAX_CONFIGURABLE_BODY_BYTES = 16 * 1024 * 1024;
const MAX_CONFIGURABLE_RESPONSE_BYTES = 1_024 * 1_024;
const MAX_TIMEOUT_MS = 3_600_000;
const MAX_STORAGE_KEY_LENGTH = 2_048;
const MAX_MIME_TYPE_LENGTH = 256;
const MAX_FILE_NAME_LENGTH = 1_024;
const MAX_ERROR_CODE_LENGTH = 128;
const MAX_ERROR_MESSAGE_LENGTH = 256;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const CONTROL_CHARS_GLOBAL = /[\u0000-\u001f\u007f]+/g;
const LINE_OR_NULL_CHARS = /[\0\r\n]/;
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

/** FILE-6/9 queued processing job envelope forwarded to `POST /jobs`. */
export interface ProcessingJobEnvelope {
  fileId: string;
  versionId: string;
  idempotencyKey?: string;
  storageKey?: string;
  mimeType?: string;
  size?: number;
  fileName?: string;
  tenantId?: string;
  requestId?: string;
  jobId?: string;
  force?: boolean;
}

/** Scoped identity and delivery attempt preserved across container dispatch. */
export interface ProcessingJobIdentity {
  fileId: string;
  versionId: string;
  idempotencyKey?: string;
  jobId?: string;
  requestId?: string;
  tenantId?: string;
  attempts: number;
}

/** Structurally compatible with `@filefn/server`'s `ProcessorInstance`. */
export interface ContainerProcessorInstance {
  processor: string;
  instance: number;
}

export type ContainerSuccessOutcome =
  | { status: 'completed'; artifactsCreated: number; skippedProcessors: ContainerProcessorInstance[] }
  | { status: 'duplicate' };

export type ContainerRetryOutcome = { status: 'retry'; errors: string[] };

export type ContainerTerminalOutcome =
  | { status: 'dropped'; reason: 'invalid-job' | 'version-deleted' }
  | { status: 'failed'; errors: string[] };

export type ContainerJobOutcome =
  | ContainerSuccessOutcome
  | ContainerRetryOutcome
  | ContainerTerminalOutcome;

export type ProcessingDispatchRetryReason =
  | 'container-retry'
  | 'container-busy'
  | 'rate-limited'
  | 'unauthorized'
  | 'container-error'
  | 'http-error'
  | 'unexpected-redirect'
  | 'invalid-response'
  | 'network-error'
  | 'timeout'
  | 'aborted';

export type ProcessingDispatchTerminalReason =
  | 'invalid-envelope'
  | 'scope-mismatch'
  | 'invalid-request'
  | 'payload-too-large'
  | 'job-dropped'
  | 'job-failed';

export interface ProcessingDispatchSuccess {
  status: 'success';
  identity: ProcessingJobIdentity;
  httpStatus: 200;
  outcome: ContainerSuccessOutcome;
}

export interface ProcessingDispatchRetryable {
  status: 'retryable';
  reason: ProcessingDispatchRetryReason;
  identity: ProcessingJobIdentity;
  retryAfterSeconds: number;
  httpStatus?: number;
  errorCode?: string;
  message: string;
  errors?: string[];
  outcome?: ContainerRetryOutcome;
}

export interface ProcessingDispatchTerminal {
  status: 'terminal';
  reason: ProcessingDispatchTerminalReason;
  identity?: ProcessingJobIdentity;
  httpStatus?: number;
  errorCode?: string;
  message: string;
  errors?: string[];
  outcome?: ContainerTerminalOutcome;
}

export type ProcessingDispatchResult =
  | ProcessingDispatchSuccess
  | ProcessingDispatchRetryable
  | ProcessingDispatchTerminal;

export interface ContainerFetchResponse {
  readonly status: number;
  readonly headers: Pick<Headers, 'get'>;
  readonly body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

/** Trusted container HTTP binding (e.g. a Cloudflare Container / Durable Object stub). */
export interface ProcessingContainerBinding {
  fetch(input: string, init?: RequestInit): Promise<ContainerFetchResponse>;
}

export interface ProcessingContainerDispatcherOptions {
  /** Trusted binding whose `fetch` reaches the processing container. */
  container: ProcessingContainerBinding;
  /** Container base URL; defaults to `http://container` (posts to `http://container/jobs`). */
  baseUrl?: string;
  /** Bearer token sent as `Authorization: Bearer <token>`. Required unless `allowUnauthenticated` is `true`. */
  token?: string;
  /** Opts out of bearer authentication when only a trusted caller can reach the container. */
  allowUnauthenticated?: boolean;
  /** Optional host-selected tenant scope enforced fail-closed against every envelope's `tenantId`. */
  tenantId?: string;
  /** Default retry delay in seconds when no valid `Retry-After` header is present (0..86400; default 30). */
  defaultRetryDelaySeconds?: number;
  /** Upper bound on returned `retryAfterSeconds` (0..86400; default 86400). */
  maxRetryDelaySeconds?: number;
  /** Largest serialized `POST /jobs` request body in bytes (1024..16777216; default 262144). */
  maxBodyBytes?: number;
  /** Largest container response body read in bytes (1024..1048576; default 65536). */
  maxResponseBytes?: number;
  /** Optional per-request timeout in milliseconds (1..3600000). */
  timeoutMs?: number;
  /** Clock for HTTP-date `Retry-After` headers; defaults to `Date.now`. */
  now?: () => number;
}

export interface ProcessingJobDispatchOptions {
  /** 1-based delivery attempt (e.g. Cloudflare `Message.attempts`); defaults to 1. */
  attempts?: number;
  /** Optional host-selected tenant scope for this dispatch (must match dispatcher `tenantId` if both are set). */
  tenantId?: string;
  /** Optional abort signal for this dispatch request. */
  signal?: AbortSignal;
}

export type ProcessingJobDispatchFn = (
  envelope: unknown,
  options?: ProcessingJobDispatchOptions,
) => Promise<ProcessingDispatchResult>;

export interface ProcessingContainerDispatcher {
  readonly endpoint: string;
  dispatch: ProcessingJobDispatchFn;
}

const textEncoder = new TextEncoder();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isBoundedId(value: unknown, maxLength = MAX_JOB_FIELD_LENGTH): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    value.trim().length > 0 &&
    !CONTROL_CHARS.test(value)
  );
}

function ownProperty(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function assertIntegerRange(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: ${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function normalizeJobsEndpoint(baseUrl: unknown): string {
  if (typeof baseUrl !== 'string' || baseUrl.length === 0 || baseUrl !== baseUrl.trim() || CONTROL_CHARS.test(baseUrl)) {
    throw new TypeError('FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: baseUrl must be a valid http(s) URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new TypeError('FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: baseUrl must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError('FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: baseUrl protocol must be http: or https:');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new TypeError('FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: baseUrl must not include credentials');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new TypeError('FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: baseUrl must not include query or fragment');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}/jobs`;
}

/** Validates and copies an untrusted FILE-6/9 job envelope into a clean allowlisted object. */
export function parseProcessingJobEnvelope(
  input: unknown,
): { ok: true; job: ProcessingJobEnvelope } | { ok: false; message: string } {
  if (!isPlainObject(input)) return { ok: false, message: 'job envelope must be a plain object' };

  const fileId = ownProperty(input, 'fileId');
  if (!isBoundedId(fileId)) return { ok: false, message: `job.fileId must be a non-empty string up to ${MAX_JOB_FIELD_LENGTH} characters` };
  const versionId = ownProperty(input, 'versionId');
  if (!isBoundedId(versionId)) return { ok: false, message: `job.versionId must be a non-empty string up to ${MAX_JOB_FIELD_LENGTH} characters` };

  const job: ProcessingJobEnvelope = { fileId, versionId };
  const boundedFields: Array<[keyof ProcessingJobEnvelope, number]> = [
    ['idempotencyKey', MAX_JOB_FIELD_LENGTH],
    ['jobId', MAX_JOB_FIELD_LENGTH],
    ['requestId', MAX_JOB_FIELD_LENGTH],
    ['tenantId', MAX_JOB_FIELD_LENGTH],
    ['storageKey', MAX_STORAGE_KEY_LENGTH],
    ['mimeType', MAX_MIME_TYPE_LENGTH],
  ];
  for (const [field, maxLen] of boundedFields) {
    const value = ownProperty(input, field);
    if (value === undefined) continue;
    if (!isBoundedId(value, maxLen)) {
      return { ok: false, message: `job.${field} must be a non-empty string up to ${maxLen} characters` };
    }
    (job as unknown as Record<string, unknown>)[field] = value;
  }

  const fileName = ownProperty(input, 'fileName');
  if (fileName !== undefined) {
    if (typeof fileName !== 'string' || fileName.length > MAX_FILE_NAME_LENGTH || LINE_OR_NULL_CHARS.test(fileName)) {
      return { ok: false, message: `job.fileName must be a string up to ${MAX_FILE_NAME_LENGTH} characters without null or line break characters` };
    }
    job.fileName = fileName;
  }

  const size = ownProperty(input, 'size');
  if (size !== undefined) {
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      return { ok: false, message: 'job.size must be a non-negative safe integer' };
    }
    job.size = size;
  }

  const force = ownProperty(input, 'force');
  if (force !== undefined) {
    if (typeof force !== 'boolean') return { ok: false, message: 'job.force must be a boolean' };
    job.force = force;
  }

  return { ok: true, job };
}

function parseAttempts(value: unknown): number | undefined {
  if (value === undefined) return 1;
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_DISPATCH_ATTEMPTS ? value : undefined;
}

function parseRetryAfterSeconds(header: string | null, nowMs: number, maxSeconds: number): number | undefined {
  if (typeof header !== 'string') return undefined;
  const trimmed = header.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? Math.min(seconds, maxSeconds) : maxSeconds;
  }
  // RFC 9110 HTTP-date values always contain weekday/month letters; reject bare numeric strings.
  if (/[A-Za-z]/.test(trimmed)) {
    const parsedMs = Date.parse(trimmed);
    if (Number.isFinite(parsedMs)) {
      return Math.min(Math.max(0, Math.ceil((parsedMs - nowMs) / 1000)), maxSeconds);
    }
  }
  return undefined;
}

async function cancelResponseBody(response: ContainerFetchResponse): Promise<void> {
  try {
    await response.body?.cancel?.();
  } catch {
    // Best-effort stream cleanup.
  }
}

async function readBoundedText(
  response: ContainerFetchResponse,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const declared = response.headers.get('content-length')?.trim();
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    await cancelResponseBody(response);
    return { ok: false };
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, text: new TextDecoder().decode(merged) };
  }

  const text = await response.text();
  return textEncoder.encode(text).byteLength <= maxBytes ? { ok: true, text } : { ok: false };
}

function parseJsonSafe(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function parseContainerOutcome(raw: unknown): ContainerJobOutcome | undefined {
  if (!isPlainObject(raw)) return undefined;
  const outcome = ownProperty(raw, 'outcome');
  if (!isPlainObject(outcome)) return undefined;

  const status = ownProperty(outcome, 'status');
  if (status === 'duplicate') return { status: 'duplicate' };
  if (status === 'completed') {
    const artifactsCreated = ownProperty(outcome, 'artifactsCreated');
    const skippedRaw = ownProperty(outcome, 'skippedProcessors');
    if (typeof artifactsCreated !== 'number' || !Number.isSafeInteger(artifactsCreated) || artifactsCreated < 0 || !Array.isArray(skippedRaw)) {
      return undefined;
    }
    const skippedProcessors: ContainerProcessorInstance[] = [];
    for (const item of skippedRaw) {
      if (!isPlainObject(item)) return undefined;
      const processor = ownProperty(item, 'processor');
      const instance = ownProperty(item, 'instance');
      if (!isBoundedId(processor) || typeof instance !== 'number' || !Number.isSafeInteger(instance) || instance < 1) {
        return undefined;
      }
      skippedProcessors.push({ processor, instance });
    }
    return { status: 'completed', artifactsCreated, skippedProcessors };
  }
  if (status === 'dropped') {
    const reason = ownProperty(outcome, 'reason');
    return reason === 'invalid-job' || reason === 'version-deleted' ? { status: 'dropped', reason } : undefined;
  }
  if (status === 'retry' || status === 'failed') {
    const errors = ownProperty(outcome, 'errors');
    if (!Array.isArray(errors) || !errors.every((entry): entry is string => typeof entry === 'string')) return undefined;
    return { status, errors: [...errors] };
  }
  return undefined;
}

function sanitizeMessage(value: string): string {
  return value.replace(CONTROL_CHARS_GLOBAL, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_MESSAGE_LENGTH);
}

function parseContainerError(raw: unknown): { code?: string; message?: string } {
  if (!isPlainObject(raw)) return {};
  const errorObj = ownProperty(raw, 'error');
  if (!isPlainObject(errorObj)) return {};

  const rawCode = ownProperty(errorObj, 'code');
  const trimmedCode = typeof rawCode === 'string' ? rawCode.trim() : '';
  const code =
    trimmedCode.length > 0 && trimmedCode.length <= MAX_ERROR_CODE_LENGTH && PRINTABLE_ASCII.test(trimmedCode)
      ? trimmedCode
      : undefined;

  const rawMessage = ownProperty(errorObj, 'message');
  const cleanedMessage = typeof rawMessage === 'string' ? sanitizeMessage(rawMessage) : '';
  return { code, message: cleanedMessage.length > 0 ? cleanedMessage : undefined };
}

function classifyRetryStatus(status: number): ProcessingDispatchRetryReason {
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate-limited';
  if (status === 503) return 'container-busy';
  if (status >= 500 && status <= 599) return 'container-error';
  if (status >= 200 && status < 300) return 'invalid-response';
  return 'http-error';
}

function buildIdentity(job: ProcessingJobEnvelope, attempts: number): ProcessingJobIdentity {
  return {
    fileId: job.fileId,
    versionId: job.versionId,
    ...(job.idempotencyKey !== undefined ? { idempotencyKey: job.idempotencyKey } : {}),
    ...(job.jobId !== undefined ? { jobId: job.jobId } : {}),
    ...(job.requestId !== undefined ? { requestId: job.requestId } : {}),
    ...(job.tenantId !== undefined ? { tenantId: job.tenantId } : {}),
    attempts,
  };
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as AbortSignal).aborted === 'boolean' &&
    typeof (value as AbortSignal).addEventListener === 'function'
  );
}

function classifyContainerResponse(
  httpStatus: number,
  rawBody: { ok: true; text: string } | { ok: false },
  identity: ProcessingJobIdentity,
  retryAfterSeconds: number,
): ProcessingDispatchResult {
  if (httpStatus === 200) {
    if (!rawBody.ok) {
      return { status: 'retryable', reason: 'invalid-response', identity, httpStatus, retryAfterSeconds, message: 'container response exceeded size limit' };
    }
    const parsedJson = parseJsonSafe(rawBody.text);
    const outcome = parsedJson.ok ? parseContainerOutcome(parsedJson.value) : undefined;
    if (!outcome) {
      return { status: 'retryable', reason: 'invalid-response', identity, httpStatus, retryAfterSeconds, message: 'container returned an invalid job outcome payload' };
    }
    if (outcome.status === 'completed' || outcome.status === 'duplicate') {
      return { status: 'success', identity, httpStatus: 200, outcome };
    }
    if (outcome.status === 'retry') {
      return {
        status: 'retryable',
        reason: 'container-retry',
        identity,
        httpStatus: 200,
        retryAfterSeconds,
        outcome,
        errors: [...outcome.errors],
        message: (outcome.errors[0] && sanitizeMessage(outcome.errors[0])) || 'container requested retry',
      };
    }
    if (outcome.status === 'dropped') {
      return { status: 'terminal', reason: 'job-dropped', identity, httpStatus: 200, outcome, message: `container dropped job (${outcome.reason})` };
    }
    return {
      status: 'terminal',
      reason: 'job-failed',
      identity,
      httpStatus: 200,
      outcome,
      errors: [...outcome.errors],
      message: (outcome.errors[0] && sanitizeMessage(outcome.errors[0])) || 'container reported terminal job failure',
    };
  }

  const parsedJson = rawBody.ok ? parseJsonSafe(rawBody.text) : { ok: false as const };
  const parsedError = parsedJson.ok ? parseContainerError(parsedJson.value) : {};
  const errorFields = parsedError.code ? { errorCode: parsedError.code } : {};

  if (httpStatus === 400) {
    return { status: 'terminal', reason: 'invalid-request', identity, httpStatus, ...errorFields, message: parsedError.message ?? 'container rejected request as invalid' };
  }
  if (httpStatus === 413) {
    return { status: 'terminal', reason: 'payload-too-large', identity, httpStatus, ...errorFields, message: parsedError.message ?? 'container rejected request body as too large' };
  }
  return {
    status: 'retryable',
    reason: classifyRetryStatus(httpStatus),
    identity,
    httpStatus,
    retryAfterSeconds,
    ...errorFields,
    message: parsedError.message ?? `container returned HTTP ${httpStatus}`,
  };
}

/**
 * Creates a typed, Workers-safe dispatcher for FileFn's container `POST /jobs`
 * route. Validates configuration at creation (requiring a bearer token unless
 * `allowUnauthenticated: true` is set) and returns typed `success`,
 * `retryable`, or `terminal` outcomes without throwing on runtime failures.
 */
export function createProcessingContainerDispatcher(
  options: ProcessingContainerDispatcherOptions,
): ProcessingContainerDispatcher {
  if (!options || typeof options !== 'object') {
    throw new TypeError('FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: options object is required');
  }
  const { container } = options;
  if (!container || (typeof container !== 'object' && typeof container !== 'function') || typeof container.fetch !== 'function') {
    throw new TypeError('FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: container binding with fetch() is required');
  }

  const endpoint = normalizeJobsEndpoint(options.baseUrl ?? DEFAULT_CONTAINER_BASE_URL);
  if (options.allowUnauthenticated !== undefined && typeof options.allowUnauthenticated !== 'boolean') {
    throw new TypeError('FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: allowUnauthenticated must be a boolean');
  }

  let token: string | undefined;
  if (options.token !== undefined) {
    if (typeof options.token !== 'string' || options.token.length === 0 || options.token !== options.token.trim() || CONTROL_CHARS.test(options.token)) {
      throw new TypeError('FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: token must be a non-empty string without control characters');
    }
    token = options.token;
  } else if (options.allowUnauthenticated !== true) {
    throw new TypeError('FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: token is required unless allowUnauthenticated is true');
  }

  let configuredTenantId: string | undefined;
  if (options.tenantId !== undefined) {
    if (!isBoundedId(options.tenantId)) {
      throw new TypeError(`FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: tenantId must be a non-empty string up to ${MAX_JOB_FIELD_LENGTH} characters`);
    }
    configuredTenantId = options.tenantId;
  }

  const maxRetryDelaySeconds = assertIntegerRange('maxRetryDelaySeconds', options.maxRetryDelaySeconds ?? MAX_DISPATCH_RETRY_DELAY_SECONDS, 0, MAX_DISPATCH_RETRY_DELAY_SECONDS);
  const defaultRetryDelaySeconds = assertIntegerRange('defaultRetryDelaySeconds', options.defaultRetryDelaySeconds ?? DEFAULT_DISPATCH_RETRY_DELAY_SECONDS, 0, maxRetryDelaySeconds);
  const maxBodyBytes = assertIntegerRange('maxBodyBytes', options.maxBodyBytes ?? DEFAULT_DISPATCH_MAX_BODY_BYTES, MIN_BODY_BYTES, MAX_CONFIGURABLE_BODY_BYTES);
  const maxResponseBytes = assertIntegerRange('maxResponseBytes', options.maxResponseBytes ?? DEFAULT_DISPATCH_MAX_RESPONSE_BYTES, MIN_BODY_BYTES, MAX_CONFIGURABLE_RESPONSE_BYTES);
  const timeoutMs = options.timeoutMs === undefined ? undefined : assertIntegerRange('timeoutMs', options.timeoutMs, 1, MAX_TIMEOUT_MS);

  const now = options.now ?? Date.now;
  if (typeof now !== 'function') {
    throw new TypeError('FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: now must be a function');
  }

  const dispatch: ProcessingJobDispatchFn = async (envelope, dispatchOptions) => {
    if (dispatchOptions !== undefined && !isPlainObject(dispatchOptions)) {
      return { status: 'terminal', reason: 'invalid-envelope', message: 'dispatch options must be a plain object' };
    }

    const attempts = parseAttempts(dispatchOptions ? ownProperty(dispatchOptions, 'attempts') : undefined);
    if (attempts === undefined) {
      return { status: 'terminal', reason: 'invalid-envelope', message: `attempts must be an integer from 1 to ${MAX_DISPATCH_ATTEMPTS}` };
    }

    const rawCallTenantId = dispatchOptions ? ownProperty(dispatchOptions, 'tenantId') : undefined;
    if (rawCallTenantId !== undefined && !isBoundedId(rawCallTenantId)) {
      return { status: 'terminal', reason: 'scope-mismatch', message: `dispatch tenantId must be a non-empty string up to ${MAX_JOB_FIELD_LENGTH} characters` };
    }
    const callTenantId = rawCallTenantId as string | undefined;

    const parsedEnvelope = parseProcessingJobEnvelope(envelope);
    if (!parsedEnvelope.ok) {
      return { status: 'terminal', reason: 'invalid-envelope', message: parsedEnvelope.message };
    }

    const { job } = parsedEnvelope;
    const identity = buildIdentity(job, attempts);

    if (configuredTenantId !== undefined && callTenantId !== undefined && configuredTenantId !== callTenantId) {
      return { status: 'terminal', reason: 'scope-mismatch', identity, message: 'dispatch tenantId conflicts with configured dispatcher tenantId' };
    }
    const expectedTenantId = configuredTenantId ?? callTenantId;
    if (expectedTenantId !== undefined && job.tenantId !== expectedTenantId) {
      return {
        status: 'terminal',
        reason: 'scope-mismatch',
        identity,
        message: job.tenantId === undefined ? 'job envelope is missing required tenantId for configured scope' : 'job envelope tenantId does not match configured scope',
      };
    }

    const body = JSON.stringify({ job, attempts });
    if (textEncoder.encode(body).byteLength > maxBodyBytes) {
      return { status: 'terminal', reason: 'payload-too-large', identity, message: `serialized job payload exceeds ${maxBodyBytes} bytes` };
    }

    const rawSignal = dispatchOptions ? ownProperty(dispatchOptions, 'signal') : undefined;
    if (rawSignal !== undefined && !isAbortSignal(rawSignal)) {
      return { status: 'terminal', reason: 'invalid-envelope', identity, message: 'dispatch signal must be an AbortSignal' };
    }
    const callerSignal = rawSignal;
    if (callerSignal?.aborted) {
      return { status: 'retryable', reason: 'aborted', identity, retryAfterSeconds: defaultRetryDelaySeconds, message: 'dispatch aborted before sending' };
    }

    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
    if (token !== undefined) headers.authorization = `Bearer ${token}`;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let onCallerAbort: (() => void) | undefined;
    let signal: AbortSignal | undefined = callerSignal;

    if (timeoutMs !== undefined) {
      const controller = new AbortController();
      signal = controller.signal;
      if (callerSignal) {
        onCallerAbort = () => controller.abort();
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (callerSignal && onCallerAbort) {
        callerSignal.removeEventListener('abort', onCallerAbort);
        onCallerAbort = undefined;
      }
    };

    const transportFailure = (): ProcessingDispatchRetryable => {
      if (timedOut) {
        return { status: 'retryable', reason: 'timeout', identity, retryAfterSeconds: defaultRetryDelaySeconds, message: `container dispatch timed out after ${timeoutMs}ms` };
      }
      if (callerSignal?.aborted) {
        return { status: 'retryable', reason: 'aborted', identity, retryAfterSeconds: defaultRetryDelaySeconds, message: 'container dispatch was aborted' };
      }
      return { status: 'retryable', reason: 'network-error', identity, retryAfterSeconds: defaultRetryDelaySeconds, message: 'container dispatch failed due to a transport error' };
    };

    try {
      // Keep `container.fetch` bound as a method call for Workers Fetcher/Stub bindings.
      const response = await container.fetch(endpoint, {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
        ...(signal ? { signal } : {}),
      });

      if (!response || typeof response !== 'object' || typeof response.status !== 'number' || !Number.isInteger(response.status) || !response.headers || typeof response.headers.get !== 'function') {
        return { status: 'retryable', reason: 'invalid-response', identity, retryAfterSeconds: defaultRetryDelaySeconds, message: 'container binding returned an invalid response object' };
      }

      const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get('retry-after'), now(), maxRetryDelaySeconds) ?? defaultRetryDelaySeconds;

      if (response.status >= 300 && response.status < 400) {
        await cancelResponseBody(response);
        return { status: 'retryable', reason: 'unexpected-redirect', identity, httpStatus: response.status, retryAfterSeconds, message: `container returned unexpected redirect HTTP ${response.status}` };
      }

      const rawBody = await readBoundedText(response, maxResponseBytes);
      if (timedOut) return transportFailure();

      return classifyContainerResponse(response.status, rawBody, identity, retryAfterSeconds);
    } catch {
      return transportFailure();
    } finally {
      cleanup();
    }
  };

  return { endpoint, dispatch };
}
