import type { AuthFnEventInput } from '../types.js';
import { AuthFnConfigError, AuthFnError, AuthFnUnauthenticatedError, AuthFnValidationError } from './errors.js';
import { readConcreteScope } from './scopes.js';
import { errorEnvelope, jsonError, resolveRequestId } from '../http/envelopes.js';
import { AUTHFN_MAX_BODY_BYTES, assertAuthRequestBodyLimit } from '../http/body-limit.js';

/** AuthFn's public routes outside the base path; the gateway serves them before any declaration. */
const AUTHFN_GLOBAL_PATHS = ['/environment', '/discovery', '/regions/lookup'];
const LITERAL_SEGMENT = /^(?!\.{1,2}$)[a-z0-9._~-]+$/;
const NON_ASCII_BYTES = /(?:%[89a-f][0-9a-f])+/gi;
/** Fetch refuses to send the excluded three. */
const METHOD = /^(?!(?:CONNECT|TRACE|TRACK)$)[A-Z][A-Z-]*$/;
const RESERVED_HEADER = /^x-authfn-(routing|caller)-/;
const HOP_BY_HOP_HEADERS = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const CONDITIONAL_HEADERS = ['if-match', 'if-modified-since', 'if-none-match', 'if-range', 'if-unmodified-since'];
/** With these an edge says that it assembles pages. The gateway removes the headers that make it do so from the answer. */
const EDGE_ASSEMBLY_HEADERS = ['surrogate-capability', 'x-lscache', 'x-litemage'];
/** Also what the runtime writes itself, and headers some backends route by instead of the URL. */
const DROPPED_REQUEST_HEADERS = [
  ...HOP_BY_HOP_HEADERS, ...EDGE_ASSEMBLY_HEADERS, 'content-length', 'expect', 'host', 'sec-fetch-mode',
  'x-forwarded-host', 'x-forwarded-port', 'x-forwarded-prefix', 'x-forwarded-proto', 'x-http-method',
  'x-http-method-override', 'x-method-override', 'x-original-url', 'x-rewrite-url'
];
/** Request headers the gateway writes itself. */
const WRITTEN_REQUEST_HEADERS = ['accept-encoding', 'cache-control', 'x-request-id'];
/** Response headers that some shared caches obey before `Cache-Control`. */
const SHARED_CACHE_HEADER = /^(?:.+-cache-control|surrogate-control|edge-control|x-accel-expires)$/;
/** What `private` replaces or contradicts. `private="a-header"` covers that header only. */
const SHARED_CACHE_DIRECTIVE = /^(?:private|public|s-maxage|proxy-revalidate)(?:=|$)/;
/** A directive as HTTP writes it: a name, and after `=` a word or a quoted text. Leaves out `\` escapes, which not every cache reads. */
const WORD = "[!#$%&'*+.^_`|~0-9a-z-]+";
const DIRECTIVE = `${WORD}(?:=(?:${WORD}|"[\\t !#-[\\]-~]*"))?`;
const CACHE_CONTROL = new RegExp(`^${DIRECTIVE}(?:[\\t ]*,[\\t ]*${DIRECTIVE})*$`, 'i');
/** Known directives with a missing, wrong or needless value. */
const MISUSED_DIRECTIVE = /^(?:(?:max-age|stale-while-revalidate|stale-if-error)(?!="?\d+"?$)|(?:no-store|no-transform|must-revalidate|must-understand|immutable)=)/;
/** What a call to the backend ends with when the gateway stops waiting for it. */
const CLIENT_LEFT = Symbol('client left');
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i;

/** What `@secfn/server` takes as the ID of an API. */
const API_ID = /^[^\s*\p{C}]+$/u;

/** Longest an answer waits for `onOutcome`. */
export const AUTHFN_GATEWAY_OUTCOME_TIMEOUT_MS = 3_000;

export interface AuthFnGatewayProtectedRoute {
  /**
   * An absolute path. A segment is literal text, `*` (any one segment) or, only at the end, `**`
   * (any number of segments, or none). The most specific path wins: compared from the left,
   * literal text comes before `*`, which comes before `**`.
   */
  path: string;
  /** Upper-case methods; every method when left out. Any other method on this path is refused. */
  methods?: readonly string[];
  /** The ID of a configured backend. */
  backend: string;
  /** The one AuthFn scope, `<owner>:<action>`, that a key needs here. `admit` checks it, not the gateway. Goes with `apiId`. */
  permission?: string;
  /** Your own ID of the API this route belongs to, by which policies for the API are found. Goes with `permission`. */
  apiId?: string;
}

