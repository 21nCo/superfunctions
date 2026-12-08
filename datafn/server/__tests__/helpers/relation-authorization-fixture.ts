import type { Adapter } from "@superfunctions/db";
import type { DatafnSchema } from "../../src/core-types.js";
import { getPermissionsTable } from "../../src/execution/mutation/share.js";

export const namespace = "datafn";
export const source = { resource: "collections", id: "test-collection" };
export const target = { resource: "notes", id: "test-note" };
export const permissionsTable = getPermissionsTable(target.resource);
export const schema: DatafnSchema = {
  resources: [
    { name: source.resource, version: 1, fields: [] },
    {
      name: target.resource,
      version: 1,
      fields: [],
      capabilities: ["audit", { shareable: {
        default: "private", levels: ["viewer", "editor"], crossNsShareable: false,
      } }],
    },
  ],
};

export const alice = {
  actorId: "alice",
  source: { ...source, permissions: { link: true, unlink: true, editJoinMetadata: true } },
  target: { ...target, permissions: { link: true, editJoinMetadata: true } },
};
export const link = { operation: "link", grantChanges: [] } as const;
export const expansion = { endpoint: "target", principalId: "datafn:reader", level: "viewer" } as const;
export const linkWithExpansion = { ...link, grantChanges: [expansion] };

export async function seedTargetNote(
  db: Pick<Adapter, "create">,
  options: { namespace: string; id: string },
): Promise<void> {
  await db.create({
    model: target.resource,
    namespace: options.namespace,
    data: { id: options.id, createdBy: "bob" },
  });
}

export async function seedOwnerGrant(
  db: Pick<Adapter, "create">,
  overrides: Partial<{
    resourceNs: string;
    resourceId: string | null;
    principalId: string;
    grantKind: string;
    revokedAt: number | null;
  }> = {},
): Promise<void> {
  const resourceNs = overrides.resourceNs ?? namespace;
  await db.create({
    model: permissionsTable,
    namespace: resourceNs,
    data: {
      id: "test-note-owner", resourceType: target.resource, resourceNs, resourceId: target.id,
      principalId: "user:alice", level: "owner", grantKind: "record", revokedAt: null,
      ...overrides,
    },
  });
}
