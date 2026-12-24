import { createHttpClient } from '../client.js';
import {
  descriptorIdentity,
  descriptorOperation,
  untilCancelled,
  validateDescriptor,
  type DescriptorBounds,
} from '../download-descriptor.js';
import type { DownloadDescriptor } from '../types.js';

export const DEFAULT_DOWNLOAD_DESCRIPTOR_CACHE_MAX_ENTRIES = 256;
export const DEFAULT_DOWNLOAD_DESCRIPTOR_CACHE_EXPIRY_SKEW_MS = 10_000;

export type DownloadDescriptorIntent = 'preview' | 'download';

export type DownloadDescriptorSessionGeneration = string | number;

export type DownloadDescriptorCacheErrorCode =
  | 'FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE'
  | 'FILEFN_DESCRIPTOR_CACHE_SCOPE_REQUIRED'
  | 'FILEFN_DESCRIPTOR_CACHE_SCOPE_MISMATCH'
  | 'FILEFN_DESCRIPTOR_CACHE_BINDING_REQUIRED'
  | 'FILEFN_DESCRIPTOR_CACHE_INVALID_KEY'
  | 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE'
  | 'FILEFN_DESCRIPTOR_CACHE_DISPOSED'
  | 'FILEFN_DESCRIPTOR_CACHE_INVALID_EXPIRY'
  | 'FILEFN_DESCRIPTOR_CACHE_EXPIRED';

export class DownloadDescriptorCacheError extends Error {
  constructor(readonly code: DownloadDescriptorCacheErrorCode, message: string) {
    super(message);
    this.name = 'DownloadDescriptorCacheError';
  }
}

export interface DownloadDescriptorCacheScope {
  /** Host- or server-selected FileFn authority (origin, base URL, or service ID). */
  authority: string;
  /** Authenticated principal identifier; empty and `anonymous` are refused. */
  principalId: string;
  /** Optional tenant boundary isolating multi-tenant principals. */
  tenantId?: string | null;
  /**
   * Host-selected session generation (monotonic integer or opaque session ID)
   * that changes on every sign-out, account switch, or reauthentication.
   * Required when using `getScope`.
   */
  sessionGeneration?: DownloadDescriptorSessionGeneration | null;
}

export interface PolledDownloadDescriptorCacheScope extends DownloadDescriptorCacheScope {
  sessionGeneration: DownloadDescriptorSessionGeneration;
}

export interface NormalizedDownloadDescriptorCacheScope {
  authority: string;
  principalId: string;
  tenantId: string | null;
  sessionGeneration: DownloadDescriptorSessionGeneration | null;
}

export interface DownloadDescriptorCacheKey {
  /** Optional consistency assertion checked against the host-selected active scope. */
  scope?: DownloadDescriptorCacheScope;
  fileId: string;
  /**
   * Without a `versionId` or `variant` the request means "the current version", which can
   * change at any time: it is loaded on every call and never cached, reused or coalesced.
   */
  versionId?: string;
  /** Without a `versionId`, must name content that never changes, because its descriptor is reused. */
  variant?: string;
  intent: DownloadDescriptorIntent;
}

export interface DownloadDescriptorCacheRequest extends DownloadDescriptorCacheKey {
  /** Must be a genuine `AbortSignal`; look-alike objects are refused. */
  signal?: AbortSignal;
  forceRefresh?: boolean;
}

export interface DownloadDescriptorResolveContext {
  readonly scope: Readonly<NormalizedDownloadDescriptorCacheScope>;
  readonly fileId: string;
  readonly versionId?: string;
  readonly variant?: string;
  readonly intent: DownloadDescriptorIntent;
  readonly signal: AbortSignal;
  /**
   * Scope-bound auth headers resolved by `options.getAuthHeaders` for this
   * request's exact scope. Present when `getAuthHeaders` is configured.
   */
  readonly authHeaders?: Readonly<Record<string, string>>;
  /** Ambient cookies must not authenticate cached descriptor fetches. */
  readonly credentials: 'omit';
}

/**
 * What a resolver returns: the descriptor with its binding and expiry. A bare descriptor is
 * refused, and so is an answer with any field other than those below, since it could be one.
 */
export interface ResolvedDownloadDescriptor<TDescriptor = DownloadDescriptor> {
  descriptor: TDescriptor;
  /**
   * Server- or host-verified authenticated scope that authorized this response.
   * Required for custom resolvers unless `verifyBinding` is configured.
   */
  authenticatedScope?: DownloadDescriptorCacheScope;
  expiresAt?: number | string | Date | null;
  ttlMs?: number;
}

export type DownloadDescriptorResolver<TDescriptor = DownloadDescriptor> = (
  context: DownloadDescriptorResolveContext,
) => Promise<ResolvedDownloadDescriptor<TDescriptor>> | ResolvedDownloadDescriptor<TDescriptor>;

export type DownloadDescriptorAuthHeadersProvider = (
  scope: Readonly<NormalizedDownloadDescriptorCacheScope>,
  signal: AbortSignal,
) => Promise<Record<string, string> | null | undefined> | Record<string, string> | null | undefined;

export type DownloadDescriptorBindingVerifier<TDescriptor = DownloadDescriptor> = (
  descriptor: TDescriptor,
  context: DownloadDescriptorResolveContext,
) => Promise<DownloadDescriptorCacheScope | boolean> | DownloadDescriptorCacheScope | boolean;

export interface DownloadDescriptorCacheInvalidateFilter {
  scope?: DownloadDescriptorCacheScope;
  authority?: string;
  principalId?: string;
  tenantId?: string | null;
  fileId?: string;
  versionId?: string;
  variant?: string;
  intent?: DownloadDescriptorIntent;
}

export interface DownloadDescriptorCacheOptions<TDescriptor = DownloadDescriptor> {
  scope?: DownloadDescriptorCacheScope | null;
  /**
   * Returns the current scope, or null when signed out; polled around every step of a lookup.
   * It must only report the scope: when a change is announced through `subscribeScope` while it
   * runs, its result is discarded and it is called again, at most three times in all. One that
   * announces a change on every call therefore signs the cache out, and the lookup fails.
   */
  getScope?: () => PolledDownloadDescriptorCacheScope | null | undefined;
  subscribeScope?: (onScopeChange: () => void) => (() => void) | void;
  /**
   * Scope-bound auth headers provider. Used by the built-in FileFn
   * `downloadDescriptor` transport (with `credentials: 'omit'` and a pre-send
   * scope fence) when no custom `resolve` or per-call `loader` is supplied, and
   * forwarded on `context.authHeaders` to custom resolvers. Custom resolvers
   * still require `authenticatedScope` or `verifyBinding`.
   */
  getAuthHeaders?: DownloadDescriptorAuthHeadersProvider;
  verifyBinding?: DownloadDescriptorBindingVerifier<TDescriptor>;
  resolve?: DownloadDescriptorResolver<TDescriptor>;
  /**
   * Fetch implementation for the built-in FileFn `downloadDescriptor`
   * transport (requires `getAuthHeaders` and cannot be combined with `resolve`).
   */
  fetch?: typeof fetch;
  /** Deadline (ms) for the built-in FileFn `downloadDescriptor` transport. */
  timeoutMs?: number;
  /** Maximum decoded response bytes for the built-in `downloadDescriptor` transport. */
  maxResponseBytes?: number;
  maxEntries?: number;
  /**
   * Host-supplied lifetime (ms) tied to the signer for descriptors without
   * explicit `expiresAt`/`ttlMs`. When omitted (along with `maxTtlMs`),
   * descriptors without authoritative expiry are not reused from cache.
   */
  defaultTtlMs?: number;
  /**
   * Host-supplied upper bound (ms) tied to the signer. Caps authoritative
   * expiry for cache reuse and bounds fallback reuse when `defaultTtlMs` is omitted.
   */
  maxTtlMs?: number;
  expirySkewMs?: number;
  /**
   * Wall clock (ms since epoch) compared against authoritative `expiresAt`.
   * Defaults to `Date.now`. When supplied without `monotonicNow`, also acts as
   * the controlled elapsed clock (backward steps invalidate established deadlines).
   * Clock callbacks must only report time; they must not change the polled scope.
   */
  now?: () => number;
  /**
   * Monotonic clock (ms) bounding relative lifetimes (`ttlMs`, `defaultTtlMs`,
   * `maxTtlMs`) and preventing backward wall-clock adjustments from extending
   * absolute `expiresAt` deadlines. A supplied clock must keep counting while the
   * system is suspended. Defaults to `performance.now` when `now` is omitted;
   * because that clock may pause during suspend, relative reuse windows then also
   * end once the same time has passed on the wall clock. If no elapsed clock is
   * available, cache reuse is disabled and only `expiresAt` can reject a response.
   */
  monotonicNow?: () => number;
  /**
   * Defaults to FileFn's own check, which keeps only `url` and `headers`, so a custom
   * descriptor type needs its own.
   *
   * Checks a loaded descriptor and returns it as plain data: primitives, arrays, plain
   * objects and dates, with enumerable string-named fields only. The cache keeps a private
   * copy of the result; `verifyBinding`, `shouldCache` and every caller receive their own.
   * Anything the copy could not carry over, such as a binary buffer, a class instance or a
   * non-enumerable field, is refused, and so is a top-level `then` field.
   */
  validate?: (descriptor: unknown) => TDescriptor;
  shouldCache?: (descriptor: TDescriptor) => boolean;
}

