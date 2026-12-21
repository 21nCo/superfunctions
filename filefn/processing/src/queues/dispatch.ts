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
const MAX_ERROR_CODE_LENGTH = 128;
const MAX_ERROR_MESSAGE_LENGTH = 256;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const CONTROL_CHARS_GLOBAL = /[\u0000-\u001f\u007f]+/g;
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
const ABORTED_SENTINEL = Symbol('filefn-dispatch-aborted');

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

/**
 * Scoped identity and delivery attempt preserved across container dispatch.
 * `tenantId` is populated only from an authoritative `authorizeJob` decision,
 * never blindly echoed from the untrusted queue envelope.
 */
export interface ProcessingJobIdentity {
  fileId: string;
  versionId: string;
  idempotencyKey?: string;
  jobId?: string;
  requestId?: string;
  tenantId?: string;
  attempts: number;
}

/** Input passed to `authorizeJob` to verify file/version ownership and authorization before dispatch. */
export interface ProcessingJobAuthorizationContext {
  readonly fileId: string;
  readonly versionId: string;
  readonly idempotencyKey?: string;
  readonly jobId?: string;
  readonly requestId?: string;
  /** Whether the queued envelope requests forced processing (replacing client-supplied artifacts). */
  readonly force: boolean;
  readonly attempts: number;
  /** Host-selected tenant scope required for this dispatch, when configured or passed by the caller. */
  readonly expectedTenantId?: string;
  /** Advisory `tenantId` label from the queued envelope, if present as a string. */
  readonly envelopeTenantId?: string;
  /** Abort signal bound to the dispatch deadline and caller abort signal. */
  readonly signal?: AbortSignal;
}

/** Authoritative host decision returned by `authorizeJob`. */
export type ProcessingJobAuthorizationDecision =
  | {
      readonly authorized: true;
      /**
       * Authoritative tenant owning `(fileId, versionId)` from host records.
       * Required and compared strictly whenever `expectedTenantId` is set.
       */
      readonly tenantId?: string;
      /**
       * Explicit host authorization for forced processing (replacing client-supplied artifacts)
       * on `(fileId, versionId)`. Forced processing is forwarded only when explicitly `true`.
       */
      readonly allowForce?: boolean;
    }
  | {
      readonly authorized: false;
      /** Set `true` for transient authorization outages (e.g. DB error) so the job is retried instead of dropped. */
      readonly retryable?: boolean;
      readonly reason?: 'scope-mismatch' | 'authorization-denied';
      readonly message?: string;
    };

export type ProcessingJobAuthorizer = (
  context: ProcessingJobAuthorizationContext,
) => Promise<ProcessingJobAuthorizationDecision> | ProcessingJobAuthorizationDecision;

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
  | 'authorization-error'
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
  | 'authorization-denied'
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
  /** Standard Fetch `Response.body` stream used to enforce `maxResponseBytes` while reading. */
  readonly body?: ReadableStream<Uint8Array> | null;
  /**
   * Bounded body reader for custom bindings that do not expose a `ReadableStream` `body`.
   * Must enforce `maxBytes` while reading and return `null` when the body exceeds `maxBytes`.
   */
  readBoundedText?(maxBytes: number): Promise<string | null>;
}

/** Trusted container HTTP binding (e.g. a Cloudflare Container / Durable Object stub). */
export interface ProcessingContainerBinding {
  fetch(input: string, init?: RequestInit): Promise<ContainerFetchResponse>;
}

