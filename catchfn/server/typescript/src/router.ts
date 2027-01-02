import { createRouter, PayloadTooLargeError, RouterError, type Middleware, type RouteContext } from '@superfunctions/http';
import {
  CatchFnConflictError,
  CatchFnValidationError,
  type BugFilters,
  type CatchFnService,
  type ReceivedBug,
} from './service.js';
import type { BugReportEvent } from './types.js';

export interface CatchFnRouterConfig {
  /**
   * Decides on every request to a route. Anything but `true`, or an error, answers 401.
   * It must leave the request body unread.
   */
  authorize: (request: Request) => boolean | Promise<boolean>;
  /** The largest accepted request body, in bytes. */
  maxBodyBytes?: number;
}

const MAX_PAGE = 200;

const failure = (error: string, status: number) => Response.json({ error }, { status });
const answer = ({ report, receivedAt }: ReceivedBug) => ({ ...report, receivedAt });

function wholeNumber(query: URLSearchParams, name: string, fallback: number): number {
  const value = query.get(name);
  if (value === null) return fallback;
  if (!/^\d+$/.test(value)) throw new CatchFnValidationError('Invalid pagination');
  return Number(value);
}

/**
 * The JSON body, inside the router's size limit. The shared router reads bytes that are not UTF-8
 * as U+FFFD, which could turn one application's name into another's: the bytes are checked here.
 */
async function readJson(request: Request, context: RouteContext): Promise<unknown> {
  const copy = request.clone();
  let json: unknown;
  try {
    json = await context.json();
  } catch (error) {
    // Lets go of a body that was refused before its end.
    void copy.body?.cancel().catch(() => undefined);
    throw error instanceof SyntaxError ? new CatchFnValidationError('Malformed JSON') : error;
  }
  const bytes = await copy.arrayBuffer();
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new CatchFnValidationError('Malformed UTF-8');
  }
  return json;
}

/** Name, code and stack frames. Messages are left out: database errors quote the values of the report. */
function logFailure(error: unknown): void {
  const causes: string[] = [];
  for (let cause = error; cause instanceof Error && causes.length < 5;) {
    const { message, name, stack = '', code, cause: next } = cause as Error & { code?: unknown; cause?: unknown };
    const start = stack.indexOf(message);
    causes.push(`${name}${code === undefined ? '' : ` ${String(code)}`}${start < 0 ? '' : stack.slice(start + message.length)}`);
    cause = next;
  }
  console.error('CatchFn request failed:', causes.join('\nCaused by: ') || typeof error);
}

/** The answer to an error from the service or its database, whose text and status stay on the server. */
function respondToServiceError(error: unknown): Response {
  if (error instanceof CatchFnValidationError) {
    return failure(error.field ? `Invalid ${error.field}` : 'Invalid request', 400);
  }
  if (error instanceof CatchFnConflictError) return failure('Bug id already exists', 409);
  logFailure(error);
  return failure('Internal Server Error', 500);
}

/** Ends service errors here: a database adapter may throw the error types of the shared router too. */
const answered = (work: () => Promise<Response>) => work().catch(respondToServiceError);

/** The answer to an error from the shared router itself: unknown path 404, wrong method 405, large body 413. */
function respondToRouterError(error: Error): Response {
  if (error instanceof PayloadTooLargeError) return failure('Payload too large', 413);
  if (error instanceof RouterError && error.statusCode < 500) return error.toResponse();
  return respondToServiceError(error);
}

export function createCatchFnRouter(service: CatchFnService, config: CatchFnRouterConfig) {
  const authorize = config?.authorize;
  if (typeof authorize !== 'function') {
    throw new TypeError('createCatchFnRouter: authorize is required');
  }
  const guard: Middleware = async (request, _context, next) => {
    let allowed = false;
    try {
      allowed = (await authorize(request)) === true;
    } catch {
      // A check that fails admits nobody.
    }
    return allowed ? next() : failure('Unauthorized', 401);
  };

  return createRouter({
    maxBodyBytes: config.maxBodyBytes ?? 262144,
    middleware: [guard],
    onError: respondToRouterError,
    routes: [
      {
        method: 'POST',
        path: '/bugs',
        handler: async (request, context) => {
          const report = await readJson(request, context);
          return answered(async () =>
            Response.json(answer(await service.storeBug(report as BugReportEvent)), { status: 201 }));
        },
      },
      {
        method: 'GET',
        path: '/bugs/:id',
        handler: (_request, context) => answered(async () => {
          const bug = await service.readBug(context.params.id);
          return bug ? Response.json(answer(bug)) : failure('Bug not found', 404);
        }),
      },
      {
        method: 'GET',
        path: '/bugs',
        handler: (_request, context) => answered(async () => {
          const query = context.query;
          const limit = wholeNumber(query, 'limit', 50);
          if (limit > MAX_PAGE) throw new CatchFnValidationError('Invalid pagination');
          const filters: BugFilters = { tags: query.getAll('tag') };
          for (const field of ['app', 'severity', 'sessionId', 'replayId', 'issueId'] as const) {
            const value = query.get(field);
            if (value !== null) Object.assign(filters, { [field]: value });
          }
          for (const field of ['from', 'to'] as const) {
            if (query.has(field)) filters[field] = Number(query.get(field)?.trim() || NaN);
          }
          const bugs = await service.readBugs(limit, wholeNumber(query, 'offset', 0), filters);
          return Response.json(bugs.map(answer));
        }),
      },
    ],
  });
}
