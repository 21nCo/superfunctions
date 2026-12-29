import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import type { Adapter, AtomicKVStoreAdapter } from '@superfunctions/db';
import { createMemoryAtomicKVStore } from '@superfunctions/db/adapters';
import { createRateLimiter, RateLimitStoreError, type RateLimitConfig, type RateLimiter } from './rate-limit.js';

type AtomicStore = AtomicKVStoreAdapter & Required<Pick<AtomicKVStoreAdapter, 'compareAndSet'>>;

const STATE = '{"count":0,"windowStart":0}';
const ANSWER_INVALID = 'RATE_LIMIT_STORE_ANSWER_INVALID';
const COUNTER_INVALID = 'RATE_LIMIT_ATOMIC_COUNTER_INVALID';

/** A working store in which one method gives `answer` instead. */
function answering(method: string, answer: unknown) {
  const call = vi.fn(async () => answer);
  const store = { ...createMemoryAtomicKVStore(() => 0), [method]: call } as unknown as AtomicStore;
  return { store, call };
}

const create = (config: Partial<RateLimitConfig>) =>
  createRateLimiter({ windowMs: 60_000, maxRequests: 10, now: () => 0, ...config });

const check = (limiter: RateLimiter) => limiter.check({ key: 'user' });
const checkCost = (limiter: RateLimiter) => limiter.check({ key: 'user', cost: 2 });
const checkMany = (limiter: RateLimiter) => limiter.checkMany({ keys: ['user'] });

/** The check fails like a store that throws: the typed error in strict mode, the bare one otherwise. */
async function expectStoreFailure(config: Partial<RateLimitConfig>, message: string, run: (limiter: RateLimiter) => Promise<unknown> = check) {
  const strict = await run(create({ ...config, strict: true })).catch((error: unknown) => error);
  expect(strict).toBeInstanceOf(RateLimitStoreError);
  expect(strict).toMatchObject({ code: 'RATE_LIMIT_STORE_FAILED', cause: { message } });
  await expect(run(create(config))).rejects.toMatchObject({ name: 'Error', message });
}

describe('compareAndSet', () => {
  it.each([
    { updated: 'false' }, { updated: 'true' }, { updated: 1 }, { updated: 0 }, { updated: null }, { updated: {} }, {},
    undefined, null, true, 'OK',
  ])('fails the check at once for the answer %j', async (answer) => {
    const { store, call } = answering('compareAndSet', answer);
    await expectStoreFailure({ atomicStore: store }, ANSWER_INVALID);
    expect(call).toHaveBeenCalledTimes(2); // one per mode, no retry
  });

  it.each([true, false])('admits on a real true and retries on a real false, strict %s', async (strict) => {
    const { store, call } = answering('compareAndSet', { updated: true });
    call.mockResolvedValueOnce({ updated: false });
    const read = vi.spyOn(store, 'get');
    expect(await check(create({ atomicStore: store, strict }))).toMatchObject({ allowed: true, remaining: 9 });
    expect([read.mock.calls.length, call.mock.calls.length]).toEqual([2, 2]);
  });
});

describe('get', () => {
  const answers = [undefined, false, 0, 5, Number.NaN, true, JSON.parse(STATE), [], [STATE], ['3'], new String(STATE)];

  it.each(answers)('fails the check for the answer %j', async (answer) => {
    const { store } = answering('get', answer);
    for (const algorithm of ['fixed-window', 'sliding-window', 'token-bucket'] as const) {
      await expectStoreFailure({ persistence: store, algorithm }, ANSWER_INVALID);
      await expectStoreFailure({ atomicStore: store, algorithm }, ANSWER_INVALID);
      await expectStoreFailure({ persistence: store, algorithm }, ANSWER_INVALID, checkMany);
    }
    await expectStoreFailure({ atomicStore: store, fixedWindowAlignment: 'epoch' }, ANSWER_INVALID, checkMany);
  });
});

describe('epoch counters', () => {
  const epoch = (store: AtomicStore) => ({ atomicStore: store, fixedWindowAlignment: 'epoch' as const });

  it.each([undefined, null, {}, 1, { value: '1' }, { value: true }, { value: null }, { value: [1] }, { value: Symbol('test') }])(
    'fails the check when incr answers %j', async (answer) => {
      await expectStoreFailure(epoch(answering('incr', answer).store), ANSWER_INVALID);
      await expectStoreFailure(epoch(answering('incr', answer).store), ANSWER_INVALID, checkMany);
    });

  it.each([
    [undefined, ANSWER_INVALID], [null, ANSWER_INVALID], [{ value: 2 }, ANSWER_INVALID],
    [{ applied: 'true', value: 2 }, ANSWER_INVALID], [{ applied: 'false', value: 2 }, ANSWER_INVALID],
    [{ applied: 1, value: 2 }, ANSWER_INVALID], [{ applied: 0, value: 2 }, ANSWER_INVALID],
    [{ applied: true }, ANSWER_INVALID], [{ applied: true, value: '2' }, ANSWER_INVALID],
    [{ applied: false, value: '10' }, ANSWER_INVALID], [{ applied: true, value: Symbol('test') }, ANSWER_INVALID],
    [{ applied: true, value: 1 }, COUNTER_INVALID],
  ])('fails the check when incrIfAtMost answers %j', async (answer, message) => {
    await expectStoreFailure(epoch(answering('incrIfAtMost', answer).store), message, checkCost);
  });
});

