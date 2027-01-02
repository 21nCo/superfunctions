import { instrumentKVStore, type Adapter, type AtomicKVStoreAdapter, type KVStoreAdapter } from '@superfunctions/db';
import { normalizeObservability, type ObservabilityInput, type ObservationEvent } from '@superfunctions/observability';

export { KVStoreAdapter };

export type LegacyWindowAlgorithm = 'sliding-window'|'fixed-window';
export type RateLimitAlgorithm = LegacyWindowAlgorithm | 'token-bucket';

export interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
  keyPrefix?: string;
  persistence?: Adapter | KVStoreAdapter;
  atomicStore?: AtomicKVStoreAdapter;
  algorithm?: RateLimitAlgorithm;
  /** Use epoch-aligned counters for fixed windows. Requires an atomic store with `incr`, except with `compact` counters. */
  fixedWindowAlignment?: 'first-hit' | 'epoch';
  /**
   * How epoch-aligned counters are stored. `retained` (default) puts the window
   * duration in the key and keeps the counter past the end of its window.
   * `compact` stores a plain number at `<keyPrefix><key>:<window number>` that
   * expires one window duration after its last hit. Give each key one duration,
   * because the key does not hold it. Without an `atomicStore`, `compact` reads
   * and writes the number in `persistence`: checks of one limiter are counted
   * exactly, and limiters that share the store may miss each other's hits.
   */
  epochCounterFormat?: 'retained' | 'compact';
  /** Highest `cost` a `check` may pass. An integer from 1 to 1,000,000, 1000 by default. */
  maxCost?: number;
  /**
   * Reject with a `RateLimitStoreError` whenever the count cannot be read or
   * written, or the store answers with the wrong type. Without it, `check`
   * rejects with the plain error, and stored state that is not readable JSON
   * counts as an empty window.
   */
  strict?: boolean;
  /**
   * Send one `RateLimitNearEvent` through `observability` when a request takes a
   * key's count to `ratio` of its limit, rounded up. `ratio` is above 0 and at
   * most 1, 0.8 by default. Off unless set. Fixed windows only.
   */
  nearLimit?: false | { ratio?: number };
  now?: () => number;
  observability?: ObservabilityInput;
  component?: string;
}

/** Holds no key and no namespace. `component` is the one of the limiter. */
export type RateLimitNearEvent = ObservationEvent<'rate-limit', 'rate_limit.near', {
  /** The `action` of the call, if it named one. */
  action?: string;
  limit: number;
  /** Units taken from the limit, with this request. */
  count: number;
  windowMs: number;
}> & { metadata: object };

/** What a call adds to its `RateLimitNearEvent`. Neither changes what is counted. */
export interface RateLimitEventInput {
  /** Name of what is limited, such as `query`. Sent as it is, so never put a key or personal data in it. */
  action?: string;
  requestId?: string;
}

export interface RateLimitResult {
  allowed: boolean;
  /** Units left in the window. Above 0 on a denial when the request's `cost` was higher. */
  remaining: number;
  resetAt: string; // ISO8601
  total: number;
}

export interface CheckLimitInput extends RateLimitEventInput {
  key: string;
  /**
   * Counts the key apart from the same key in any other namespace, and from the
   * key without one. 1 to 128 printable ASCII characters, no spaces.
   */
  namespace?: string;
  windowSeconds?: number;
  limit?: number;
  /**
   * Units this request takes from the limit: a positive integer up to `maxCost`,
   * 1 by default. A cost above 1 needs a fixed window, and an `atomicStore`, if
   * there is one, must have `incrIfAtMost`.
   */
  cost?: number;
}

export interface CheckManyLimitsInput extends RateLimitEventInput {
  keys: string[];
  /** The namespace of every key in this call. */
  namespace?: string;
  /** Override the shared limit for each unprefixed key. */
  limitsByKey?: Record<string, number>;
  windowSeconds?: number;
  limit?: number;
  /** Each key is charged 1. Use `check` for a higher cost. */
  cost?: 1;
}

export interface RateLimitManyResult {
  allowed: boolean;
  blockedKeys?: string[];
  remainingByKey: Map<string, number>;
  resetAtByKey: Map<string, string>;
  resetAt: string;
  total: number;
}

export interface ResetLimitInput {
  key: string;
  namespace?: string;
  /** With epoch-aligned windows, the duration whose counter to clear. */
  windowSeconds?: number;
}

export interface RateLimiter {
  check(input: CheckLimitInput): Promise<RateLimitResult>;
  checkMany(input: CheckManyLimitsInput): Promise<RateLimitManyResult>;
  /** Clears one bucket. Clearing an empty bucket does nothing. */
  reset(key: string | ResetLimitInput, windowSeconds?: number): Promise<void>;
}

