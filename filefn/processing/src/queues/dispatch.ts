import {
  createProcessingRequestBuilder,
  type ProcessingJobIdentity,
  type ProcessingRequestBuilderOptions,
  type ProcessingRequestRefusalReason,
} from './dispatch-authorization.js';

export * from './dispatch-authorization.js';

/** The wire budget for POST /jobs, also the minimum dispatcher response limit. */
export const JOB_OUTCOME_RESPONSE_BYTES = 64 * 1024;

export type ContainerJobOutcome = (
  | { status: 'completed'; artifactsCreated: number; skippedProcessors: { processor: string; instance: number }[] }
  | { status: 'duplicate' }
  | { status: 'dropped'; reason: 'invalid-job' | 'version-deleted' }
  | { status: 'retry'; errors: string[] }
  | { status: 'failed'; errors: string[] }
) & { truncated?: true };

type DispatchDetails = { identity?: ProcessingJobIdentity; httpStatus?: number };
export type ProcessingDispatchResult =
  | { status: 'success'; identity: ProcessingJobIdentity; httpStatus: 200; outcome: ContainerJobOutcome & { status: 'completed' | 'duplicate' } }
  | (DispatchDetails & {
      status: 'retryable';
      reason: ProcessingRequestRefusalReason | 'timeout' | 'aborted' | 'network-error' | 'invalid-response' | 'http-error' | 'container-retry';
      retryAfterSeconds: number;
      outcome?: ContainerJobOutcome & { status: 'retry' };
    })
  | (DispatchDetails & {
      status: 'terminal';
      reason: ProcessingRequestRefusalReason | 'invalid-request' | 'payload-too-large' | 'job-dropped' | 'job-failed';
      outcome?: ContainerJobOutcome & { status: 'dropped' | 'failed' };
    });

export type ContainerFetchResponse = {
  status: number;
  headers: Pick<Headers, 'get'>;
  body?: ReadableStream<Uint8Array> | null;
} & ({ readBoundedText?: undefined; cancel?: undefined } | {
  /** Cap the read at maxBytes, return null on overflow, and decode with the supplied fatal UTF-8 decoder. */
  readBoundedText(maxBytes: number, signal: AbortSignal, decoder: TextDecoder): Promise<string | null>;
  /** Release the streamless binding's body, including during or after a read. */
  cancel(): Promise<void>;
});

export type ProcessingContainerDispatcherOptions = ProcessingRequestBuilderOptions & {
  container: { fetch(input: string, init: RequestInit): Promise<ContainerFetchResponse> };
  baseUrl?: string;
  token?: string;
  allowUnauthenticated?: boolean;
  /** Whole dispatch deadline, including authorization. Defaults to five minutes. */
  timeoutMs?: number;
  /** Defaults to the container's wire budget, up to 1 MiB. */
  maxResponseBytes?: number;
  defaultRetryDelaySeconds?: number;
  maxRetryDelaySeconds?: number;
};

function range(name: string, value: number, min: number, max: number): number {
  if (Number.isSafeInteger(value) && value >= min && value <= max) return value;
  throw new TypeError(`${name} must be an integer from ${min} to ${max}`);
}

function retryDelay(header: string | null, fallback: number, cap: number): number {
  const value = header?.trim() ?? '';
  if (/^\d+$/.test(value)) return Math.min(Number(value), cap);
  const utcDate = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value) ||
    /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT$/.test(value);
  const asctime = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} ( \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/.test(value);
  const date = utcDate ? Date.parse(value) : asctime ? Date.parse(`${value} GMT`) : NaN;
  return Number.isFinite(date) ? Math.min(cap, Math.max(0, Math.ceil((date - Date.now()) / 1000))) : fallback;
}

function discard(body: { cancel?(): Promise<void> }): void {
  try {
    void body.cancel?.().catch(() => {});
  } catch {
    // A binding's cleanup must not replace or delay the dispatch result.
  }
}