/**
 * Decides whether a protected request may reach its backend. It runs once per request, before the
 * body is read. `request` has the method, the URL and the headers the gateway would send; the
 * runtime can add its own defaults, such as `user-agent`.
 * Only `admitted: true` admits. Throw an `AuthFnError` to choose the refusal; for
 * `AUTHFN_RATE_LIMITED`, `details.retryAfterSeconds` becomes the `Retry-After` header.
 * `createAuthFnGatewayKeyAdmission` makes one that verifies API keys.
 */
export type AuthFnGatewayAdmission = (input: {
  request: Request;
  route: Readonly<AuthFnGatewayProtectedRoute>;
  /** What the option `peerAddress` gave for this request; null when that is no text. Left out without the option. */
  peerAddress?: string | null;
}) => Promise<AuthFnGatewayAdmissionResult> | AuthFnGatewayAdmissionResult;

export interface AuthFnGatewayAdmissionResult {
  admitted: boolean;
  /** Request headers the backend must not receive, such as the one with the credential `admit` has checked. */
  dropHeaders?: readonly string[];
  /**
   * Called once for an admitted request, as soon as its outcome is known and before the client gets its answer, which
   * waits up to `AUTHFN_GATEWAY_OUTCOME_TIMEOUT_MS` for it and is never changed by it. A step that throws or takes
   * longer is reported as `authfn.routing.outcome_failed`, and not called again. At `deadline`, a time of
   * `performance.now()`, the gateway is about to stop waiting. A function that wraps another one's step passes it on.
   */
  onOutcome?: (outcome: AuthFnGatewayOutcome, deadline: number) => void | Promise<void>;
}

/** How an admitted request ended. */
export type AuthFnGatewayOutcome =
  /** The backend answered. The body is still to come, and can break off. */
  | { type: 'answered'; status: number }
  /**
   * `refused`: the gateway refused the request, for its body for one, and the backend got nothing.
   * `failed`: no usable answer came, or none in time. The backend may have done the work.
   * `abandoned`: the client left after the gateway had called the backend and before that answered or failed. The
   * backend may have done the work. A client that leaves earlier is `refused`.
   */
  | { type: 'refused' | 'failed' | 'abandoned' };

export interface AuthFnGatewayProtectedRoutesOptions {
  /** Backends by ID. `baseUrl` is an http or https origin without a path. */
  backends: Readonly<Record<string, { baseUrl: string }>>;
  routes: readonly AuthFnGatewayProtectedRoute[];
  /** Required: a gateway that declares protected routes without it is refused when it is created. */
  admit: AuthFnGatewayAdmission;
  /**
   * The address of the connection a request came in on, as the transport reports it, for policies about the client's
   * address: never a header that a client can set. It gets the `Request` that the gateway was given, once for each
   * request of a declared route, and answers at once. Without it, and when it throws, the address is unknown.
   */
  peerAddress?: (request: Request) => string | null | undefined;
  /** Body-size limit for protected routes. Defaults to the AuthFn limit (64 KiB). */
  maxBodyBytes?: number;
}

interface CompiledRoute {
  route: Readonly<AuthFnGatewayProtectedRoute>;
  origin: string;
  key: string;
  /** The segments before a final `**`, which makes the route `open`. */
  fixed: string[];
  open: boolean;
}

/** How many calls to each backend's origin the gateway has ended because a client left, before they were answered or failed. */
const endedCalls = new Map<string, number>();

/**
 * Tells whether the client left while its backend call was under way. What the gateway saw first decides: the end of
 * the call, or the client's signal. The error of the call and the reason of the abort say nothing certain: a runtime
 * copies them, a host chooses them, and a host's `fetch` can share one call between requests, so that it ends for all.
 */