/** The ways of counting that cannot charge a cost above 1. */
export type RateLimitUnweightedPath =
  | 'atomic-epoch'
  | 'atomic-first-hit'
  | 'check-many'
  | 'persisted-epoch'
  | 'sliding-window'
  | 'token-bucket';

/** Thrown before any store call when a cost above 1 is asked of a path that cannot charge it. */
export class RateLimitCostUnsupportedError extends Error {
  readonly code = 'RATE_LIMIT_COST_UNSUPPORTED';

  constructor(readonly path: RateLimitUnweightedPath) {
    super(`RATE_LIMIT_COST_UNSUPPORTED: ${path}`);
    this.name = 'RateLimitCostUnsupportedError';
  }
}

/** Thrown in `strict` mode when the store fails or answers with the wrong type, or its count cannot be used or updated. */
export class RateLimitStoreError extends Error {
  readonly code = 'RATE_LIMIT_STORE_FAILED';

  constructor(cause: unknown) {
    super('RATE_LIMIT_STORE_FAILED', { cause });
    this.name = 'RateLimitStoreError';
  }
}

/** Named here because older `@superfunctions/db` releases in the peer range do not declare it. */
interface WeightedIncrement {
  incrIfAtMost?(input: { key: string; by: number; max: number; ttlSeconds?: number }):
    Promise<{ applied: boolean; value: number }>;
}

const DEFAULT_MAX_COST = 1000;
const DEFAULT_NEAR_LIMIT_RATIO = 0.8;
/** Keeps one request from taking a count near the point where it is no longer exact. */
const MAX_COST_CEILING = 1_000_000;

/** Starts every namespaced storage key, in front of `keyPrefix`. */
const NAMESPACE_MARKER = '@ns:';

interface KVSetInput {
  key: string;
  value: string;
  ttlSeconds?: number;
}

interface FixedWindowState {
  count: number;
  windowStart: number;
  expiresAt?: number;
}

interface Evaluation {
  result: RateLimitResult;
  /** Actual counter value for a fixed window. */
  count?: number;
}

interface SlidingWindowState {
  timestamps: number[];
  expiresAt?: number;
}

interface TokenBucketState {
  tokens: number;
  lastRefill: number;
  expiresAt?: number;
}

function createInMemoryKVStore(now: () => number = Date.now): KVStoreAdapter {
  const store = new Map<string, { value: string; expiresAt?: number }>();

  return {
    async get(key: string): Promise<string | null> {
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiresAt && now() > entry.expiresAt) {
        store.delete(key);
        return null;
      }
      return entry.value;
    },
    async set(input: { key: string; value: string; ttlSeconds?: number }): Promise<void> {
      store.set(input.key, {
        value: input.value,
        expiresAt: input.ttlSeconds ? now() + input.ttlSeconds * 1000 : undefined,
      });
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
  };
}

function isAdapter(p: unknown): p is Adapter {
  return !!p && typeof p === 'object' && 'findOne' in p && 'create' in p;
}

type AnyKVStore = KVStoreAdapter & Partial<AtomicKVStoreAdapter> & WeightedIncrement;

/** The message does not hold the answer. */
function storeAnswer<T>(answer: unknown, isValid: (answer: unknown) => boolean): T {
  if (!isValid(answer)) throw new Error('RATE_LIMIT_STORE_ANSWER_INVALID');
  return answer as T;
}

const storeFlag = (answer: unknown) => storeAnswer<boolean>(answer, (flag) => typeof flag === 'boolean');
const storeCount = (answer: unknown) => storeAnswer<number>(answer, (count) => typeof count === 'number');

/**
 * Every answer the limiter decides on is checked here, so a wrong one is an
 * error of the store call itself and goes the way of an error the store throws.
 */
function checkedStore(store: AnyKVStore) {
  return {
    get: async (key: string) => storeAnswer<string | null>(await store.get(key), (text) => text === null || typeof text === 'string'),
    set: (input: KVSetInput) => store.set(input),
    delete: (key: string) => store.delete(key),
    compareAndSet: async (input: Parameters<NonNullable<AnyKVStore['compareAndSet']>>[0]) =>
      ({ updated: storeFlag((await store.compareAndSet!(input))?.updated) }),
    incr: async (input: Parameters<NonNullable<AnyKVStore['incr']>>[0]) =>
      ({ value: storeCount((await store.incr!(input))?.value) }),
    incrIfAtMost: async (input: Parameters<NonNullable<AnyKVStore['incrIfAtMost']>>[0]) => {
      const answer = await store.incrIfAtMost!(input);
      return { applied: storeFlag(answer?.applied), value: storeCount(answer.value) };
    },
  };
}