export interface ProcessingContainerDispatcherOptions {
  /**
   * Trusted binding whose `fetch` reaches the processing container.
   * Note: the FILE-9 container handler operates on its configured namespace and
   * ignores `job.tenantId`; on a shared multi-tenant backend, supply `authorizeJob`
   * (and `tenantId` when enforcing a tenant scope) so `(fileId, versionId)`
   * ownership is verified against authoritative host records before dispatch.
   */
  container: ProcessingContainerBinding;
  /** Container base URL; defaults to `http://container` (posts to `http://container/jobs`). */
  baseUrl?: string;
  /** Bearer token sent as `Authorization: Bearer <token>`. Required unless `allowUnauthenticated` is `true`. */
  token?: string;
  /** Opts out of bearer authentication when only a trusted caller can reach the container. */
  allowUnauthenticated?: boolean;
  /**
   * Optional host-selected tenant scope enforced fail-closed against authoritative
   * file/version records. Requires `authorizeJob` to be configured.
   */
  tenantId?: string;
  /**
   * Authoritative host verifier invoked before contacting the container.
   * Required whenever `tenantId` scoping is configured or passed per dispatch,
   * or when a job requests `force: true` (replacing client-supplied artifacts).
   */
  authorizeJob?: ProcessingJobAuthorizer;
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
  /**
   * Optional host-selected tenant scope for this dispatch (requires `authorizeJob`
   * and must match dispatcher `tenantId` if both are set).
   */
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

function isJobField(value: unknown, maxLength = MAX_JOB_FIELD_LENGTH): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function ownProperty(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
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

/**
 * Validates and copies an untrusted FILE-6/9 job envelope into a clean object
 * matching `@filefn/server`'s `parseProcessingJob` contract.
 *
 * Only missing or malformed `fileId`/`versionId` fail the envelope. Optional
 * container-consumed fields (`idempotencyKey`, `jobId`, `requestId`, `force`)
 * that fail their bounds are omitted rather than invalidating the job, and
 * advisory file-detail fields (`storageKey`, `mimeType`, `size`, `fileName`,
 * `tenantId`) that the container reloads from the database are omitted.
 */
export function parseProcessingJobEnvelope(
  input: unknown,
): { ok: true; job: ProcessingJobEnvelope } | { ok: false; message: string } {
  if (!isPlainObject(input)) return { ok: false, message: 'job envelope must be a plain object' };

  const fileId = ownProperty(input, 'fileId');
  if (!isBoundedId(fileId)) return { ok: false, message: `job.fileId must be a non-empty string up to ${MAX_JOB_FIELD_LENGTH} characters` };
  const versionId = ownProperty(input, 'versionId');
  if (!isBoundedId(versionId)) return { ok: false, message: `job.versionId must be a non-empty string up to ${MAX_JOB_FIELD_LENGTH} characters` };

  const job: ProcessingJobEnvelope = { fileId, versionId };
  const idempotencyKey = ownProperty(input, 'idempotencyKey');
  if (isJobField(idempotencyKey)) job.idempotencyKey = idempotencyKey;
  const jobId = ownProperty(input, 'jobId');
  if (isJobField(jobId)) job.jobId = jobId;
  const requestId = ownProperty(input, 'requestId');
  if (isJobField(requestId)) job.requestId = requestId;
  if (ownProperty(input, 'force') === true) job.force = true;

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

interface AbortRace {
  aborted(): boolean;
  race<T>(promise: Promise<T>): Promise<T | typeof ABORTED_SENTINEL>;
  dispose(): void;
}

function createAbortRace(signal: AbortSignal | undefined): AbortRace {
  if (!signal) {
    return {
      aborted: () => false,
      race: <T>(promise: Promise<T>) => promise,
      dispose: () => {},
    };
  }
  let onAbort: (() => void) | undefined;
  const abortPromise: Promise<typeof ABORTED_SENTINEL> = signal.aborted
    ? Promise.resolve(ABORTED_SENTINEL)
    : new Promise((resolve) => {
        onAbort = () => resolve(ABORTED_SENTINEL);
        signal.addEventListener('abort', onAbort, { once: true });
      });
  return {
    aborted: () => signal.aborted,
    race<T>(promise: Promise<T>): Promise<T | typeof ABORTED_SENTINEL> {
      // Prevent unhandledRejection if the deadline/abort settles before `promise` later rejects.
      promise.then(undefined, () => {});
      if (signal.aborted) return Promise.resolve(ABORTED_SENTINEL);
      return Promise.race([promise, abortPromise]);
    },
    dispose(): void {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
        onAbort = undefined;
      }
    },
  };
}

function cancelResponseBodyNow(response: ContainerFetchResponse): void {
  try {
    const cancel = response.body?.cancel;
    if (typeof cancel === 'function') {
      void Promise.resolve(cancel.call(response.body)).catch(() => {});
    }
  } catch {
    // Ignore synchronous cancellation failures on non-cooperative streams.
  }
}

function cancelReaderNow(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    void Promise.resolve(reader.cancel()).catch(() => {});
  } catch {
    // Ignore synchronous cancellation failures on non-cooperative streams.
  }
}

type BoundedBodyReadResult =
  | { status: 'ok'; text: string }
  | { status: 'too-large' }
  | { status: 'invalid'; message: string }
  | { status: 'aborted' };

async function readBoundedText(
  response: ContainerFetchResponse,
  maxBytes: number,
  abortRace: AbortRace,
): Promise<BoundedBodyReadResult> {
  const declared = response.headers.get('content-length')?.trim();
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    cancelResponseBodyNow(response);
    return { status: 'too-large' };
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const readResult = await abortRace.race(reader.read());
        if (readResult === ABORTED_SENTINEL) {
          cancelReaderNow(reader);
          return { status: 'aborted' };
        }
        const { done, value } = readResult;
        if (done) break;
        if (!(value instanceof Uint8Array)) {
          cancelReaderNow(reader);
          return { status: 'invalid', message: 'container response stream yielded a non-binary chunk' };
        }
        if (value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          cancelReaderNow(reader);
          return { status: 'too-large' };
        }
        chunks.push(value);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Pending reads on non-cooperative streams can prevent releasing the lock.
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { status: 'ok', text: new TextDecoder().decode(merged) };
  }