function watchClient(client: AbortSignal, origin: string) {
  const call = new AbortController();
  let stopWaiting: (left: typeof CLIENT_LEFT) => void;
  const left = new Promise<typeof CLIENT_LEFT>((resolve) => { stopWaiting = resolve; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ended = () => endedCalls.get(origin) ?? 0;
  let endedBefore = 0;
  /** The call was answered or has failed, whatever ended it: it can no longer be ended here. */
  let over = false;
  const onAbort = () => {
    // Host code can dispatch the event too.
    if (!client.aborted) return;
    client.removeEventListener('abort', onAbort);
    endedBefore = ended();
    // A moment later (Node waits a millisecond), so that a call which ends by itself meanwhile keeps its own outcome.
    timer = setTimeout(() => {
      stopWaiting(CLIENT_LEFT);
      call.abort();
      // After it, as this can make another client leave. The calls that it ended fail only when this has run.
      if (!over) endedCalls.set(origin, ended() + 1);
    }, 0);
  };
  client.addEventListener('abort', onAbort);
  return {
    signal: call.signal,
    wait(answer: Promise<Response>): Promise<Response | typeof CLIENT_LEFT> {
      return Promise.race([left, answer.then((response) => { over = true; return response; }, (error: unknown): typeof CLIENT_LEFT => {
        over = true;
        // The client left too, and the gateway has just ended a call that this one may share: no failure of its own.
        if (timer !== undefined && ended() !== endedBefore) return CLIENT_LEFT;
        throw error;
      })]);
    },
    /** For the end of the request: a host can keep the client's signal for longer. */
    stop() {
      client.removeEventListener('abort', onAbort);
      clearTimeout(timer);
    }
  };
}

/** Returns the handler for declared routes. It answers null for a path no declaration owns. */
export function createProtectedRouteHandler(
  options: AuthFnGatewayProtectedRoutesOptions,
  gateway: {
    basePath: string;
    publicAuthority: string;
    emit(request: Request, type: AuthFnEventInput['type'], metadata: Record<string, unknown>): Promise<void>;
  }
): (request: Request, pathname: string) => Promise<Response> | Response | null {
  requireFields(options, ['backends', 'routes', 'admit', 'peerAddress', 'maxBodyBytes'], 'protectedRoutes');
  const { admit, peerAddress, maxBodyBytes = AUTHFN_MAX_BODY_BYTES } = options;
  if (peerAddress !== undefined && typeof peerAddress !== 'function') throw invalid('protectedRoutes.peerAddress must be a function');
  if (typeof admit !== 'function') throw invalid('protectedRoutes.admit must be a function');
  if (gateway.basePath === '/') throw invalid('protectedRoutes require a basePath other than /');
  const routes = compileRoutes(options, gateway.basePath.toLowerCase());
  const authority = new URL(gateway.publicAuthority);

  function readPeerAddress(request: Request): string | null {
    try {
      const address: unknown = peerAddress?.(request);
      if (typeof address === 'string') return address;
      // A promise is no address either, and nobody else would handle its rejection.
      void Promise.resolve(address).catch(() => undefined);
      return null;
    } catch {
      return null;
    }
  }

  function refuse(request: Request, error: unknown): Response {
    if (request.body && !request.body.locked) void request.body.cancel().catch(() => undefined);
    const response = jsonError(request, error);
    // `private` too: some shared caches ignore `no-store`.
    response.headers.set('cache-control', 'private, no-store');
    const { code, details } = errorEnvelope(resolveRequestId(request), error).error;
    const seconds = details?.retryAfterSeconds;
    if (code === 'AUTHFN_RATE_LIMITED' && Number.isSafeInteger(seconds) && Number(seconds) >= 0) {
      response.headers.set('retry-after', String(seconds));
    }
    return response;
  }

  async function report(
    request: Request, backendId: string, outcome: AuthFnGatewayOutcome, decision: AuthFnGatewayAdmissionResult,
    onOutcome: NonNullable<AuthFnGatewayAdmissionResult['onOutcome']>
  ): Promise<void> {
    const end = performance.now() + AUTHFN_GATEWAY_OUTCOME_TIMEOUT_MS;
    /** The step and the event about its failure share the time. What takes longer goes on, and nothing waits for it. */
    const waitFor = async (step: () => unknown) => {
      const lateError = () => Object.assign(new Error(), { code: 'ETIMEDOUT' });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const running = step();
        await Promise.race([running, new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(lateError()), Math.max(0, end - performance.now()));
        })]);
        // Code that blocks the process also holds up the timer.
        if (performance.now() >= end) throw lateError();
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      // A little earlier than the timer, so that a step which keeps to it does nothing after the client has its answer.
      await waitFor(() => onOutcome.call(decision, outcome, end - 100));
    } catch (cause) {
      const metadata = { outcome: 'failed', backendId, errorType: transportErrorCode({ cause }) };
      await waitFor(() => gateway.emit(request, 'authfn.routing.outcome_failed', metadata)).catch(() => undefined);
    }
  }

  async function serve(request: Request, { route, origin }: CompiledRoute): Promise<Response> {
    const { method, signal } = request;
    const { pathname, search } = new URL(request.url);
    const unavailable = async (error: unknown, clientLeft = signal.aborted) => {
      const metadata = { outcome: 'unknown', backendId: route.backend, errorType: transportErrorCode(error) };
      // A client that went away is no failure of the backend.
      if (!clientLeft) await gateway.emit(request, 'authfn.routing.backend_unavailable', metadata);
      return new AuthFnError('AUTHFN_BACKEND_UNAVAILABLE', 'The backend did not return a usable response', { status: 502 });
    };
    let watch: ReturnType<typeof watchClient> | undefined;
    try {
      let headers = withoutHeaders(request.headers, DROPPED_REQUEST_HEADERS);
      headers.set('accept-encoding', 'identity');
      headers.set('x-forwarded-host', authority.host);
      headers.set('x-forwarded-proto', authority.protocol.slice(0, -1));
      headers.set('x-request-id', resolveRequestId(request));
      // Node's fetch would add `no-cache` to a conditional request, and a backend then never answers 304.
      if (!headers.has('cache-control') && CONDITIONAL_HEADERS.some((name) => headers.has(name))) headers.set('cache-control', 'max-age=0');
      const decision = await admit({
        request: new Request(request.url, { method, headers }), route, ...(peerAddress && { peerAddress: readPeerAddress(request) })
      });
      if (decision?.admitted !== true) throw new AuthFnUnauthenticatedError();
      const { onOutcome } = decision;
      if (onOutcome !== undefined && typeof onOutcome !== 'function') throw new TypeError('onOutcome must be a function');
      let outcome: AuthFnGatewayOutcome = { type: 'refused' };
      let response: Response | undefined;
      let failure: unknown;
      let clientLeft = false;
      try {
        const { dropHeaders: named = [] } = decision;
        // One copy, checked and used: it has no holes, which `every` would skip, and cannot change in between.
        const dropHeaders: unknown[] | null = Array.isArray(named) ? [...named] : null;
        // Anything else would send on a header the backend must not get.
        if (!dropHeaders?.every((name): name is string => typeof name === 'string' && HEADER_NAME.test(name))) {
          throw new TypeError('dropHeaders must be a list of header names');
        }
        headers = withoutHeaders(headers, dropHeaders.map(plainHeader));
        await assertAuthRequestBodyLimit(request, { maxBytes: maxBodyBytes });
        const body = request.body ? await request.arrayBuffer() : undefined;
        // Without a call the backend gets nothing, and the outcome stays `refused`.
        if (!signal.aborted) {
          watch = watchClient(signal, origin);
          try {
            // The origin is configured and a pathname starts with `/`: the request cannot change where this goes.
            const answer = await watch.wait(fetch(`${origin}${pathname}${search}`, { method, headers, body, signal: watch.signal, redirect: 'manual' }));
            if (answer === CLIENT_LEFT) {
              outcome = { type: 'abandoned' };
            } else {
              response = passOn(answer, unavailable, watch.stop);
              outcome = { type: 'answered', status: answer.status };
            }
          } catch (error) {
            outcome = { type: 'failed' };
            // Before the settling, which takes time: a client that leaves meanwhile ends nothing.
            watch.stop();
            // Reported below: a slow event must not hold up `onOutcome`.
            failure = error;
          }
        }
        clientLeft = signal.aborted;
      } finally {
        // Decided here once: what becomes of the body afterwards changes nothing, so a client cannot put it off by reading slowly.
        if (onOutcome) await report(request, route.backend, outcome, decision, onOutcome);
      }
      if (!response) throw await unavailable(failure, clientLeft);
      await gateway.emit(request, 'authfn.routing.forwarded', { outcome: 'success', backendId: route.backend });
      return response;
    } catch (error) {
      watch?.stop();
      return refuse(request, error);
    }
  }

  return (request, pathname) => {
    // Backends disagree on what an ambiguous path means, so any declaration it could mean refuses it.
    const [owner, foldedOwner] = [false, true].map((fold) => {
      const { names, ambiguous, fewest } = readPath(pathname, fold);
      if (!ambiguous) return routes.find((route) => matches(route, names!)) ?? null;
      return !names || routes.some((route) => couldMean(route, names, fewest)) ? 'refused' : null;
    });
    if (owner === 'refused' || owner !== foldedOwner) {
      return refuse(request, new AuthFnValidationError('Request path is ambiguous'));
    }
    if (!owner) return null;
    const declared = routes.filter(({ key }) => key === owner.key);
    const matched = declared.find(({ route: { methods } }) => !methods || methods.includes(request.method));
    if (matched) return serve(request, matched);
    const response = refuse(request, new AuthFnError('AUTHFN_METHOD_NOT_ALLOWED', 'Method not allowed', { status: 405 }));
    response.headers.set('allow', declared.flatMap(({ route: { methods } }) => methods ?? []).join(', '));
    return response;
  };
}