describe('a database adapter as persistence', () => {
  const adapter = (row: unknown) => {
    const calls = { findOne: vi.fn(async () => row), upsert: vi.fn(), delete: vi.fn() };
    return { calls, config: { persistence: { ...calls, create: vi.fn() } as unknown as Adapter } };
  };

  it.each([undefined, false, 0, '', 'row', [], {}, { value: undefined }, { value: null }, { value: JSON.parse(STATE) }])(
    'fails the check for the row %j', async (row) => {
      const { calls, config } = adapter(row);
      await expectStoreFailure(config, ANSWER_INVALID);
      expect(calls.upsert).not.toHaveBeenCalled();
    });

  it.each<[string, unknown]>([
    ['true', true], ['false', false], ['a bigint', 1n], ['NaN', Number.NaN], ['no text', ''], ['other text', 'soon'],
    ['an object', {}], ['an empty list', []], ['a list', [1]], ['no real date', new Date(Number.NaN)],
    ['an object labelled Date', { [Symbol.toStringTag]: 'Date', valueOf: () => 1 }],
  ])('fails the check for the expiry %s, and keeps the row', async (_name, expiresAt) => {
    const { calls, config } = adapter({ value: STATE, expiresAt });
    await expectStoreFailure(config, ANSWER_INVALID);
    expect([calls.delete.mock.calls.length, calls.upsert.mock.calls.length]).toEqual([0, 0]);
  });

  it.each([undefined, null, {}])('fails the check for an expired row with the value %j, and keeps the row', async (value) => {
    const { calls, config } = adapter({ value, expiresAt: new Date(-1_000) });
    await expectStoreFailure(config, ANSWER_INVALID);
    expect([calls.delete.mock.calls.length, calls.upsert.mock.calls.length]).toEqual([0, 0]);
  });

  it.each<[string, unknown]>([
    ['undefined', undefined], ['null', null], ['text', '1970-01-01T00:01:00.000Z'], ['a Date', new Date(60_000)],
    ['milliseconds', 60_000], ['0', 0], ['a Date of another realm', runInNewContext('new Date(60000)')],
    ['a labelled Date', Object.assign(new Date(60_000), { [Symbol.toStringTag]: 'Tagged' })],
  ])('counts on from a row with the expiry %s', async (_name, expiresAt) => {
    const { config } = adapter({ value: '{"count":3,"windowStart":0}', expiresAt });
    expect(await check(create({ ...config, strict: true }))).toMatchObject({ allowed: true, remaining: 6 });
  });

  it.each(['1969-12-31T23:59:59.000Z', new Date(-1_000), -1_000])('starts a new window after the expiry %j', async (expiresAt) => {
    const { calls, config } = adapter({ value: '{"count":10,"windowStart":0}', expiresAt });
    expect(await check(create({ ...config, strict: true }))).toMatchObject({ allowed: true, remaining: 9 });
    expect(calls.delete).toHaveBeenCalledTimes(1);
  });
});

it.each([undefined, 'throws'])('records a store call that fails with %s as failed', async (answer) => {
  const record = vi.fn();
  const { store, call } = answering('get', answer);
  if (answer === 'throws') call.mockRejectedValue(new Error('test failure'));
  await expect(check(create({ atomicStore: store, observability: { metrics: { record } } }))).rejects.toThrow();
  expect(record).toHaveBeenCalledTimes(1);
  expect(record).toHaveBeenCalledWith(expect.objectContaining({ operation: 'get', ok: false }));
});

describe('the stores of @superfunctions/db in this repository', () => {
  // Loaded by address: the package itself resolves to a published release here.
  // Without DynamoDB, whose SDK this package does not install: its adapter
  // returns only literal booleans, which the compiler checks.
  const load = (name: string) => import(/* @vite-ignore */ new URL(`../../db/src/adapters/${name}.ts`, import.meta.url).href);

  /** Each store over a backend that accepts the first write and refuses the second. */
  const stores: Array<[string, () => Promise<AtomicStore>]> = [
    ['memory', async () => (await load('memory/stores')).createMemoryAtomicKVStore()],
    ['sql-kv', async () => {
      const query = vi.fn().mockResolvedValueOnce([{ updated: '1', value: 'a' }]).mockResolvedValueOnce([{ updated: '0', value: 'a' }]);
      return (await load('sql-kv/index')).createSqlAtomicKVStore({ dialect: 'sqlite', query });
    }],
    ['redis', async () => {
      const sendCommand = vi.fn().mockResolvedValueOnce([1, null]).mockResolvedValueOnce([0, 'a']);
      return (await load('redis/index')).redisAtomicKVStore({ sendCommand });
    }],
    ['cloudflare-do', async () => {
      const { cloudflareDurableObjectAtomicKVStore, SuperfunctionsStoresDurableObject } = await load('cloudflare-do/index');
      const values = new Map<string, unknown>();
      const object = new SuperfunctionsStoresDurableObject({ storage: {
        get: async (key: string) => values.get(key),
        put: async (key: string, value: unknown) => { values.set(key, value); },
        delete: async (key: string) => values.delete(key),
      } });
      const stub = { fetch: (url: string, init: RequestInit) => object.fetch(new Request(url, init)) };
      return cloudflareDurableObjectAtomicKVStore({ idFromName: (name: string) => name, get: () => stub });
    }],
  ];

  it.each(stores)('%s answers a real true and a real false', async (_name, open) => {
    const store = await open();
    const write = async () => (await store.compareAndSet({ key: 'lease', expected: null, value: 'a' })).updated;
    expect([await write(), await write()]).toEqual([true, false]);
  });
});
