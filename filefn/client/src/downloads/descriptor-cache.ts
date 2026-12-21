import { descriptorIdentity, validateDescriptor } from '../download-descriptor.js';
import type { DownloadDescriptor } from '../types.js';

export const DEFAULT_DOWNLOAD_DESCRIPTOR_CACHE_MAX_ENTRIES = 256;
export const DEFAULT_DOWNLOAD_DESCRIPTOR_CACHE_TTL_MS = 60_000;
export const DEFAULT_DOWNLOAD_DESCRIPTOR_CACHE_EXPIRY_SKEW_MS = 10_000;

export type DownloadDescriptorIntent = 'preview' | 'download';

export type DownloadDescriptorCacheErrorCode =
  | 'FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE'
  | 'FILEFN_DESCRIPTOR_CACHE_SCOPE_REQUIRED'
  | 'FILEFN_DESCRIPTOR_CACHE_SCOPE_MISMATCH'
  | 'FILEFN_DESCRIPTOR_CACHE_INVALID_KEY'
  | 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE'
  | 'FILEFN_DESCRIPTOR_CACHE_DISPOSED'
  | 'FILEFN_DESCRIPTOR_CACHE_INVALID_EXPIRY';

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
}

export interface NormalizedDownloadDescriptorCacheScope {
  authority: string;
  principalId: string;
  tenantId: string | null;
}

export interface DownloadDescriptorCacheKey {
  scope?: DownloadDescriptorCacheScope;
  fileId: string;
  versionId?: string;
  variant?: string;
  intent: DownloadDescriptorIntent;
}

export interface DownloadDescriptorCacheRequest extends DownloadDescriptorCacheKey {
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
}

export interface ResolvedDownloadDescriptor<TDescriptor = DownloadDescriptor> {
  descriptor: TDescriptor;
  expiresAt?: number | string | Date | null;
  ttlMs?: number;
}

export type DownloadDescriptorResolver<TDescriptor = DownloadDescriptor> = (
  context: DownloadDescriptorResolveContext,
) => Promise<TDescriptor | ResolvedDownloadDescriptor<TDescriptor>> | TDescriptor | ResolvedDownloadDescriptor<TDescriptor>;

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
  getScope?: () => DownloadDescriptorCacheScope | null | undefined;
  resolve?: DownloadDescriptorResolver<TDescriptor>;
  maxEntries?: number;
  defaultTtlMs?: number;
  maxTtlMs?: number;
  expirySkewMs?: number;
  now?: () => number;
  validate?: (descriptor: unknown) => TDescriptor;
  shouldCache?: (descriptor: TDescriptor) => boolean;
  clone?: (descriptor: TDescriptor) => TDescriptor;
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

interface CacheEntry<TDescriptor> extends ScopedTarget {
  descriptor: TDescriptor;
  freshUntilMs: number;
}

interface InFlightWaiter<TDescriptor> {
  resolve: (value: TDescriptor) => void;
  reject: (reason: unknown) => void;
  cleanup: () => void;
}

interface InFlightRecord<TDescriptor> extends ScopedTarget {
  key: string;
  scopeKey: string;
  generation: number;
  isRefresh: boolean;
  controller: AbortController;
  waiters: Set<InFlightWaiter<TDescriptor>>;
  stale: boolean;
  settled: boolean;
}

const VISIBLE_ASCII = /^[\x21-\x7e]{1,1024}$/;
const FORBIDDEN_SCHEME = /^(?:javascript|data|blob|file|vbscript|about|http|https):/i;
const ZONELESS_ISO = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/;

const cacheError = (code: DownloadDescriptorCacheErrorCode, message: string) => new DownloadDescriptorCacheError(code, message);
const createAbortError = () => new DOMException('Download descriptor cache resolve aborted', 'AbortError');
const scopeKeyOf = (scope: NormalizedDownloadDescriptorCacheScope) => JSON.stringify([scope.authority, scope.principalId, scope.tenantId]);
const entryKeyOf = (t: ScopedTarget) => JSON.stringify([t.scope.authority, t.scope.principalId, t.scope.tenantId, t.fileId, t.versionId, t.variant, t.intent]);

function abortReason(signal: AbortSignal): unknown {
  const { reason } = signal;
  return reason instanceof Error || (typeof DOMException !== 'undefined' && reason instanceof DOMException) ? reason : createAbortError();
}

