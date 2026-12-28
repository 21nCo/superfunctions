import type { SecFnServer } from "@secfn/server";
import {
  AdminError,
  decodeAdminCursor,
  encodeAdminCursor,
  normalizeAdminPageLimit,
  type AdminOperationContext,
  type AdminOperationResult,
} from "@superfunctions/admin";
import type {
  AuditEventListInput,
  SecFnAdminOperationInputMap,
  SecFnAdminService,
  SecFnAdminServiceMethod,
  SecFnAdminOperationId,
} from "./index.js";

type JsonRecord = Record<string, unknown>;
type SecFnDomainRequest = {
  [K in SecFnAdminOperationId]: {
    operationId: K;
    input: SecFnAdminOperationInputMap[K];
    context: AdminOperationContext;
  }
}[SecFnAdminOperationId];
type ScopeRecord = {
  tenantId?: string;
  namespaceId?: string;
  namespace?: string;
  environmentId?: string;
  environment?: string;
};

export interface SecFnDomainScope extends ScopeRecord {
  tenantId: string;
}

export interface SecFnDomainAdminServiceOptions {
  /** Resolve the SecFn server configured for the active installation. */
  server(context: AdminOperationContext): SecFnServer | Promise<SecFnServer>;
  /** Map the authorized Super Console project scope to SecFn's tenant namespace. */
  scope(context: AdminOperationContext): SecFnDomainScope | Promise<SecFnDomainScope>;
}

function json(value: unknown, name = "input"): JsonRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AdminError("invalid_argument", `${name} must be an object.`);
  }
  return value as JsonRecord;
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new AdminError("invalid_argument", `${name} must be a non-empty string.`);
  }
  return value;
}

// A name the vault refuses when it is blank, checked before anything is created for it.
function nameText(value: unknown, name: string): string {
  const result = text(value, name);
  if (!result.trim()) throw new AdminError("invalid_argument", `${name} must not be blank.`);
  return result;
}

function optionalText(value: unknown, name: string): string | undefined {
  return value === undefined ? undefined : text(value, name);
}

function optionalNullableText(value: unknown, name: string): string | null | undefined {
  return value === null ? null : optionalText(value, name);
}

function actor(context: AdminOperationContext): string {
  return text(context.actor.id, "context.actor.id");
}

function item(value: object): AdminOperationResult<JsonRecord> {
  return { ok: true, data: { item: { ...value } } };
}

function list(values: readonly object[], nextCursor?: string): AdminOperationResult<JsonRecord> {
  return { ok: true, data: { items: values.map((value) => ({ ...value })), nextCursor: nextCursor ?? null } };
}

function paginatedList(
  values: readonly object[],
  input: JsonRecord,
  context: AdminOperationContext,
  resource: "namespaces" | "environments",
): AdminOperationResult<JsonRecord> {
  const limit = normalizeAdminPageLimit(input.limit);
  const search = optionalText(input.search, "search")?.toLowerCase() ?? null;
  const position = input.cursor === undefined
    ? { offset: 0, resource, search }
    : decodeAdminCursor<{ offset: number; resource: string; search: string | null }>(
      text(input.cursor, "cursor"),
      context.scope,
    );
  if (
    !Number.isInteger(position.offset)
    || position.offset < 0
    || position.resource !== resource
    || position.search !== search
  ) {
    throw new AdminError("invalid_argument", "The pagination cursor is invalid for this SecFn collection.");
  }
  const items = values.slice(position.offset, position.offset + limit);
  const nextOffset = position.offset + items.length;
  const nextCursor = nextOffset < values.length
    ? encodeAdminCursor(context.scope, { offset: nextOffset, resource, search })
    : null;
  return {
    ok: true,
    data: { items: items.map((value) => ({ ...value })), nextCursor },
    page: { nextCursor, hasMore: nextCursor !== null },
  };
}

function accepted(value?: object): AdminOperationResult<JsonRecord> {
  return { ok: true, data: { accepted: true, ...(value ? { item: { ...value } } : {}) } };
}

// Whether a secret or secret set lies in the (resolved) scope. IDs decide: a
// record without the ID of a bound dimension is not in that scope.
function belongsToScope(value: ScopeRecord, scope: SecFnDomainScope): boolean {
  if (value.tenantId !== scope.tenantId) return false;
  if (scope.namespaceId && value.namespaceId !== scope.namespaceId) return false;
  if (!scope.namespaceId && scope.namespace && value.namespace !== scope.namespace) return false;
  return !environmentBound(scope) || (Boolean(scope.environmentId) && value.environmentId === scope.environmentId);
}