/** Validates and copies the declarations, the most specific path first. */
function compileRoutes(options: AuthFnGatewayProtectedRoutesOptions, basePath: string): CompiledRoute[] {
  const origins = new Map(Object.entries(options.backends ?? {}).map(([id, backend]) => {
    requireFields(backend, ['baseUrl'], `backend ${JSON.stringify(id)}`);
    return [id, readOrigin(id, backend.baseUrl)];
  }));
  if (!Array.isArray(options.routes)) throw invalid('protectedRoutes.routes must be an array');
  const compiled: CompiledRoute[] = [];
  for (const declared of options.routes as readonly AuthFnGatewayProtectedRoute[]) {
    requireFields(declared, ['path', 'methods', 'backend', 'permission', 'apiId'], 'protected route');
    const { path, backend, permission, apiId } = declared;
    const label = `protected route ${JSON.stringify(path)}`;
    const key = String(path).toLowerCase();
    const segments = key === '/' ? [] : key.slice(1).split('/');
    if (!key.startsWith('/') || !segments.every((segment, index) => segment === '*'
      || (segment === '**' && index === segments.length - 1) || LITERAL_SEGMENT.test(segment))) {
      throw invalid(`${label} must be an absolute path of literal, * and final ** segments`);
    }
    if (AUTHFN_GLOBAL_PATHS.includes(key) || [basePath, '/.well-known'].some((own) => `${key}/`.startsWith(`${own}/`))) {
      throw invalid(`${label} belongs to AuthFn`);
    }
    const origin = origins.get(backend);
    if (!origin) throw invalid(`${label} names a backend that is not configured`);
    const methods = declared.methods === undefined ? undefined : Array.isArray(declared.methods) ? [...declared.methods] : [];
    if (methods && (methods.length === 0 || !methods.every((method) => METHOD.test(method)))) {
      throw invalid(`${label} methods must be upper-case HTTP methods`);
    }
    if (compiled.some((other) => other.key === key
      && (!methods || !other.route.methods || methods.some((method) => other.route.methods!.includes(method))))) {
      throw invalid(`${label} is declared twice for a method`);
    }
    const hasPolicy = permission !== undefined || apiId !== undefined;
    if (hasPolicy && !(readConcreteScope(permission) && typeof apiId === 'string' && apiId.length <= 256 && API_ID.test(apiId))) {
      throw invalid(`${label} needs both a permission, one <owner>:<action>, and an apiId without spaces or *`);
    }
    const route = Object.freeze({ path, methods: methods && Object.freeze(methods), backend, ...(hasPolicy && { permission, apiId }) });
    const open = segments.at(-1) === '**';
    compiled.push({ route, origin, key, fixed: open ? segments.slice(0, -1) : segments, open });
  }
  // One digit per segment, so the text order of the ranks is the order of precedence.
  const rank = ({ key }: CompiledRoute) => key.split('/').map((s) => ['*', '**'].indexOf(s) + 1).join('');
  return compiled.sort((a, b) => (rank(a) < rank(b) ? -1 : Number(rank(a) > rank(b))));
}

