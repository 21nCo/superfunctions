import { afterEach, describe, expect, it, vi } from "vitest";
import { AccessService, matchesPermission } from "../access.js";
import { MemoryAdapter } from "./memory-adapter.js";

describe("AccessService", () => {
  it("matches colon-delimited wildcards", () => {
    expect(matchesPermission("secfn:secrets:*", "secfn:secrets:rotate")).toBe(true);
    expect(matchesPermission("secfn:*:read", "secfn:secrets:read")).toBe(true);
    expect(matchesPermission("datafn:seed", "datafn:seed")).toBe(true);
    expect(matchesPermission("secfn:secrets:read", "secfn:service-tokens:read")).toBe(false);
  });

  it("honors tenant/resource filters and expired bindings", async () => {
    const access = new AccessService(new MemoryAdapter(), 0);
    const role = await access.createRole({
      name: "secret-admin",
      permissions: ["secfn:secrets:*"],
    });
    await access.assignRole({
      principalId: "user-1",
      roleId: role.id,
      tenantId: "tenant-a",
      resourceId: "secret:one",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await access.assignRole({
      principalId: "user-2",
      roleId: role.id,
      tenantId: "tenant-a",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });

    await expect(access.check({
      principalId: "user-1",
      action: "secfn:secrets:rotate",
      tenantId: "tenant-a",
      resourceId: "secret:one",
    })).resolves.toBe(true);
    await expect(access.check({
      principalId: "user-1",
      action: "secfn:secrets:rotate",
      tenantId: "tenant-b",
      resourceId: "secret:one",
    })).resolves.toBe(false);
    await expect(access.check({
      principalId: "user-2",
      action: "secfn:secrets:rotate",
      tenantId: "tenant-a",
    })).resolves.toBe(false);
  });

  it("rejects namespace bindings without a tenant and bounds the permission cache", async () => {
    const access = new AccessService(new MemoryAdapter(), 60_000, 2);
    const role = await access.createRole({ name: "reader", permissions: ["secret:read"] });
    await expect(access.assignRole({ principalId: "u", roleId: role.id, namespace: "workspace" }))
      .rejects.toThrow("tenantId");

    for (const principalId of ["a", "b", "c"]) {
      await access.check({ principalId, action: "secret:read" });
    }
    expect((access as unknown as { cache: Map<string, unknown> }).cache.size).toBeLessThanOrEqual(2);
  });
});

it("expires cached access at the binding boundary", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-09-13T12:00:00Z'));
    const access = new AccessService(new MemoryAdapter());
    const role = await access.createRole({name:'reader',permissions:['secrets:read']});
    await access.assignRole({principalId:'u',roleId:role.id,tenantId:'t',expiresAt:new Date(Date.now()+1000).toISOString()});
    const input = {principalId:'u',tenantId:'t',action:'secrets:read'};
    expect(await access.check(input)).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(await access.check(input)).toBe(false);
  } finally { vi.useRealTimers(); }
});

it("lists only unexpired permissions for the requested scope", async () => {
  const access = new AccessService(new MemoryAdapter());
  const role = await access.createRole({ name: "reader", permissions: ["secret:read"] });
  await access.assignRole({ principalId: "u", roleId: role.id, tenantId: "a", namespace: "n" });
  await access.assignRole({ principalId: "expired", roleId: role.id, expiresAt: new Date(0).toISOString() });
  expect(await access.getUserPermissions("u")).toEqual([]);
  expect(await access.getUserPermissions("u", { tenantId: "b", namespace: "n" })).toEqual([]);
  expect(await access.getUserPermissions("u", { tenantId: "a", namespace: "n" })).toEqual(["secret:read"]);
  expect(await access.getUserPermissions("expired")).toEqual([]);
});

describe("AccessService binding expiry during lookups", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("denies a binding that expires while its role is being looked up", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const db = new MemoryAdapter();
    const access = new AccessService(db, 0);
    const role = await access.createRole({
      name: "short-lived",
      permissions: ["secfn:secrets:*"],
    });
    await access.assignRole({
      principalId: "user-5",
      roleId: role.id,
      expiresAt: new Date(Date.now() + 1_000).toISOString(),
    });
    // A slow role lookup: the binding is live when check() starts and has
    // expired by the time the lookup returns.
    const findOne = db.findOne.bind(db);
    vi.spyOn(db, "findOne").mockImplementation(async (query) => {
      const row = await findOne(query);
      if (query.model === "secfn_roles") vi.advanceTimersByTime(1_001);
      return row;
    });

    await expect(access.check({ principalId: "user-5", action: "secfn:secrets:read" })).resolves.toBe(false);
  });

  it("drops permissions from a binding that expires while getUserPermissions loads roles", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const db = new MemoryAdapter();
    const access = new AccessService(db, 0);
    const base = await access.createRole({ name: "base", permissions: ["secfn:secrets:read"] });
    const elevated = await access.createRole({
      name: "elevated",
      permissions: ["secfn:secrets:rotate"],
      inherits: [base.id],
    });
    const auditor = await access.createRole({ name: "auditor", permissions: ["secfn:audit:read"] });
    await access.assignRole({
      principalId: "user-6",
      roleId: elevated.id,
      expiresAt: new Date(Date.now() + 1_000).toISOString(),
    });
    await access.assignRole({ principalId: "user-6", roleId: auditor.id });
    // The elevated binding is live when the call starts; it expires while its
    // inherited role loads, before the later (permanent) binding is resolved.
    const findOne = db.findOne.bind(db);
    vi.spyOn(db, "findOne").mockImplementation(async (query) => {
      const row = await findOne(query);
      const id = query.where?.[0]?.value;
      if (query.model === "secfn_roles" && id === base.id) vi.advanceTimersByTime(1_001);
      return row;
    });

    await expect(access.getUserPermissions("user-6")).resolves.toEqual(["secfn:audit:read"]);
  });
});