export interface DownloadDescriptorCache<TDescriptor = DownloadDescriptor> {
  resolve(request: DownloadDescriptorCacheRequest, loader?: DownloadDescriptorResolver<TDescriptor>): Promise<TDescriptor>;
  peek(request: DownloadDescriptorCacheKey): TDescriptor | undefined;
  setScope(scope: DownloadDescriptorCacheScope | null): void;
  getActiveScope(): Readonly<NormalizedDownloadDescriptorCacheScope> | null;
  invalidate(filter?: DownloadDescriptorCacheInvalidateFilter): void;
  clear(): void;
  dispose(): void;
  readonly size: number;
  readonly generation: number;
  readonly disposed: boolean;
}

interface ScopedTarget {
  scope: NormalizedDownloadDescriptorCacheScope;
  fileId: string;
  versionId: string | null;
  variant: string | null;
  intent: DownloadDescriptorIntent;
}

interface ClockReading {
  wall: number;
  mono: number | null;
  clockEpoch: number;
}

/**
 * A deadline evaluated against its active clock bounds.
 * Relative lifetimes and reuse caps carry `mono`; authoritative `expiresAt`
 * carries both `wall` and `mono` (or `wall` alone when no elapsed clock exists).
 * Reuse windows also carry `wall` when the elapsed clock may pause during suspend.
 */
interface Deadline {
  wall?: number;
  mono?: number;
  epoch: number;
}

interface CacheEntry<TDescriptor> extends ScopedTarget {
  descriptor: TDescriptor;
  freshUntil: Deadline;
}

interface InFlightWaiter<TDescriptor> {
  signal: AbortSignal | undefined;
  resolve: (value: TDescriptor) => void;
  reject: (reason: unknown) => void;
  /** Detaches from the caller's signal, once. This can run host code. */
  cleanup: () => void;
}

interface InFlightRecord<TDescriptor> extends ScopedTarget {
  key: string;
  scopeKey: string;
  generation: number;
  isRefresh: boolean;
  /** Built-in transport loads enforce the configured deadline; only those may be joined by built-in lookups. */
  builtIn: boolean;
  controller: AbortController;
  waiters: Set<InFlightWaiter<TDescriptor>>;
  completing: boolean;
  stale: boolean;
  settled: boolean;
}

const VISIBLE_ASCII = /^[\x21-\x7e]{1,1024}$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const FORBIDDEN_SCHEME = /^(?:javascript|data|blob|file|vbscript|about|http|https):/i;
const HTTP_AUTHORITY = /^https?:\/\//i;
const EXPLICIT_TZ_ISO =
  /^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])([01]\d|2[0-3]):?([0-5]\d))$/i;
const HTTP_GMT_DATE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const RESOLVED_FIELDS: ReadonlySet<PropertyKey> = new Set(['descriptor', 'authenticatedScope', 'expiresAt', 'ttlMs']);
/** How often a scope that keeps changing while it is being read is read before the cache signs out. */
const MAX_SCOPE_READS = 3;
const MAX_DATE_MS = 8_640_000_000_000_000;

const reached = (deadline: Deadline, clock: ClockReading): boolean =>
  clock.clockEpoch !== deadline.epoch ||
  (deadline.wall !== undefined && clock.wall >= deadline.wall) ||
  (deadline.mono !== undefined && clock.mono !== null && clock.mono >= deadline.mono);
const cacheError = (code: DownloadDescriptorCacheErrorCode, message: string) => new DownloadDescriptorCacheError(code, message);
const createAbortError = () => new DOMException('Download descriptor cache resolve aborted', 'AbortError');
const scopeKeyOf = (scope: NormalizedDownloadDescriptorCacheScope) =>
  JSON.stringify([scope.authority, scope.principalId, scope.tenantId, scope.sessionGeneration]);
const entryKeyOf = (t: ScopedTarget) =>
  JSON.stringify([t.scope.authority, t.scope.principalId, t.scope.tenantId, t.scope.sessionGeneration, t.fileId, t.versionId, t.variant, t.intent]);

// Read through the platform getters, so an overridden property on a caller's signal never runs host code.
const signalGetter = (name: 'aborted' | 'reason'): (() => unknown) | undefined =>
  typeof AbortSignal === 'undefined' ? undefined : Object.getOwnPropertyDescriptor(AbortSignal.prototype, name)?.get;
const abortedGetter = signalGetter('aborted');
const reasonGetter = signalGetter('reason');

const isAborted = (signal: AbortSignal | undefined): boolean => signal !== undefined && abortedGetter!.call(signal) === true;

function abortReason(signal: AbortSignal): unknown {
  const reason = reasonGetter?.call(signal);
  // `instanceof` throws for a revoked proxy, which must not keep the caller from settling.
  try {
    if (reason instanceof Error || (typeof DOMException !== 'undefined' && reason instanceof DOMException)) return reason;
  } catch { /* the default reason below is used instead */ }
  return createAbortError();
}

function assertAbortSignal(signal: AbortSignal | undefined): void {
  // The platform getter throws for anything that is not a genuine AbortSignal.
  try { isAborted(signal); }
  catch { throw new TypeError('Invalid download descriptor cache signal'); }
}

function normalizeAuthority(authority: unknown): string {
  if (typeof authority !== 'string' || !VISIBLE_ASCII.test(authority)) {
    throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE', 'Cache scope authority must be a non-empty visible ASCII string');
  }
  if (authority.includes('://')) {
    if (/[\\?#]/.test(authority)) {
      throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE', 'Cache scope authority URL must not contain backslashes, query, or hash');
    }
    const afterScheme = authority.indexOf('://') + 3;
    const rawPathStart = authority.indexOf('/', afterScheme);
    const rawHost = authority.slice(afterScheme, rawPathStart === -1 ? authority.length : rawPathStart);
    if (rawHost.includes('@')) {
      throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE', 'Cache scope authority URL must not contain userinfo');
    }
    let parsed: URL;
    try { parsed = new URL(authority); }
    catch { throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE', 'Cache scope authority URL is invalid'); }
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE', 'Cache scope authority URL must be an HTTP(S) origin or path without credentials, query, or hash');
    }
    if (rawPathStart !== -1 && /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(authority.slice(rawPathStart))) {
      throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE', 'Cache scope authority path must not contain dot segments');
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  }
  if (FORBIDDEN_SCHEME.test(authority)) {
    throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE', 'Cache scope authority scheme is not allowed');
  }
  return authority;
}

function normalizePrincipalId(principalId: unknown): string {
  if (typeof principalId !== 'string' || !VISIBLE_ASCII.test(principalId) || principalId.toLowerCase() === 'anonymous') {
    throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE', 'Cache scope requires a non-anonymous authenticated principalId');
  }
  return principalId;
}

function normalizeTenantId(tenantId: unknown): string | null {
  if (tenantId === undefined || tenantId === null) return null;
  if (typeof tenantId !== 'string' || !VISIBLE_ASCII.test(tenantId)) {
    throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE', 'Cache scope tenantId must be null, undefined, or a non-empty visible ASCII string');
  }
  return tenantId;
}

function normalizeSessionGeneration(value: unknown, required: boolean): DownloadDescriptorSessionGeneration | null {
  if (value === undefined || value === null) {
    if (required) {
      throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE', 'Polled cache scope requires a sessionGeneration');
    }
    return null;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE', 'Cache scope sessionGeneration number must be a non-negative safe integer');
    }
    return value;
  }
  if (typeof value === 'string' && VISIBLE_ASCII.test(value)) return value;
  throw cacheError(
    'FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE',
    'Cache scope sessionGeneration must be a non-negative safe integer or non-empty visible ASCII string',
  );
}

function normalizeScope(scope: unknown, requireSessionGeneration = false): NormalizedDownloadDescriptorCacheScope {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
    throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE', 'Cache scope must be an object');
  }
  const value = scope as Record<string, unknown>;
  return {
    authority: normalizeAuthority(value.authority),
    principalId: normalizePrincipalId(value.principalId),
    tenantId: normalizeTenantId(value.tenantId),
    sessionGeneration: normalizeSessionGeneration(value.sessionGeneration, requireSessionGeneration),
  };
}