/** An origin only, so the path a backend receives is always the path that was matched. */
function readOrigin(id: string, baseUrl: string): string {
  const url = URL.canParse(baseUrl) ? new URL(baseUrl) : null;
  if (!url || !/^https?:$/.test(url.protocol) || url.href !== `${url.origin}/`) {
    // The value is left out: it may hold a credential.
    throw invalid(`backend ${JSON.stringify(id)} baseUrl must be an http or https origin without a path`);
  }
  return url.origin;
}

function requireFields(value: unknown, allowed: readonly string[], label: string): void {
  if (!value || typeof value !== 'object' || Object.keys(value).some((key) => !allowed.includes(key))) {
    throw invalid(`${label} must be an object with only these fields: ${allowed.join(', ')}`);
  }
}

function invalid(problem: string): AuthFnConfigError {
  return new AuthFnConfigError(`AuthFn ${problem}`);
}

/**
 * The names routes are compared by. Two guarantees rest on this:
 * 1. A declared backend is reached only through a declared route, and only after `admit`.
 * 2. Outside AuthFn's own paths, a path is matched as a declared route or refused if one of these
 *    readings makes it one: percent-decoding (four layers; more is refused), dot segments, repeated
 *    slashes, a trailing slash, parameters after `;`, an encoded `/`, `\`, `?` or `#`, and case
 *    folding, Unicode included (`fold`). It protects a host that also serves the path publicly.
 *    The list is closed: no other reading is covered.
 *
 * `ambiguous` marks a path backends split or resolve differently. `names` is null, which always
 * refuses, for control characters, bytes that are not UTF-8 and too many layers. `fewest` is the
 * least number of segments a backend can see: 0 when a `..`, a parameter, `?` or `#` can drop some.
 */
