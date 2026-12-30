import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { maintainLease, normalizeLifetime } from "../lifetime.js";

describe("normalizeLifetime", () => {
  const limits = { maxLifeMs: 600_000 };
  const capable = { renew: true, persistent: true };

  it("defaults to a five-minute lease under the requested ceiling", () => {
    expect(normalizeLifetime({ maxLifeMs: limits.maxLifeMs }, limits, capable)).toEqual({
      lifetime: "lease", maxLifeMs: limits.maxLifeMs, leaseMs: 300_000,
    });
  });

  it.each([undefined, 60_000, 90_000])("caps the lease at the ceiling without requiring renewal (%s)", (leaseMs) => {
    expect(normalizeLifetime({ maxLifeMs: 60_000, leaseMs }, limits, {})).toEqual({
      lifetime: "lease", maxLifeMs: 60_000, leaseMs: 60_000,
    });
  });

  it("accepts a persistent deadline without a renewal duration", () => {
    expect(normalizeLifetime({ lifetime: "persistent", maxLifeMs: 60_000 }, limits, { persistent: true })).toEqual({
      lifetime: "persistent", maxLifeMs: 60_000,
    });
  });

  it.each([undefined, null, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "60000"])(
    "rejects invalid upper deadlines (%s)",
    (maxLifeMs) => {
      expect(() => normalizeLifetime({ maxLifeMs }, limits, capable))
        .toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    },
  );

  it.each([
    { lifetime: null },
    { lifetime: "permanent" },
    { leaseMs: 0 },
    { leaseMs: 0.5 },
    { leaseMs: Infinity },
    { leaseMs: "1000" },
    { lifetime: "persistent", leaseMs: 1000 },
  ])("rejects invalid lifetime choices (%j)", (input) => {
    expect(() => normalizeLifetime({ maxLifeMs: 60_000, ...input }, limits, capable))
      .toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it.each([
    { maxLifeMs: limits.maxLifeMs + 1 },
    { maxLifeMs: 60_000, leaseMs: 1000 },
    { maxLifeMs: 60_000, lifetime: "persistent" },
  ])("rejects unsupported lifetime choices (%j)", (input) => {
    expect(() => normalizeLifetime(input, limits, {}))
      .toThrow(expect.objectContaining({ code: "UNSUPPORTED" }));
  });
});

describe("maintainLease", () => {
  const initial = { expiresAt: 1200, leaseExpiresAt: 1090, leaseMs: 90 };

  function pendingRenewal() {
    let resolve!: (expiresAt: number) => void;
    const promise = new Promise<number>((done) => { resolve = done; });
    return { renew: vi.fn(() => promise), resolve };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renews after one third of the lease and ends at the absolute ceiling", async () => {
    const renew = vi.fn(async (through: number) => through);
    const { lost } = maintainLease({ ...initial, renew });

    await vi.advanceTimersByTimeAsync(29);
    expect(renew).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(renew).toHaveBeenLastCalledWith(1120);
    await vi.advanceTimersByTimeAsync(169);
    expect(renew.mock.calls).toEqual([[1120], [1150], [1180], [1200]]);
    expect(lost.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(lost.reason).toMatchObject({ code: "MACHINE_LOST" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([1050, 1100])("trusts the confirmed expiry %s when later renewal attempts fail", async (confirmed) => {
    const renew = vi.fn<(through: number) => Promise<number>>()
      .mockResolvedValueOnce(confirmed)
      .mockRejectedValue(new Error("test renewal failed"));
    const { lost } = maintainLease({ ...initial, renew });

    await vi.advanceTimersByTimeAsync(confirmed - 1000 - 1);
    expect(renew.mock.calls.length).toBeGreaterThan(1);
    expect(lost.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(lost.reason).toMatchObject({ code: "MACHINE_LOST" });
  });

  it("can recover from a failed renewal before the confirmed expiry", async () => {
    const renew = vi.fn(async (through: number) => through)
      .mockRejectedValueOnce(new Error("test renewal failed"));
    const lease = maintainLease({ ...initial, renew });

    await vi.advanceTimersByTimeAsync(90);
    expect(renew).toHaveBeenNthCalledWith(2, 1150);
    expect(lease.lost.aborted).toBe(false);
    lease.close();
  });

  it.each([1201, NaN])("disregards an invalid confirmed expiry (%s)", async (confirmed) => {
    const renew = vi.fn().mockResolvedValue(confirmed);
    const { lost } = maintainLease({ ...initial, renew });

    await vi.advanceTimersByTimeAsync(89);
    expect(renew.mock.calls.length).toBeGreaterThan(1);
    expect(lost.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(lost.reason).toMatchObject({ code: "MACHINE_LOST" });
  });

  it("expires while renewal is pending and disregards a late reply", async () => {
    const { renew, resolve } = pendingRenewal();
    const { lost } = maintainLease({ ...initial, renew });

    await vi.advanceTimersByTimeAsync(90);
    expect(lost.reason).toMatchObject({ code: "MACHINE_LOST" });
    resolve(1120);
    await vi.advanceTimersByTimeAsync(110);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("watches a lease that already reaches the ceiling without renewing", async () => {
    const renew = vi.fn<(through: number) => Promise<number>>();
    const { lost } = maintainLease({ ...initial, leaseExpiresAt: initial.expiresAt, renew });

    await vi.advanceTimersByTimeAsync(200);
    expect(renew).not.toHaveBeenCalled();
    expect(lost.reason).toMatchObject({ code: "MACHINE_LOST" });
  });

  it.each([1000, 1201, NaN])("rejects an expired or invalid initial deadline (%s)", (leaseExpiresAt) => {
    const renew = vi.fn<(through: number) => Promise<number>>();
    const { lost } = maintainLease({ ...initial, leaseExpiresAt, renew });

    expect(lost.reason).toMatchObject({ code: "MACHINE_LOST" });
    expect(renew).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("can close during renewal without rearming timers or signalling loss", async () => {
    const { renew, resolve } = pendingRenewal();
    const { lost, close } = maintainLease({ ...initial, renew });

    await vi.advanceTimersByTimeAsync(30);
    expect(renew).toHaveBeenCalledTimes(1);
    close();
    close();
    expect(vi.getTimerCount()).toBe(0);

    resolve(1120);
    await vi.advanceTimersByTimeAsync(200);
    expect(lost.aborted).toBe(false);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
