import { resolveCapabilities } from "@datafn/core";
import type { Adapter } from "@superfunctions/db";
import type { DatafnSchema } from "../../core-types.js";
import type { AuthzError } from "../../validation/authz.js";
import type { AccessLevel } from "../auth/access-resolver.js";
import { canGrantRelationAccess } from "./share.js";

type RelationOperation = "link" | "unlink" | "editJoinMetadata";

type RelationEndpoint = {
  resource: string;
  id: string;
  permissions: Readonly<Partial<Record<RelationOperation, boolean>>>;
};

type RelationGrantChange = {
  endpoint: "source" | "target";
  principalId: string;
  /** The proposed active grant level, or null for removal. */
  level: AccessLevel | null;
};

const denied: AuthzError = {
  ok: false,
  code: "FORBIDDEN",
  message: "Authorization denied",
  path: "relations",
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Decide one action on a resolved pair. The server supplies identity, endpoint
 * permissions for that identity and pair, and the complete planned grant changes.
 * Include every grant upsert, even if some other grant already covers its level:
 * a new inheritance path can outlive the existing grant.
 * A link upsert that also edits existing join metadata needs both decisions.
 * A link that also removes grants needs a separate unlink decision.
 * The executor must derive the plan, check both endpoints and all grant
 * authority, and apply the relation and grant writes in one transaction.
 * Serialize that transaction with every cooperating writer that can change
 * the relevant authorization or inherited grants, including revocation and
 * its derived-grant cleanup. Run all of those transactions at SERIALIZABLE
 * isolation or use a shared locking protocol that serializes those operations.
 * With locking, read current state under the relevant locks and hold the locks
 * through commit. Recompute the entire plan and recheck authority on retry.
 * DATA-73 owns executor adoption. DATA-74 covers writers outside this protocol.
 */
export async function decideRelationAuthorization(
  context: {
    db: Pick<Adapter, "capabilities" | "findOne" | "findMany">;
    schema: DatafnSchema;
    actorId: string | undefined;
    namespace: string;
    source: RelationEndpoint;
    target: RelationEndpoint;
  },
  input: {
    operation: RelationOperation;
    grantChanges: readonly RelationGrantChange[];
  },
): Promise<{ ok: true } | AuthzError> {
  const { db, schema, actorId, namespace, source, target } = context;
  const { operation, grantChanges } = input;
  if (
    !isNonEmptyString(actorId) || !isNonEmptyString(namespace) ||
    db.capabilities?.transactions?.supported !== true ||
    (operation !== "link" && operation !== "unlink" && operation !== "editJoinMetadata") ||
    !Array.isArray(grantChanges) ||
    (operation === "editJoinMetadata" && grantChanges.length > 0)
  ) {
    return { ...denied };
  }

  const sourceResource = schema.resources.find((resource) => resource.name === source?.resource);
  const targetResource = schema.resources.find((resource) => resource.name === target?.resource);
  if (
    !sourceResource || !isNonEmptyString(source?.id) || source.permissions?.[operation] !== true ||
    !targetResource || !isNonEmptyString(target?.id) || target.permissions?.[operation] !== true
  ) {
    return { ...denied };
  }

  for (const change of grantChanges as readonly RelationGrantChange[]) {
    if (
      (change?.endpoint !== "source" && change?.endpoint !== "target") ||
      !isNonEmptyString(change.principalId) || change.principalId !== change.principalId.trim()
    ) {
      return { ...denied };
    }
    const level = change.level;
    if (level === null) {
      if (operation !== "unlink") return { ...denied };
      continue;
    }

    if (operation !== "link" || (level !== "viewer" && level !== "editor" && level !== "owner")) {
      return { ...denied };
    }

    const endpoint = change.endpoint === "source" ? source : target;
    const resource = change.endpoint === "source" ? sourceResource : targetResource;
    if (!(await canGrantRelationAccess({
      db, namespace, actorId,
      resolvedCapabilities: resolveCapabilities(schema.capabilities, resource.capabilities),
      resource: endpoint.resource,
      id: endpoint.id,
      principalId: change.principalId,
      level,
    }))) {
      return { ...denied };
    }
  }

  return { ok: true };
}
