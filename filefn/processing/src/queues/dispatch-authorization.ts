/**
 * Decides whether a queued FileFn processing job may run, and builds the exact
 * `POST /jobs` body the processing container receives. It does no network work
 * and has no runtime or Node built-in dependency, so a Worker can bundle it.
 *
 * A queued message is untrusted. Every value that selects or repeats a run
 * (tenant, run key, force mode) comes from the host's authorizer, unless the
 * host explicitly trusts the producer.
 */

/** Longest id or key the container accepts in a job, in characters. */
export const MAX_JOB_FIELD_LENGTH = 512;
/** Largest delivery attempt number the container accepts. */
export const MAX_JOB_ATTEMPTS = 1_000_000;
/** Default limit on the final request body, in bytes. */
export const DEFAULT_MAX_REQUEST_BYTES = 256 * 1024;

/** What the host is asked to authorize. Every value except `attempts` is an unverified claim. */
export interface ProcessingJobAuthorizationRequest {
  readonly fileId: string;
  readonly versionId: string;
  /** Whether the message asks to run again and replace client-supplied artifacts. */
  readonly force: boolean;
  /** The message's run key; absent when it has none the container would accept. */
  readonly envelopeIdempotencyKey?: string;
  /** The message's tenant label, for logs only. Never return it as the file's tenant. */
  readonly envelopeTenantId?: string;
  readonly jobId?: string;
  readonly requestId?: string;
  /** 1-based delivery attempt, from the caller. */
  readonly attempts: number;
}

/**
 * The host's approval of one run of one file version. The run key and the
 * force mode are approved together, and must keep to these rules:
 *
 * - A forced run and an ordinary run must never share a key. The container's
 *   completion records do not record force, so a forced run under an ordinary
 *   run's key is skipped as a duplicate, and the reverse.
 * - Every delivery of one job must get the same key, or a retry runs it again.
 */
export interface ProcessingJobApproval {
  readonly authorized: true;
  /** The run key to send. Set either this or `attestEnvelopeKey`. */
  readonly idempotencyKey?: string;
  /**
   * Set to `true` to vouch that the message's own key belongs to this run, in
   * this force mode. Without it, the message's key is never used.
   */
  readonly attestEnvelopeKey?: boolean;
  /** The approved mode; defaults to `false`. It must equal the request's `force`. */
  readonly force?: boolean;
  /** The tenant that owns the file in the host's own records. Required when the builder has a `tenantId`. */
  readonly tenantId?: string;
}

export interface ProcessingJobDenial {
  readonly authorized: false;
  /** Set to `true` when a later delivery may be approved. */
  readonly retryable?: boolean;
}

export type ProcessingJobAuthorizationDecision = ProcessingJobApproval | ProcessingJobDenial;

/** Looks the file version up in the host's records. A throw is a retryable refusal. */
export type ProcessingJobAuthorizer = (
  request: ProcessingJobAuthorizationRequest,
) => ProcessingJobAuthorizationDecision | Promise<ProcessingJobAuthorizationDecision>;

export type ProcessingRequestBuilderOptions = {
  /** Largest final request body in bytes; defaults to 256 KiB. Set it no higher than the container's own limit. */
  maxRequestBytes?: number;
} & (
  | {
      authorizeJob: ProcessingJobAuthorizer;
      trustProducer?: false;
      /** Allows only files of this tenant, compared exactly with the tenant the host returns. */
      tenantId?: string;
    }
  | {
      /**
       * Runs ordinary jobs without an authorizer, under the message's own key.
       * Only for a queue nothing but FileFn can write to. Forced jobs are still
       * refused, and a `tenantId` cannot be set.
       */
      trustProducer: true;
      authorizeJob?: undefined;
      tenantId?: undefined;
    }
);

/** The run a request was authorized for. */
export interface ProcessingJobIdentity {
  readonly fileId: string;
  readonly versionId: string;
  readonly force: boolean;
  /** Absent only for a trusted producer's job without a key; the container then derives one. */
  readonly idempotencyKey?: string;
  /** The file's tenant as the host returned it; never the message's label. */
  readonly tenantId?: string;
  readonly jobId?: string;
  readonly requestId?: string;
  readonly attempts: number;
}

