import { expect } from "vitest";
import type { Adapter } from "@superfunctions/db";
import {
  classifyLegacyGrantIdentities,
  readLegacyGrantClassification,
  type ClassifyLegacyGrantIdentitiesOptions,
} from "../../src/execution/migration/grant-identity.js";
import { GLOBAL_PERMISSIONS_TABLE } from "../../src/execution/migration/spv2.js";

export const grantNamespace = "org:owner";
const recipient = { namespace: "org:recipient", principalId: "user:sam" };
type VerifyRecipients = NonNullable<ClassifyLegacyGrantIdentitiesOptions["verifyRecipients"]>;
type GrantRow = Parameters<VerifyRecipients>[0];

export function proveGrantRecipient(beforeProof?: (row: GrantRow) => void | Promise<void>): VerifyRecipients {
  return async (row) => {
    await beforeProof?.(row);
    return [recipient];
  };
}

export async function loadGrant(db: Adapter, id: string, namespace = grantNamespace): Promise<GrantRow> {
  const row = await db.findOne<GrantRow>({
    model: GLOBAL_PERMISSIONS_TABLE, namespace, where: [{ field: "id", operator: "eq", value: id }],
  });
  if (!row) throw new Error(`Missing fixture grant ${id}`);
  return row;
}

/** The dialect fixture seeds grants a and b, then applies the additive ALTER. */
export async function rehearseInterruptedGrantClassification({
  db, retryDb = db, editSecondGrant, editedFields, grantedAt,
}: {
  db: Adapter;
  retryDb?: Adapter;
  editSecondGrant: () => Promise<void>;
  editedFields: GrantRow;
  grantedAt: number;
}): Promise<void> {
  const namespace = grantNamespace;
  const proof = proveGrantRecipient();
  const qualified = (resourceId: string) => ({
    status: "qualified",
    identity: { recipient, scope: { resourceNs: namespace, resourceType: "notes", resourceId } },
  });
  const classify = (adapter: Adapter, verifyRecipients = proof, dryRun = false) =>
    classifyLegacyGrantIdentities(adapter, { namespace, verifyRecipients, dryRun });
  const read = async (adapter: Adapter, id: string) =>
    readLegacyGrantClassification(await loadGrant(adapter, id), namespace);

  expect((await classify(db, proof, true)).map(({ outcome }) => outcome)).toEqual(["planned", "planned"]);
  expect(await loadGrant(db, "a")).toMatchObject({ grantIdentity: null });
  await expect(classify(db, proveGrantRecipient((row) => {
    if (row.id === "b") throw new Error("interrupted");
    expect(row.grantedAt).toBe(grantedAt);
  }))).rejects.toThrow("interrupted");
  expect(await read(retryDb, "a")).toEqual(qualified("note-1"));

  expect(await classify(retryDb, proveGrantRecipient(async (row) => {
    if (row.id === "b") await editSecondGrant();
  }))).toEqual([
    { id: "a", status: "qualified", outcome: "unchanged" },
    { id: "b", outcome: "changed" },
  ]);
  expect(await loadGrant(db, "b")).toMatchObject({ ...editedFields, grantIdentity: null, grantedAt });
  expect(await classify(retryDb)).toEqual([
    { id: "a", status: "qualified", outcome: "unchanged" },
    { id: "b", status: "qualified", outcome: "written" },
  ]);
  expect(await read(db, "b")).toEqual(qualified("note-2"));
}
