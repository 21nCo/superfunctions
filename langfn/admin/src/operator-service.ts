import type { CompletionResponse, LangFn, ProviderName } from "langfn";
import { AdminError, adminScopeRootId, type AdminOperationContext } from "@superfunctions/admin";

export interface LangFnOperatorScope {
  installationId: string;
  workspaceId: string;
  projectId: string;
  environmentId: string | null;
}
export interface LangFnPageInput { cursor?: string; limit?: number }

export interface LangFnProfileRecord {
  id: string;
  scope: LangFnOperatorScope;
  name: string;
  provider: ProviderName;
  model: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface LangFnPromptRecord {
  id: string;
  scope: LangFnOperatorScope;
  name: string;
  template: string;
  createdAt: string;
  updatedAt: string;
}
export interface LangFnTraceRecord {
  id: string;
  scope: LangFnOperatorScope;
  provider: string;
  model: string;
  kind: "completion" | "chat" | "stream" | "agent" | "workflow";
  status: "running" | "succeeded" | "failed";
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costTotal: number;
  currency: string;
  startedAt: string;
  endedAt: string | null;
}
export interface LangFnInvocationView {
  id: string;
  promptId: string;
  profileId: string;
  provider: string;
  model: string;
  traceId: string | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costTotal: number;
  currency: string;
  createdAt: string;
}

/** Durable configuration persistence boundary owned by LangFn. */
export interface LangFnOperatorStore {
  listProfiles(scope: LangFnOperatorScope): Promise<LangFnProfileRecord[]>;
  getProfile(scope: LangFnOperatorScope, id: string): Promise<LangFnProfileRecord | null>;
  putProfile(value: LangFnProfileRecord): Promise<void>;
  deleteProfile(scope: LangFnOperatorScope, id: string): Promise<boolean>;
  listPrompts(scope: LangFnOperatorScope): Promise<LangFnPromptRecord[]>;
  getPrompt(scope: LangFnOperatorScope, id: string): Promise<LangFnPromptRecord | null>;
  putPrompt(value: LangFnPromptRecord): Promise<void>;
  deletePrompt(scope: LangFnOperatorScope, id: string): Promise<boolean>;
}

/**
 * Scope-aware adapter over the application's real LangFn trace storage.
 * Prompt runs stamp traces with `langFnTraceOwner(scope)`; a reader must return
 * only traces owned by that value. `createLangFnTraceReader` does this.
 */
export interface LangFnTraceReader {
  /**
   * Read one bounded window of traces, newest first, that continues after
   * `window.after`, so traces written between page requests do not shift
   * later pages. A page holds at most `window.limit` items and `next` is the
   * position of its last item; a larger page, an empty one with a `next`, a
   * missing item, or a `next` equal to or newer than `after` or outside the last
   * item's `startedAt` millisecond fails the listing closed. Array readers of
   * every trace in the scope are still accepted and paged in memory by ID.
   */
  list(scope: LangFnOperatorScope, window: LangFnTraceWindow): Promise<LangFnTracePage | LangFnTraceRecord[]>;
  get(scope: LangFnOperatorScope, id: string): Promise<LangFnTraceRecord | null>;
}
/** Sort position of a stored trace (newest first: `createdAt` desc, then storage `id` desc; `id` defaults to the traceId). */
export interface LangFnTraceBoundary { createdAt: number; id: string }
/** `after` is the position of the last row the previous page read, or null for the first page. */
export interface LangFnTraceWindow { limit: number; after: LangFnTraceBoundary | null }
/** `next` is the position of the last row read when more rows follow, otherwise null. */
export interface LangFnTracePage { items: LangFnTraceRecord[]; next: LangFnTraceBoundary | null }

/**
 * Scope-aware trace store, such as LangFn's `observability.TraceStorage`: pass
 * the store configured as `observability.traceStorage` on the LangFn client.
 * Both bounded operations are required; a custom store must implement
 * `findMany` with `limit` and the keyset boundary `before` (rows that sort after
 * it, newest first) and `findOne(traceId, { tenantId })`. `findMany` must return
 * only rows of that `tenantId`, each with an epoch `createdAt` within
 * +/-`Number.MAX_SAFE_INTEGER` (see `langFnTraceEpoch`; any other value fails
 * the listing closed) and a unique storage key (see `langFnTraceStorageId`),
 * after `before`, ordered by `createdAt` desc, then storage key desc. The order
 * of storage keys that share a `createdAt` is the store's own (its database
 * collation) and is trusted. Listing fails closed on a row newer than the
 * boundary, the boundary row itself, a repeated row or a rising `createdAt`.
 */
export interface LangFnTraceSource {
  findMany(query: { tenantId: string; limit: number; before?: LangFnTraceBoundary }): Promise<readonly object[]>;
  findOne(traceId: string, scope: { tenantId: string }): Promise<object | null>;
}

/**
 * Trace ownership for an administration scope. LangFn stores `tenantId` from
 * request metadata on each trace and filters scoped trace queries by it, so
 * every scope part (installation, workspace, project, environment) takes part.
 */
export function langFnTraceOwner(scope: LangFnOperatorScope): { tenantId: string } {
  const parts = [scope.installationId, scope.workspaceId, scope.projectId, scope.environmentId];
  return { tenantId: `langfn-admin:${JSON.stringify(parts)}` };
}

const traceKinds: readonly LangFnTraceRecord["kind"][] = ["completion", "chat", "stream", "agent", "workflow"];

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
/**
 * Epoch milliseconds of a stored trace `createdAt`, or null. Accepts a number
 * (as `TraceStorage.saveTrace` stores it), a bigint (SQLite safe integers) or a
 * canonical decimal string, `String(Number(s)) === s` (the default PostgreSQL
 * bigint decoding), whose value lies within +/-`Number.MAX_SAFE_INTEGER`.
 * In that domain `String(epoch)` is exactly the value every driver binds, so a
 * cursor boundary never moves; any other value is rejected. Used for trace
 * views, sort positions and cursors alike, so every cursor round-trips.
 */
export function langFnTraceEpoch(value: unknown): number | null {
  let epoch: number;
  if (typeof value === "number") epoch = value;
  else if (typeof value === "bigint") epoch = Number(value);
  else if (typeof value === "string" && String(Number(value)) === value) epoch = Number(value);
  else return null;
  if (!Number.isFinite(epoch) || Math.abs(epoch) > Number.MAX_SAFE_INTEGER) return null;
  return epoch;
}
/** Storage key of a trace row as `TraceStorage` stores, orders and filters it: `id ?? traceId`. */
export function langFnTraceStorageId(row: object): string | null {
  const trace = row as Record<string, unknown>;
  const id = trace.id ?? trace.traceId;
  return typeof id === "string" ? id : null;
}
/** Token counts must be non-negative integers to satisfy the trace output schema. */
function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
function amount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function traceView(scope: LangFnOperatorScope, trace: Record<string, unknown>): LangFnTraceRecord | null {
  const id = text(trace.traceId);
  if (!id) return null;
  const usage = (trace.usage ?? {}) as Record<string, unknown>;
  const cost = (trace.cost ?? {}) as Record<string, unknown>;
  const kind = traceKinds.find((value) => value === trace.kind) ?? "completion";
  const epoch = langFnTraceEpoch(trace.createdAt);
  const created = epoch === null ? null : new Date(epoch);
  const createdAt = created && Number.isFinite(created.getTime()) ? created.toISOString() : null;
  return {
    id,
    scope,
    provider: text(trace.provider),
    model: text(trace.model),
    kind,
    status: trace.status === "error" ? "failed" : "succeeded",
    promptTokens: count(usage.prompt_tokens),
    completionTokens: count(usage.completion_tokens),
    totalTokens: count(usage.total_tokens),
    costTotal: amount(cost.total),
    currency: text(cost.currency) || "USD",
    startedAt: createdAt ?? new Date(0).toISOString(),
    endedAt: createdAt,
  };
}

/** Fail closed: project a row only when its stored owner is this exact scope. */
function ownedView(scope: LangFnOperatorScope, row: object | null): LangFnTraceRecord | null {
  if (!row) return null;
  const trace = row as Record<string, unknown>;
  return trace.tenantId === langFnTraceOwner(scope).tenantId ? traceView(scope, trace) : null;
}

/** Sort position of a raw stored row, or null when it has none (TraceStorage always stores one). */
function rowPosition(row: object): LangFnTraceBoundary | null {
  const createdAt = langFnTraceEpoch((row as Record<string, unknown>).createdAt);
  const id = langFnTraceStorageId(row);
  return createdAt !== null && id !== null ? { createdAt, id } : null;
}
/**
 * Collation-free continuation check: never newer than the previous position nor
 * that row again. The order of equal-`createdAt` keys is the store's collation.
 */
function continues(position: LangFnTraceBoundary, previous: LangFnTraceBoundary): boolean {
  return position.createdAt < previous.createdAt || (position.createdAt === previous.createdAt && position.id !== previous.id);
}

/**
 * Read traces written by admin prompt runs from the trace store configured on
 * the LangFn client. Lists read one window from storage; lookups read one row.
 */
export function createLangFnTraceReader(
  source: LangFnTraceSource,
): Omit<LangFnTraceReader, "list"> & { list(scope: LangFnOperatorScope, window: LangFnTraceWindow): Promise<LangFnTracePage> } {
  if (typeof source?.findMany !== "function" || typeof source.findOne !== "function") {
    throw new TypeError("createLangFnTraceReader requires a trace store with findMany and findOne, such as LangFn's observability.TraceStorage.");
  }
  return {
    async list(scope, window) {
      const { after } = window;
      const rows = await source.findMany({ ...langFnTraceOwner(scope), limit: window.limit + 1, ...(after ? { before: after } : {}) });
      const items: LangFnTraceRecord[] = [];
      let last: LangFnTraceBoundary | null = null;
      let previous = after;
      const key = (position: LangFnTraceBoundary) => `${position.createdAt}:${position.id}`;
      const read = new Set(after ? [key(after)] : []);
      // Fail closed on rows the source contract excludes instead of skipping them,
      // so pages never stall or repeat and a cursor only ever carries an owned row.
      for (const row of rows) {
        const view = ownedView(scope, row);
        if (!view) throw new AdminError("internal", "LangFn trace store returned a row outside the requested owner; findMany must filter by tenantId.");
        const position = rowPosition(row);
        if (!position) throw new AdminError("internal", "LangFn trace store returned a row without an epoch createdAt and storage id.");
        // Each row, the first one included, must continue from the one before it and never repeat.
        if ((previous && !continues(position, previous)) || read.has(key(position))) {
          throw new AdminError("internal", "LangFn trace store ignored the page boundary or order; findMany must honour `before`.");
        }
        previous = position;
        read.add(key(position));
        if (items.length < window.limit) {
          items.push(view);
          last = position;
        }
      }
      return { items, next: rows.length > window.limit ? last : null };
    },
    async get(scope, id) {
      const view = ownedView(scope, await source.findOne(id, langFnTraceOwner(scope)));
      return view?.id === id ? view : null;
    },
  };
}

function isScope(value: LangFnOperatorScope, scope: LangFnOperatorScope): boolean {
  return value.installationId === scope.installationId && value.workspaceId === scope.workspaceId
    && value.projectId === scope.projectId && (value.environmentId ?? null) === scope.environmentId;
}

/** Explicit in-memory implementation for tests and local development. */
export class MemoryLangFnOperatorStore implements LangFnOperatorStore {
  private readonly profiles = new Map<string, LangFnProfileRecord>();
  private readonly prompts = new Map<string, LangFnPromptRecord>();