// An environment record is its own identity. One without a namespace is
// inherited by every namespace of the tenant.
function environmentInScope(value: { id: string; tenantId?: string; namespaceId?: string }, scope: SecFnDomainScope): boolean {
  if (value.tenantId !== scope.tenantId) return false;
  if (namespaceBound(scope) && value.namespaceId && value.namespaceId !== scope.namespaceId) return false;
  return !environmentBound(scope) || value.id === scope.environmentId;
}

function assertScoped(value: ScopeRecord, scope: SecFnDomainScope, label: string): void {
  if (!belongsToScope(value, scope)) throw new AdminError("not_found", `${label} was not found in the active SecFn scope.`);
}

function scopeInput(scope: SecFnDomainScope): ScopeRecord {
  return {
    tenantId: scope.tenantId,
    namespaceId: scope.namespaceId,
    namespace: scope.namespace,
    environmentId: scope.environmentId,
    environment: scope.environment,
  };
}

// The page size of the vault's listNamespaces (secfn/server/src/vault.ts).
const NAMESPACE_LIST_LIMIT = 1000;

async function canonicalScope(server: SecFnServer, scope: SecFnDomainScope): Promise<SecFnDomainScope> {
  if (!scope.namespace && !scope.namespaceId) return scope;
  const listed = await server.vault.listNamespaces({ tenantId: scope.tenantId });
  // Some databases compare tenant IDs without case.
  const namespaces = listed.filter((value) => value.tenantId === scope.tenantId);
  // An explicit ID wins, then an exact slug; a label only counts when exactly
  // one namespace carries it.
  if (scope.namespaceId) {
    const byId = namespaces.find((value) => value.id === scope.namespaceId);
    if (!byId) throw new AdminError("not_found", "Namespace was not found in the active SecFn project.");
    return { ...scope, namespaceId: byId.id, namespace: byId.slug };
  }
  const bySlug = namespaces.find((value) => value.slug === scope.namespace);
  // The vault lists at most NAMESPACE_LIST_LIMIT namespaces, so in a fuller
  // tenant the exact slug may lie past the page: never fall back to a label
  // then, since it could name a sibling.
  if (!bySlug && listed.length >= NAMESPACE_LIST_LIMIT) {
    throw new AdminError("invalid_argument", "This SecFn project has too many namespaces to resolve a namespace by label; use its slug or ID.");
  }
  const byLabel = namespaces.filter((value) => value.label === scope.namespace);
  if (!bySlug && byLabel.length > 1) {
    throw new AdminError("invalid_argument", "Namespace label matches more than one namespace; use its slug or ID.");
  }
  const namespace = bySlug ?? byLabel[0];
  if (!namespace) return scope;
  return { ...scope, namespaceId: namespace.id, namespace: namespace.slug };
}

// Resolves an environment name to its ID: the bound namespace's own environment
// first, then the inherited one. A name that resolves to nothing keeps no ID,
// so it matches no record. An explicit ID wins over a name. Without a namespace
// binding only the inherited environment is meant, never the default namespace's
// own one: a host that wants that one binds the namespace too.
async function resolveEnvironment(server: SecFnServer, scope: SecFnDomainScope): Promise<SecFnDomainScope> {
  if (scope.environmentId) return { ...scope, environment: undefined };
  if (!scope.environment) return scope;
  const { tenantId, namespaceId, environment: name } = scope;
  const environment = await server.vault.lookupEnvironment({ tenantId, namespaceId, environment: name });
  return environment ? { ...scope, environmentId: environment.id, environment: environment.name } : scope;
}