/** Reads text, a `Date` or epoch milliseconds: what a date column gives, depending on the adapter's schema. */
function expiryTime(value: unknown): number {
  if (typeof value === 'string' || typeof value === 'number') return new Date(value).getTime();
  try {
    return Date.prototype.getTime.call(value);
  } catch {
    return Number.NaN;
  }
}

function ensureKV(p: Adapter | KVStoreAdapter, now: () => number): KVStoreAdapter {
  if (isAdapter(p)) {
    return {
      async get(key: string) {
        const res = storeAnswer<{ value?: unknown; expiresAt?: unknown } | null>(await p.findOne({
          model: 'rate_limits',
          where: [{ field: 'key', operator: 'eq', value: key }],
        }), (row) => typeof row === 'object');
        if (!res) return null;
        const value = storeAnswer<string>(res.value, (text) => typeof text === 'string');
        const { expiresAt } = res;
        const expiry = expiresAt == null ? Infinity : storeAnswer<number>(expiryTime(expiresAt), Number.isFinite);
        if (expiresAt && expiry < now()) {
          await p.delete({ model: 'rate_limits', where: [{ field: 'key', operator: 'eq', value: key }] });
          return null;
        }
        return value;
      },
      async set(input: KVSetInput) {
        const expiresAt = input.ttlSeconds
          ? new Date(now() + input.ttlSeconds * 1000).toISOString()
          : undefined;
        await p.upsert({
          model: 'rate_limits',
          where: [{ field: 'key', operator: 'eq', value: input.key }],
          create: { key: input.key, value: input.value, expiresAt },
          update: { value: input.value, expiresAt },
        });
      },
      async delete(key: string) {
        await p.delete({ model: 'rate_limits', where: [{ field: 'key', operator: 'eq', value: key }] });
      },
    };
  }
  return p;
}

function validateWindow(windowMs: number): void {
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new Error('RATE_LIMIT_WINDOW_INVALID');
  }
}

function validateLimit(limit: number): void {
  if (!Number.isFinite(limit) || limit < 0) {
    throw new Error('RATE_LIMIT_LIMIT_INVALID');
  }
}

/** Past this a count is no longer exact, and a cost could be charged in part. */
function validateWeightedLimit(limit: number): void {
  if (limit > Number.MAX_SAFE_INTEGER) {
    throw new Error('RATE_LIMIT_LIMIT_INVALID');
  }
}

function isCost(value: unknown, max: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= max;
}

function decimalParts(value: number): { coefficient: bigint; exponent: number } {
  const [mantissa, exponent = '0'] = String(value).split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  return { coefficient: BigInt(whole + fraction), exponent: Number(exponent) - fraction.length };
}

/** Round up the product of the configured decimals, including whole-number boundaries. */
function threshold(limit: number, ratio: number): number {
  const total = decimalParts(limit);
  const proportion = decimalParts(ratio);
  const product = total.coefficient * proportion.coefficient;
  const exponent = total.exponent + proportion.exponent;
  if (exponent >= 0) return Number(product * 10n ** BigInt(exponent));
  const divisor = 10n ** BigInt(-exponent);
  return Number((product + divisor - 1n) / divisor);
}

function epochDuration(durationMs: number): number {
  return Math.max(1, Math.round(durationMs));
}

function parseEpochCount(value: string | null): number {
  if (value === null) return 0;
  return /^\d+$/.test(value) ? Number(value) : NaN;
}