  if (typeof response.readBoundedText === 'function') {
    const readResult = await abortRace.race(
      Promise.resolve().then<string | null | typeof ABORTED_SENTINEL>(() =>
        abortRace.aborted() ? ABORTED_SENTINEL : response.readBoundedText!(maxBytes),
      ),
    );
    if (readResult === ABORTED_SENTINEL) return { status: 'aborted' };
    if (readResult === null) return { status: 'too-large' };
    if (typeof readResult !== 'string') {
      return { status: 'invalid', message: 'container binding bounded reader returned a non-string body' };
    }
    return textEncoder.encode(readResult).byteLength <= maxBytes
      ? { status: 'ok', text: readResult }
      : { status: 'too-large' };
  }

  if (response.body === null) {
    if (declared && declared !== '0') {
      return { status: 'invalid', message: 'container binding response has no readable stream or bounded reader' };
    }
    return { status: 'ok', text: '' };
  }

  return { status: 'invalid', message: 'container binding response must expose a body stream or readBoundedText(maxBytes)' };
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

function buildIdentity(
  job: ProcessingJobEnvelope,
  attempts: number,
  verifiedTenantId?: string,
): ProcessingJobIdentity {
  return {
    fileId: job.fileId,
    versionId: job.versionId,
    ...(job.idempotencyKey !== undefined ? { idempotencyKey: job.idempotencyKey } : {}),
    ...(job.jobId !== undefined ? { jobId: job.jobId } : {}),
    ...(job.requestId !== undefined ? { requestId: job.requestId } : {}),
    ...(verifiedTenantId !== undefined ? { tenantId: verifiedTenantId } : {}),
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
  rawBody: Exclude<BoundedBodyReadResult, { status: 'aborted' }>,
  identity: ProcessingJobIdentity,
  retryAfterSeconds: number,
): ProcessingDispatchResult {
  if (rawBody.status === 'invalid') {
    return {
      status: 'retryable',
      reason: 'invalid-response',
      identity,
      httpStatus,
      retryAfterSeconds,
      message: rawBody.message,
    };
  }

  if (httpStatus === 200) {
    if (rawBody.status === 'too-large') {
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

  const parsedJson = rawBody.status === 'ok' ? parseJsonSafe(rawBody.text) : { ok: false as const };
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

  if (options.authorizeJob !== undefined && typeof options.authorizeJob !== 'function') {
    throw new TypeError('FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: authorizeJob must be a function');
  }
  const authorizeJob = options.authorizeJob;

  let configuredTenantId: string | undefined;
  if (options.tenantId !== undefined) {
    if (!isBoundedId(options.tenantId)) {
      throw new TypeError(`FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: tenantId must be a non-empty string up to ${MAX_JOB_FIELD_LENGTH} characters`);
    }
    if (!authorizeJob) {
      throw new TypeError('FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: tenantId requires authorizeJob to verify file and version ownership');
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

    const rawSignal = dispatchOptions ? ownProperty(dispatchOptions, 'signal') : undefined;
    if (rawSignal !== undefined && !isAbortSignal(rawSignal)) {
      return { status: 'terminal', reason: 'invalid-envelope', message: 'dispatch signal must be an AbortSignal' };
    }
    const callerSignal = rawSignal;

    const parsedEnvelope = parseProcessingJobEnvelope(envelope);
    if (!parsedEnvelope.ok) {
      return { status: 'terminal', reason: 'invalid-envelope', message: parsedEnvelope.message };
    }

    const { job } = parsedEnvelope;
    const requestedForce = job.force === true;
    const rawEnvelopeTenantId = isPlainObject(envelope) ? ownProperty(envelope, 'tenantId') : undefined;
    let identity = buildIdentity(job, attempts);

    const authError = (message: string): ProcessingDispatchRetryable => ({
      status: 'retryable',
      reason: 'authorization-error',
      identity,
      retryAfterSeconds: defaultRetryDelaySeconds,
      message,
    });

    if (configuredTenantId !== undefined && callTenantId !== undefined && configuredTenantId !== callTenantId) {
      return { status: 'terminal', reason: 'scope-mismatch', identity, message: 'dispatch tenantId conflicts with configured dispatcher tenantId' };
    }
    const expectedTenantId = configuredTenantId ?? callTenantId;
    if (expectedTenantId !== undefined && !authorizeJob) {
      return authError('tenantId scoping requires authorizeJob to verify file and version ownership');
    }
    if (requestedForce && !authorizeJob) {
      return authError('forced processing requires authorizeJob to authorize replacing client artifacts');
    }

    const baseJob: ProcessingJobEnvelope = {
      fileId: job.fileId,
      versionId: job.versionId,
      ...(job.idempotencyKey !== undefined ? { idempotencyKey: job.idempotencyKey } : {}),
      ...(job.jobId !== undefined ? { jobId: job.jobId } : {}),
      ...(job.requestId !== undefined ? { requestId: job.requestId } : {}),
    };

    if (textEncoder.encode(JSON.stringify({ job, attempts })).byteLength > maxBodyBytes) {
      return { status: 'terminal', reason: 'payload-too-large', identity, message: `serialized job payload exceeds ${maxBodyBytes} bytes` };
    }

    if (callerSignal?.aborted) {
      return { status: 'retryable', reason: 'aborted', identity, retryAfterSeconds: defaultRetryDelaySeconds, message: 'dispatch aborted before sending' };
    }

    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
    if (token !== undefined) headers.authorization = `Bearer ${token}`;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let settled = false;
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

    const abortRace = createAbortRace(signal);
    const isAborted = (): boolean => timedOut || Boolean(callerSignal?.aborted) || Boolean(signal?.aborted);

    const cleanup = () => {
      settled = true;
      abortRace.dispose();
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
      let authorizedForce = false;

      if (authorizeJob) {
        let decision: ProcessingJobAuthorizationDecision | typeof ABORTED_SENTINEL;
        try {
          decision = await abortRace.race(
            Promise.resolve().then(() => {
              if (isAborted()) return ABORTED_SENTINEL;
              return authorizeJob({
                fileId: job.fileId,
                versionId: job.versionId,
                ...(job.idempotencyKey !== undefined ? { idempotencyKey: job.idempotencyKey } : {}),
                ...(job.jobId !== undefined ? { jobId: job.jobId } : {}),
                ...(job.requestId !== undefined ? { requestId: job.requestId } : {}),
                force: requestedForce,
                attempts,
                ...(expectedTenantId !== undefined ? { expectedTenantId } : {}),
                ...(typeof rawEnvelopeTenantId === 'string' ? { envelopeTenantId: rawEnvelopeTenantId } : {}),
                ...(signal ? { signal } : {}),
              });
            }),
          );
        } catch {
          return isAborted() ? transportFailure() : authError('job authorization check failed');
        }

        if (decision === ABORTED_SENTINEL || isAborted()) return transportFailure();
        if (!isPlainObject(decision) || typeof ownProperty(decision, 'authorized') !== 'boolean') {
          return authError('job authorizer returned an invalid decision');
        }
        if (decision.authorized === false) {
          const rawMsg = ownProperty(decision, 'message');
          const customMessage = typeof rawMsg === 'string' ? sanitizeMessage(rawMsg) : '';
          if (ownProperty(decision, 'retryable') === true) {
            return authError(customMessage || 'job authorization temporarily unavailable');
          }
          const rawReason = ownProperty(decision, 'reason');
          const terminalReason: 'scope-mismatch' | 'authorization-denied' =
            rawReason === 'scope-mismatch' || rawReason === 'authorization-denied'
              ? rawReason
              : expectedTenantId !== undefined
                ? 'scope-mismatch'
                : 'authorization-denied';
          const fallbackMsg = terminalReason === 'scope-mismatch'
            ? 'job failed authoritative tenant scope check'
            : 'job is not authorized for processing';
          return { status: 'terminal', reason: terminalReason, identity, message: customMessage || fallbackMsg };
        }

        const rawVerifiedTenantId = ownProperty(decision, 'tenantId');
        if (rawVerifiedTenantId !== undefined && !isBoundedId(rawVerifiedTenantId)) {
          return authError('job authorizer returned an invalid tenantId');
        }
        const verifiedTenantId = rawVerifiedTenantId as string | undefined;
        if (expectedTenantId !== undefined && verifiedTenantId !== expectedTenantId) {
          return { status: 'terminal', reason: 'scope-mismatch', identity, message: 'authoritative job tenantId does not match configured scope' };
        }
        const rawAllowForce = ownProperty(decision, 'allowForce');
        if (rawAllowForce !== undefined && typeof rawAllowForce !== 'boolean') {
          return authError('job authorizer returned an invalid allowForce flag');
        }
        identity = buildIdentity(job, attempts, verifiedTenantId);
        if (requestedForce) {
          if (rawAllowForce !== true) {
            return {
              status: 'terminal',
              reason: 'authorization-denied',
              identity,
              message: 'forced processing requires explicit host authorization',
            };
          }
          authorizedForce = true;
        }
      }

      const wireJob: ProcessingJobEnvelope = authorizedForce ? { ...baseJob, force: true } : baseJob;
      const body = JSON.stringify({ job: wireJob, attempts });

      let fetchResponse: ContainerFetchResponse | undefined;
      let fetchAbandoned = false;
      let responseAccepted = false;
      let responseCancelled = false;
      const cancelAbandonedResponse = (res: ContainerFetchResponse | undefined): void => {
        if (responseCancelled || !res || typeof res !== 'object') return;
        responseCancelled = true;
        cancelResponseBodyNow(res);
      };

      // Keep `container.fetch` bound as a method call for Workers Fetcher/Stub bindings.
      const fetchPromise = Promise.resolve().then<ContainerFetchResponse | typeof ABORTED_SENTINEL>(() => {
        if (isAborted()) return ABORTED_SENTINEL;
        return container.fetch(endpoint, {
          method: 'POST',
          headers,
          body,
          redirect: 'manual',
          ...(signal ? { signal } : {}),
        });
      });
      fetchPromise.then(
        (res) => {
          if (res === ABORTED_SENTINEL || !res || typeof res !== 'object') return;
          fetchResponse = res;
          if (!responseAccepted && (fetchAbandoned || settled || isAborted())) {
            cancelAbandonedResponse(res);
          }
        },
        () => {},
      );

      const racedResponse = await abortRace.race(fetchPromise);
      if (racedResponse === ABORTED_SENTINEL || isAborted()) {
        fetchAbandoned = true;
        if (racedResponse !== ABORTED_SENTINEL && racedResponse && typeof racedResponse === 'object') {
          cancelAbandonedResponse(racedResponse);
        } else {
          cancelAbandonedResponse(fetchResponse);
        }
        return transportFailure();
      }
      responseAccepted = true;
      const response = racedResponse;

      if (!response || typeof response !== 'object' || typeof response.status !== 'number' || !Number.isInteger(response.status) || !response.headers || typeof response.headers.get !== 'function') {
        if (response && typeof response === 'object') {
          cancelResponseBodyNow(response);
        }
        return { status: 'retryable', reason: 'invalid-response', identity, retryAfterSeconds: defaultRetryDelaySeconds, message: 'container binding returned an invalid response object' };
      }

      const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get('retry-after'), now(), maxRetryDelaySeconds) ?? defaultRetryDelaySeconds;

      if (response.status >= 300 && response.status < 400) {
        cancelResponseBodyNow(response);
        if (isAborted()) return transportFailure();
        return { status: 'retryable', reason: 'unexpected-redirect', identity, httpStatus: response.status, retryAfterSeconds, message: `container returned unexpected redirect HTTP ${response.status}` };
      }

      const rawBody = await readBoundedText(response, maxResponseBytes, abortRace);
      if (rawBody.status === 'aborted' || isAborted()) return transportFailure();

      return classifyContainerResponse(response.status, rawBody, identity, retryAfterSeconds);
    } catch {
      return transportFailure();
    } finally {
      cleanup();
    }
  };

  return { endpoint, dispatch };
}