async function readResponse(
  response: ContainerFetchResponse, reader: ReadableStreamDefaultReader<Uint8Array> | undefined, limit: number, signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  if (!reader) {
    const text = typeof response.cancel === 'function' ? await response.readBoundedText?.(limit, signal, decoder) : null;
    if (typeof text !== 'string' || text.length > limit || new TextEncoder().encode(text).byteLength > limit) {
      throw new Error('missing or oversized bounded response');
    }
    return text;
  }

  const bytes = new Uint8Array(limit);
  let size = 0;
  let empty = 0;
  for (let chunks = 1; ; chunks++) {
    signal.throwIfAborted();
    const { done, value } = await reader.read();
    if (done) return decoder.decode(bytes.subarray(0, size));
    if (!(value instanceof Uint8Array) || value.byteLength > limit - size) throw new Error('invalid response chunk');
    empty = value.byteLength === 0 ? empty + 1 : 0;
    if (empty === 1024) throw new Error('stream made no progress');
    bytes.set(value, size);
    size += value.byteLength;
    // Yield to the deadline even when read() only schedules microtasks.
    if (chunks % 256 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isOutcome(value: unknown): value is ContainerJobOutcome {
  if (!record(value) || (value.truncated !== undefined && value.truncated !== true)) return false;
  switch (value.status) {
    case 'duplicate': return !('reason' in value) && !('errors' in value);
    case 'dropped': return value.reason === 'invalid-job' || value.reason === 'version-deleted';
    case 'retry':
    case 'failed': return Array.isArray(value.errors) && value.errors.every((error) => typeof error === 'string');
    case 'completed':
      return !('reason' in value) && !('errors' in value) &&
        typeof value.artifactsCreated === 'number' && Number.isFinite(value.artifactsCreated) &&
        Array.isArray(value.skippedProcessors) && value.skippedProcessors.every((item) =>
          record(item) && typeof item.processor === 'string' &&
          typeof item.instance === 'number' && Number.isSafeInteger(item.instance) && item.instance >= 1);
    default: return false;
  }
}

/** Creates a Workers-safe dispatcher. Each call authorizes and sends one delivery independently. */
export function createProcessingContainerDispatcher(options: ProcessingContainerDispatcherOptions) {
  const { container, token } = options;
  if (typeof container?.fetch !== 'function') throw new TypeError('container needs a fetch binding');
  if (!(token === undefined ? options.allowUnauthenticated === true : typeof token === 'string' && /^[\x21-\x7e]+$/.test(token))) {
    throw new TypeError('a valid container bearer token is required unless allowUnauthenticated is true');
  }
  const url = new URL(options.baseUrl ?? 'http://container');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new TypeError('baseUrl must be HTTP(S), without credentials, query or fragment');
  }
  const endpoint = `${url.origin}${url.pathname.replace(/\/+$/, '')}/jobs`;
  const buildRequest = createProcessingRequestBuilder(options);
  const timeoutMs = range('timeoutMs', options.timeoutMs ?? 300_000, 1, 3_600_000);
  const limit = range('maxResponseBytes', options.maxResponseBytes ?? JOB_OUTCOME_RESPONSE_BYTES, JOB_OUTCOME_RESPONSE_BYTES, 1024 * 1024);
  const cap = range('maxRetryDelaySeconds', options.maxRetryDelaySeconds ?? 86_400, 0, 86_400);
  const fallback = range('defaultRetryDelaySeconds', options.defaultRetryDelaySeconds ?? Math.min(30, cap), 0, cap);

  async function dispatch(
    envelope: unknown,
    { attempts, signal: caller }: { attempts?: number; signal?: AbortSignal } = {},
  ): Promise<ProcessingDispatchResult> {
    const deadline = performance.now() + timeoutMs;
    const controller = new AbortController();
    const { signal } = controller;
    let identity: ProcessingJobIdentity | undefined;
    const retry = (
      reason: Extract<ProcessingDispatchResult, { status: 'retryable' }>['reason'],
      httpStatus?: number, retryAfterSeconds = fallback,
    ) => ({ status: 'retryable' as const, reason, identity, httpStatus, retryAfterSeconds });

    async function run(): Promise<ProcessingDispatchResult> {
      const request = await buildRequest(envelope, { attempts });
      signal.throwIfAborted();
      if (request.status === 'refused') return request.retryable ? retry(request.reason) : { status: 'terminal', reason: request.reason };
      await new Promise<void>((resolve) =>
        timeoutMs === 1 && typeof setImmediate === 'function' ? setImmediate(resolve) : setTimeout(resolve, 0));
      signal.throwIfAborted();
      identity = request.identity;
      const headers = new Headers({ 'content-type': 'application/json' });
      if (token !== undefined) headers.set('authorization', `Bearer ${token}`);
      if (performance.now() >= deadline) return retry('timeout');
      const response = await container.fetch(endpoint, { method: 'POST', headers, body: request.body, signal, redirect: 'manual' });
      if (signal.aborted) discard(response.body ?? response);
      signal.throwIfAborted();
      const reader = response.body?.getReader();
      const cancel = () => discard(reader ?? response);
      signal.addEventListener('abort', cancel, { once: true });
      let httpStatus: number | undefined;
      let delay = fallback;
      try {
        httpStatus = response.status;
        delay = retryDelay(response.headers.get('retry-after'), fallback, cap);
        if (signal.aborted || Number(response.headers.get('content-length')) > limit) return retry('invalid-response', httpStatus, delay);
        const body: unknown = JSON.parse(await readResponse(response, reader, limit, signal));
        if (httpStatus === 200) {
          const outcome = record(body) && !('error' in body) && body.outcome;
          if (!isOutcome(outcome)) return retry('invalid-response', httpStatus, delay);
          switch (outcome.status) {
            case 'completed':
            case 'duplicate': return { status: 'success', identity, httpStatus, outcome };
            case 'retry': return { ...retry('container-retry', httpStatus, delay), outcome };
            case 'failed': return { status: 'terminal', reason: 'job-failed', identity, httpStatus, outcome };
            case 'dropped': return { status: 'terminal', reason: 'job-dropped', identity, httpStatus, outcome };
          }
        }
        const error = record(body) && !('outcome' in body) && body.error;
        const rejection = httpStatus === 400 ? 'FILEFN_CONTAINER_REQUEST_INVALID' : httpStatus === 413 ? 'FILEFN_CONTAINER_BODY_TOO_LARGE' : undefined;
        if (!record(error) || typeof error.code !== 'string' || typeof error.message !== 'string' ||
            (rejection && error.code !== rejection)) return retry('invalid-response', httpStatus, delay);
        if (!rejection) return retry('http-error', httpStatus, delay);
        return { status: 'terminal', reason: httpStatus === 400 ? 'invalid-request' : 'payload-too-large', identity, httpStatus };
      } catch {
        return retry('invalid-response', httpStatus, delay);
      } finally {
        signal.removeEventListener('abort', cancel);
        if (!signal.aborted) cancel();
        reader?.releaseLock();
      }
    }

    if (caller?.aborted) return retry('aborted');
    let stop!: (reason: 'timeout' | 'aborted') => void;
    // Race once for the whole dispatch. Reads never attach reactions to the deadline promise.
    const interrupted = new Promise<ProcessingDispatchResult>((resolve) => {
      stop = (reason) => {
        resolve(retry(reason));
        controller.abort(reason);
      };
    });
    const abort = () => stop('aborted');
    caller?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    try {
      const result = await Promise.race([interrupted, run().catch(() => retry('network-error'))]);
      return signal.aborted || performance.now() >= deadline ? retry(signal.reason ?? 'timeout') : result;
    } finally {
      clearTimeout(timer);
      caller?.removeEventListener('abort', abort);
    }
  }
  return { endpoint, dispatch };
}