function readPath(pathname: string, fold: boolean): { names: string[] | null; ambiguous: boolean; fewest: number } {
  const names: string[] = [];
  let ambiguous = false;
  let fewest = 0;
  let droppable = false;
  for (const segment of pathname.replace(/\/$/, '').split('/').slice(1)) {
    const once = decodeAscii(segment);
    const decoded = decodeAscii(decodeAscii(decodeAscii(once)));
    if (decodeAscii(decoded) !== decoded || /[\x00-\x1f\x7f]/.test(decoded) || !isUtf8(decoded)) return { names: null, ambiguous: true, fewest };
    const text = fold ? foldUnicode(decoded) : decoded;
    const parts = text.split(/[/\\]/).map((part) => part.split(/[;?#]/)[0]!.toLowerCase());
    // A backend that parses the decoded path again ends it at `?` or `#`.
    const cut = /[?#]/.test(text);
    if (cut || decoded !== once || parts.length > 1 || /^\.{0,2}$/.test(parts[0]!)) ambiguous = true;
    if (parts.some((part) => !/^\.{0,2}$/.test(part))) fewest += 1;
    // What follows a `;` can be a parameter up to the end of the segment as it came.
    if (cut || parts.includes('..') || /;.*[/\\]/.test(text)) droppable = true;
    names.push(...parts);
  }
  return { names, ambiguous, fewest: droppable ? 0 : fewest };
}

/** Declared segments are ASCII, so an encoded byte outside it can stay as it is. */
function decodeAscii(text: string): string {
  return text.replace(/%([0-7][0-9a-f])/gi, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/** Whether the bytes `decodeAscii` left are valid UTF-8. An overlong `/` such as `%C0%AF` is not. */
function isUtf8(text: string): boolean {
  try {
    text.replace(NON_ASCII_BYTES, (bytes) => decodeURIComponent(bytes));
    return true;
  } catch {
    return false;
  }
}

/**
 * Valid non-ASCII text as a backend that folds case or normalizes reads it: the Kelvin sign is `k`.
 * Lower case comes first for the capital sharp S (`ss`), and the dot goes for the dotted capital I (`i`).
 */
function foldUnicode(text: string): string {
  return text.replace(NON_ASCII_BYTES, (bytes) => decodeURIComponent(bytes)
    .normalize('NFKC').toLowerCase().toUpperCase().toLowerCase().replace(/\u0307/g, ''));
}

function matches({ open, fixed }: CompiledRoute, names: readonly string[]): boolean {
  return (open ? names.length >= fixed.length : names.length === fixed.length)
    && fixed.every((segment, index) => segment === '*' || segment === names[index]);
}

/**
 * Whether some reading of the path fits the route. `states` holds how many of its segments the
 * names so far can fill. A name drops out of a reading only when it is empty or a dot, `fewest`
 * is 0, or it belongs to one longer segment that `*` or `**` took.
 */
function couldMean({ open, fixed }: CompiledRoute, names: readonly string[], fewest: number): boolean {
  let states = new Set([0]);
  for (const name of names) {
    const next = new Set<number>();
    for (const filled of states) {
      if (fewest === 0 || /^\.?$/.test(name) || fixed[filled - 1] === '*' || (open && filled === fixed.length)) next.add(filled);
      if (fixed[filled] === '*' || fixed[filled] === name) next.add(filled + 1);
    }
    states = next;
  }
  return states.has(fixed.length) && (open || fixed.length >= fewest);
}

/**
 * Whether the gateway removes, replaces or logs this request header, so that `admit` cannot rely on it.
 * @internal
 */
export function isGatewayRequestHeader(name: string): boolean {
  return [...DROPPED_REQUEST_HEADERS, ...WRITTEN_REQUEST_HEADERS].includes(name) || RESERVED_HEADER.test(name);
}

/** CGI and WSGI backends read `_` and `-` in a header name as the same character. */
function plainHeader(name: string): string {
  return name.trim().toLowerCase().replace(/_/g, '-');
}

/** Copies the headers without `dropped`, the gateway's own and those `Connection` names. @internal */
export function withoutHeaders(input: Headers, dropped: readonly string[]): Headers {
  const all = [...dropped, ...(input.get('connection') ?? '').split(',').map(plainHeader)];
  const headers = new Headers(input);
  input.forEach((_value, key) => {
    if (all.includes(plainHeader(key)) || RESERVED_HEADER.test(plainHeader(key))) headers.delete(key);
  });
  return headers;
}

/**
 * Keeps shared caches from storing the answer to an admitted request: they would give it to clients
 * that `admit` has not seen. The backend cannot see to it, as it is not told that a request was checked.
 */
function forThisClientOnly(headers: Headers): Headers {
  new Headers(headers).forEach((_value, name) => {
    if (SHARED_CACHE_HEADER.test(plainHeader(name))) headers.delete(name);
  });
  const sent = headers.get('cache-control');
  const directives = (sent?.match(new RegExp(DIRECTIVE, 'gi')) ?? [])
    .map((directive) => directive.replace(/^[^=]+/, (name) => name.toLowerCase()));
  // A cache may drop a header that it cannot read, and `private` with it, so nothing of such a header is passed on.
  const readable = sent === null || (CACHE_CONTROL.test(sent) && !directives.some((directive) => MISUSED_DIRECTIVE.test(directive)));
  const kept = readable ? directives.filter((directive) => !SHARED_CACHE_DIRECTIVE.test(directive)) : ['no-store'];
  // Also beside `no-store`, which `must-understand` can switch off.
  headers.set('cache-control', ['private', ...kept].join(', '));
  return headers;
}

/** Streams the response on, or throws. A body the backend breaks off fails with the gateway's own error. `ended`: no more comes. */
function passOn(response: Response, unavailable: (error: unknown) => Promise<AuthFnError>, ended: () => void): Response {
  const { status, statusText } = response;
  const headers = forThisClientOnly(withoutHeaders(response.headers, HOP_BY_HOP_HEADERS));
  const encoding = response.headers.get('content-encoding');
  const reader = response.body?.getReader();
  let canceled = false;
  const body = reader && new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (canceled) return;
        if (!done) return controller.enqueue(value);
        ended();
        controller.close();
      } catch (error) {
        ended();
        if (!canceled) controller.error(await unavailable(error));
      }
    },
    cancel: (reason) => { canceled = true; ended(); return reader.cancel(reason); }
  }, { highWaterMark: 0 });
  try {
    if (encoding !== null) {
      // None was asked for. `fetch` decodes gzip on every runtime, and keeps these two headers.
      if (encoding !== 'gzip' && encoding !== 'identity') throw new TypeError('Unsupported content encoding');
      headers.delete('content-encoding');
      headers.delete('content-length');
    }
    if (!body) ended();
    return new Response(body, { status, statusText, headers });
  } catch (error) {
    void reader?.cancel().catch(() => undefined);
    throw error;
  }
}

/** The runtime's own code, such as `ECONNREFUSED`, for the operator's event only. */
function transportErrorCode(error: unknown): string {
  try {
    const code = (error as { cause?: { code?: unknown } } | undefined)?.cause?.code;
    return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'UNKNOWN';
  } catch {
    // An error of the host can throw when it is read, and must not replace the answer.
    return 'UNKNOWN';
  }
}