function scopesMatch(
  expected: NormalizedDownloadDescriptorCacheScope,
  candidate: NormalizedDownloadDescriptorCacheScope,
): boolean {
  if (
    expected.authority !== candidate.authority ||
    expected.principalId !== candidate.principalId ||
    expected.tenantId !== candidate.tenantId
  ) {
    return false;
  }
  return candidate.sessionGeneration === null || expected.sessionGeneration === candidate.sessionGeneration;
}

function normalizeAuthHeaders(value: unknown, sanitizeProviderErrors = false): Readonly<Record<string, string>> {
  let isObject = false;
  let entries: [string, unknown][] = [];
  try {
    isObject = Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    if (isObject) entries = Object.entries(value as object);
  } catch (error) {
    if (sanitizeProviderErrors) throw new Error('Download descriptor request failed');
    throw error;
  }
  if (!isObject) {
    throw cacheError('FILEFN_DESCRIPTOR_CACHE_BINDING_REQUIRED', 'Scoped auth headers are required for cached descriptor resolution');
  }
  if (entries.length === 0 || entries.length > 64) {
    throw cacheError('FILEFN_DESCRIPTOR_CACHE_BINDING_REQUIRED', 'Scoped auth headers must contain between 1 and 64 valid headers');
  }
  const seen = new Set<string>();
  const copy: Record<string, string> = {};
  for (const [name, content] of entries) {
    if (!HEADER_NAME.test(name) || seen.has(name.toLowerCase()) || typeof content !== 'string' || /[\r\n\u0000]/.test(content)) {
      throw cacheError('FILEFN_DESCRIPTOR_CACHE_BINDING_REQUIRED', 'Scoped auth headers contain an invalid header name or value');
    }
    seen.add(name.toLowerCase());
    Object.defineProperty(copy, name, { value: content, enumerable: true, writable: false, configurable: false });
  }
  return Object.freeze(copy);
}

function normalizeIdentityField(value: unknown, label: string): string {
  try { return descriptorIdentity(value as string); }
  catch { throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_KEY', `Invalid download descriptor cache ${label}`); }
}

function normalizeIntent(intent: unknown): DownloadDescriptorIntent {
  if (intent !== 'preview' && intent !== 'download') {
    throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_KEY', 'Download descriptor cache intent must be "preview" or "download"');
  }
  return intent;
}

function normalizeInt(value: number | undefined, fallback: number, min: number, name: string): number {
  const resolved = value ?? fallback;
  if (typeof resolved !== 'number' || !Number.isSafeInteger(resolved) || resolved < min) {
    throw new TypeError(`Invalid download descriptor cache ${name}`);
  }
  return resolved;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function buildValidatedUtcMs(
  year: number, month: number, day: number,
  hour: number, minute: number, second: number, ms: number,
  offsetMs: number, expectedWeekday?: number,
): number {
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month) || hour > 23 || minute > 59 || second > 59) {
    return Number.NaN;
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, ms);
  const baseMs = date.getTime();
  if (
    !Number.isFinite(baseMs) ||
    date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day ||
    date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second ||
    date.getUTCMilliseconds() !== ms ||
    (expectedWeekday !== undefined && date.getUTCDay() !== expectedWeekday)
  ) {
    return Number.NaN;
  }
  const result = baseMs - offsetMs;
  return Number.isFinite(result) && Math.abs(result) <= MAX_DATE_MS ? result : Number.NaN;
}

function parseExplicitDateString(trimmed: string): number {
  const iso = EXPLICIT_TZ_ISO.exec(trimmed);
  if (iso) {
    const [, rawYear, rawMonth, rawDay, rawHour, rawMinute, rawSecond, rawFrac, tz, tzSign, tzHour, tzMinute] = iso;
    if (rawYear === '-000000') return Number.NaN;
    const offsetMs = tz.toUpperCase() === 'Z' ? 0 : (tzSign === '+' ? 1 : -1) * (Number(tzHour) * 60 + Number(tzMinute)) * 60_000;
    const ms = rawFrac ? Number(rawFrac.slice(0, 3).padEnd(3, '0')) : 0;
    return buildValidatedUtcMs(Number(rawYear), Number(rawMonth), Number(rawDay), Number(rawHour), Number(rawMinute), rawSecond ? Number(rawSecond) : 0, ms, offsetMs);
  }
  const http = HTTP_GMT_DATE.exec(trimmed);
  if (http) {
    const [, weekday, rawDay, monthName, rawYear, rawHour, rawMinute, rawSecond] = http;
    return buildValidatedUtcMs(
      Number(rawYear), MONTHS.indexOf(monthName as (typeof MONTHS)[number]) + 1, Number(rawDay),
      Number(rawHour), Number(rawMinute), Number(rawSecond), 0, 0,
      WEEKDAYS.indexOf(weekday as (typeof WEEKDAYS)[number]),
    );
  }
  return Number.NaN;
}

function parseExpiresAt(value: unknown): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_EXPIRY', 'Descriptor expiresAt must be a finite timestamp');
    return value;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_EXPIRY', 'Descriptor expiresAt Date is invalid');
    return ms;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const ms = trimmed ? parseExplicitDateString(trimmed) : Number.NaN;
    if (!Number.isFinite(ms)) throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_EXPIRY', 'Descriptor expiresAt string is invalid or missing timezone');
    return ms;
  }
  throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_EXPIRY', 'Descriptor expiresAt must be a timestamp, Date, or ISO string');
}

/** Whether `proto` is an `Object.prototype`, of any realm, rather than an object that only ends a chain. */
function isRootPrototype(proto: object | null): boolean {
  return proto !== null && Object.getPrototypeOf(proto) === null && Object.prototype.hasOwnProperty.call(proto, 'isPrototypeOf');
}

/** Whether `value` is an array, date or object without a class or prototype of its own. */
function isPlain(value: object): boolean {
  const proto: object | null = Object.getPrototypeOf(value);
  // `Array.prototype` is itself an array, unlike the prototype of a subclass.
  if (Array.isArray(value)) return Array.isArray(proto) && isRootPrototype(Object.getPrototypeOf(proto));
  if (value instanceof Date) return proto === Date.prototype;
  return proto === null || isRootPrototype(proto);
}

/**
 * Copies plain data only, reading each field once. Anything else is refused: a non-plain object
 * may keep sharing memory with its source (a `SharedArrayBuffer` or a view on one stays shared
 * even through `structuredClone`), and a non-enumerable or symbol-named field would be lost.
 */
function clonePlainData<T>(value: T, seen = new Map<unknown, unknown>()): T {
  if (typeof value === 'function' || typeof value === 'symbol') {
    throw new TypeError('Unable to clone non-serializable download descriptor');
  }
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value) as T;
  if (!isPlain(value)) {
    throw new TypeError('Unable to clone non-plain download descriptor; validate must reduce it to plain data');
  }
  const isArray = Array.isArray(value);
  const out: object = value instanceof Date ? new Date(Date.prototype.getTime.call(value)) : isArray ? [] : Object.getPrototypeOf(value) === null ? Object.create(null) : {};
  seen.set(value, out);
  if (isArray) (out as unknown[]).length = value.length;
  for (const key of Reflect.ownKeys(value)) {
    if (isArray && key === 'length') continue;
    if (typeof key === 'symbol' || !Object.prototype.propertyIsEnumerable.call(value, key)) {
      throw new TypeError('Unable to clone non-plain download descriptor; every field must be enumerable and string-named');
    }
    const item = clonePlainData((value as Record<string, unknown>)[key], seen);
    Object.defineProperty(out, key, { value: item, writable: true, enumerable: true, configurable: true });
  }
  return out as T;
}

/**
 * Whether reading `then` from a copy made here could find one or run host code. Only own fields
 * of ordinary objects are looked up, because `in` would run the traps of a proxy that has been
 * put behind `Array.prototype` or `Date.prototype`.
 */
function mayReadThen(copy: object): boolean {
  const hasThen = (holder: object): boolean => Object.prototype.hasOwnProperty.call(holder, 'then');
  if (hasThen(copy)) return true;
  const proto: object | null = Object.getPrototypeOf(copy);
  if (proto === null) return false;
  if (proto !== Object.prototype && (hasThen(proto) || Object.getPrototypeOf(proto) !== Object.prototype)) return true;
  return hasThen(Object.prototype);
}