  private key(scope: LangFnOperatorScope, id: string): string {
    return JSON.stringify([scope.installationId, scope.workspaceId, scope.projectId, scope.environmentId ?? null, id]);
  }
  private sameScope(left: LangFnOperatorScope, right: LangFnOperatorScope): boolean {
    return isScope(left, { ...right, environmentId: right.environmentId ?? null });
  }

  async listProfiles(scope: LangFnOperatorScope): Promise<LangFnProfileRecord[]> {
    return [...this.profiles.values()]
      .filter((value) => this.sameScope(value.scope, scope))
      .map((value) => structuredClone(value));
  }
  async getProfile(scope: LangFnOperatorScope, id: string): Promise<LangFnProfileRecord | null> {
    const value = this.profiles.get(this.key(scope, id));
    return value ? structuredClone(value) : null;
  }
  async putProfile(value: LangFnProfileRecord): Promise<void> {
    this.profiles.set(this.key(value.scope, value.id), structuredClone(value));
  }
  async deleteProfile(scope: LangFnOperatorScope, id: string): Promise<boolean> {
    return this.profiles.delete(this.key(scope, id));
  }
  async listPrompts(scope: LangFnOperatorScope): Promise<LangFnPromptRecord[]> {
    return [...this.prompts.values()]
      .filter((value) => this.sameScope(value.scope, scope))
      .map((value) => structuredClone(value));
  }
  async getPrompt(scope: LangFnOperatorScope, id: string): Promise<LangFnPromptRecord | null> {
    const value = this.prompts.get(this.key(scope, id));
    return value ? structuredClone(value) : null;
  }
  async putPrompt(value: LangFnPromptRecord): Promise<void> {
    this.prompts.set(this.key(value.scope, value.id), structuredClone(value));
  }
  async deletePrompt(scope: LangFnOperatorScope, id: string): Promise<boolean> {
    return this.prompts.delete(this.key(scope, id));
  }
}

export interface LangFnOperatorServiceOptions {
  store: LangFnOperatorStore;
  traces: LangFnTraceReader;
  /** Resolve an application-configured real LangFn client for the selected profile. */
  client(
    profile: LangFnProfileRecord,
    context: AdminOperationContext,
  ): Pick<LangFn, "complete"> | Promise<Pick<LangFn, "complete">>;
  now?: () => Date;
  createId?: () => string;
}

function requireScope(context: AdminOperationContext): LangFnOperatorScope {
  const { workspaceId, projectId, environmentId } = context.scope;
  const installationId = adminScopeRootId(context.scope);
  if (!installationId || !workspaceId || !projectId) {
    throw new AdminError(
      "invalid_argument",
      "LangFn administration requires installation, workspace, and project scope identifiers.",
    );
  }
  return { installationId, workspaceId, projectId, environmentId: environmentId ?? null };
}

function pageWindow(input: LangFnPageInput) {
  const requested = input.limit ?? 50;
  if (!Number.isFinite(requested)) throw new AdminError("invalid_argument", "LangFn page limit is invalid.");
  // Whole rows only, so every emitted cursor is an integer the next request accepts.
  const limit = Math.min(Math.max(Math.floor(requested), 1), 100);
  const offset = input.cursor === undefined ? 0 : Number(input.cursor);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new AdminError("invalid_argument", "LangFn cursor is invalid.");
  }
  return { offset, limit };
}

