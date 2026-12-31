import { describe, expect, it, vi } from "vitest";
import type { Adapter } from "@superfunctions/db";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { createSecFnServer } from "../index.js";
import { MemoryAdapter, NullTenants } from "./memory-adapter.js";
import { auditCases, tenantCases } from "./request-scope-cases.js";

describe.each<[string, () => Adapter]>([
  ["returns null for a missing tenant", () => new NullTenants()],
  ["leaves a missing tenant out", () => new MemoryAdapter()],
  ["is the published in-memory adapter", () => memoryAdapter()],
])("a request, when the store %s", (_store, createDb) => {
  it.each([...tenantCases, ...auditCases])("%s", (_name, run) => run(createDb()));
});

it("reports a failed namespace lookup instead of an empty audit list", async () => {
  const db = new MemoryAdapter();
  const secfn = createSecFnServer({
    db, encryption: { masterKey: "test-master-key", keyId: "test" },
    context: { actorId: "operator", tenantId: "tenant-a", namespace: "team-a" }, authorize: async () => true,
  });
  const find = db.findMany.bind(db);
  vi.spyOn(db, "findMany").mockImplementation(async (params) => {
    if (params.model === "secfn_namespaces") throw new Error("lookup failed");
    return find(params);
  });
  expect((await secfn.router.handle(new Request("https://app.test/secfn/admin/audit-events"))).status).toBe(500);
});