/** Reads each scope field once; validation happens later in `normalizeScope`. */
function captureScope<T>(scope: T): T {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return scope;
  const { authority, principalId, tenantId, sessionGeneration } = scope as unknown as DownloadDescriptorCacheScope;
  return { authority, principalId, tenantId, sessionGeneration } as unknown as T;
}

/** Reads each request field once, so accessors cannot run between a scope check and its use. */
function captureRequest(request: DownloadDescriptorCacheRequest): DownloadDescriptorCacheRequest {
  if (!request || typeof request !== 'object') {
    throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_KEY', 'Download descriptor cache request must be an object');
  }
  const { scope, fileId, versionId, variant, intent, signal, forceRefresh } = request;
  return { scope: captureScope(scope), fileId, versionId, variant, intent, signal, forceRefresh: Boolean(forceRefresh) };
}

/** Copies the resolver's metadata so later changes to its object cannot alter binding or expiry. */
function captureWrapper<TDescriptor>(wrapper: ResolvedDownloadDescriptor<TDescriptor>): ResolvedDownloadDescriptor<TDescriptor> {
  const keys = typeof wrapper === 'object' && wrapper !== null ? Reflect.ownKeys(wrapper) : [];
  if (!keys.includes('descriptor') || !keys.every((key) => RESOLVED_FIELDS.has(key))) {
    throw new TypeError(
      'A download descriptor resolver must return { descriptor } with no fields but authenticatedScope, expiresAt and ttlMs',
    );
  }
  // Own fields only, like the check above: a binding or expiry inherited from a prototype was never stated.
  const own = <K extends keyof ResolvedDownloadDescriptor<TDescriptor>>(key: K) => (keys.includes(key) ? wrapper[key] : undefined);
  const expiresAt = own('expiresAt');
  return {
    descriptor: wrapper.descriptor,
    authenticatedScope: captureScope(own('authenticatedScope')),
    expiresAt: expiresAt instanceof Date ? new Date(expiresAt.getTime()) : expiresAt,
    ttlMs: own('ttlMs'),
  };
}