function encodeTraceCursor(boundary: LangFnTraceBoundary): string {
  return `t:${String(boundary.createdAt)}:${boundary.id}`;
}
/** Accept only cursors `encodeTraceCursor` emits: `t:<createdAt>:<storage id>`; the id may be empty, as TraceStorage may store it. */
function decodeTraceCursor(cursor: string): LangFnTraceBoundary {
  const split = cursor.indexOf(":", 2);
  const createdAt = split > 2 ? langFnTraceEpoch(cursor.slice(2, split)) : null;
  if (createdAt === null) throw new AdminError("invalid_argument", "LangFn cursor is invalid.");
  return { createdAt, id: cursor.slice(split + 1) };
}

/** UTF-16 code-unit order, independent of the host locale. */
function codeUnitCompare(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function page<T extends { id: string }>(items: T[], input: LangFnPageInput) {
  const { offset, limit } = pageWindow(input);
  const ordered = [...items].sort((left, right) => codeUnitCompare(left.id, right.id));
  const values = ordered.slice(offset, offset + limit);
  const next = offset + values.length;
  return { items: values, nextCursor: next < ordered.length ? String(next) : null };
}

function required(value: string, label: string): string {
  if (!value.trim()) throw new AdminError("invalid_argument", `${label} is required.`);
  return value;
}

function renderPrompt(template: string, variables: Record<string, string>): string {
  const missing = new Set<string>();
  const output = template.replace(/{{\s*([A-Za-z0-9_.-]+)\s*}}/g, (_match, name: string) => {
    const value = variables[name];
    if (value === undefined) {
      missing.add(name);
      return "";
    }
    return value;
  });
  if (missing.size > 0) {
    throw new AdminError("invalid_argument", `Missing prompt variables: ${[...missing].sort(codeUnitCompare).join(", ")}.`);
  }
  return output;
}

function invocationView(
  input: { id: string; promptId: string; profile: LangFnProfileRecord; response: CompletionResponse; createdAt: string },
): LangFnInvocationView {
  return {
    id: input.id,
    promptId: input.promptId,
    profileId: input.profile.id,
    provider: input.profile.provider,
    model: input.profile.model,
    traceId: input.response.traceId ?? input.response.trace_id ?? null,
    promptTokens: input.response.usage?.prompt_tokens ?? 0,
    completionTokens: input.response.usage?.completion_tokens ?? 0,
    totalTokens: input.response.usage?.total_tokens ?? 0,
    costTotal: input.response.cost?.total ?? 0,
    currency: input.response.cost?.currency ?? "USD",
    createdAt: input.createdAt,
  };
}

export function createLangFnOperatorService(options: LangFnOperatorServiceOptions) {
  const now = () => (options.now?.() ?? new Date()).toISOString();
  const createId = options.createId ?? (() => crypto.randomUUID());
  return {
    async listProfiles(input: LangFnPageInput, context: AdminOperationContext) {
      return page(await options.store.listProfiles(requireScope(context)), input);
    },
    async getProfile(input: { id: string }, context: AdminOperationContext) {
      const value = await options.store.getProfile(requireScope(context), input.id);
      if (!value) throw new AdminError("not_found", "LangFn model profile was not found.");
      return { item: value };
    },
    async upsertProfile(
      input: { id: string; name: string; provider: ProviderName; model: string; enabled?: boolean },
      context: AdminOperationContext,
    ) {
      const scope = requireScope(context);
      const previous = await options.store.getProfile(scope, input.id);
      const updatedAt = now();
      const value: LangFnProfileRecord = {
        id: required(input.id, "id"),
        scope,
        name: required(input.name, "name"),
        provider: input.provider,
        model: required(input.model, "model"),
        enabled: input.enabled ?? true,
        createdAt: previous?.createdAt ?? updatedAt,
        updatedAt,
      };
      await options.store.putProfile(value);
      return { accepted: true as const, item: value };
    },
    async deleteProfile(input: { id: string }, context: AdminOperationContext) {
      if (!await options.store.deleteProfile(requireScope(context), input.id)) {
        throw new AdminError("not_found", "LangFn model profile was not found.");
      }
      return { accepted: true as const };
    },
    async listPrompts(input: LangFnPageInput, context: AdminOperationContext) {
      return page(await options.store.listPrompts(requireScope(context)), input);
    },
    async getPrompt(input: { id: string }, context: AdminOperationContext) {
      const value = await options.store.getPrompt(requireScope(context), input.id);
      if (!value) throw new AdminError("not_found", "LangFn prompt was not found.");
      return { item: value };
    },
    async upsertPrompt(
      input: { id: string; name: string; template: string },
      context: AdminOperationContext,
    ) {
      const scope = requireScope(context);
      const previous = await options.store.getPrompt(scope, input.id);
      const updatedAt = now();
      const value: LangFnPromptRecord = {
        id: required(input.id, "id"),
        scope,
        name: required(input.name, "name"),
        template: required(input.template, "template"),
        createdAt: previous?.createdAt ?? updatedAt,
        updatedAt,
      };
      await options.store.putPrompt(value);
      return { accepted: true as const, item: value };
    },
    async deletePrompt(input: { id: string }, context: AdminOperationContext) {
      if (!await options.store.deletePrompt(requireScope(context), input.id)) {
        throw new AdminError("not_found", "LangFn prompt was not found.");
      }
      return { accepted: true as const };
    },
    async runPrompt(
      input: { promptId: string; profileId: string; variables?: Record<string, string> },
      context: AdminOperationContext,
    ) {
      const scope = requireScope(context);
      const [prompt, profile] = await Promise.all([
        options.store.getPrompt(scope, input.promptId),
        options.store.getProfile(scope, input.profileId),
      ]);
      // A run must only use records of the requested scope; it stamps traces with that scope's owner.
      if (!prompt || !isScope(prompt.scope, scope)) throw new AdminError("not_found", "LangFn prompt was not found.");
      if (!profile || !isScope(profile.scope, scope)) throw new AdminError("not_found", "LangFn model profile was not found.");
      if (!profile.enabled) throw new AdminError("precondition_failed", "LangFn model profile is disabled.");
      const rendered = renderPrompt(prompt.template, input.variables ?? {});
      const response = await (await options.client(profile, context)).complete(rendered, {
        metadata: {
          ...langFnTraceOwner(scope),
          adminRequestId: context.requestId,
          promptId: prompt.id,
          profileId: profile.id,
          projectId: scope.projectId,
        },
      });
      return {
        accepted: true as const,
        item: invocationView({ id: createId(), promptId: prompt.id, profile, response, createdAt: now() }),
      };
    },
    async listTraces(input: LangFnPageInput, context: AdminOperationContext) {
      const scope = requireScope(context);
      // Bounded readers page by trace position ("t:" cursors); array readers keep integer offsets.
      const after = input.cursor?.startsWith("t:") ? decodeTraceCursor(input.cursor) : null;
      const { limit } = pageWindow(after ? { limit: input.limit } : input);
      const result = await options.traces.list(scope, { limit, after: after && { ...after } });
      if (Array.isArray(result)) return page(result, input);
      if (!("next" in result)) throw new AdminError("internal", "LangFn trace reader must return { items, next } or an array.");
      if (input.cursor !== undefined && !after) throw new AdminError("invalid_argument", "LangFn cursor is invalid.");
      const { next } = result;
      // An oversized page would skip the rows past `limit`: the next cursor starts after them.
      // Check and return one detached snapshot by index, so neither a custom iterator nor later buffer reuse changes it.
      const returned: unknown = result.items;
      if (!Array.isArray(returned)) throw new AdminError("internal", "LangFn trace reader returned a page without an items array.");
      const size = returned.length;
      if (size > limit || (size === 0 && next)) {
        throw new AdminError("internal", "LangFn trace reader returned more items than the requested limit, or a next position after no items.");
      }
      const items = Array.from({ length: size }, (_, index) => returned[index] as LangFnTraceRecord | undefined);
      if (items.includes(undefined)) throw new AdminError("internal", "LangFn trace reader returned a page with a missing item.");
      // Emit only cursors the next request accepts.
      const createdAt = next ? langFnTraceEpoch(next.createdAt) : null;
      if (next && (createdAt === null || typeof next.id !== "string")) {
        throw new AdminError("internal", "LangFn trace reader returned a page position without a safe epoch createdAt and string id.");
      }
      const at = next ? new Date(createdAt!).getTime() : Number.NaN; // NaN when a Date cannot hold the epoch
      const lastAt = Date.parse(String((items[size - 1] as Partial<LangFnTraceRecord> | null)?.startedAt));
      if (next && ((after && !continues({ createdAt: createdAt!, id: next.id }, after)) || (Number.isFinite(at) && lastAt !== at))) {
        throw new AdminError("internal", "LangFn trace reader returned a next position that is not its last item after the requested one.");
      }
      return { items: items as LangFnTraceRecord[], nextCursor: next ? encodeTraceCursor({ createdAt: createdAt!, id: next.id }) : null };
    },
    async getTrace(input: { id: string }, context: AdminOperationContext) {
      const value = await options.traces.get(requireScope(context), input.id);
      if (!value) throw new AdminError("not_found", "LangFn trace was not found.");
      return { item: value };
    },
  };
}

export type LangFnOperatorService = ReturnType<typeof createLangFnOperatorService>;
