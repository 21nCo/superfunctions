import { createMemoryAtomicKVStore } from "@superfunctions/db/adapters/memory";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AtomicRateLimiter, CacheRateLimiter, MemoryRateLimiter } from "../src/middleware/rate-limit.js";

describe("DataFn shared rate limiter", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("admits exactly the atomic budget across concurrent requests and limiter instances", async () => {
    const now = 60_100;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const store = createMemoryAtomicKVStore(() => now);
    const limiters = [new AtomicRateLimiter(store), new AtomicRateLimiter(store)];

    const results = await Promise.all(Array.from({ length: 20 }, (_, index) =>
      limiters[index % limiters.length].check("query:test-client", 5, 60),
    ));

    expect(results.filter(({ allowed }) => allowed)).toHaveLength(5);
    expect(await store.get("ratelimit:query:test-client:1")).toBe("20");
  });

  it.each([AtomicRateLimiter, CacheRateLimiter])("continues an existing numeric counter with %p", async (Limiter) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(119_999);
    const store = createMemoryAtomicKVStore();
    const key = "query:test-client";
    const persistedKey = `ratelimit:${key}:1`;
    await store.set({ key: persistedKey, value: "2", ttlSeconds: 60 });
    const limiter = new Limiter(store);

    expect(await limiter.check(key, 2, 60)).toEqual({ allowed: false, remaining: 0 });
    expect(await store.get(persistedKey)).toBe("3");

    clock.mockReturnValue(120_000);
    expect(await limiter.check(key, 2, 60)).toEqual({ allowed: true, remaining: 1 });
    expect(await store.get(`ratelimit:${key}:2`)).toBe("1");
  });

  it("lets a cache check in the new window proceed while the previous window is still waiting", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(119_999);
    const store = createMemoryAtomicKVStore();
    let release!: () => void;
    const pendingRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    const limiter = new CacheRateLimiter({
      ...store,
      async get(key) {
        if (key.endsWith(":1")) await pendingRead;
        return store.get(key);
      },
    });
    const previousWindow = limiter.check("query:test-client", 1, 60);

    try {
      clock.mockReturnValue(120_000);
      const result = await Promise.race([
        limiter.check("query:test-client", 1, 60),
        new Promise<void>((resolve) => setImmediate(() => resolve())),
      ]);
      expect(result).toEqual({ allowed: true, remaining: 0 });
    } finally {
      release();
      await previousWindow;
    }
  });

  it("keeps the local budget until a full window has elapsed since the first hit", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(59_999);
    const limiter = new MemoryRateLimiter();
    try {
      const key = "query:test-client";
      expect(await limiter.check(key, 1, 60)).toEqual({ allowed: true, remaining: 0 });
      clock.mockReturnValue(60_000);
      expect(await limiter.check(key, 1, 60)).toEqual({ allowed: false, remaining: 0 });
      clock.mockReturnValue(119_999);
      expect(await limiter.check(key, 1, 60)).toEqual({ allowed: true, remaining: 0 });
    } finally {
      limiter.destroy();
    }
  });

  it.each([undefined, 1])("counts with a cache whose get answers %p", async (answer) => {
    vi.spyOn(Date, "now").mockReturnValue(60_100);
    const set = vi.fn(async () => {});
    const limiter = new CacheRateLimiter({
      get: async () => answer as unknown as string | null,
      set,
      delete: async () => {},
    });
    const count = (answer ?? 0) + 1;

    expect(await limiter.check("query:test-client", 5, 60)).toEqual({ allowed: true, remaining: 5 - count });
    expect(set).toHaveBeenCalledWith({ key: "ratelimit:query:test-client:1", value: String(count), ttlSeconds: 60 });
  });

  it("admits every local request when the window has no duration", async () => {
    const limiter = new MemoryRateLimiter();
    try {
      for (let hit = 0; hit < 3; hit += 1) {
        expect(await limiter.check("query:test-client", 1, 0)).toEqual({ allowed: true, remaining: 0 });
      }
    } finally {
      limiter.destroy();
    }
  });
});