function assertAbortSignal(signal: AbortSignal | undefined): void {
  if (signal !== undefined && (!signal || typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
    throw new TypeError('Invalid download descriptor cache signal');
  }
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

function normalizeScope(scope: unknown): NormalizedDownloadDescriptorCacheScope {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
    throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE', 'Cache scope must be an object');
  }
  const value = scope as Record<string, unknown>;
  return {
    authority: normalizeAuthority(value.authority),
    principalId: normalizePrincipalId(value.principalId),
    tenantId: normalizeTenantId(value.tenantId),
  };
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
    const ms = trimmed && !ZONELESS_ISO.test(trimmed) ? Date.parse(trimmed) : Number.NaN;
    if (!Number.isFinite(ms)) throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_EXPIRY', 'Descriptor expiresAt string is invalid or missing timezone');
    return ms;
  }
  throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_EXPIRY', 'Descriptor expiresAt must be a timestamp, Date, or ISO string');
}

function isResolvedWrapper<TDescriptor>(value: unknown): value is ResolvedDownloadDescriptor<TDescriptor> {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'descriptor' in (value as object) &&
    Object.keys(value as object).every((key) => key === 'descriptor' || key === 'expiresAt' || key === 'ttlMs')
  );
}

function defaultClone<T>(value: T): T {
  if (value && typeof value === 'object' && !Array.isArray(value) && 'url' in value && typeof (value as { url?: unknown }).url === 'string' && Object.keys(value).every((k) => k === 'url' || k === 'headers')) {
    const d = value as unknown as DownloadDescriptor;
    return (d.headers ? { url: d.url, headers: { ...d.headers } } : { url: d.url }) as unknown as T;
  }
  return typeof structuredClone === 'function' ? structuredClone(value) : value;
}

