import { memoryAdapter } from "@superfunctions/db/adapters";
import type { Adapter } from "@superfunctions/db";
import { validateSchema } from "@datafn/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getLegacyPermissionsTable, setSpv2MigrationRuntimeConfig } from "../src/execution/migration/spv2.js";
import { decideRelationAuthorization } from "../src/execution/mutation/relation-authorization.js";
import { resolveAccessLevel } from "../src/validation/authz.js";
import {
  alice, expansion, link, linkWithExpansion, namespace, schema, seedOwnerGrant, source, target,
} from "./helpers/relation-authorization-fixture.js";
import { seedFixture } from "./helpers/seed-fixture.js";

type DecisionContext = Parameters<typeof decideRelationAuthorization>[0];
type DecisionInput = Parameters<typeof decideRelationAuthorization>[1];
const bob = {
  actorId: "bob",
  source: { ...source, permissions: { unlink: true, editJoinMetadata: true } },
  target: { ...target, permissions: { link: true, unlink: true } },
};

describe("relation authorization decisions", () => {
  let db: Adapter;

  async function expectAliceDecision(request: DecisionInput, allowed: boolean) {
    const result = await decideRelationAuthorization({ db, schema, namespace, ...alice }, request);
    expect(result.ok).toBe(allowed);
  }

  beforeAll(() => {
    expect(validateSchema(schema)).toMatchObject({ ok: true });
  });

  beforeEach(async () => {
    db = memoryAdapter();
    await seedFixture(db, {
      records: {
        [source.resource]: [{ id: source.id, createdBy: "alice" }],
        [target.resource]: [{ id: target.id, createdBy: "bob" }],
      },
    });
  });

  afterEach(async () => {
    setSpv2MigrationRuntimeConfig();
    await db.close();
  });

  it.each([
    ["alice", "link", true],
    ["bob", "link", false],
    ["alice", "unlink", false],
    ["bob", "unlink", true],
    ["alice", "editJoinMetadata", true],
    ["bob", "editJoinMetadata", false],
  ] as const)("%s has two endpoint permissions for %s: %s", async (actorId, operation, allowed) => {
    const endpoints = actorId === "alice" ? alice : bob;
    const result = await decideRelationAuthorization({ db, schema, namespace, ...endpoints }, {
      ...link, operation,
    });
    expect(result.ok).toBe(allowed);
  });

  it.each([
    ["a direct owner grant", {}, true],
    ["a direct resource-scope owner grant", { grantKind: "scope", resourceId: null }, true],
    ["a revoked grant", { revokedAt: 1 }, false],
    ["an inherited owner grant", { grantKind: "relation_inherited" }, false],
    ["ownership of a different note", { resourceId: "other-note" }, false],
  ] as const)("uses %s as destination grant authority only when applicable", async (_label, overrides, allowed) => {
    await seedOwnerGrant(db, overrides);
    const request = { ...linkWithExpansion, consent: true, grantAuthority: true, actorId: "bob" };
    await expectAliceDecision(request, allowed);
  });

  it.each([
    { readMode: "v1", canonical: true, legacy: false, allowed: false },
    { readMode: "v1", canonical: true, legacy: true, allowed: true },
    { readMode: "v1", canonical: false, legacy: true, allowed: false },
    { readMode: "dual", canonical: true, legacy: false, allowed: true },
  ] as const)("checks grant authority in $readMode mode (canonical: $canonical, legacy: $legacy)", async ({
    readMode, canonical, legacy, allowed,
  }) => {
    setSpv2MigrationRuntimeConfig({ readMode, writeMode: "dual" });
    if (canonical) {
      await seedOwnerGrant(db);
    }
    if (legacy) {
      await db.create({
        model: getLegacyPermissionsTable(target.resource),
        namespace,
        data: { id: "test-legacy-owner", resourceId: target.id, userId: alice.actorId, level: "owner" },
      });
    }
    await expectAliceDecision(linkWithExpansion, allowed);
  });

  const namespaceOwnerNoteId = "test-namespace-owner-note";
  it.each([
    ["no direct grant", null, false],
    ["a direct record grant", { grantKind: "record", resourceId: namespaceOwnerNoteId }, true],
    ["a direct scope grant", { grantKind: "scope", resourceId: null }, true],
  ] as const)("checks a namespace owner with %s in v1 read mode", async (_label, grant, allowed) => {
    const ownerNamespace = "user:alice";
    setSpv2MigrationRuntimeConfig({ readMode: "v1", writeMode: "dual" });
    await db.create({
      model: target.resource,
      namespace: ownerNamespace,
      data: { id: namespaceOwnerNoteId, createdBy: "bob" },
    });
    if (grant) {
      await seedOwnerGrant(db, { ...grant, resourceNs: ownerNamespace, principalId: ownerNamespace });
    }
    const result = await decideRelationAuthorization({
      db, schema, ...alice, namespace: ownerNamespace, target: { ...alice.target, id: namespaceOwnerNoteId },
    }, {
      ...link, grantChanges: [{ ...expansion, principalId: `${ownerNamespace}:reader` }],
    });
    expect(result.ok).toBe(allowed);
  });

  it.each(["v1", "dual"] as const)("handles a failed legacy read in %s mode", async (readMode) => {
    setSpv2MigrationRuntimeConfig({ readMode, writeMode: "dual" });
    await seedOwnerGrant(db);
    const failure = Object.assign(new Error("test serialization failure"), { code: "40001" });
    const readLegacy = vi.fn(() => { throw failure; });
    const failingDb: Adapter = {
      ...db,
      async findMany(params) {
        if (params.model === getLegacyPermissionsTable(target.resource)) return readLegacy();
        return db.findMany(params);
      },
    };

    const decision = decideRelationAuthorization({
      db: failingDb, schema, namespace, ...alice,
    }, linkWithExpansion);
    if (readMode === "v1") {
      await expect(decision).rejects.toBe(failure);
    } else {
      await expect(decision).resolves.toEqual({ ok: true });
      expect(readLegacy).not.toHaveBeenCalled();
    }
    await expect(resolveAccessLevel(
      failingDb, schema, target.resource, target.id, alice.actorId, namespace,
    )).resolves.toBe(readMode === "v1" ? null : "owner");
  });

  it.each([
    ["recipient", { ...expansion, principalId: "other:reader" }],
    ["level", { ...expansion, level: "owner" }],
    ["endpoint", { ...expansion, endpoint: "source" }],
  ] as const)("checks the %s of every proposed grant", async (_label, extraGrant) => {
    await seedOwnerGrant(db);
    const result = await decideRelationAuthorization({ db, schema, namespace, ...alice }, {
      ...linkWithExpansion, grantChanges: [expansion, extraGrant],
    });
    expect(result).toMatchObject({ ok: false, code: "FORBIDDEN" });
  });

  it.each([
    ["removal", null, true],
    ["expansion", expansion.level, false],
  ] as const)("checks unlink with grant %s", async (_label, level, allowed) => {
    const result = await decideRelationAuthorization({ db, schema, namespace, ...bob }, {
      operation: "unlink", grantChanges: [{ ...expansion, level }],
    });
    expect(result.ok).toBe(allowed);
  });

  it.each([
    ["absent actor", { actorId: undefined }, {}],
    ["unsupported transactions", { db: { capabilities: { transactions: { supported: false } } } }, {}],
    ["unknown action", {
      source: { ...source, permissions: { constructor: true } },
      target: { ...target, permissions: { constructor: true } },
    }, { operation: "constructor" }],
    ["omitted grant plan", {}, { grantChanges: undefined }],
    ["an expansion without an endpoint", {}, { grantChanges: [{ ...expansion, endpoint: undefined }] }],
    ["a grant removal bundled with metadata edits", {}, {
      operation: "editJoinMetadata", grantChanges: [{ ...expansion, level: null }],
    }],
  ] as const)("denies %s", async (_label, contextOverrides, inputOverrides) => {
    await seedOwnerGrant(db);
    const context = { db, schema, namespace, ...alice, ...contextOverrides };
    const result = await decideRelationAuthorization(context as DecisionContext, {
      ...link, ...inputOverrides,
    } as DecisionInput);
    expect(result).toMatchObject({ ok: false, code: "FORBIDDEN" });
  });
});
