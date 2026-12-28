import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { JOB_OUTCOME_RESPONSE_BYTES } from '@filefn/processing/queues/dispatch';

/** The part of `@filefn/server`'s `ProcessingJobHandler` the container calls. */
export interface ContainerJobHandler {
  handle(body: unknown, delivery?: { attempts?: number }): Promise<{ status: string }>;
}

export interface JobServerOptions {
  handler: ContainerJobHandler;
  /** When set, `POST /jobs` requires `Authorization: Bearer <token>`. */
  token?: string;
  /** Jobs run at once; a further request waits for a free slot. */
  maxConcurrentJobs: number;
  /**
   * How long a request waits for a free slot before it gets 503 with
   * `Retry-After`, so the queue redelivers it later.
   */
  maxJobWaitMs: number;
  /** Largest accepted `POST /jobs` body in bytes. */
  maxBodyBytes: number;
  /** Reports a job that threw; `handle` is not expected to throw. */
  onError?: (error: unknown) => void;
}

/** A job server: the HTTP server plus a way to wait for the jobs it accepted. */
export interface JobServer extends Server {
  /**
   * Resolves once every accepted job has finished, including jobs whose
   * client disconnected and requests still waiting for a slot. Call it after
   * `close()` and before releasing what the handler uses.
   */
  drainJobs(): Promise<void>;
}

/** Largest attempt number accepted from the caller. */
const MAX_ATTEMPTS = 1_000_000;

/** Seconds a caller should wait before redelivering a job the server was too busy to start. */
export const BUSY_RETRY_AFTER_SECONDS = 30;

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  sendJson(res, status, JSON.stringify(body), headers);
}