/** A custom descriptor type must bring its own `validate`: the default keeps only `url` and `headers`. */
export function createDownloadDescriptorCache<TDescriptor>(
  options: DownloadDescriptorCacheOptions<TDescriptor> & { validate: (descriptor: unknown) => TDescriptor },
): DownloadDescriptorCache<TDescriptor>;
export function createDownloadDescriptorCache(options?: DownloadDescriptorCacheOptions): DownloadDescriptorCache;
/** Lets a call name the default type explicitly. */
export function createDownloadDescriptorCache<TDescriptor extends DownloadDescriptor>(
  ...args: DownloadDescriptor extends TDescriptor ? [options?: DownloadDescriptorCacheOptions] : [options: never]
): DownloadDescriptorCache;
export function createDownloadDescriptorCache<TDescriptor = DownloadDescriptor>(
  options: DownloadDescriptorCacheOptions<TDescriptor> = {},
): DownloadDescriptorCache<TDescriptor> {
  if (options.scope !== undefined && options.getScope !== undefined) {
    throw new TypeError('Provide either scope or getScope, not both');
  }
  if (options.subscribeScope !== undefined && options.getScope === undefined) {
    throw new TypeError('subscribeScope requires getScope');
  }
  for (const key of ['getScope', 'subscribeScope', 'getAuthHeaders', 'verifyBinding', 'resolve', 'fetch', 'now', 'monotonicNow', 'validate', 'shouldCache'] as const) {
    if (options[key] !== undefined && typeof options[key] !== 'function') {
      throw new TypeError(`${key} must be a function`);
    }
  }
  const hasTransportOptions =
    options.fetch !== undefined || options.timeoutMs !== undefined || options.maxResponseBytes !== undefined;
  if (hasTransportOptions && options.resolve !== undefined) {
    throw new TypeError('Provide either resolve or built-in fetch transport options, not both');
  }
  if (hasTransportOptions && options.getAuthHeaders === undefined) {
    throw new TypeError('Built-in download descriptor transport requires getAuthHeaders');
  }
  const transportTimeoutMs =
    options.timeoutMs === undefined ? undefined : normalizeInt(options.timeoutMs, 10_000, 1, 'timeoutMs');
  if (transportTimeoutMs !== undefined && transportTimeoutMs > 2_147_483_647) {
    throw new TypeError('Invalid download descriptor cache timeoutMs');
  }
  const transportMaxResponseBytes =
    options.maxResponseBytes === undefined ? undefined : normalizeInt(options.maxResponseBytes, 65_536, 1, 'maxResponseBytes');
  if (transportMaxResponseBytes !== undefined && transportMaxResponseBytes > 16_777_216) {
    throw new TypeError('Invalid download descriptor cache maxResponseBytes');
  }

  const maxEntries = normalizeInt(options.maxEntries, DEFAULT_DOWNLOAD_DESCRIPTOR_CACHE_MAX_ENTRIES, 1, 'maxEntries');
  const defaultTtlMs = options.defaultTtlMs === undefined ? undefined : normalizeInt(options.defaultTtlMs, 1, 1, 'defaultTtlMs');
  const maxTtlMs = options.maxTtlMs === undefined ? undefined : normalizeInt(options.maxTtlMs, 1, 1, 'maxTtlMs');
  const hostTtlMs =
    defaultTtlMs !== undefined && maxTtlMs !== undefined
      ? Math.min(defaultTtlMs, maxTtlMs)
      : (defaultTtlMs ?? maxTtlMs);
  const defaultSkew =
    hostTtlMs !== undefined
      ? Math.min(DEFAULT_DOWNLOAD_DESCRIPTOR_CACHE_EXPIRY_SKEW_MS, Math.floor(hostTtlMs / 5))
      : DEFAULT_DOWNLOAD_DESCRIPTOR_CACHE_EXPIRY_SKEW_MS;
  const expirySkewMs = normalizeInt(options.expirySkewMs, defaultSkew, 0, 'expirySkewMs');
  const nowFn = options.now ?? Date.now;
  const monoIsNow = options.monotonicNow === undefined && options.now !== undefined;
  const defaultPerf =
    typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance : undefined;
  const monoFn: (() => number) | null =
    options.monotonicNow ?? (monoIsNow ? nowFn : defaultPerf ? () => defaultPerf.now() : null);
  // `performance.now` does not advance during system suspend on every platform.
  const monoMayPause = options.monotonicNow === undefined && !monoIsNow;
  const getScopeFn = options.getScope;
  const getAuthHeadersFn = options.getAuthHeaders;
  const verifyBindingFn = options.verifyBinding;
  const defaultResolver = options.resolve;
  const transportFetch = options.fetch;
  const validateFn = (options.validate ?? validateDescriptor) as (descriptor: unknown) => TDescriptor;
  const shouldCacheFn = options.shouldCache;

  const entries = new Map<string, CacheEntry<TDescriptor>>();
  const inFlight = new Map<string, InFlightRecord<TDescriptor>>();
  const activeRecords = new Set<InFlightRecord<TDescriptor>>();

  let activeScope: Readonly<NormalizedDownloadDescriptorCacheScope> | null =
    options.scope !== undefined && options.scope !== null ? Object.freeze(normalizeScope(options.scope)) : null;
  let activeScopeKey: string | null = activeScope ? scopeKeyOf(activeScope) : null;
  let generation = 0;
  let setScopeCalls = 0;
  let readingScope = false;
  let scopeChangedWhileReading = false;
  let disposed = false;
  let lastWall = -Infinity;
  let lastMono = -Infinity;
  let clockEpoch = 0;

  function readNow(): ClockReading {
    const wall = nowFn();
    if (typeof wall !== 'number' || !Number.isFinite(wall)) {
      throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_EXPIRY', 'Clock returned a non-finite timestamp');
    }
    let mono: number | null = null;
    if (monoFn !== null) {
      const reading = monoIsNow ? wall : monoFn();
      if (typeof reading !== 'number' || !Number.isFinite(reading)) {
        throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_EXPIRY', 'Monotonic clock returned a non-finite timestamp');
      }
      if (reading < lastMono) clockEpoch += 1;
      lastMono = reading;
      mono = reading;
    } else if (wall < lastWall) {
      clockEpoch += 1;
    }
    lastWall = wall;
    return { wall, mono, clockEpoch };
  }

  function drainRecord(record: InFlightRecord<TDescriptor>, deliver: (waiter: InFlightWaiter<TDescriptor>) => void): boolean {
    if (record.settled) return false;
    record.settled = true;
    activeRecords.delete(record);
    if (inFlight.get(record.key) === record) inFlight.delete(record.key);
    const waiters = Array.from(record.waiters);
    record.waiters.clear();
    for (const waiter of waiters) {
      waiter.cleanup();
      try { deliver(waiter); }
      catch (error) { waiter.reject(error); }
    }
    return true;
  }

  function settleRecordError(record: InFlightRecord<TDescriptor>, error: unknown, abortLoader: boolean): void {
    if (abortLoader) record.stale = true;
    if (drainRecord(record, (waiter) => waiter.reject(error)) && abortLoader) {
      record.controller.abort(error);
    }
  }

  function abortRecords(records: InFlightRecord<TDescriptor>[], error: unknown): void {
    let firstError: unknown;
    let hasError = false;
    for (const record of records) {
      try {
        record.controller.abort(error);
      } catch (abortError) {
        if (!hasError) {
          hasError = true;
          firstError = abortError;
        }
      }
    }
    if (hasError) throw firstError;
  }

  function transitionState(
    updateScope: boolean,
    nextScope: Readonly<NormalizedDownloadDescriptorCacheScope> | null,
    nextKey: string | null,
    error: DownloadDescriptorCacheError,
  ): void {
    // Apply all state transitions atomically before running abort listeners so
    // any re-entrant setScope(null), setScope(other), or dispose() wins.
    if (updateScope) {
      activeScope = nextScope;
      activeScopeKey = nextKey;
    }
    generation += 1;
    entries.clear();
    inFlight.clear();
    const toFence = Array.from(activeRecords);
    activeRecords.clear();
    for (const record of toFence) {
      record.stale = true;
      if (!record.settled) {
        record.settled = true;
        const waiters = Array.from(record.waiters);
        record.waiters.clear();
        for (const waiter of waiters) {
          waiter.cleanup();
          waiter.reject(error);
        }
      }
    }
    abortRecords(toFence, error);
  }

  function fenceAll(error: DownloadDescriptorCacheError): void {
    transitionState(false, null, null, error);
  }

  function clearScopeIfDirty(message: string): void {
    if (activeScopeKey !== null || entries.size > 0 || activeRecords.size > 0) {
      transitionState(true, null, null, cacheError('FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE', message));
    } else {
      activeScope = null;
      activeScopeKey = null;
    }
  }

  function applyScope(next: NormalizedDownloadDescriptorCacheScope): void {
    const nextKey = scopeKeyOf(next);
    if (nextKey === activeScopeKey) return;
    const frozenNext = Object.freeze(next);
    if (activeScopeKey !== null || entries.size > 0 || activeRecords.size > 0) {
      transitionState(
        true,
        frozenNext,
        nextKey,
        cacheError('FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE', 'Download descriptor invalidated by scope switch'),
      );
    } else {
      activeScope = frozenNext;
      activeScopeKey = nextKey;
    }
  }

  function syncScope(): Readonly<NormalizedDownloadDescriptorCacheScope> | null {
    if (disposed) return null;
    if (!getScopeFn) return activeScope;
    // Host code run by the read below has no scope it could be served under yet.
    if (readingScope) return null;
    for (let attempt = 1; ; attempt += 1) {
      let next: NormalizedDownloadDescriptorCacheScope | null = null;
      let failure: { error: unknown } | undefined;
      let message = 'Download descriptor invalidated by scope change';
      readingScope = true;
      scopeChangedWhileReading = false;
      try {
        const raw = getScopeFn();
        message = 'Download descriptor invalidated by invalid scope';
        if (!disposed && raw !== null && raw !== undefined) next = normalizeScope(raw, true);
      } catch (error) { failure = { error }; }
      finally { readingScope = false; }
      if (disposed) return null;
      // A change announced during the read may or may not be in its result, so only an
      // undisturbed read counts.
      if (scopeChangedWhileReading) {
        if (attempt < MAX_SCOPE_READS) continue;
        failure ??= { error: cacheError('FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE', 'Cache scope kept changing while it was read') };
      }
      if (failure) { clearScopeIfDirty(message); throw failure.error; }
      if (next === null) {
        clearScopeIfDirty('Download descriptor invalidated by scope sign-out');
        return null;
      }
      applyScope(next);
      return disposed ? null : activeScope;
    }
  }

  function isRecordLive(record: InFlightRecord<TDescriptor>): boolean {
    return !disposed && !record.stale && !record.settled && record.generation === generation && activeScopeKey === record.scopeKey;
  }

  function staleOrDisposedError(): DownloadDescriptorCacheError {
    return cacheError(
      disposed ? 'FILEFN_DESCRIPTOR_CACHE_DISPOSED' : 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE',
      disposed ? 'Download descriptor cache was disposed' : 'Download descriptor response superseded by scope switch',
    );
  }

  /** Ends a load that no caller waits for any more. */
  function abandonIfUnused(record: InFlightRecord<TDescriptor>): void {
    if (record.waiters.size > 0 || record.settled) return;
    record.stale = true;
    record.settled = true;
    activeRecords.delete(record);
    if (inFlight.get(record.key) === record) inFlight.delete(record.key);
    record.controller.abort(createAbortError());
  }

  function pruneAbortedWaiters(record: InFlightRecord<TDescriptor>): boolean {
    for (const waiter of Array.from(record.waiters)) {
      if (isAborted(waiter.signal)) {
        waiter.cleanup();
        record.waiters.delete(waiter);
        waiter.reject(abortReason(waiter.signal!));
      }
    }
    abandonIfUnused(record);
    return record.waiters.size > 0;
  }

  function ensureLiveOrSettle(record: InFlightRecord<TDescriptor>): boolean {
    do {
      if (record.stale || record.settled) return false;
      if (!pruneAbortedWaiters(record)) return false;
      try { syncScope(); }
      catch {
        settleRecordError(record, cacheError('FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE', 'Download descriptor invalidated by scope change'), true);
        return false;
      }
      if (!isRecordLive(record)) {
        if (!record.settled) settleRecordError(record, staleOrDisposedError(), true);
        return false;
      }
      // The poll can cancel a caller, and detaching that caller runs host code, so poll again after it.
    } while (Array.from(record.waiters).some((waiter) => isAborted(waiter.signal)));
    return true;
  }

  const rawUnsubscribe = options.subscribeScope?.(() => {
    if (disposed) return;
    if (readingScope) {
      scopeChangedWhileReading = true;
      return;
    }
    try { syncScope(); }
    catch { /* clearScopeIfDirty already fenced active entries and in-flight loads */ }
  });
  const unsubscribeScope = typeof rawUnsubscribe === 'function' ? rawUnsubscribe : undefined;

  function resolveTarget(request: DownloadDescriptorCacheKey, strictScope: boolean): (ScopedTarget & { key: string; scopeKey: string }) | null {
    const current = syncScope();
    if (disposed) {
      if (strictScope) throw cacheError('FILEFN_DESCRIPTOR_CACHE_DISPOSED', 'Download descriptor cache was disposed');
      return null;
    }
    let scope: NormalizedDownloadDescriptorCacheScope | null;
    if (!current) {
      if (strictScope) throw cacheError('FILEFN_DESCRIPTOR_CACHE_SCOPE_REQUIRED', 'Host-selected authenticated cache scope is required');
      scope = null;
    } else if (request.scope !== undefined && !scopesMatch(current, normalizeScope(request.scope))) {
      if (strictScope) throw cacheError('FILEFN_DESCRIPTOR_CACHE_SCOPE_MISMATCH', 'Request scope does not match active cache scope');
      scope = null;
    } else {
      scope = current;
    }

    const fileId = normalizeIdentityField(request.fileId, 'fileId');
    const versionId = request.versionId === undefined ? null : normalizeIdentityField(request.versionId, 'versionId');
    const variant = request.variant === undefined ? null : normalizeIdentityField(request.variant, 'variant');
    const intent = normalizeIntent(request.intent);
    if (!scope) return null;
    const target: ScopedTarget = { scope, fileId, versionId, variant, intent };
    return { ...target, key: entryKeyOf(target), scopeKey: scopeKeyOf(scope) };
  }

  /**
   * Fulfilling a promise reads `then`, which must not run host code after the final fence, so a
   * copy that has one, its own or inherited from a changed prototype, is refused. Called after
   * the last host callback, which could still add an inherited one.
   */
  function assertNoThen(copy: TDescriptor): void {
    if (typeof copy === 'object' && copy !== null && mayReadThen(copy)) {
      throw new TypeError('Download descriptor copies must not have a then property');
    }
  }

  function storeEntry(key: string, entry: CacheEntry<TDescriptor>, now: ClockReading): void {
    entries.delete(key);
    if (entries.size >= maxEntries) {
      for (const [k, existing] of entries) {
        if (reached(existing.freshUntil, now)) entries.delete(k);
      }
    }
    while (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
    entries.set(key, entry);
  }

  function computeExpiry(
    started: ClockReading,
    wrapper: ResolvedDownloadDescriptor<TDescriptor> | null,
  ): { hardExpiresAt: Deadline | undefined; freshUntil: Deadline | undefined } {
    const absExpiresAtMs =
      wrapper?.expiresAt !== undefined && wrapper.expiresAt !== null ? parseExpiresAt(wrapper.expiresAt) : undefined;
    let relativeTtlMs: number | undefined;
    if (wrapper?.ttlMs !== undefined) {
      if (typeof wrapper.ttlMs !== 'number' || !Number.isFinite(wrapper.ttlMs) || wrapper.ttlMs < 0) {
        throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_EXPIRY', 'Descriptor ttlMs must be a non-negative finite number');
      }
      relativeTtlMs = wrapper.ttlMs;
    }

    const hasAuthoritative = absExpiresAtMs !== undefined || relativeTtlMs !== undefined;
    const effectiveRelativeHardMs = hasAuthoritative ? relativeTtlMs : (defaultTtlMs ?? maxTtlMs);
    if (absExpiresAtMs === undefined && effectiveRelativeHardMs === undefined) {
      return { hardExpiresAt: undefined, freshUntil: undefined };
    }

    // Without an elapsed-time clock, relative lifetimes cannot be measured: the response
    // is delivered once and never reused, and only `expiresAt` is checked on the wall
    // clock. A zero lifetime needs no measurement and is always expired.
    if (started.mono === null) {
      const wallHard = effectiveRelativeHardMs === 0 ? -Infinity : absExpiresAtMs;
      return {
        hardExpiresAt: wallHard === undefined ? undefined : { wall: wallHard, epoch: started.clockEpoch },
        freshUntil: undefined,
      };
    }

    // Relative lifetimes (`ttlMs`, `defaultTtlMs`) and reuse caps (`maxTtlMs`) are evaluated
    // on elapsed monotonic time; wall-clock bounds apply only to authoritative `expiresAt`.
    let hardMono: number | undefined;
    if (absExpiresAtMs !== undefined) {
      hardMono = started.mono + (absExpiresAtMs - started.wall);
    }
    if (effectiveRelativeHardMs !== undefined) {
      const relMono = started.mono + effectiveRelativeHardMs;
      hardMono = hardMono === undefined ? relMono : Math.min(hardMono, relMono);
    }
    const hardExpiresAt: Deadline = {
      ...(absExpiresAtMs !== undefined ? { wall: absExpiresAtMs } : {}),
      mono: hardMono,
      epoch: started.clockEpoch,
    };

    const relativeReuseMs = Math.min(effectiveRelativeHardMs ?? Infinity, maxTtlMs ?? Infinity);
    // Applies to reuse only: a forward wall-clock correction costs a reload but never
    // rejects a still-valid in-flight response.
    const reuseWall = Math.min(absExpiresAtMs ?? Infinity, monoMayPause ? started.wall + relativeReuseMs : Infinity);
    const freshUntil: Deadline = {
      ...(reuseWall !== Infinity ? { wall: reuseWall - expirySkewMs } : {}),
      mono: Math.min(hardMono!, started.mono + relativeReuseMs) - expirySkewMs,
      epoch: started.clockEpoch,
    };

    return { hardExpiresAt, freshUntil };
  }

  /**
   * `snapshot` is the cache's private copy: the verifier gets its own copy, so nothing
   * outside the cache can change the verified contents before they are stored or delivered.
   */
  async function verifyResolvedBinding(
    snapshot: TDescriptor,
    wrapper: ResolvedDownloadDescriptor<TDescriptor> | null,
    record: InFlightRecord<TDescriptor>,
    context: DownloadDescriptorResolveContext,
    usedBoundTransport: boolean,
    bounds?: DescriptorBounds,
  ): Promise<void> {
    let verified = usedBoundTransport;
    if (wrapper !== null && wrapper.authenticatedScope !== undefined) {
      const resolvedScope = normalizeScope(wrapper.authenticatedScope);
      if (!scopesMatch(record.scope, resolvedScope)) {
        throw cacheError('FILEFN_DESCRIPTOR_CACHE_SCOPE_MISMATCH', 'Resolved descriptor authenticated scope does not match active cache scope');
      }
      verified = true;
    }
    if (verifyBindingFn) {
      const verifierCopy = clonePlainData(snapshot);
      bounds?.check();
      if (!ensureLiveOrSettle(record)) return;
      bounds?.check();
      const pending = verifyBindingFn(verifierCopy, context);
      const result = bounds ? await untilCancelled(pending, bounds) : await pending;
      bounds?.check();
      if (result === false) {
        throw cacheError('FILEFN_DESCRIPTOR_CACHE_SCOPE_MISMATCH', 'Resolved descriptor failed authenticated scope binding verification');
      }
      if (result !== true) {
        const verifiedScope = normalizeScope(result);
        if (!scopesMatch(record.scope, verifiedScope)) {
          throw cacheError('FILEFN_DESCRIPTOR_CACHE_SCOPE_MISMATCH', 'Verified descriptor scope does not match active cache scope');
        }
      }
      verified = true;
    }
    if (!verified) {
      throw cacheError(
        'FILEFN_DESCRIPTOR_CACHE_BINDING_REQUIRED',
        'Custom descriptor resolver requires authenticatedScope or verifyBinding',
      );
    }
  }

  /** `fulfil` and `reject` settle the caller's own promise, so no turn passes between the final fence and its fulfilment. */
  function attachWaiter(
    record: InFlightRecord<TDescriptor>,
    signal: AbortSignal | undefined,
    fulfil: (value: TDescriptor) => void,
    reject: (reason: unknown) => void,
  ): void {
    if (isAborted(signal)) {
      reject(abortReason(signal!));
      abandonIfUnused(record);
      return;
    }
    let finished = false;
    let detached = false;
    let forwarded: AbortSignal | undefined;
    const anyFn = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
    const leave = (reason: unknown) => {
      if (finished) return;
      finished = true;
      waiter.cleanup();
      record.waiters.delete(waiter);
      reject(reason);
      abandonIfUnused(record);
    };
    const onAbort = () => leave(abortReason(signal!));
    const removeListeners = () => {
      try { signal?.removeEventListener('abort', onAbort); }
      catch { /* a throwing override must not keep any waiter from settling */ }
      forwarded?.removeEventListener('abort', onAbort);
    };
    const waiter: InFlightWaiter<TDescriptor> = {
      signal,
      resolve: (value) => {
        if (!finished) { finished = true; fulfil(value); }
      },
      reject: (reason) => { if (!finished) { finished = true; reject(reason); } },
      cleanup: () => {
        if (detached) return;
        detached = true;
        removeListeners();
      },
    };
    record.waiters.add(waiter);
    if (signal) {
      try {
        forwarded = typeof anyFn === 'function' ? anyFn.call(AbortSignal, [signal]) : undefined;
        signal.addEventListener('abort', onAbort, { once: true });
        forwarded?.addEventListener('abort', onAbort, { once: true });
      } catch (error) {
        leave(error);
      }
      // An overridden `addEventListener` can settle this caller before its listeners are in place.
      if (detached) removeListeners();
      else if (isAborted(signal)) onAbort();
    }
  }

  function assertLookupLive(
    target: { key: string; scopeKey: string },
    expectedGen: number,
    signal: AbortSignal | undefined,
    expectedEntry?: CacheEntry<TDescriptor>,
  ): void {
    if (disposed) throw cacheError('FILEFN_DESCRIPTOR_CACHE_DISPOSED', 'Download descriptor cache was disposed');
    if (isAborted(signal)) throw abortReason(signal!);
    syncScope();
    assertLookupCurrent(target, expectedGen, signal, expectedEntry);
  }

  /** Lookup check without a `getScope` poll, for use after the final clock reading. */
  function assertLookupCurrent(
    target: { key: string; scopeKey: string },
    expectedGen: number,
    signal: AbortSignal | undefined,
    expectedEntry?: CacheEntry<TDescriptor>,
  ): void {
    if (disposed) throw cacheError('FILEFN_DESCRIPTOR_CACHE_DISPOSED', 'Download descriptor cache was disposed');
    if (isAborted(signal)) throw abortReason(signal!);
    if (
      generation !== expectedGen ||
      activeScopeKey !== target.scopeKey ||
      (expectedEntry !== undefined && entries.get(target.key) !== expectedEntry)
    ) {
      throw cacheError(
        'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE',
        expectedEntry !== undefined
          ? 'Download descriptor invalidated during cache hit'
          : 'Download descriptor invalidated by scope change',
      );
    }
  }

  function isPeekEntryCurrent(
    target: { key: string; scopeKey: string },
    expectedGen: number,
    expectedEntry: CacheEntry<TDescriptor>,
  ): boolean {
    return (
      !disposed &&
      generation === expectedGen &&
      activeScopeKey === target.scopeKey &&
      entries.get(target.key) === expectedEntry
    );
  }

  function isPeekEntryLive(
    target: { key: string; scopeKey: string },
    expectedGen: number,
    expectedEntry: CacheEntry<TDescriptor>,
  ): boolean {
    if (disposed) return false;
    syncScope();
    return isPeekEntryCurrent(target, expectedGen, expectedEntry);
  }

  return {
    // Everything up to the load is synchronous, and a throw here rejects the caller's promise.
    resolve: (rawRequest, loader) => new Promise<TDescriptor>((fulfil, reject) => {
      if (disposed) throw cacheError('FILEFN_DESCRIPTOR_CACHE_DISPOSED', 'Download descriptor cache was disposed');
      const request = captureRequest(rawRequest);
      assertAbortSignal(request.signal);
      if (isAborted(request.signal)) throw abortReason(request.signal!);
      const effectiveLoader = loader ?? defaultResolver;
      const useBuiltInTransport = effectiveLoader === undefined;
      if (useBuiltInTransport) {
        if (!getAuthHeadersFn) {
          throw new TypeError('Download descriptor cache requires a resolver function or getAuthHeaders');
        }
      } else if (typeof effectiveLoader !== 'function') {
        throw new TypeError('Download descriptor cache requires a resolver function');
      }

      const target = resolveTarget(request, true)!;
      if (useBuiltInTransport) {
        if (!HTTP_AUTHORITY.test(target.scope.authority)) {
          throw cacheError(
            'FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE',
            'Built-in download descriptor transport requires an HTTP(S) authority URL',
          );
        }
        if (target.variant !== null) {
          throw cacheError(
            'FILEFN_DESCRIPTOR_CACHE_INVALID_KEY',
            'Built-in download descriptor transport does not support variant; provide a custom resolver',
          );
        }
      }

      const targetGen = generation;
      let startedAt = readNow();
      assertLookupLive(target, targetGen, request.signal);
      const forceRefresh = request.forceRefresh === true;

      if (forceRefresh) {
        entries.delete(target.key);
      } else {
        const cached = entries.get(target.key);
        if (cached) {
          if (!reached(cached.freshUntil, startedAt)) {
            const cloned = clonePlainData(cached.descriptor);
            assertLookupLive(target, targetGen, request.signal, cached);
            readNow();
            assertLookupLive(target, targetGen, request.signal, cached);
            // The poll above may itself cross the deadline, so expiry is sampled after it.
            const hitNowMs = readNow();
            assertLookupCurrent(target, targetGen, request.signal, cached);
            if (!reached(cached.freshUntil, hitNowMs)) {
              assertNoThen(cloned);
              entries.delete(target.key);
              entries.set(target.key, cached);
              fulfil(cloned);
              return;
            }
            startedAt = hitNowMs;
          }
          if (entries.get(target.key) === cached) entries.delete(target.key);
        }
      }

      const existing = inFlight.get(target.key);
      if (
        existing &&
        !existing.completing &&
        !existing.stale &&
        !existing.settled &&
        existing.generation === generation &&
        (!forceRefresh || existing.isRefresh) &&
        // A built-in lookup never waits on a custom load that does not enforce its deadline.
        (!useBuiltInTransport || existing.builtIn)
      ) {
        if (pruneAbortedWaiters(existing)) {
          attachWaiter(existing, request.signal, fulfil, reject);
          return;
        }
        assertLookupLive(target, targetGen, request.signal);
      }

      const record: InFlightRecord<TDescriptor> = {
        ...target,
        // The generation the lookup was checked against, so any later transition fences this load.
        generation: targetGen,
        isRefresh: forceRefresh,
        builtIn: useBuiltInTransport,
        controller: new AbortController(),
        waiters: new Set(),
        completing: false,
        stale: false,
        settled: false,
      };
      // Only a load registered here can be joined or stored. One for the current version is
      // neither, since a later caller may need a newer version. Attaching to the caller's signal
      // can run host code, so the load is registered first for any invalidation there to reach it.
      if (target.versionId !== null || target.variant !== null) inFlight.set(target.key, record);
      activeRecords.add(record);
      attachWaiter(record, request.signal, fulfil, reject);
      if (record.waiters.size === 0 || record.settled) return;

      const frozenScope = Object.freeze({ ...target.scope });

      void (async () => {
        try {
          let boundAuthHeaders: Readonly<Record<string, string>> | undefined;
          let wrapper: ResolvedDownloadDescriptor<TDescriptor> | null = null;
          let validated!: TDescriptor;

          const makeContext = (signal: AbortSignal): DownloadDescriptorResolveContext =>
            Object.freeze({
              scope: frozenScope,
              fileId: target.fileId,
              ...(target.versionId !== null ? { versionId: target.versionId } : {}),
              ...(target.variant !== null ? { variant: target.variant } : {}),
              intent: target.intent,
              signal,
              ...(boundAuthHeaders !== undefined ? { authHeaders: boundAuthHeaders } : {}),
              credentials: 'omit',
            });

          if (useBuiltInTransport) {
            const transportBounds = {
              ...(transportTimeoutMs !== undefined ? { timeoutMs: transportTimeoutMs } : {}),
              ...(transportMaxResponseBytes !== undefined ? { maxResponseBytes: transportMaxResponseBytes } : {}),
            };
            await descriptorOperation({ signal: record.controller.signal, ...transportBounds }, async (bounds) => {
              // The scope poll is host code that can block past the deadline, so it is checked on both sides.
              const isLive = (): boolean => {
                bounds.check();
                if (!ensureLiveOrSettle(record)) return false;
                bounds.check();
                return true;
              };
              if (!isLive()) return;
              let rawHeaders: unknown;
              try {
                rawHeaders = await untilCancelled(getAuthHeadersFn!(frozenScope, bounds.transportSignal), bounds);
              } catch {
                // Deadline and cancellation reasons win; a provider's own error (which may carry
                // credentials or response details) is never forwarded to cache callers.
                if (!isLive()) return;
                throw new Error('Download descriptor request failed');
              }
              if (!isLive()) return;
              try {
                boundAuthHeaders = normalizeAuthHeaders(rawHeaders, true);
              } catch (error) {
                if (!isLive()) return;
                throw error;
              }
              bounds.check();
              const boundFetch: typeof fetch = (input, init) => {
                if (!isLive()) throw staleOrDisposedError();
                const nextInit: RequestInit = { ...init, credentials: 'omit', redirect: 'error', cache: 'no-store' };
                if (transportFetch) return transportFetch(input, nextInit);
                if (typeof globalThis.fetch !== 'function') throw new TypeError('Fetch implementation is not available');
                return globalThis.fetch(input, nextInit);
              };
              const rawDescriptor = await createHttpClient(
                { baseUrl: target.scope.authority, fetch: boundFetch, credentials: 'omit' },
                {
                  authHeaders: async () => ({ ...boundAuthHeaders! }),
                  beforeSend: async () => {
                    if (!isLive()) throw staleOrDisposedError();
                  },
                },
              ).downloadDescriptor(target.fileId, {
                ...(target.versionId !== null ? { versionId: target.versionId } : {}),
                signal: bounds.signal,
                ...transportBounds,
              });
              if (!isLive()) return;
              const descriptor = clonePlainData(validateFn(rawDescriptor));
              if (!isLive()) return;
              await verifyResolvedBinding(descriptor, null, record, makeContext(bounds.transportSignal), true, bounds);
              if (!isLive()) return;
              // Assigned, not returned: resolving a promise with it would read `then`.
              validated = descriptor;
            });
            if (!ensureLiveOrSettle(record)) return;
          } else {
            // Host code (the caller's signal, a scope poll) may have ended the session since the lookup check.
            if (!ensureLiveOrSettle(record)) return;
            if (getAuthHeadersFn) {
              const rawHeaders = await getAuthHeadersFn(frozenScope, record.controller.signal);
              if (!ensureLiveOrSettle(record)) return;
              boundAuthHeaders = normalizeAuthHeaders(rawHeaders);
              // Lazy header getters run host code that can switch scope or cancel the load.
              if (!ensureLiveOrSettle(record)) return;
            }
            const context = makeContext(record.controller.signal);
            const rawResult = await effectiveLoader(context);
            if (!ensureLiveOrSettle(record)) return;
            wrapper = captureWrapper(rawResult);
            validated = clonePlainData(validateFn(wrapper.descriptor));
            if (!ensureLiveOrSettle(record)) return;
            await verifyResolvedBinding(validated, wrapper, record, context, false);
            if (!ensureLiveOrSettle(record)) return;
          }

          const expiry = computeExpiry(startedAt, wrapper);
          const nowMs = readNow();
          if (!ensureLiveOrSettle(record)) return;
          if (expiry.hardExpiresAt !== undefined && reached(expiry.hardExpiresAt, nowMs)) {
            settleRecordError(
              record,
              cacheError('FILEFN_DESCRIPTOR_CACHE_EXPIRED', 'Resolved download descriptor has already expired'),
              false,
            );
            return;
          }

          record.completing = true;

          let shouldStore = false;
          if (expiry.freshUntil !== undefined && !reached(expiry.freshUntil, nowMs) && inFlight.get(target.key) === record) {
            shouldStore = shouldCacheFn === undefined || Boolean(shouldCacheFn(clonePlainData(validated)));
          }
          if (!ensureLiveOrSettle(record)) return;

          const waiterClones = new Map<InFlightWaiter<TDescriptor>, TDescriptor>();
          for (const waiter of Array.from(record.waiters)) {
            if (!record.waiters.has(waiter)) continue;
            if (isAborted(waiter.signal)) {
              if (!ensureLiveOrSettle(record)) return;
              continue;
            }
            const cloned = clonePlainData(validated);
            if (!ensureLiveOrSettle(record)) return;
            if (!record.waiters.has(waiter)) continue;
            waiterClones.set(waiter, cloned);
          }

          // Detaching runs host code (the caller's signal), so it comes before the final scope
          // poll. Every path below settles the record in this same turn.
          for (const waiter of Array.from(record.waiters)) waiter.cleanup();
          readNow();
          if (!ensureLiveOrSettle(record)) return;
          // The poll above may itself cross the deadline, so expiry is sampled after it.
          const storeNowMs = readNow();
          // Final fence: from here until every live waiter is settled, no host code runs.
          if (!isRecordLive(record)) {
            if (!record.settled) settleRecordError(record, staleOrDisposedError(), true);
            return;
          }
          const abortedWaiters = Array.from(record.waiters).filter((waiter) => isAborted(waiter.signal));
          if (abortedWaiters.length === record.waiters.size) {
            pruneAbortedWaiters(record);
            return;
          }
          if (expiry.hardExpiresAt !== undefined && reached(expiry.hardExpiresAt, storeNowMs)) {
            settleRecordError(
              record,
              cacheError('FILEFN_DESCRIPTOR_CACHE_EXPIRED', 'Resolved download descriptor has already expired'),
              false,
            );
            return;
          }

          for (const copy of waiterClones.values()) assertNoThen(copy);
          if (shouldStore && expiry.freshUntil !== undefined && !reached(expiry.freshUntil, storeNowMs) && inFlight.get(target.key) === record) {
            storeEntry(target.key, { ...target, descriptor: validated, freshUntil: expiry.freshUntil }, storeNowMs);
          }
          for (const waiter of abortedWaiters) record.waiters.delete(waiter);
          drainRecord(record, (waiter) => waiter.resolve(waiterClones.get(waiter)!));
          for (const waiter of abortedWaiters) waiter.reject(abortReason(waiter.signal!));
        } catch (error) {
          if (record.stale || record.settled) return;
          if (!pruneAbortedWaiters(record)) return;
          try { syncScope(); }
          catch { settleRecordError(record, cacheError('FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE', 'Download descriptor invalidated by scope change'), true); return; }
          if (!record.stale && !record.settled) settleRecordError(record, error, false);
        }
      })();
    }),

    peek(request) {
      if (disposed) return undefined;
      const target = resolveTarget(captureRequest(request), false);
      if (!target) return undefined;
      const peekGen = generation;
      const cached = entries.get(target.key);
      if (!cached) return undefined;
      const nowMs = readNow();
      if (!isPeekEntryLive(target, peekGen, cached)) return undefined;
      if (reached(cached.freshUntil, nowMs)) {
        entries.delete(target.key);
        return undefined;
      }
      const cloned = clonePlainData(cached.descriptor);
      if (!isPeekEntryLive(target, peekGen, cached)) return undefined;
      readNow();
      if (!isPeekEntryLive(target, peekGen, cached)) return undefined;
      const afterCloneNowMs = readNow();
      if (!isPeekEntryCurrent(target, peekGen, cached)) return undefined;
      if (reached(cached.freshUntil, afterCloneNowMs)) {
        entries.delete(target.key);
        return undefined;
      }
      return cloned;
    },

    setScope(scope) {
      if (getScopeFn) throw new TypeError('Cannot call setScope when getScope is configured');
      if (disposed) {
        if (scope === null) return;
        throw cacheError('FILEFN_DESCRIPTOR_CACHE_DISPOSED', 'Download descriptor cache was disposed');
      }
      const call = ++setScopeCalls;
      if (scope === null) {
        clearScopeIfDirty('Download descriptor invalidated by scope sign-out');
        return;
      }
      let next: NormalizedDownloadDescriptorCacheScope;
      // Reading the scope can run host code: a sign-out, switch or disposal made there wins.
      const superseded = () => disposed || setScopeCalls !== call;
      try { next = normalizeScope(scope); }
      catch (error) {
        if (!superseded()) clearScopeIfDirty('Download descriptor invalidated by invalid scope');
        throw error;
      }
      if (superseded()) return;
      applyScope(next);
    },

    getActiveScope() {
      return disposed ? null : syncScope();
    },

    invalidate(filter) {
      if (disposed) return;
      const staleError = cacheError('FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE', 'Download descriptor invalidated');
      if (filter === undefined) { fenceAll(staleError); return; }
      if (!filter || typeof filter !== 'object' || Array.isArray(filter)) {
        throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_KEY', 'Invalidation filter must be an object');
      }
      const filterScope = filter.scope === undefined ? undefined : normalizeScope(filter.scope);
      const authority = filter.authority === undefined ? undefined : normalizeAuthority(filter.authority);
      const principalId = filter.principalId === undefined ? undefined : normalizePrincipalId(filter.principalId);
      const hasTenant = 'tenantId' in filter && filter.tenantId !== undefined;
      const tenantId = hasTenant ? normalizeTenantId(filter.tenantId) : undefined;
      const fileId = filter.fileId === undefined ? undefined : normalizeIdentityField(filter.fileId, 'fileId');
      const versionId = filter.versionId === undefined ? undefined : normalizeIdentityField(filter.versionId, 'versionId');
      const variant = filter.variant === undefined ? undefined : normalizeIdentityField(filter.variant, 'variant');
      const intent = filter.intent === undefined ? undefined : normalizeIntent(filter.intent);

      if (filterScope === undefined && authority === undefined && principalId === undefined && !hasTenant && fileId === undefined && versionId === undefined && variant === undefined && intent === undefined) {
        fenceAll(staleError);
        return;
      }
      const matches = (t: ScopedTarget): boolean =>
        (filterScope === undefined || scopesMatch(t.scope, filterScope)) &&
        (authority === undefined || t.scope.authority === authority) &&
        (principalId === undefined || t.scope.principalId === principalId) &&
        (!hasTenant || t.scope.tenantId === tenantId) &&
        (fileId === undefined || t.fileId === fileId) &&
        (versionId === undefined || t.versionId === versionId) &&
        (variant === undefined || t.variant === variant) &&
        (intent === undefined || t.intent === intent);

      for (const [key, entry] of entries) {
        if (matches(entry)) entries.delete(key);
      }
      const matchedRecords: InFlightRecord<TDescriptor>[] = [];
      for (const record of Array.from(activeRecords)) {
        if (matches(record)) {
          record.stale = true;
          if (drainRecord(record, (waiter) => waiter.reject(staleError))) {
            matchedRecords.push(record);
          }
        }
      }
      abortRecords(matchedRecords, staleError);
    },

    clear() {
      if (!disposed) fenceAll(cacheError('FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE', 'Download descriptor cache cleared'));
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        transitionState(true, null, null, cacheError('FILEFN_DESCRIPTOR_CACHE_DISPOSED', 'Download descriptor cache was disposed'));
      } finally {
        unsubscribeScope?.();
      }
    },

    get size() { return entries.size; },
    get generation() { return generation; },
    get disposed() { return disposed; },
  };
}
