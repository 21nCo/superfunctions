import { memoryAdapter } from "@superfunctions/db/adapters";
import type { Adapter } from "@superfunctions/db";
import { validateSchema } from "@datafn/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decideRelationAuthorization } from "../src/execution/mutation/relation-authorization.js";
import {
  alice, expansion, link, linkWithExpansion, namespace, ownerGrant, permissionsTable, schema, source, target,
} from "./helpers/relation-authorization-fixture.js";
import { seedFixture } from "./helpers/seed-fixture.js";

type DecisionContext = Parameters<typeof decideRelationAuthorization>[0];
type DecisionInput = Parameters<typeof decideRelationAuthorization>[1];
const bob = {
  actorId: "bob",
  source: { ...source, permissions: { unlink: true, editJoinMetadata: true } },
  target: { ...target, permissions: { link: true, unlink: true, editJoinMetadata: true } },
};

describe("relation authorization decisions", () => {
  let db: Adapter;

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
    await db.close();
  });

  it.each([
    ["alice", "link", true],
    ["bob", "link", false],
    ["alice", "unlink", false],
    ["bob", "unlink", true],
    ["alice", "editJoinMetadata", false],
    ["bob", "editJoinMetadata", true],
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
    await db.create({ model: permissionsTable, namespace, data: { ...ownerGrant, ...overrides } });
    const request = { ...linkWithExpansion, consent: true, grantAuthority: true, actorId: "bob" };
    const result = await decideRelationAuthorization({ db, schema, namespace, ...alice }, request);
    expect(result.ok).toBe(allowed);
  });

  it.each([
    ["recipient", { ...expansion, principalId: "other:reader" }],
    ["level", { ...expansion, level: "owner" }],
    ["endpoint", { ...expansion, endpoint: "source" }],
  ] as const)("checks the %s of every proposed grant", async (_label, extraGrant) => {
    await db.create({ model: permissionsTable, namespace, data: ownerGrant });
    const result = await decideRelationAuthorization({ db, schema, namespace, ...alice }, {
      ...linkWithExpansion, grantChanges: [expansion, extraGrant],
    });
    expect(result).toMatchObject({ ok: false, code: "FORBIDDEN" });
  });

  it("allows unlink to remove an inherited grant without granting access", async () => {
    const context = { db, schema, namespace, ...bob };
    const request = { operation: "unlink" } as const;
    expect(await decideRelationAuthorization(context, {
      ...request, grantChanges: [{ ...expansion, level: null }],
    })).toEqual({ ok: true });
    expect(await decideRelationAuthorization(context, {
      ...request, grantChanges: [expansion],
    })).toMatchObject({ ok: false, code: "FORBIDDEN" });
  });

  it.each([
    ["absent actor", { actorId: undefined }, {}],
    ["unsupported transactions", { db: { capabilities: { transactions: { supported: false } } } }, {}],
    ["unknown action", {}, { operation: "constructor" }],
    ["omitted grant plan", {}, { grantChanges: undefined }],
    ["malformed expansion", {}, { grantChanges: [{ ...expansion, level: undefined }] }],
    ["a grant bundled with metadata edits", bob, {
      operation: "editJoinMetadata", grantChanges: [expansion],
    }],
  ] as const)("denies %s", async (_label, contextOverrides, inputOverrides) => {
    const context = { db, schema, namespace, ...alice, ...contextOverrides };
    const result = await decideRelationAuthorization(context as DecisionContext, {
      ...link, ...inputOverrides,
    } as DecisionInput);
    expect(result).toMatchObject({ ok: false, code: "FORBIDDEN" });
  });
});