export type ProcessingRequestRefusalReason =
  /** The message has no usable file or version id, or malformed marks. */
  | 'invalid-envelope'
  /** The caller's attempt number is not one the container accepts. */
  | 'invalid-attempts'
  | 'authorizer-failed'
  | 'invalid-decision'
  | 'denied'
  /** The host's tenant for the file is missing or is not the required one. */
  | 'tenant-mismatch'
  /** The host did not approve the force mode the message asks for. */
  | 'force-mismatch'
  /** The host neither returned a run key nor attested a usable one. */
  | 'run-key-required'
  | 'request-too-large';

export interface AuthorizedProcessingRequest {
  readonly status: 'authorized';
  readonly identity: ProcessingJobIdentity;
  /** The serialized `{ job, attempts }` body for `POST /jobs`. */
  readonly body: string;
}

export interface RefusedProcessingRequest {
  readonly status: 'refused';
  readonly reason: ProcessingRequestRefusalReason;
  /** Whether a later delivery of the same message may be authorized. */
  readonly retryable: boolean;
  readonly message: string;
  /** What the authorizer threw. */
  readonly cause?: unknown;
}

export type ProcessingRequestResult = AuthorizedProcessingRequest | RefusedProcessingRequest;

export type ProcessingRequestBuilder = (
  envelope: unknown,
  delivery?: { attempts?: number },
) => Promise<ProcessingRequestResult>;

type Envelope = Omit<ProcessingJobAuthorizationRequest, 'attempts'>;
/** The marks of the stored file and version FileFn enqueued the job for; null when that row has none. */
type VersionMarks = { file: string | null; version: string | null };
type ApprovedRun = Pick<ProcessingJobIdentity, 'force' | 'idempotencyKey' | 'tenantId'>;

function refuse(reason: ProcessingRequestRefusalReason, message: string, retryable = false): RefusedProcessingRequest {
  return { status: 'refused', reason, retryable, message };
}

function isJobField(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_JOB_FIELD_LENGTH;
}

function optionalJobField(value: unknown): string | undefined {
  return isJobField(value) ? value : undefined;
}

function isTenantId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** The message's marks, `undefined` when it has none, or `null` when the server would refuse them. */
function parseMarks(input: unknown): VersionMarks | undefined | null {
  if (input === undefined) return undefined;
  if (typeof input !== 'object' || input === null) return null;
  const { file, version } = input as Record<string, unknown>;
  const isMark = (value: unknown): value is string | null => value === null || isJobField(value);
  return isMark(file) && isMark(version) ? { file, version } : null;
}

/**
 * Follows the server's own job rules: only a bad file or version id, or
 * malformed marks, make a message invalid, and another field out of bounds
 * counts as absent. The marks are passed on unchanged and not shown to the
 * host: the container runs the job only while its database still has both, so
 * a job for a deleted file never runs for one imported again. The file
 * details in a message are ignored, because the container reads them from its
 * database. Each field is read once, so the value checked is the value used.
 */
function parseEnvelope(input: unknown): { envelope: Envelope; generation?: VersionMarks } | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const { fileId, versionId, force, idempotencyKey, tenantId, jobId, requestId, generation } = input as Record<string, unknown>;
  if (!isJobField(fileId) || !isJobField(versionId)) return null;
  const marks = parseMarks(generation);
  if (marks === null) return null;
  const envelope: Envelope = {
    fileId,
    versionId,
    force: force === true,
    envelopeIdempotencyKey: optionalJobField(idempotencyKey),
    envelopeTenantId: isTenantId(tenantId) ? tenantId : undefined,
    jobId: optionalJobField(jobId),
    requestId: optionalJobField(requestId),
  };
  return { envelope, generation: marks };
}

function isOptionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === 'boolean';
}