export function createDownloadDescriptorCache<TDescriptor = DownloadDescriptor>(
  options: DownloadDescriptorCacheOptions<TDescriptor> = {},
): DownloadDescriptorCache<TDescriptor> {
  if (options.scope !== undefined && options.getScope !== undefined) {
    throw new TypeError('Provide either scope or getScope, not both');
  }
  for (const key of ['getScope', 'resolve', 'now', 'validate', 'shouldCache', 'clone'] as const) {
    if (options[key] !== undefined && typeof options[key] !== 'function') {
      throw new TypeError(`${key} must be a function`);
    }
  }

  const maxEntries = normalizeInt(options.maxEntries, DEFAULT_DOWNLOAD_DESCRIPTOR_CACHE_MAX_ENTRIES, 1, 'maxEntries');
  const defaultTtlMs = normalizeInt(options.defaultTtlMs, DEFAULT_DOWNLOAD_DESCRIPTOR_CACHE_TTL_MS, 1, 'defaultTtlMs');
  const maxTtlMs = options.maxTtlMs === undefined ? undefined : normalizeInt(options.maxTtlMs, 1, 1, 'maxTtlMs');
  const defaultSkew = Math.min(DEFAULT_DOWNLOAD_DESCRIPTOR_CACHE_EXPIRY_SKEW_MS, Math.floor(defaultTtlMs / 5));
  const expirySkewMs = normalizeInt(options.expirySkewMs, defaultSkew, 0, 'expirySkewMs');
  const nowFn = options.now ?? Date.now;
  const getScopeFn = options.getScope;
  const defaultResolver = options.resolve;
  const validateFn = (options.validate ?? validateDescriptor) as (descriptor: unknown) => TDescriptor;
  const shouldCacheFn = options.shouldCache ?? (() => true);
  const cloneFn = options.clone ?? defaultClone;

  const entries = new Map<string, CacheEntry<TDescriptor>>();
  const inFlight = new Map<string, InFlightRecord<TDescriptor>>();
  const activeRecords = new Set<InFlightRecord<TDescriptor>>();

  let activeScopeMode = options.scope !== undefined || getScopeFn !== undefined;
  let activeScope: Readonly<NormalizedDownloadDescriptorCacheScope> | null =
    options.scope !== undefined && options.scope !== null ? Object.freeze(normalizeScope(options.scope)) : null;
  let activeScopeKey: string | null = activeScope ? scopeKeyOf(activeScope) : null;
  let generation = 0;
  let disposed = false;

  function readNow(): number {
    const value = nowFn();
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_EXPIRY', 'Clock returned a non-finite timestamp');
    }
    return value;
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
      deliver(waiter);
    }
    return true;
  }

  function settleRecordError(record: InFlightRecord<TDescriptor>, error: unknown, abortLoader: boolean): void {
    if (abortLoader) record.stale = true;
    if (drainRecord(record, (waiter) => waiter.reject(error)) && abortLoader) {
      record.controller.abort(error);
    }
  }

  function fenceAll(error: DownloadDescriptorCacheError): void {
    generation += 1;
    entries.clear();
    inFlight.clear();
    for (const record of Array.from(activeRecords)) settleRecordError(record, error, true);
  }

  function clearScopeIfDirty(message: string): void {
    if (activeScopeKey !== null || entries.size > 0 || activeRecords.size > 0) {
      activeScope = null;
      activeScopeKey = null;
      fenceAll(cacheError('FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE', message));
    }
  }

  function syncScope(): Readonly<NormalizedDownloadDescriptorCacheScope> | null {
    if (!getScopeFn) return activeScope;
    let raw: DownloadDescriptorCacheScope | null | undefined;
    try { raw = getScopeFn(); }
    catch (error) { clearScopeIfDirty('Download descriptor invalidated by scope change'); throw error; }
    if (raw === null || raw === undefined) {
      clearScopeIfDirty('Download descriptor invalidated by scope sign-out');
      return null;
    }
    let next: NormalizedDownloadDescriptorCacheScope;
    try { next = normalizeScope(raw); }
    catch (error) { clearScopeIfDirty('Download descriptor invalidated by invalid scope'); throw error; }
    const nextKey = scopeKeyOf(next);
    if (nextKey !== activeScopeKey) {
      if (activeScopeKey !== null || entries.size > 0 || activeRecords.size > 0) {
        fenceAll(cacheError('FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE', 'Download descriptor invalidated by scope switch'));
      }
      activeScope = Object.freeze(next);
      activeScopeKey = nextKey;
    }
    return activeScope;
  }

  function resolveTarget(request: DownloadDescriptorCacheKey, strictScope: boolean): (ScopedTarget & { key: string; scopeKey: string }) | null {
    if (!request || typeof request !== 'object') {
      throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_KEY', 'Download descriptor cache request must be an object');
    }
    const current = syncScope();
    let scope: NormalizedDownloadDescriptorCacheScope | null;
    if (activeScopeMode) {
      if (!current) {
        if (strictScope) throw cacheError('FILEFN_DESCRIPTOR_CACHE_SCOPE_REQUIRED', 'Authenticated cache scope is required');
        scope = null;
      } else if (request.scope !== undefined && scopeKeyOf(normalizeScope(request.scope)) !== activeScopeKey) {
        if (strictScope) throw cacheError('FILEFN_DESCRIPTOR_CACHE_SCOPE_MISMATCH', 'Request scope does not match active cache scope');
        scope = null;
      } else {
        scope = current;
      }
    } else if (request.scope === undefined) {
      if (strictScope) throw cacheError('FILEFN_DESCRIPTOR_CACHE_SCOPE_REQUIRED', 'Authenticated cache scope is required');
      scope = null;
    } else {
      scope = normalizeScope(request.scope);
    }

    const fileId = normalizeIdentityField(request.fileId, 'fileId');
    const versionId = request.versionId === undefined ? null : normalizeIdentityField(request.versionId, 'versionId');
    const variant = request.variant === undefined ? null : normalizeIdentityField(request.variant, 'variant');
    const intent = normalizeIntent(request.intent);
    if (!scope) return null;
    const target: ScopedTarget = { scope, fileId, versionId, variant, intent };
    return { ...target, key: entryKeyOf(target), scopeKey: scopeKeyOf(scope) };
  }

  function storeEntry(key: string, entry: CacheEntry<TDescriptor>, nowMs: number): void {
    entries.delete(key);
    if (entries.size >= maxEntries) {
      for (const [k, existing] of entries) {
        if (nowMs >= existing.freshUntilMs) entries.delete(k);
      }
    }
    while (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
    entries.set(key, entry);
  }

  function computeFreshUntil(startedAt: number, wrapper: ResolvedDownloadDescriptor<TDescriptor> | null): number {
    let expiresAtMs = wrapper?.expiresAt !== undefined && wrapper.expiresAt !== null ? parseExpiresAt(wrapper.expiresAt) : undefined;
    if (wrapper?.ttlMs !== undefined) {
      if (typeof wrapper.ttlMs !== 'number' || !Number.isFinite(wrapper.ttlMs) || wrapper.ttlMs < 0) {
        throw cacheError('FILEFN_DESCRIPTOR_CACHE_INVALID_EXPIRY', 'Descriptor ttlMs must be a non-negative finite number');
      }
      const fromTtl = startedAt + wrapper.ttlMs;
      expiresAtMs = expiresAtMs === undefined ? fromTtl : Math.min(expiresAtMs, fromTtl);
    }
    expiresAtMs ??= startedAt + defaultTtlMs;
    if (maxTtlMs !== undefined) expiresAtMs = Math.min(expiresAtMs, startedAt + maxTtlMs);
    return expiresAtMs - expirySkewMs;
  }

  function attachWaiter(record: InFlightRecord<TDescriptor>, signal: AbortSignal | undefined): Promise<TDescriptor> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    return new Promise<TDescriptor>((resolve, reject) => {
      let finished = false;
      let forwarded: AbortSignal | undefined;
      const anyFn = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
      const onAbort = () => {
        if (finished) return;
        finished = true;
        waiter.cleanup();
        record.waiters.delete(waiter);
        reject(abortReason(signal!));
        if (record.waiters.size === 0 && !record.settled) {
          record.stale = true;
          record.settled = true;
          activeRecords.delete(record);
          if (inFlight.get(record.key) === record) inFlight.delete(record.key);
          record.controller.abort(createAbortError());
        }
      };
      const waiter: InFlightWaiter<TDescriptor> = {
        resolve: (value) => { if (!finished) { finished = true; resolve(value); } },
        reject: (reason) => { if (!finished) { finished = true; reject(reason); } },
        cleanup: () => {
          signal?.removeEventListener('abort', onAbort);
          forwarded?.removeEventListener('abort', onAbort);
        },
      };
      record.waiters.add(waiter);
      if (signal) {
        forwarded = typeof anyFn === 'function' ? anyFn.call(AbortSignal, [signal]) : undefined;
        signal.addEventListener('abort', onAbort, { once: true });
        forwarded?.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      }
    });
  }

  return {
    async resolve(request, loader) {
      if (disposed) throw cacheError('FILEFN_DESCRIPTOR_CACHE_DISPOSED', 'Download descriptor cache was disposed');
      assertAbortSignal(request?.signal);
      if (request?.signal?.aborted) throw abortReason(request.signal);
      const effectiveLoader = loader ?? defaultResolver;
      if (typeof effectiveLoader !== 'function') throw new TypeError('Download descriptor cache requires a resolver function');

      const target = resolveTarget(request, true)!;
      const startedAt = readNow();
      const forceRefresh = Boolean(request.forceRefresh);

      if (forceRefresh) {
        entries.delete(target.key);
      } else {
        const cached = entries.get(target.key);
        if (cached) {
          if (startedAt < cached.freshUntilMs) {
            entries.delete(target.key);
            entries.set(target.key, cached);
            return cloneFn(cached.descriptor);
          }
          entries.delete(target.key);
        }
      }

      const existing = inFlight.get(target.key);
      if (existing && !existing.stale && !existing.settled && existing.generation === generation && (!forceRefresh || existing.isRefresh)) {
        return attachWaiter(existing, request.signal);
      }

      const record: InFlightRecord<TDescriptor> = {
        ...target,
        generation,
        isRefresh: forceRefresh,
        controller: new AbortController(),
        waiters: new Set(),
        stale: false,
        settled: false,
      };
      inFlight.set(target.key, record);
      activeRecords.add(record);
      const promise = attachWaiter(record, request.signal);

      const context: DownloadDescriptorResolveContext = Object.freeze({
        scope: Object.freeze({ ...target.scope }),
        fileId: target.fileId,
        ...(target.versionId !== null ? { versionId: target.versionId } : {}),
        ...(target.variant !== null ? { variant: target.variant } : {}),
        intent: target.intent,
        signal: record.controller.signal,
      });

      void (async () => {
        try {
          const rawResult = await effectiveLoader(context);
          if (record.stale || record.settled) return;
          try { syncScope(); }
          catch { settleRecordError(record, cacheError('FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE', 'Download descriptor invalidated by scope change'), true); return; }

          if (disposed || record.stale || record.settled || record.generation !== generation || (activeScopeMode && activeScopeKey !== record.scopeKey)) {
            settleRecordError(
              record,
              cacheError(
                disposed ? 'FILEFN_DESCRIPTOR_CACHE_DISPOSED' : 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE',
                disposed ? 'Download descriptor cache was disposed' : 'Download descriptor response superseded by scope switch',
              ),
              true,
            );
            return;
          }

          const wrapper = isResolvedWrapper<TDescriptor>(rawResult) ? rawResult : null;
          const validated = validateFn(wrapper ? wrapper.descriptor : rawResult);
          const freshUntilMs = computeFreshUntil(startedAt, wrapper);
          const nowMs = readNow();
          if (nowMs < freshUntilMs && inFlight.get(target.key) === record && shouldCacheFn(validated)) {
            storeEntry(target.key, { ...target, descriptor: cloneFn(validated), freshUntilMs }, nowMs);
          }
          drainRecord(record, (waiter) => waiter.resolve(cloneFn(validated)));
        } catch (error) {
          if (record.stale || record.settled) return;
          try { syncScope(); }
          catch { settleRecordError(record, cacheError('FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE', 'Download descriptor invalidated by scope change'), true); return; }
          if (!record.stale && !record.settled) settleRecordError(record, error, false);
        }
      })();

      return promise;
    },

    peek(request) {
      if (disposed) return undefined;
      const target = resolveTarget(request, false);
      if (!target) return undefined;
      const cached = entries.get(target.key);
      if (!cached) return undefined;
      if (readNow() >= cached.freshUntilMs) {
        entries.delete(target.key);
        return undefined;
      }
      return cloneFn(cached.descriptor);
    },

    setScope(scope) {
      if (getScopeFn) throw new TypeError('Cannot call setScope when getScope is configured');
      if (disposed) {
        if (scope === null) return;
        throw cacheError('FILEFN_DESCRIPTOR_CACHE_DISPOSED', 'Download descriptor cache was disposed');
      }
      if (scope === null) {
        activeScopeMode = true;
        clearScopeIfDirty('Download descriptor invalidated by scope sign-out');
        return;
      }
      let next: NormalizedDownloadDescriptorCacheScope;
      try { next = normalizeScope(scope); }
      catch (error) { activeScopeMode = true; clearScopeIfDirty('Download descriptor invalidated by invalid scope'); throw error; }
      const nextKey = scopeKeyOf(next);
      if (!activeScopeMode || nextKey !== activeScopeKey) {
        activeScopeMode = true;
        if (activeScopeKey !== null || entries.size > 0 || activeRecords.size > 0) {
          fenceAll(cacheError('FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE', 'Download descriptor invalidated by scope switch'));
        }
        activeScope = Object.freeze(next);
        activeScopeKey = nextKey;
      }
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
      const scopedKey = filter.scope === undefined ? undefined : scopeKeyOf(normalizeScope(filter.scope));
      const authority = filter.authority === undefined ? undefined : normalizeAuthority(filter.authority);
      const principalId = filter.principalId === undefined ? undefined : normalizePrincipalId(filter.principalId);
      const hasTenant = 'tenantId' in filter && filter.tenantId !== undefined;
      const tenantId = hasTenant ? normalizeTenantId(filter.tenantId) : undefined;
      const fileId = filter.fileId === undefined ? undefined : normalizeIdentityField(filter.fileId, 'fileId');
      const versionId = filter.versionId === undefined ? undefined : normalizeIdentityField(filter.versionId, 'versionId');
      const variant = filter.variant === undefined ? undefined : normalizeIdentityField(filter.variant, 'variant');
      const intent = filter.intent === undefined ? undefined : normalizeIntent(filter.intent);

      if (scopedKey === undefined && authority === undefined && principalId === undefined && !hasTenant && fileId === undefined && versionId === undefined && variant === undefined && intent === undefined) {
        fenceAll(staleError);
        return;
      }
      const matches = (t: ScopedTarget): boolean =>
        (scopedKey === undefined || scopeKeyOf(t.scope) === scopedKey) &&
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
      for (const record of Array.from(activeRecords)) {
        if (matches(record)) settleRecordError(record, staleError, true);
      }
    },

    clear() {
      if (!disposed) fenceAll(cacheError('FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE', 'Download descriptor cache cleared'));
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      activeScope = null;
      activeScopeKey = null;
      fenceAll(cacheError('FILEFN_DESCRIPTOR_CACHE_DISPOSED', 'Download descriptor cache was disposed'));
    },

    get size() { return entries.size; },
    get generation() { return generation; },
    get disposed() { return disposed; },
  };
}