export function createRateLimiter(config: RateLimitConfig): RateLimiter {
  const now = config.now ?? Date.now;
  const epochAligned = config.fixedWindowAlignment === 'epoch';
  const compact = config.epochCounterFormat === 'compact';
  const {
    windowMs,
    maxRequests,
    keyPrefix = epochAligned ? 'ratelimit-epoch:' : 'ratelimit:',
    persistence = createInMemoryKVStore(now),
    atomicStore,
    algorithm = 'fixed-window',
    maxCost = DEFAULT_MAX_COST,
    strict = false,
    nearLimit = false,
    observability: observabilityInput,
    component = 'rate-limit',
  } = config;

  if (compact && !epochAligned) {
    throw new Error('RATE_LIMIT_COMPACT_REQUIRES_EPOCH');
  }
  if (epochAligned) {
    if (algorithm !== 'fixed-window') {
      throw new Error('RATE_LIMIT_EPOCH_REQUIRES_FIXED_WINDOW');
    }
    const persisted = compact && !atomicStore && config.persistence;
    if (!persisted && typeof atomicStore?.incr !== 'function') {
      throw new Error('RATE_LIMIT_ATOMIC_INCR_REQUIRED');
    }
  } else if (atomicStore && typeof atomicStore.compareAndSet !== 'function') {
    throw new Error('RATE_LIMIT_ATOMIC_CAS_REQUIRED');
  }
  if (!isCost(maxCost, MAX_COST_CEILING)) {
    throw new Error('RATE_LIMIT_MAX_COST_INVALID');
  }
  const { ratio = DEFAULT_NEAR_LIMIT_RATIO } = nearLimit || {};
  const nearLimitRatio = nearLimit ? ratio : undefined;
  if (nearLimitRatio !== undefined) {
    if (algorithm !== 'fixed-window') throw new Error('RATE_LIMIT_NEAR_LIMIT_REQUIRES_FIXED_WINDOW');
    if (typeof nearLimitRatio !== 'number' || !(nearLimitRatio > 0 && nearLimitRatio <= 1)) {
      throw new Error('RATE_LIMIT_NEAR_LIMIT_INVALID');
    }
  }
  const unweightedPath: RateLimitUnweightedPath | undefined = algorithm === 'sliding-window' || algorithm === 'token-bucket'
    ? algorithm
    : epochAligned && !atomicStore ? 'persisted-epoch'
    : !atomicStore || typeof (atomicStore as WeightedIncrement).incrIfAtMost === 'function' ? undefined
      : epochAligned ? 'atomic-epoch' : 'atomic-first-hit';
  const observability = normalizeObservability(observabilityInput)?.child({ component });
  const atomic = atomicStore
    ? instrumentKVStore(checkedStore(atomicStore), {
        observability,
        kind: 'cache',
        component: `${component}.atomic`,
      })
    : undefined;
  const kv = instrumentKVStore(checkedStore(ensureKV(persistence, now)), {
    observability,
    kind: 'cache',
    component: `${component}.cache`,
  });
  const keyLocks = new Map<string, Promise<void>>();

  function storeFailure(cause: unknown): unknown {
    return strict ? new RateLimitStoreError(cause) : cause;
  }

  async function fromStore<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      throw storeFailure(error);
    }
  }

  /** Only strict mode looks at `isValid`; otherwise unreadable JSON is an empty window. */
  function parseState<T>(data: string | null, isValid: (state: T) => boolean): T | null {
    if (strict ? data == null : !data) return null;
    try {
      const state = JSON.parse(data!) as T;
      if (strict && (state === null || !isValid(state))) throw new Error('RATE_LIMIT_STATE_INVALID');
      return state;
    } catch (error) {
      if (strict) throw storeFailure(error);
      return null;
    }
  }

  function resolveCost(cost: number | undefined, unsupported: RateLimitUnweightedPath | undefined): number {
    if (cost === undefined) return 1;
    if (!isCost(cost, maxCost)) throw new Error('RATE_LIMIT_COST_INVALID');
    if (cost > 1 && unsupported) throw new RateLimitCostUnsupportedError(unsupported);
    return cost;
  }

  /**
   * A plain key may hold any text after `keyPrefix`, so nothing placed there can
   * mark a namespace. The marker goes in front instead, and the length tells
   * where the namespace ends. A capital `A` is written `^a`, because a database
   * column may compare text without case and would merge two namespaces.
   */
  function bucketPrefix(namespace: string | undefined): string {
    if (namespace === undefined) return keyPrefix;
    if (typeof namespace !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(namespace)) {
      throw new Error('RATE_LIMIT_NAMESPACE_INVALID');
    }
    if (keyPrefix === '' || keyPrefix.startsWith(NAMESPACE_MARKER[0])) {
      throw new Error('RATE_LIMIT_NAMESPACE_PREFIX_CONFLICT');
    }
    const encoded = namespace.replace(/[A-Z^]/g, (character) => `^${character.toLowerCase()}`);
    return `${NAMESPACE_MARKER}${encoded.length}:${encoded}:${keyPrefix}`;
  }

  function windowDuration(windowSeconds?: number): number {
    if (windowSeconds === undefined) return windowMs;
    if (!epochAligned || !Number.isFinite(windowSeconds)) return windowSeconds * 1000;
    // Shift the decimal exponent before rounding milliseconds at half ties.
    const [coefficient, exponent = '0'] = String(windowSeconds).split('e');
    return Number(`${coefficient}e${Number(exponent) + 3}`);
  }

  function epochWindow(key: string, currentTime: number, durationMs: number) {
    validateWindow(durationMs);
    const duration = epochDuration(durationMs);
    const epoch = Math.floor(currentTime / duration);
    return {
      key: compact ? `${key}:${epoch}` : `${key}:epoch:${duration}:${epoch}`,
      end: (epoch + 1) * duration,
      duration,
    };
  }

  /** Compact counters of different windows are independent, so each has its own lock. */
  function lockKey(key: string, currentTime: number, durationMs: number): string {
    return compact ? epochWindow(key, currentTime, durationMs).key : key;
  }

  /** Adds 1 to a counter in `persistence`. The caller holds the counter's lock. */
  async function incrementPersisted(key: string, ttlSeconds: number): Promise<{ value: number }> {
    const value = parseEpochCount(await kv.get(key)) + 1;
    if (Number.isSafeInteger(value)) await kv.set({ key, value: String(value), ttlSeconds });
    return { value };
  }

  async function evaluateEpochKey(
    key: string,
    currentTime: number,
    effectiveWindowMs: number,
    effectiveLimit: number,
    commit: boolean,
    cost = 1,
  ): Promise<Evaluation> {
    const window = epochWindow(key, currentTime, effectiveWindowMs);
    validateLimit(effectiveLimit);
    const resetAt = new Date(window.end).toISOString();
    const retainUntil = window.end + Math.max(window.duration, 1000);
    // Leave room for backends that round their current time down to whole seconds.
    const ttlSeconds = compact ? window.duration / 1000 : Math.ceil((retainUntil - currentTime) / 1000) + 1;
    let applied: boolean | undefined;
    let count: number;
    if (cost > 1) {
      validateWeightedLimit(effectiveLimit);
      const max = Math.floor(effectiveLimit);
      const charge = await fromStore(() => atomic!.incrIfAtMost({ key: window.key, by: cost, max, ttlSeconds }));
      applied = charge.applied;
      count = applied && (charge.value < cost || charge.value > max) ? NaN : charge.value;
    } else {
      count = commit
        ? (await fromStore(() => atomic
            ? atomic.incr({ key: window.key, ...(compact ? { by: 1 } : {}), ttlSeconds })
            : incrementPersisted(window.key, ttlSeconds))).value
        : parseEpochCount(await fromStore(() => (atomic ?? kv).get(window.key)));
    }
    if (!Number.isSafeInteger(count) || count < (commit && cost === 1 ? 1 : 0)) {
      throw storeFailure(new Error('RATE_LIMIT_ATOMIC_COUNTER_INVALID'));
    }
    // An unusually late increment could have recreated an expired counter.
    // Compact counters promise no retention, so a late answer still counts.
    const withinRetention = compact || now() < retainUntil;
    return {
      count,
      result: {
        allowed: withinRetention && (applied ?? (commit ? count - 1 : count) < effectiveLimit),
        remaining: withinRetention ? Math.max(0, effectiveLimit - count) : 0,
        resetAt,
        total: effectiveLimit,
      },
    };
  }

  function trackAtomicCheck(key: string, evaluate: () => Promise<RateLimitResult>): Promise<RateLimitResult> {
    const prior = keyLocks.get(key);
    const check = Promise.resolve().then(evaluate);
    const settled = check.then(() => {}, () => {});
    const pending = prior ? Promise.all([prior, settled]).then(() => {}) : settled;
    keyLocks.set(key, pending);
    void pending.then(() => {
      if (keyLocks.get(key) === pending) keyLocks.delete(key);
    });
    return check.then(async (result) => {
      // A lower count may already be committed even if its reply is still in
      // flight. Wait for those checks to start sending any warning before
      // releasing the refusal. The increments themselves remain concurrent.
      if (!result.allowed) await keyLocks.get(key);
      return result;
    });
  }

  async function withKeyLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prior = keyLocks.get(key) ?? Promise.resolve();
    let resolveLock!: () => void;
    const current = new Promise<void>((resolve) => {
      resolveLock = resolve;
    });
    const queued = prior.then(() => current);
    keyLocks.set(key, queued);

    await prior;
    try {
      return await work();
    } finally {
      resolveLock();
      if (keyLocks.get(key) === queued) {
        keyLocks.delete(key);
      }
    }
  }

  async function withKeyLocks<T>(keys: string[], work: () => Promise<T>): Promise<T> {
    const uniqueKeys = [...new Set(keys)].sort();
    const releases: Array<() => void> = [];
    const queuedLocks: Array<{ key: string; queued: Promise<void> }> = [];

    try {
      for (const key of uniqueKeys) {
        const prior = keyLocks.get(key) ?? Promise.resolve();
        let resolveLock!: () => void;
        const current = new Promise<void>((resolve) => {
          resolveLock = resolve;
        });
        const queued = prior.then(() => current);
        keyLocks.set(key, queued);
        queuedLocks.push({ key, queued });
        releases.push(resolveLock);
        await prior;
      }

      return await work();
    } finally {
      for (let index = releases.length - 1; index >= 0; index -= 1) {
        releases[index]();
      }
      for (const { key, queued } of queuedLocks) {
        if (keyLocks.get(key) === queued) {
          keyLocks.delete(key);
        }
      }
    }
  }

  function evaluateState(
    rawState: string | null,
    currentTime: number,
    effectiveWindowMs: number,
    effectiveLimit: number,
    commit: boolean,
    cost = 1,
  ): Evaluation & {
    nextState?: unknown;
    ttlMs?: number;
  } {
    validateWindow(effectiveWindowMs);
    validateLimit(effectiveLimit);
    // A stored start must also give a reset time that is a real date.
    const isStart = (value: unknown) =>
      typeof value === 'number' && Number.isFinite(new Date(value + effectiveWindowMs).getTime());

    if (algorithm === 'sliding-window') {
      const state = parseState<SlidingWindowState>(rawState, ({ timestamps }) =>
        Array.isArray(timestamps) && timestamps.every(isStart)) ?? { timestamps: [] };
      const floor = currentTime - effectiveWindowMs;
      const timestamps = state.timestamps.filter((timestamp) => timestamp > floor);
      const allowed = timestamps.length < effectiveLimit;
      if (allowed && commit) {
        timestamps.push(currentTime);
      }
      const oldest = timestamps[0] ?? currentTime;
      const resetAt = oldest + effectiveWindowMs;
      return {
        result: {
          allowed,
          remaining: Math.max(0, effectiveLimit - timestamps.length),
          resetAt: new Date(resetAt).toISOString(),
          total: effectiveLimit,
        },
        ...(commit
          ? {
              nextState: { timestamps, expiresAt: resetAt },
              ttlMs: Math.max(1, resetAt - currentTime),
            }
          : {}),
      };
    }

    if (algorithm === 'token-bucket') {
      if (effectiveLimit <= 0) {
        const resetAt = currentTime + Math.max(0, effectiveWindowMs);
        return {
          result: {
            allowed: false,
            remaining: 0,
            resetAt: new Date(resetAt).toISOString(),
            total: effectiveLimit,
          },
        };
      }

      const refillRatePerMs = effectiveLimit / effectiveWindowMs;
      const state = parseState<TokenBucketState>(rawState, ({ tokens, lastRefill }) =>
        Number.isFinite(tokens) && tokens >= 0 && Number.isFinite(lastRefill)) ?? {
        tokens: effectiveLimit,
        lastRefill: currentTime,
      };

      const elapsed = Math.max(0, currentTime - state.lastRefill);
      const tokens = Math.min(effectiveLimit, state.tokens + elapsed * refillRatePerMs);
      const allowed = tokens >= 1;
      const nextTokens = allowed && commit ? tokens - 1 : tokens;
      const msUntilNextToken = nextTokens >= 1 ? 0 : Math.ceil((1 - nextTokens) / refillRatePerMs);
      const msUntilFull = Math.ceil((effectiveLimit - nextTokens) / refillRatePerMs);
      const resetAt = currentTime + msUntilNextToken;

      return {
        result: {
          allowed,
          remaining: Math.max(0, Math.floor(nextTokens)),
          resetAt: new Date(resetAt).toISOString(),
          total: effectiveLimit,
        },
        ...(commit
          ? {
              nextState: {
                tokens: nextTokens,
                lastRefill: currentTime,
                expiresAt: currentTime + Math.max(1, msUntilFull),
              },
              ttlMs: Math.max(1, msUntilFull),
            }
          : {}),
      };
    }

    if (cost > 1) validateWeightedLimit(effectiveLimit);
    const state = parseState<FixedWindowState>(rawState, ({ count, windowStart }) =>
      Number.isSafeInteger(count) && count >= 0 && isStart(windowStart)) ?? {
      count: 0,
      windowStart: currentTime,
    };
    const windowState =
      currentTime >= state.windowStart + effectiveWindowMs
        ? { count: 0, windowStart: currentTime }
        : { ...state };

    // At cost 1 a fractional limit rounds up. A higher cost must fit in full.
    const allowed = cost === 1
      ? windowState.count < effectiveLimit
      : cost <= effectiveLimit - windowState.count;
    if (allowed && commit) {
      windowState.count += cost;
    }

    const resetAt = windowState.windowStart + effectiveWindowMs;
    return {
      count: windowState.count,
      result: {
        allowed,
        remaining: Math.max(0, effectiveLimit - windowState.count),
        resetAt: new Date(resetAt).toISOString(),
        total: effectiveLimit,
      },
      // A denied cost above 1 does not write the count back, which could undo a
      // charge that another limiter instance made since the read.
      ...(commit && (allowed || cost === 1)
        ? {
            nextState: { ...windowState, expiresAt: resetAt },
            ttlMs: Math.max(1, resetAt - currentTime),
          }
        : {}),
    };
  }

  async function evaluateKey(
    key: string,
    currentTime: number,
    effectiveWindowMs: number,
    effectiveLimit: number,
    commit: boolean,
    cost = 1,
  ): Promise<Evaluation> {
    const evaluation = evaluateState(
      await fromStore(() => kv.get(key)),
      currentTime,
      effectiveWindowMs,
      effectiveLimit,
      commit,
      cost,
    );
    if (commit && evaluation.nextState !== undefined && evaluation.ttlMs !== undefined) {
      const { nextState, ttlMs } = evaluation;
      await fromStore(() => kv.set({
        key,
        value: JSON.stringify(nextState),
        ttlSeconds: Math.ceil(ttlMs / 1000),
      }));
    }
    return evaluation;
  }

  async function evaluateAtomicKey(
    key: string,
    currentTime: number,
    effectiveWindowMs: number,
    effectiveLimit: number,
    commit: boolean,
    cost = 1,
  ): Promise<Evaluation> {
    const store = atomic!;

    for (let attempt = 0; attempt < 16; attempt += 1) {
      const expected = await fromStore(() => store.get(key));
      const evaluation = evaluateState(
        expected,
        currentTime,
        effectiveWindowMs,
        effectiveLimit,
        commit,
        cost,
      );
      if (!commit || evaluation.nextState === undefined || evaluation.ttlMs === undefined) {
        return evaluation;
      }
      const { nextState, ttlMs } = evaluation;
      const result = await fromStore(() => store.compareAndSet({
        key,
        expected,
        value: JSON.stringify(nextState),
        ttlSeconds: Math.ceil(ttlMs / 1000),
      }));
      if (result.updated) {
        return evaluation;
      }
    }

    throw storeFailure(new Error('RATE_LIMIT_ATOMIC_CONTENTION'));
  }

  const reportingEnabled = observability !== undefined && nearLimitRatio !== undefined;

  async function reportNearLimit(
    { action, requestId }: RateLimitEventInput,
    { result: { allowed, total }, count }: Evaluation,
    durationMs: number,
    cost = 1,
  ): Promise<void> {
    if (!allowed || count === undefined || !observability || nearLimitRatio === undefined) return;
    const mark = threshold(total, nearLimitRatio);
    if (count - cost >= mark || count < mark) return;
    const event: RateLimitNearEvent = {
      domain: 'rate-limit',
      type: 'rate_limit.near',
      severity: 'warn',
      component,
      outcome: 'allowed',
      ...(requestId === undefined ? {} : { requestId }),
      metadata: {
        ...(action === undefined ? {} : { action }),
        limit: total,
        count,
        windowMs: epochAligned ? epochDuration(durationMs) : durationMs,
      },
    };
    try {
      await observability.events.emit(event);
    } catch {
      // The request is already counted; a failing receiver does not change its answer.
    }
  }

  // `resolveCost` has already refused a cost above 1 for the paths that cannot charge it.
  const evaluateConfiguredKey: typeof evaluateKey = epochAligned ? evaluateEpochKey : atomic ? evaluateAtomicKey : evaluateKey;

  return {
    async check(input: CheckLimitInput): Promise<RateLimitResult> {
      const cost = resolveCost(input.cost, unweightedPath);
      const receivedAt = epochAligned ? now() : undefined;
      const key = `${bucketPrefix(input.namespace)}${input.key}`;
      const durationMs = windowDuration(input.windowSeconds);
      const effectiveLimit = input.limit ?? maxRequests;
      const evaluate = async () => {
        const charge = await evaluateConfiguredKey(key, receivedAt ?? now(), durationMs, effectiveLimit, true, cost);
        // Start sending before releasing the decision, without waiting for the receiver.
        if (reportingEnabled) void reportNearLimit(input, charge, durationMs, cost);
        return charge.result;
      };
      if (compact && atomic && !reportingEnabled) return evaluate();
      const counterLock = lockKey(key, receivedAt ?? 0, durationMs);
      return compact && atomic ? trackAtomicCheck(counterLock, evaluate) : withKeyLock(counterLock, evaluate);
    },

    async checkMany(input: CheckManyLimitsInput): Promise<RateLimitManyResult> {
      resolveCost(input.cost, 'check-many');
      const prefix = bucketPrefix(input.namespace);
      const receivedAt = epochAligned ? now() : undefined;
      const uniqueKeys = [...new Set(input.keys)];
      const effectiveWindowMs = windowDuration(input.windowSeconds);
      const effectiveLimit = input.limit ?? maxRequests;
      const limits = uniqueKeys.map((key) => input.limitsByKey && Object.prototype.hasOwnProperty.call(input.limitsByKey, key) ? input.limitsByKey[key] ?? effectiveLimit : effectiveLimit);
      const namespacedKeys = uniqueKeys.map((key) => `${prefix}${key}`);

      if (uniqueKeys.length === 0) {
        return {
          allowed: true,
          remainingByKey: new Map(),
          resetAtByKey: new Map(),
          resetAt: new Date(receivedAt ?? now()).toISOString(),
          total: effectiveLimit,
        };
      }

      const lockKeys = namespacedKeys.map((key) => lockKey(key, receivedAt ?? 0, effectiveWindowMs));
      return withKeyLocks(lockKeys, async (): Promise<RateLimitManyResult> => {
        const currentTime = receivedAt ?? now();
        const committed: RateLimitResult[] = [];
        const preflight = await Promise.all(
          namespacedKeys.map(async (key, index) =>
            (await evaluateConfiguredKey(key, currentTime, effectiveWindowMs, limits[index], false)).result
          )
        );
        const blocked = preflight.filter((result) => !result.allowed);
        if (blocked.length > 0) {
          return {
            allowed: false,
            blockedKeys: uniqueKeys.filter((_key, index) => !preflight[index].allowed),
            remainingByKey: new Map(
              uniqueKeys.map((key, index) => [key, preflight[index].remaining])
            ),
            resetAtByKey: new Map(
              uniqueKeys.map((key, index) => [key, preflight[index].resetAt])
            ),
            resetAt: new Date(
              Math.max(...blocked.map((result) => Date.parse(result.resetAt)))
            ).toISOString(),
            total: effectiveLimit,
          };
        }

        for (let index = 0; index < namespacedKeys.length; index += 1) {
          const key = namespacedKeys[index];
          // Commit each key through the configured store. If a later commit
          // becomes blocked or fails, retain earlier quota charges (fail
          // closed) instead of restoring stale snapshots over concurrent work.
          const charge = await evaluateConfiguredKey(
            key,
            currentTime,
            effectiveWindowMs,
            limits[index],
            true,
          );
          // A later refusal or store failure does not undo this charge.
          if (reportingEnabled) void reportNearLimit(input, charge, effectiveWindowMs);
          const { result } = charge;
          committed.push(result);
          if (!result.allowed) {
            const actual = preflight.map((entry, entryIndex) => committed[entryIndex] ?? entry);
            const blockedActual = actual.filter((entry) => !entry.allowed);
            return {
              allowed: false,
              blockedKeys: uniqueKeys.filter((_key, index) => !actual[index].allowed),
              remainingByKey: new Map(
                uniqueKeys.map((entry, entryIndex) => [entry, actual[entryIndex].remaining])
              ),
              resetAtByKey: new Map(
                uniqueKeys.map((entry, entryIndex) => [entry, actual[entryIndex].resetAt])
              ),
              resetAt: new Date(
                Math.max(...blockedActual.map((entry) => Date.parse(entry.resetAt)))
              ).toISOString(),
              total: effectiveLimit,
            };
          }
        }

        return {
          allowed: true,
          remainingByKey: new Map(
            uniqueKeys.map((key, index) => [key, committed[index].remaining])
          ),
          resetAtByKey: new Map(
            uniqueKeys.map((key, index) => [key, committed[index].resetAt])
          ),
          resetAt: new Date(
            Math.min(...committed.map((result) => Date.parse(result.resetAt)))
          ).toISOString(),
          total: effectiveLimit,
        };
      });
    },

    async reset(target: string | ResetLimitInput, defaultWindowSeconds?: number): Promise<void> {
      const { key, namespace, windowSeconds = defaultWindowSeconds }: ResetLimitInput =
        typeof target === 'object' ? target : { key: target };
      const namespacedKey = `${bucketPrefix(namespace)}${key}`;
      if (typeof (atomicStore ?? persistence).delete !== 'function') {
        throw new Error('RATE_LIMIT_RESET_UNSUPPORTED');
      }
      const storageKey = epochAligned
        ? epochWindow(namespacedKey, now(), windowDuration(windowSeconds)).key
        : namespacedKey;
      await withKeyLock(compact ? storageKey : namespacedKey, async () => {
        await fromStore(() => (atomic ?? kv).delete(storageKey));
      });
    },
  };
}

export { createInMemoryKVStore };