function sendJson(res: ServerResponse, status: number, payload: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function boundedJson(value: unknown, limit: number): string | undefined {
  let units = 0;
  try {
    // Count a lower bound before JSON.stringify copies long strings or lists.
    const payload = JSON.stringify(value, function (key, item: unknown) {
      const kind = typeof item;
      if (item === undefined || kind === 'function' || kind === 'symbol') {
        if (Array.isArray(this)) units += 4;
      } else {
        units += (Array.isArray(this) ? 0 : key.length) + (typeof item === 'string' ? item.length + 2 : 1);
      }
      if (units > limit) throw new RangeError('outcome exceeds byte budget');
      return item;
    });
    if (payload !== undefined && Buffer.byteLength(payload) <= limit) return payload;
  } catch {
    // Oversized or unserializable diagnostics can be omitted.
  }
  return undefined;
}

function serializeOutcome(outcome: { status: string }): string {
  const limit = JOB_OUTCOME_RESPONSE_BYTES;
  const payload = boundedJson({ outcome }, limit);
  if (payload !== undefined) return payload;

  const { status, errors, skippedProcessors, artifactsCreated, reason } = outcome as Record<string, unknown>;
  const summary: Record<string, unknown> = { status, truncated: true };
  const field = status === 'completed' ? 'skippedProcessors' : 'errors';
  const list = status === 'completed' ? skippedProcessors : errors;
  const kept: unknown[] = [];
  if (status === 'completed' && typeof artifactsCreated === 'number') summary.artifactsCreated = artifactsCreated;
  if (status === 'dropped' && (reason === 'invalid-job' || reason === 'version-deleted')) summary.reason = reason;
  if (status === 'completed' || status === 'failed' || status === 'retry') summary[field] = kept;

  const empty = boundedJson({ outcome: summary }, limit);
  if (empty === undefined) throw new RangeError('outcome status exceeds byte budget');
  let remaining = limit - Buffer.byteLength(empty);
  if (Array.isArray(list) && summary[field] === kept) {
    for (const entry of list) {
      const separator = kept.length ? 1 : 0;
      const json = boundedJson(entry, remaining - separator);
      if (json === undefined) break;
      kept.push(JSON.parse(json));
      remaining -= Buffer.byteLength(json) + separator;
    }
  }
  return JSON.stringify({ outcome: summary });
}

function sendError(res: ServerResponse, error: RequestError, headers?: Record<string, string>): void {
  send(res, error.status, { error: { code: error.code, message: error.message } }, headers);
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function isAuthorized(req: IncomingMessage, expected: Buffer): boolean {
  const header = req.headers.authorization;
  const match = typeof header === 'string' ? /^Bearer (.+)$/.exec(header) : null;
  return match !== null && timingSafeEqual(digest(match[1]), expected);
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new RequestError(413, 'FILEFN_CONTAINER_BODY_TOO_LARGE', `body exceeds ${maxBytes} bytes`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) {
      throw new RequestError(413, 'FILEFN_CONTAINER_BODY_TOO_LARGE', `body exceeds ${maxBytes} bytes`);
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Parses `{ "job": <queued message body>, "attempts"?: <1-based delivery attempt> }`. */
function parseJobRequest(raw: Buffer): { job: unknown; attempts: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new RequestError(400, 'FILEFN_CONTAINER_REQUEST_INVALID', 'body must be JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || !('job' in parsed)) {
    throw new RequestError(400, 'FILEFN_CONTAINER_REQUEST_INVALID', 'body must be an object with a job');
  }
  const { job, attempts = 1 } = parsed as { job: unknown; attempts?: unknown };
  if (typeof attempts !== 'number' || !Number.isInteger(attempts) || attempts < 1 || attempts > MAX_ATTEMPTS) {
    throw new RequestError(400, 'FILEFN_CONTAINER_REQUEST_INVALID', `attempts must be an integer from 1 to ${MAX_ATTEMPTS}`);
  }
  return { job, attempts };
}

/**
 * Creates the container's HTTP server. It serves only `GET /health` and
 * `POST /jobs`; `POST /jobs` runs one queued `filefn.processing` job through
 * the FileFn processing job handler and answers 200 with the handler's
 * `{ outcome }`. An outcome with status `retry` asks the caller to redeliver
 * the message; every other outcome means acknowledge it.
 */
export function createJobServer(options: JobServerOptions): JobServer {
  const { handler, maxConcurrentJobs, maxJobWaitMs, maxBodyBytes, onError } = options;
  const expectedToken = options.token ? digest(options.token) : undefined;
  let running = 0;
  const waiting: Array<() => void> = [];
  const accepted = new Set<Promise<void>>();

  /** Takes a job slot, waiting up to `maxJobWaitMs` for one; false when none freed up. */
  function acquireSlot(): Promise<boolean> {
    if (running < maxConcurrentJobs) {
      running += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const grant = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(grant), 1);
        resolve(false);
      }, maxJobWaitMs);
      waiting.push(grant);
    });
  }

  /** Hands the slot to the longest-waiting request, or frees it. */
  function releaseSlot(): void {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }

  async function runJob(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (expectedToken && !isAuthorized(req, expectedToken)) {
      throw new RequestError(401, 'FILEFN_CONTAINER_UNAUTHORIZED', 'a valid bearer token is required');
    }
    const contentType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      throw new RequestError(415, 'FILEFN_CONTAINER_UNSUPPORTED_MEDIA_TYPE', 'content-type must be application/json');
    }
    const { job, attempts } = parseJobRequest(await readBody(req, maxBodyBytes));
    let clientGone = false;
    res.once('close', () => {
      clientGone = !res.writableFinished;
    });
    if (!(await acquireSlot())) {
      sendError(res, new RequestError(503, 'FILEFN_CONTAINER_BUSY', 'no job slot freed up in time'), {
        'retry-after': String(BUSY_RETRY_AFTER_SECONDS),
      });
      return;
    }
    try {
      // A caller that gave up while waiting redelivers the message; do not start it twice.
      if (clientGone) {
        res.destroy();
        return;
      }
      // The job runs to completion even if the client disconnects now.
      const outcome = await handler.handle(job, { attempts });
      sendJson(res, 200, serializeOutcome(outcome));
    } finally {
      releaseSlot();
    }
  }

  function track(job: Promise<void>): Promise<void> {
    accepted.add(job);
    void job.finally(() => accepted.delete(job)).catch(() => {});
    return job;
  }

  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path !== '/health' && path !== '/jobs') {
      sendError(res, new RequestError(404, 'FILEFN_CONTAINER_NOT_FOUND', 'not found'));
      return;
    }
    if (path === '/health') {
      if (req.method === 'GET' || req.method === 'HEAD') send(res, 200, { status: 'ok' });
      else sendError(res, new RequestError(405, 'FILEFN_CONTAINER_METHOD_NOT_ALLOWED', 'use GET'), { allow: 'GET, HEAD' });
      return;
    }
    if (req.method !== 'POST') {
      sendError(res, new RequestError(405, 'FILEFN_CONTAINER_METHOD_NOT_ALLOWED', 'use POST'), { allow: 'POST' });
      return;
    }
    void track(runJob(req, res).catch((error: unknown) => {
      if (res.headersSent || res.destroyed) {
        if (!(error instanceof RequestError)) onError?.(error);
        res.destroy();
        return;
      }
      if (error instanceof RequestError) {
        // Stop reading an oversized or rejected body; the response ends the exchange.
        sendError(res, error, { connection: 'close' });
        return;
      }
      onError?.(error);
      sendError(res, new RequestError(500, 'FILEFN_CONTAINER_JOB_ERROR', 'the job could not be run'));
    }));
  });

  return Object.assign(server, {
    async drainJobs() {
      while (accepted.size > 0) await Promise.allSettled(accepted);
    },
  });
}