// The IDs a rate-limit denial is filed under, found without creating anything:
// listNamespaces creates a default namespace in a tenant that has none. A
// namespace counts by its ID or exact slug, not by a label. When a bound one does
// not resolve, the denial has no IDs: its environment name could mean another one.
async function denialAuditScope(server: SecFnServer, scope: SecFnDomainScope) {
  const { tenantId, namespace } = scope;
  let namespaceId = scope.namespaceId || undefined;
  if (namespaceId) {
    // Refuses an ID that is not a namespace of this tenant.
    await server.vault.listSecrets({ tenantId, namespaceId, limit: 1 });
  } else if (namespace && CANONICAL_SLUG.test(namespace)) {
    ({ namespaceId } = await server.vault.lookupAuditScope({ tenantId, namespace }));
  }
  if (namespaceBound(scope) && !namespaceId) return {};
  const resolved = await resolveEnvironment(server, { ...scope, namespaceId });
  // An environment ID outside the caller's namespace would show the event to that environment's readers.
  const [environment] = resolved.environmentId ? await listScopedEnvironments(server, resolved) : [];
  return { namespaceId, environmentId: environment?.id };
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function mapDomainError(error: unknown): never {
  if (error instanceof AdminError) throw error;
  const candidate = error as { code?: string; message?: string; details?: unknown };
  const code = candidate?.code;
  const adminCode = code === "SECFN_NOT_FOUND"
    ? "not_found"
    : code === "SECFN_FORBIDDEN"
      ? "forbidden"
      : code === "SECFN_UNAUTHORIZED"
      ? "unauthenticated"
        : code === "SECFN_VALIDATION_FAILED" || code === "SECFN_CONFIG_INVALID"
          ? "invalid_argument"
          : "dependency_unavailable";
  throw new AdminError(adminCode, candidate?.message ?? "SecFn operation failed.", { details: candidate?.details });
}

// Whether a namespace is the one the (canonical) scope is bound to. A
// tenant-wide scope covers every namespace in the tenant, and one bound only to
// an environment covers none. Some databases compare tenant IDs without case, so
// the tenant is checked again. canonicalScope has
// already resolved a slug or label binding to the namespace's ID when that
// namespace exists; an unresolved binding still matches only its own slug.
function inBoundNamespace(value: { id: string; tenantId?: string; slug: string }, scope: SecFnDomainScope): boolean {
  if (value.tenantId !== scope.tenantId) return false;
  if (scope.namespaceId) return value.id === scope.namespaceId;
  if (scope.namespace) return value.slug === scope.namespace;
  return !environmentBound(scope);
}

// A slug the vault stores unchanged (its normalizeSlug leaves it as is).
const CANONICAL_SLUG = /^(?!-)[a-z0-9_-]+(?<!-)$/;

function namespaceBound(scope: SecFnDomainScope): boolean {
  return Boolean(scope.namespaceId || scope.namespace);
}

function environmentBound(scope: SecFnDomainScope): boolean {
  return Boolean(scope.environmentId || scope.environment);
}

// Whether the scope names an environment that does not exist. The vault would
// create it on a list, so callers return an empty list instead.
function environmentMissing(scope: SecFnDomainScope): boolean {
  return environmentBound(scope) && !scope.environmentId;
}

async function listScopedNamespaces(server: SecFnServer, scope: SecFnDomainScope) {
  // The vault provisions a default namespace for an empty tenant.
  if (environmentBound(scope) && !namespaceBound(scope)) return [];
  return (await server.vault.listNamespaces({ tenantId: scope.tenantId }))
    .filter((entry) => inBoundNamespace(entry, scope));
}

async function findScopedNamespace(server: SecFnServer, scope: SecFnDomainScope, id: string) {
  const value = (await listScopedNamespaces(server, scope)).find((entry) => entry.id === id);
  if (!value) throw new AdminError("not_found", "Namespace was not found in the active SecFn scope.");
  return value;
}

// The input scope for creating a secret or secret set: the environment that the
// caller's reads resolve to. Without a namespace binding the vault would prefer
// the default namespace's own environment of that name, which such a caller
// cannot read, so a missing one is created as the inherited environment first.
// Not on storage without transactions, where the vault refuses the create.
async function creationScope(server: SecFnServer, scope: SecFnDomainScope, createdBy: string): Promise<ScopeRecord> {
  const { tenantId, environment: name } = scope;
  if (namespaceBound(scope) || !environmentMissing(scope) || !name || !server.vault.supportsTransactions) return scopeInput(scope);
  const environment = await server.vault.provisionInheritedEnvironment({ tenantId, name, createdBy });
  return scopeInput({ ...scope, environmentId: environment.id, environment: environment.name });
}

async function listScopedEnvironments(server: SecFnServer, scope: SecFnDomainScope) {
  const { tenantId, namespaceId, namespace, environmentId } = scope;
  if (environmentBound(scope)) {
    const own = environmentId ? await server.vault.lookupEnvironment({ tenantId, environmentId }) : null;
    return own && environmentInScope(own, scope) ? [own] : [];
  }
  return (await server.vault.listEnvironments({ tenantId, namespaceId, namespace })).filter((value) => environmentInScope(value, scope));
}

async function findScopedEnvironment(server: SecFnServer, scope: SecFnDomainScope, id: string) {
  const value = (await listScopedEnvironments(server, scope)).find((entry) => entry.id === id);
  if (!value) throw new AdminError("not_found", "Environment was not found in the active SecFn scope.");
  return value;
}

async function findScopedSecret(server: SecFnServer, scope: SecFnDomainScope, id: string) {
  const value = await server.vault.getSecret(id);
  assertScoped(value, scope, "Secret");
  return value;
}

async function findScopedSet(server: SecFnServer, scope: SecFnDomainScope, id: string) {
  const value = await server.vault.getSecretSet(id);
  assertScoped(value, scope, "Secret set");
  return value;
}

function auditQuery(input: AuditEventListInput, scope: SecFnDomainScope) {
  return {
    tenantId: scope.tenantId,
    namespaceId: scope.namespaceId || undefined,
    environmentId: scope.environmentId || undefined,
    type: input.type,
    severity: input.severity,
    actorId: input.actorId,
    resolved: input.resolved,
    limit: input.limit,
  };
}

/**
 * Creates the SecFn admin service from SecFn's public server services. All ID
 * operations perform a scope membership check before mutation because Vault
 * ID lookups are intentionally low-level and not tenant-aware by themselves.
 */
// The IDs are filters of the store query, so siblings never fill the page. A
// server without those filters returns siblings, and a database that compares
// tenant IDs without case returns other tenants: such an answer is refused. An
// event stored without an ID stays visible to tenant-wide callers only;
// migration 0005 of @secfn/server fills in what older events can prove.
async function scopedAuditEvents(server: SecFnServer, input: AuditEventListInput, scope: SecFnDomainScope) {
  const events = await server.audit.queryEvents(auditQuery(input, scope));
  if (events.some((event) => event.tenantId !== scope.tenantId
    || (scope.namespaceId && event.namespaceId !== scope.namespaceId)
    || (scope.environmentId && event.environmentId !== scope.environmentId))) {
    throw new AdminError("dependency_unavailable", "The SecFn server returned audit events outside the requested scope. Update @secfn/server, and use a database that compares IDs exactly.");
  }
  return events;
}

const scanFindingFields = ["id", "ruleId", "ruleName", "severity", "message", "file", "line", "column", "redactedMatch", "fingerprint"] as const;

// Copies only the listed fields that are the finding's own visible ones, each
// read once. The context is fixed text, never read from the finding, so no
// scanned content can reach the response through it.
function scanFinding(value: unknown): JsonRecord {
  const finding = json(value, "scan finding");
  const output: JsonRecord = { context: "[REDACTED]" };
  for (const field of scanFindingFields) {
    if (!Object.prototype.propertyIsEnumerable.call(finding, field)) continue;
    const fieldValue = finding[field];
    const position = field === "line" || field === "column";
    if (typeof fieldValue === (position ? "number" : "string") || (position && fieldValue === null)) output[field] = fieldValue;
  }
  return output;
}

// An error raised while a finding is read can quote scanned text, so it is
// replaced by a fixed one.
function scanFindings(findings: readonly unknown[]): JsonRecord[] {
  try {
    return findings.map(scanFinding);
  } catch {
    throw new AdminError("internal", "The administration operation could not be completed.");
  }
}

export function createSecFnDomainAdminService(options: SecFnDomainAdminServiceOptions): SecFnAdminService {
  const execute = async (request: SecFnDomainRequest): Promise<AdminOperationResult<JsonRecord>> => {
      try {
        const input = json(request.input ?? {});
        const [server, requestedScope] = await Promise.all([options.server(request.context), options.scope(request.context)]);
        const scopedOperation = request.operationId === "secfn.namespaces.list"
          || request.operationId === "secfn.namespaces.update"
          || request.operationId.startsWith("secfn.environments.")
          || request.operationId.startsWith("secfn.secrets.")
          || request.operationId.startsWith("secfn.secret-sets.")
          || request.operationId.startsWith("secfn.secret-set-members.")
          || request.operationId === "secfn.audit-events.list";
        const namespaceScope = scopedOperation ? await canonicalScope(server, requestedScope) : requestedScope;
        const scope = scopedOperation && !request.operationId.startsWith("secfn.namespaces.")
          ? await resolveEnvironment(server, namespaceScope)
          : namespaceScope;
        const scoped = scopeInput(scope);
        const actorId = actor(request.context);

        switch (request.operationId) {
          case "secfn.namespaces.list": {
            let values = await listScopedNamespaces(server, scope);
            const search = optionalText(input.search, "search")?.toLowerCase();
            if (search) values = values.filter((value) => value.slug.toLowerCase().includes(search) || value.label.toLowerCase().includes(search));
            return paginatedList(values, input, request.context, "namespaces");
          }
          case "secfn.namespaces.create": {
            const slug = text(input.slug, "slug");
            const label = optionalText(input.label, "label");
            // A namespace-bound caller may only create the namespace it is
            // bound to, by its exact canonical slug, and may not give it a
            // different label: a label is also a binding, so it could capture
            // another caller's scope. The scope is not resolved for this
            // check, since listing an empty tenant provisions its default
            // namespace. A caller bound only to an environment creates none.
            if ((namespaceBound(scope) || environmentBound(scope)) && (
              scope.namespaceId
              || slug !== scope.namespace
              || !CANONICAL_SLUG.test(slug)
              || (label !== undefined && label !== slug)
            )) {
              throw new AdminError("forbidden", "A scoped caller can only create the namespace it is bound to, labelled with its slug.");
            }
            return accepted(await server.vault.createNamespace({
              tenantId: scope.tenantId,
              slug,
              label,
              description: optionalText(input.description, "description"),
              createdBy: actorId,
              metadata: input.metadata === undefined ? undefined : json(input.metadata, "metadata"),
            }));
          }
          case "secfn.namespaces.update": {
            const id = text(input.id, "id");
            const current = await findScopedNamespace(server, scope, id);
            // The slug and label are what a namespace binding resolves by, so
            // only a tenant-wide caller may change them.
            const slug = optionalText(input.slug, "slug");
            const label = optionalText(input.label, "label");
            const bound = namespaceBound(scope);
            if (bound && ((slug !== undefined && slug !== current.slug) || (label !== undefined && label !== current.label))) {
              throw new AdminError("forbidden", "Only a tenant-wide caller can rename a namespace.");
            }
            // A bound caller's unchanged slug or label is not written back, so
            // it cannot undo a concurrent tenant-wide rename.
            return accepted(await server.vault.updateNamespace(id, {
              slug: bound ? undefined : slug,
              label: bound ? undefined : label,
              description: optionalNullableText(input.description, "description"),
              metadata: input.metadata === null ? null : input.metadata === undefined ? undefined : json(input.metadata, "metadata"),
            }));
          }
          case "secfn.environments.list": {
            let values = await listScopedEnvironments(server, scope);
            const search = optionalText(input.search, "search")?.toLowerCase();
            if (search) values = values.filter((value) => value.name.toLowerCase().includes(search) || (value.description ?? "").toLowerCase().includes(search));
            return paginatedList(values, input, request.context, "environments");
          }
          case "secfn.environments.create": {
            const name = text(input.name, "name");
            // An environment-bound caller may only create the missing one its
            // name binding then resolves to. When that name already resolves,
            // possibly to an inherited environment, a new one would shadow it.
            if (environmentBound(scope) && !(environmentMissing(scope) && name === scope.environment)) {
              throw new AdminError("forbidden", "An environment-scoped caller can only create the missing environment it is bound to by name.");
            }
            return accepted(await server.vault.createEnvironment({
              tenantId: scope.tenantId,
              namespaceId: scope.namespaceId,
              namespace: scope.namespace,
              name,
              description: optionalText(input.description, "description"),
              createdBy: actorId,
              metadata: input.metadata === undefined ? undefined : json(input.metadata, "metadata"),
            }));
          }
          case "secfn.environments.update": {
            const id = text(input.id, "id");
            const current = await findScopedEnvironment(server, scope, id);
            if (namespaceBound(scope) && !current.namespaceId) {
              throw new AdminError("forbidden", "Only a caller without a namespace binding can change an inherited environment.");
            }
            // An environment binding can resolve by name, so a bound caller may
            // not rename: its name would then reach the inherited environment.
            const name = optionalText(input.name, "name");
            const bound = environmentBound(scope);
            if (bound && name !== undefined && name !== current.name) {
              throw new AdminError("forbidden", "An environment-scoped caller cannot rename an environment.");
            }
            return accepted(await server.vault.updateEnvironment(id, {
              name: bound ? undefined : name,
              description: optionalNullableText(input.description, "description"),
              metadata: input.metadata === null ? null : input.metadata === undefined ? undefined : json(input.metadata, "metadata"),
            }));
          }
          case "secfn.secrets.list": {
            if (environmentMissing(scope)) return list([]);
            const page = await server.vault.listSecrets({
              ...scoped,
              cursor: optionalText(input.cursor, "cursor"),
              limit: isNumber(input.limit) ? input.limit : undefined,
              search: optionalText(input.search, "search"),
              tag: optionalText(input.tag, "tag"),
            });
            return list(page.items.filter((value) => belongsToScope(value, scope)), page.nextCursor);
          }
          case "secfn.secrets.get": return item(await findScopedSecret(server, scope, text(input.id, "id")));
          case "secfn.secrets.create":
            return accepted(await server.vault.createSecret({
              key: nameText(input.key, "key"),
              value: text(input.value, "value"),
              description: optionalText(input.description, "description"),
              tags: input.tags as string[] | undefined,
              metadata: input.metadata === undefined ? undefined : json(input.metadata, "metadata"),
              createdBy: actorId,
              ...await creationScope(server, scope, actorId),
            }));
          case "secfn.secrets.update": {
            const id = text(input.id, "id");
            await findScopedSecret(server, scope, id);
            return accepted(await server.vault.updateSecret(id, {
              ...scoped,
              key: optionalText(input.key, "key"),
              description: optionalNullableText(input.description, "description"),
              tags: input.tags as string[] | undefined,
              actorId,
              requireRenameConfirmation: true,
            }));
          }
          case "secfn.secrets.rotate": {
            const id = text(input.id, "id");
            await findScopedSecret(server, scope, id);
            return accepted(await server.vault.rotateSecret(id, { value: text(input.value, "value"), actorId }));
          }
          case "secfn.secrets.revoke": {
            const id = text(input.id, "id");
            await findScopedSecret(server, scope, id);
            await server.vault.revokeSecret(id, actorId);
            return accepted();
          }
          case "secfn.secrets.delete": {
            const id = text(input.id, "id");
            await findScopedSecret(server, scope, id);
            await server.vault.deleteSecret(id, actorId);
            return accepted();
          }
          case "secfn.secret-sets.list": {
            if (environmentMissing(scope)) return list([]);
            const values = await server.vault.listSecretSets(scoped);
            return list(values.filter((value) => belongsToScope(value, scope)));
          }
          case "secfn.secret-sets.get": return item(await findScopedSet(server, scope, text(input.id, "id")));
          case "secfn.secret-sets.create":
            return accepted(await server.vault.createSecretSet({
              name: nameText(input.name, "name"),
              description: optionalText(input.description, "description"),
              members: input.members as Array<{ secretId: string; alias?: string }> | undefined,
              createdBy: actorId,
              ...await creationScope(server, scope, actorId),
            }));
          case "secfn.secret-sets.update": {
            const id = text(input.id, "id");
            await findScopedSet(server, scope, id);
            return accepted(await server.vault.updateSecretSet(id, { name: optionalText(input.name, "name"), description: optionalNullableText(input.description, "description"), actorId }));
          }
          case "secfn.secret-sets.delete": {
            const id = text(input.id, "id");
            await findScopedSet(server, scope, id);
            await server.vault.deleteSecretSet(id, actorId);
            return accepted();
          }
          case "secfn.secret-set-members.list": {
            const setId = text(input.setId, "setId");
            await findScopedSet(server, scope, setId);
            return list(await server.vault.listSecretSetMembers(setId));
          }
          case "secfn.secret-set-members.add": {
            const setId = text(input.setId, "setId");
            const secretId = text(input.secretId, "secretId");
            await Promise.all([findScopedSet(server, scope, setId), findScopedSecret(server, scope, secretId)]);
            return accepted(await server.vault.addSecretSetMember(setId, secretId, optionalText(input.alias, "alias")));
          }
          case "secfn.secret-set-members.update": {
            const setId = text(input.setId, "setId");
            const id = text(input.id, "id");
            await findScopedSet(server, scope, setId);
            const members = await server.vault.listSecretSetMembers(setId);
            if (!members.some((member) => member.id === id)) throw new AdminError("not_found", "Secret-set member was not found in the active scope.");
            if (input.secretId !== undefined) await findScopedSecret(server, scope, text(input.secretId, "secretId"));
            return accepted(await server.vault.updateSecretSetMember(id, { secretId: optionalText(input.secretId, "secretId"), alias: optionalNullableText(input.alias, "alias") }));
          }
          case "secfn.secret-set-members.remove": {
            const setId = text(input.setId, "setId");
            const id = text(input.id, "id");
            await findScopedSet(server, scope, setId);
            const members = await server.vault.listSecretSetMembers(setId);
            if (!members.some((member) => member.id === id)) throw new AdminError("not_found", "Secret-set member was not found in the active scope.");
            await server.vault.removeSecretSetMember(id);
            return accepted();
          }
          case "secfn.audit-events.list":
            // A binding without an ID has no events of its own.
            if ((namespaceBound(scope) && !scope.namespaceId) || environmentMissing(scope)) return list([]);
            return list(await scopedAuditEvents(server, input, scope));
          case "secfn.scanner.scan-content": {
            const findings = scanFindings(server.scanner.scanContent(text(input.content, "content"), { path: text(input.path, "path"), displayPath: optionalText(input.displayPath, "displayPath") }));
            return { ok: true, data: { accepted: true, findings, findingCount: findings.length } };
          }
          case "secfn.rate-limits.check": {
            // A check consumes quota, so it runs only under the authenticated actor's ID.
            // There is no trusted client address here, so no IP or endpoint quota is used.
            const userId = optionalText(input.userId, "userId");
            if (input.ip !== undefined) throw new AdminError("invalid_argument", "ip is not accepted: a rate-limit check covers only the authenticated actor.");
            if (userId !== undefined && userId !== actorId) throw new AdminError("forbidden", "A rate-limit check covers only the authenticated actor.");
            return item(await server.rateLimit.check({
              userId: actorId,
              endpoint: optionalText(input.endpoint, "endpoint"),
              tenantId: scope.tenantId,
              namespace: scope.namespace,
              auditScope: () => denialAuditScope(server, scope),
            }));
          }
          default:
            throw new AdminError("not_found", "Unsupported SecFn admin operation.");
        }
      } catch (error) {
        return mapDomainError(error);
      }
    };

  const operation = <K extends SecFnAdminOperationId>(operationId: K): SecFnAdminServiceMethod<K> =>
    async (input, context) => execute({ operationId, input, context } as SecFnDomainRequest);

  return {
    listNamespaces: operation("secfn.namespaces.list"),
    createNamespace: operation("secfn.namespaces.create"),
    updateNamespace: operation("secfn.namespaces.update"),
    listEnvironments: operation("secfn.environments.list"),
    createEnvironment: operation("secfn.environments.create"),
    updateEnvironment: operation("secfn.environments.update"),
    listSecrets: operation("secfn.secrets.list"),
    getSecret: operation("secfn.secrets.get"),
    createSecret: operation("secfn.secrets.create"),
    updateSecret: operation("secfn.secrets.update"),
    rotateSecret: operation("secfn.secrets.rotate"),
    revokeSecret: operation("secfn.secrets.revoke"),
    deleteSecret: operation("secfn.secrets.delete"),
    listSecretSets: operation("secfn.secret-sets.list"),
    getSecretSet: operation("secfn.secret-sets.get"),
    createSecretSet: operation("secfn.secret-sets.create"),
    updateSecretSet: operation("secfn.secret-sets.update"),
    deleteSecretSet: operation("secfn.secret-sets.delete"),
    listSecretSetMembers: operation("secfn.secret-set-members.list"),
    addSecretSetMember: operation("secfn.secret-set-members.add"),
    updateSecretSetMember: operation("secfn.secret-set-members.update"),
    removeSecretSetMember: operation("secfn.secret-set-members.remove"),
    listAuditEvents: operation("secfn.audit-events.list"),
    scanContent: operation("secfn.scanner.scan-content"),
    checkRateLimit: operation("secfn.rate-limits.check"),
  };
}

export function isSecFnAdminOperationId(value: string): value is SecFnAdminOperationId {
  return value.startsWith("secfn.");
}
