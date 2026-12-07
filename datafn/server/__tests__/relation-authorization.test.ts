import { memoryAdapter, kyselyAdapter } from "@superfunctions/db/adapters";
import type { Adapter } from "@superfunctions/db";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DatafnSchema } from "../src/core-types.js";
import { decideRelationAuthorization } from "../src/execution/mutation/relation-authorization.js";
import { getPermissionsTable } from "../src/execution/mutation/share.js";
import { seedFixture } from "./helpers/seed-fixture.js";

const namespace = "datafn";
const source = { resource: "collections", id: "test-collection" };
const target = { resource: "notes", id: "test-note" };
const permissionsTable = getPermissionsTable(target.resource);
const schema: DatafnSchema = {
  resources: [
    { name: source.resource, version: 1, fields: [] },
    {
      name: target.resource,
      version: 1,
      fields: [],
      capabilities: [{ shareable: {
        default: "private", levels: ["viewer", "editor"], crossNsShareable: false,
      } }],
    },
  ],
};

type DecisionContext = Parameters<typeof decideRelationAuthorization>[0];
type DecisionInput = Parameters<typeof decideRelationAuthorization>[1];
const alice = {
  actorId: "alice",
  source: { ...source, permissions: { link: true, unlink: true } },
  target: { ...target, permissions: { link: true, editJoinMetadata: true } },
};
const bob = {
  actorId: "bob",
  source: { ...source, permissions: { unlink: true, editJoinMetadata: true } },
  target: { ...target, permissions: { link: true, unlink: true, editJoinMetadata: true } },
};
const link = { operation: "link", grantChanges: [] } as const;
const expansion = { endpoint: "target", principalId: "datafn:reader", level: "viewer" } as const;
const linkWithExpansion: DecisionInput = { ...link, grantChanges: [expansion] };
const ownerGrant = {
  id: "test-note-owner", resourceType: target.resource, resourceNs: namespace, resourceId: target.id,
  principalId: "user:alice", level: "owner", grantKind: "record", revokedAt: null,
};

describe("relation authorization decisions", () => {
  let db: Adapter;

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

const postgresUrl = process.env.DATAFN_TEST_POSTGRES_URL;
it.skipIf(!postgresUrl)("reads grant authority in the supplied PostgreSQL transaction and after rollback", async () => {
  const run = `data72_${process.pid}_${Date.now()}`;
  const kysely = new Kysely({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: postgresUrl, max: 2 }) }),
  });
  const db = kyselyAdapter({ db: kysely, dialect: "postgres", schema: {
    [target.resource]: `${run}_notes`,
    [permissionsTable]: `${run}_grants`,
  } });

  try {
    await db.rawSql!.execute(`CREATE TABLE "${run}_notes" (id text PRIMARY KEY, "createdBy" text)`);
    await db.rawSql!.execute(`CREATE TABLE "${run}_grants" (
      id text PRIMARY KEY, "resourceType" text, "resourceNs" text, "resourceId" text,
      "principalId" text, level text, "grantKind" text, "revokedAt" bigint
    )`);
    await db.create({ model: target.resource, namespace, data: { id: target.id, createdBy: "bob" } });
    const request = { schema, namespace, ...alice };
    const aborted = new Error("abort test write");

    await expect(db.transaction(async (tx) => {
      await tx.create({ model: permissionsTable, namespace, data: ownerGrant });
      expect(await decideRelationAuthorization({ ...request, db: tx }, linkWithExpansion)).toEqual({ ok: true });
      throw aborted;
    }, { isolationLevel: "serializable" })).rejects.toThrow(aborted);

    const retried = await db.transaction((tx) =>
      decideRelationAuthorization({ ...request, db: tx }, linkWithExpansion), { isolationLevel: "serializable" });
    expect(retried).toMatchObject({ ok: false, code: "FORBIDDEN" });
  } finally {
    try {
      await db.rawSql!.execute(`DROP TABLE IF EXISTS "${run}_notes", "${run}_grants"`);
    } finally {
      await db.close();
    }
  }
}, 30_000);