/** Checks the host's decision and takes the run's tenant, key and mode from it. */
function resolveDecision(
  decision: unknown,
  envelope: Envelope,
  requiredTenantId: string | undefined,
): ApprovedRun | RefusedProcessingRequest {
  const invalid = (detail: string) => refuse('invalid-decision', `the authorizer's decision ${detail}`, true);
  if (typeof decision !== 'object' || decision === null) return invalid('must be an object');

  const { authorized, retryable, tenantId, idempotencyKey, attestEnvelopeKey, force = false } =
    decision as Record<string, unknown>;
  if (authorized === false) {
    // Read as a final denial, a malformed flag could make the caller drop a job the host meant to retry.
    if (!isOptionalBoolean(retryable)) return invalid('has an invalid retryable');
    return refuse('denied', 'the host denied the job', retryable);
  }
  if (authorized !== true) return invalid('must set authorized to true or false');
  if (tenantId !== undefined && !isTenantId(tenantId)) return invalid('has an invalid tenantId');
  if (typeof force !== 'boolean') return invalid('has an invalid force');
  if (!isOptionalBoolean(attestEnvelopeKey)) return invalid('has an invalid attestEnvelopeKey');
  // The container ignores a key it does not accept and would run under one of its own.
  if (idempotencyKey !== undefined && !isJobField(idempotencyKey)) return invalid('has an invalid idempotencyKey');
  if (idempotencyKey !== undefined && attestEnvelopeKey) {
    return invalid('must not both return a run key and attest the message key');
  }

  if (requiredTenantId !== undefined && tenantId !== requiredTenantId) {
    return refuse('tenant-mismatch', 'the host does not place the file in the required tenant');
  }
  // Changing the mode here would run the job under a key meant for the other mode.
  if (force !== envelope.force) {
    return refuse('force-mismatch', `the host did not approve ${envelope.force ? 'a forced' : 'an ordinary'} run`);
  }
  const runKey = attestEnvelopeKey ? envelope.envelopeIdempotencyKey : idempotencyKey;
  if (runKey === undefined) {
    return refuse('run-key-required', 'the host must return a run key or attest a valid key on the message');
  }
  return { force, idempotencyKey: runKey, tenantId };
}

function configError(message: string): TypeError {
  return new TypeError(`FILEFN_QUEUE_DISPATCH_CONFIG_INVALID: ${message}`);
}

/**
 * Creates a function that turns one queued message into an authorized
 * container request or a typed refusal. It keeps no state between messages, so
 * repeated and concurrent deliveries are each authorized on their own. Invalid
 * options throw here, before any message is read.
 */
export function createProcessingRequestBuilder(options: ProcessingRequestBuilderOptions): ProcessingRequestBuilder {
  const { authorizeJob, trustProducer, tenantId: requiredTenantId, maxRequestBytes = DEFAULT_MAX_REQUEST_BYTES } = options;
  if (authorizeJob !== undefined && typeof authorizeJob !== 'function') {
    throw configError('authorizeJob must be a function');
  }
  if (!isOptionalBoolean(trustProducer)) throw configError('trustProducer must be a boolean');
  if (Boolean(authorizeJob) === Boolean(trustProducer)) {
    throw configError('set either authorizeJob or trustProducer: true');
  }
  if (requiredTenantId !== undefined) {
    if (!isTenantId(requiredTenantId)) throw configError('tenantId must be a non-empty string');
    if (!authorizeJob) throw configError('tenantId needs authorizeJob');
  }
  if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 1) {
    throw configError('maxRequestBytes must be a positive integer');
  }

  async function approve(
    envelope: Envelope,
    attempts: number,
  ): Promise<ApprovedRun | RefusedProcessingRequest> {
    if (!authorizeJob) {
      return envelope.force
        ? refuse('force-mismatch', 'a forced run needs authorizeJob')
        : { force: false, idempotencyKey: envelope.envelopeIdempotencyKey };
    }
    try {
      const decision: unknown = await authorizeJob(Object.freeze({ ...envelope, attempts }));
      return resolveDecision(decision, envelope, requiredTenantId);
    } catch (cause) {
      return { ...refuse('authorizer-failed', 'the authorizer threw', true), cause };
    }
  }

  return async (input, { attempts = 1 } = {}) => {
    const parsed = parseEnvelope(input);
    if (!parsed) return refuse('invalid-envelope', 'the message needs a valid fileId and versionId, and valid marks if it has any');
    const { envelope, generation } = parsed;
    if (!Number.isInteger(attempts) || attempts < 1 || attempts > MAX_JOB_ATTEMPTS) {
      return refuse('invalid-attempts', `attempts must be an integer from 1 to ${MAX_JOB_ATTEMPTS}`);
    }

    const run = await approve(envelope, attempts);
    if ('status' in run) return run;

    const { fileId, versionId, jobId, requestId } = envelope;
    const { force, idempotencyKey, tenantId } = run;
    const job = { fileId, versionId, idempotencyKey, jobId, requestId, force: force || undefined, generation };
    const body = JSON.stringify({ job, attempts });
    // Measured only now: the message's own key may be longer than the one that replaced it.
    if (new TextEncoder().encode(body).byteLength > maxRequestBytes) {
      return refuse('request-too-large', `the request body exceeds ${maxRequestBytes} bytes`);
    }
    return {
      status: 'authorized',
      identity: { fileId, versionId, force, idempotencyKey, tenantId, jobId, requestId, attempts },
      body,
    };
  };
}
