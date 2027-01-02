/**
 * DataFn Server Factory
 * Creates a Router with datafn endpoints
 */

import type { DatafnError, DatafnHookContext, RetentionConfig, RateLimitConfig, ObservabilityConfig } from "./core-types.js";
import { invalidCombinedRead, withQueryRuleBody } from "./plugins/run-hooks.js";
import type {
  DatafnPlugin,
  DatafnRelationSchema,
  DatafnResourceSchema,
  DatafnSchema,
} from "@datafn/core/types";
import type { SearchProvider } from "./search-provider.js";
import { isKvModel, kvKeyIds, kvAccessDenied, type DatafnKvKeyAllowlist, type KvKeyAccess } from "./kv-key-access.js";
import { parseDatafnRequest, collectStructuralResourceSelectors, validateSchema, ensureBuiltinKv, KV_RESOURCE_NAME, ensureBuiltinTemporal, isNamespaced } from "@datafn/core";
import {
  createObservabilityMiddleware,
  createRouter,
  executeMiddlewareChain,
  type Router,
  type Route,
  type RouteHandler,
} from "@superfunctions/http";
import type { Adapter, RowLevelNamespaceConfig, RuntimeStores } from "@superfunctions/db";
import { instrumentAdapter, instrumentKVStore, wrapWithRowLevelNamespace } from "@superfunctions/db";
import type { RateLimitEventInput } from "@superfunctions/middleware/rate-limit";
import { normalizeObservability, type ObservabilityInput, type ObservationLogger } from "@superfunctions/observability";
import type { SequenceStore, SequenceStorePolicy } from "./execution/sync/sequence-store.js";
import { createSequenceStore } from "./execution/sync/sequence-store.js";
import { createStatusHandler } from "./routes/status.js";
import { createQueryHandler, type PostWriteReadProbe } from "./routes/query.js";
import {
  configureRevisions,
  revisionsEnabled,
  type DatafnRevisionsConfig,
} from "./execution/revisions.js";
import { createMutationHandler } from "./routes/mutation.js";
import { createTransactHandler } from "./routes/transact.js";
import {
  createCloneHandler,
  createPullHandler,
  createPushHandler,
  createReconcileHandler,
} from "./routes/sync.js";
import type { PostWriteRowReader } from "./execution/sync/push.js";
import { createSeedHandler } from "./routes/seed.js";
import { createSearchHandler } from "./routes/search.js";
import { executeCrossResourceSearch } from "./execution/search/cross-resource.js";
import {
  executeDbNativeCrossResourceSearch,
  hasDbNativeSearchSupport,
  NO_PROVIDER_NATIVE_UNSUPPORTED_MESSAGE,
} from "./execution/search/native-fallback.js";
import { DbIdempotencyStore } from "./execution/idempotency-db.js";
import { ChangeTrackingService, type ChangeNotificationTarget } from "./execution/sync/change-tracking.js";
import { errorResponse, errorToEnvelope } from "./http/errors.js";
import { createRestRoutes, sanitizePathSegment } from "./routes/rest.js";
import { checkPayloadLimit, readLimitedBody } from "./http/middleware.js";
import { parseJsonBody } from "./http/json.js";
import { WebSocketManager, type WebSocketClient, type WsAuthContext } from "./ws.js";
import type { WsManagerConfig } from "./ws.js";
import {
  AtomicRateLimiter,
  CacheRateLimiter,
  MemoryRateLimiter,
  createRateLimitMiddleware,
  type NearLimitOptions,
} from "./middleware/rate-limit.js";
import { createTimingEmitter, type TimingEmitter } from "./middleware/timing.js";
import { createDefaultLogger, type DatafnLogger } from "./logger.js";
import { DatafnExecutionError } from "./execution/errors.js";
import { DatafnExecutorError, type DatafnExecutor } from "./executor.js";
import {
  setSpv2MigrationRuntimeConfig,
  type Spv2MigrationRuntimeConfig,
} from "./execution/migration/spv2.js";
import {
  isPublicLinkErase,
  PUBLIC_LINK_RESOLVE_PATH,
  preparePublicLinkResolveRequest,
  publicLinkResolveBodyMiddleware,
  type DatafnPublicLinksPlugin,
} from "./plugins/public-links.js";
import { getDatafnMultiRegionRuntimeConfig } from "./plugins/multi-region.js";
import { assertCommitEventsSchema, getDatafnCommitEventsConfig } from "./execution/commit-events.js";
import {
  assertErasableNamespace,
  DatafnNamespaceEraseError,
  eraseDatafnNamespace,
  type DatafnNamespaceEraseHook,
  type DatafnNamespaceEraseOptions,
  type DatafnNamespaceEraseResult,
} from "./namespace-erase.js";
import { enableNamespaceEraseFence } from "./namespace-erase-state.js";
import {
  DATAFN_ROUTING_ASSERTION_HEADER,
  DatafnRoutingError,
  prepareDatafnRoutingRequest,
  type PreparedDatafnRoutingRequest,
  validateDatafnPlacement,
} from "./multi-region-routing.js";
import type {
  DataFnAction,
  DataFnAuthorizationDeniedMetadata,
  DataFnEvent,
  DataFnPayloadRejectedMetadata,
  DataFnRateLimitedMetadata,
  DataFnRequestEventMetadata,
  DataFnRequestFailedMetadata,
} from "./events.js";
import {
  drainPermissionDirectoryOutbox,
  ensurePermissionDirectoryOutbox,
} from "./execution/mutation/permission-directory-outbox.js";

type IndexConfig = { search?: readonly string[] };

/** Per-request data available to DataFn route response hooks. */
export interface DatafnRouteHookInput<TContext = any> {
  action: DataFnAction;
  request: Request;
  context: TContext & { parsedBody?: unknown };
  payload: unknown;
  response: Response;
}

/** Transforms a DataFn HTTP response after route execution. */
export type DatafnRouteResponseHook<TContext = any> = (
  input: DatafnRouteHookInput<TContext>,
) => Response | Promise<Response>;

/** Header tuple entries accepted by DataFn route header hooks. */
export type DatafnRouteHeaderEntries = [string, string][];

/** Header input accepted by DataFn route header hooks. */
export type DatafnRouteHeaderInput = Headers | Record<string, string> | DatafnRouteHeaderEntries;

/** Static or computed response headers applied after DataFn route hooks. */
export type DatafnRouteHeaders<TContext = any> =
  | DatafnRouteHeaderInput
  | ((
    input: DatafnRouteHookInput<TContext>,
  ) => DatafnRouteHeaderInput | null | undefined | Promise<DatafnRouteHeaderInput | null | undefined>);

/** Route lifecycle hooks for framework-level DataFn HTTP behavior. */
export interface DatafnRouteHooks<TContext = any> {
  afterResponse?: DatafnRouteResponseHook<TContext> | readonly DatafnRouteResponseHook<TContext>[];
  headers?: DatafnRouteHeaders<TContext>;
}

export type DatafnPluginRoutePlacementResult = string | Response;

/**
 * Placement declaration required for custom plugin routes in regional-cell
 * mode. Returning a Response lets authentication/not-found handling stop
 * before any regional database access.
 */
export interface DatafnPluginRoutePlacement<TContext = any> {
  resolveNamespace(
    request: Request,
    context: TContext,
  ): DatafnPluginRoutePlacementResult | Promise<DatafnPluginRoutePlacementResult>;
  /** Transfers validated resolver state from the body-safe clone to the handler request. */
  bindHandlerRequest?(
    placementRequest: Request,
    handlerRequest: Request,
    context: TContext,
  ): void | Promise<void>;
}

export type DatafnComposableRoute<TContext = any> = Route<TContext> & {
  meta?: Route<TContext>["meta"] & {
    datafnPlacement?: "none" | DatafnPluginRoutePlacement<TContext>;
  };
};

/** Data provided to server plugins before a DataFn action is authorized and executed. */
export interface DatafnPluginAuthorizationInput<TContext = any> {
  action: DataFnAction;
  request: Request;
  context: TContext & { parsedBody?: unknown };
  payload: unknown;
}

/** Server plugin authorization decisions are fail-closed only when false or an error is returned. */
export type DatafnPluginAuthorizationResult = boolean | void;

export type DatafnServerComposablePlugin = DatafnPlugin & {
  internalResources?: readonly string[];
  modelName?: string;
  withSchema?: (schema: DatafnSchema) => DatafnSchema;
  permissionDirectoryRuntime?: import("./plugins/multi-region.js").DatafnMultiRegionRuntimeConfig;
  eraseNamespace?: DatafnNamespaceEraseHook;
  routes?: (input: {
    database: Adapter;
    crossNamespaceDatabase?: Adapter;
    schema: DatafnSchema;
    maxPayloadBytes?: number;
  }) => DatafnComposableRoute[];
  authorize?: (
    input: DatafnPluginAuthorizationInput,
  ) => Promise<DatafnPluginAuthorizationResult> | DatafnPluginAuthorizationResult;
  /** Transforms the result list of a nonempty combined query after its per-read hooks. */
  afterQueryList?: (
    ctx: DatafnHookContext,
    queries: readonly unknown[],
    results: unknown,
  ) => Promise<unknown> | unknown;
};

function isIndexConfig(value: unknown): value is IndexConfig {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function excludeInternalResources(
  schema: DatafnSchema,
  internalResourceNames: ReadonlySet<string>,
): DatafnSchema {
  if (internalResourceNames.size === 0) {
    return schema;
  }
  return {
    ...schema,
    resources: schema.resources.filter((resource) => !internalResourceNames.has(resource.name)),
    relations: (schema.relations ?? []).filter(
      (relation) => !relationReferencesInternalResource(relation, internalResourceNames),
    ),
  };
}

function relationReferencesInternalResource(
  relation: DatafnRelationSchema,
  internalResourceNames: ReadonlySet<string>,
): boolean {
  return [
    ...normalizeResourceEndpoint(relation.from),
    ...normalizeResourceEndpoint(relation.to),
  ].some((resource) => internalResourceNames.has(resource));
}

function normalizeResourceEndpoint(endpoint: string | readonly string[]): string[] {
  return typeof endpoint === "string" ? [endpoint] : [...endpoint];
}

function normalizePluginAuthorizationError(
  error: unknown,
  pluginName: string,
): { code: "FORBIDDEN"; message: string; details: Record<string, unknown> } {
  if (error && typeof error === "object") {
    const candidate = error as Record<string, unknown>;
    return {
      code: "FORBIDDEN",
      message: typeof candidate.message === "string" ? candidate.message : "Authorization denied",
      details: {
        path:
          candidate.details &&
          typeof candidate.details === "object" &&
          !Array.isArray(candidate.details) &&
          typeof (candidate.details as Record<string, unknown>).path === "string"
            ? String((candidate.details as Record<string, unknown>).path)
            : "$",
        plugin: pluginName,
      },
    };
  }
  return {
    code: "FORBIDDEN",
    message: "Authorization denied",
    details: { path: "$", plugin: pluginName },
  };
}

/** true retains resource-level access. An allowlist further restricts KV. */
export type DatafnAuthorizationResult = boolean | { kvKeys: DatafnKvKeyAllowlist };

/**
 * Runtime configuration for a DataFn HTTP server.
 */
export interface DatafnServerConfig<TContext = any> {
  /**
   * Attest that the configured storage compares KV IDs exactly, including
   * writes, uniqueness and historical change identities. Enable only after
   * verifying its adapter, column type and collation. Without this, scoped
   * KV writes and KV cursor notifications are disabled, and pulls omit KV.
   */
  databaseSupportsExactKvIds?: true;

  /** DataFn schema used to validate resources, relations, fields, permissions, and generated routes at startup. */
  schema: DatafnSchema;

  /** Database adapter used for resource persistence, query execution, mutations, sync change logs, and internal tables. */
  database?: Adapter;

  /** @deprecated Use `database`. Retained for compatibility with the original DataFn server API. */
  db?: Adapter;

  /** Runtime plugins that extend schema, add internal resources, register routes, or provide DataFn capabilities. */
  plugins?: DatafnServerComposablePlugin[];

  /** Public-link plugin instance used to register share-link routes and resolve link principals. */
  publicLinks?: DatafnPublicLinksPlugin;

  /** Authorizes each DataFn action after context creation and before route execution. */
  authorize?: (
    ctx: TContext & { parsedBody?: unknown },
    action:
      | "status"
      | "query"
      | "mutation"
      | "transact"
      | "seed"
      | "clone"
      | "pull"
      | "push"
      | "reconcile"
      | "search",
    payload: unknown,
  ) => Promise<DatafnAuthorizationResult> | DatafnAuthorizationResult;

  /** Static context or request-scoped context factory passed to authorization, namespace resolution, route handlers, and hooks. */
  context?: TContext | ((request: Request) => Promise<TContext> | TContext);

  /** Request, query, mutation, and validation limits enforced by DataFn routes. */
  limits?: {
    /** Maximum number of records a query may request unless a route applies a stricter limit. */
    maxLimit?: number;
    /** Maximum number of steps accepted in a single transact request. */
    maxTransactSteps?: number;
    /** Maximum request body size in bytes before DataFn rejects the payload. */
    maxPayloadBytes?: number;
    /** Maximum number of changes returned by a pull request. Default: 1000. */
    maxPullLimit?: number;
    /** Maximum number of select tokens accepted per query. Default: 50. */
    maxSelectTokens?: number;
    /** Maximum number of filter keys accepted at each nesting level. Default: 20. */
    maxFilterKeysPerLevel?: number;
    /** Maximum number of sort fields accepted by a query. Default: 10. */
    maxSortFields?: number;
    /** Maximum number of aggregate expressions accepted by a query. Default: 20. */
    maxAggregations?: number;
    /** Maximum resource or relation ID length accepted by routes. Default: 255. */
    maxIdLength?: number;
    /** Maximum number of items accepted by query, mutation, and push batch endpoints. Default: 500. */
    maxBatchSize?: number;
    /** Maximum number of concurrent query executions allowed inside a batch request. Default: 20. */
    maxBatchQueryConcurrency?: number;
  };

  /**
   * Enables detailed validation errors with field names and schema details.
   * Defaults to true outside production and generic errors in production.
   */
  debug?: boolean;

  /**
   * Allows actions on resources that do not define authorization policies.
   * When false, policy-less resources return FORBIDDEN.
   */
  allowUnknownResources?: boolean;

  /** Clock source used by server routes, sync, and retention logic; primarily useful for tests. */
  getServerTime?: () => number;

  /**
   * Enables REST wrappers around DataFn resources.
   * Adds GET, POST, PATCH, and DELETE routes under /datafn/resources/:resource.
   */
  rest?: boolean;

  /**
   * Resolves per-request namespace isolation and actor attribution.
   * Without this, all data uses the default "datafn" namespace.
   *
   * @example
   * ```typescript
   * namespaceProvider: {
   *   getNamespace: (ctx) => ns(ctx.orgId, ctx.userId),
   *   getActorId: (ctx) => ctx.userId,
   * }
   * ```
   */
  namespaceProvider?: {
    /** Returns the namespace that scopes all resource, relation, sync, and search operations for the request. */
    getNamespace: (ctx: TContext) => string | Promise<string>;
    /** Returns the actor ID used for audit attribution and sync metadata, separate from namespace isolation. */
    getActorId?: (ctx: TContext) => string | undefined | Promise<string | undefined>;
  };

  /** Runtime cache and atomic stores used for rate limiting, sync coordination, and optional server state. */
  stores?: RuntimeStores;

  /** Sequence-store policy used by sync to allocate and persist server sequence numbers. */
  serverSeq?: SequenceStorePolicy;

  /**
   * Row-level namespace isolation configuration.
   * Pass false to disable database-level namespace wrapping, or an object to configure row-level scoping.
   */
  rowLevelNamespace?: false | RowLevelNamespaceConfig;

  /** Retention policy for __datafn_changes and __datafn_idempotency internal tables. */
  retention?: RetentionConfig;

  /**
   * Mutation receipt options.
   *
   * `legacyTransition` carries receipts written by `@datafn/server` 0.2.x
   * across an upgrade: until `until` (an ISO date or timestamp, exclusive), a
   * retried mutation that finds no receipt for its namespace and actor
   * consults the 0.2.x receipt for the same `clientId` and `mutationId`, and
   * is deduplicated only when this namespace's change log ties the receipt
   * to the mutation; otherwise it is rejected with a non-retryable CONFLICT
   * (`legacy-receipt-unattributable`). From `until` onward, a legacy receipt
   * causes a non-retryable CONFLICT (`legacy-receipt-cutoff`) without
   * attribution or a write. See the idempotency guide, "Upgrading from 0.2.x".
   */
  idempotency?: { legacyTransition?: { until: string } };

  /** Rate-limit policy for DataFn HTTP endpoints. */
  rateLimit?: RateLimitConfig<TContext>;

  /** HTTP route lifecycle hooks applied after context creation, authorization, and handler execution. */
  routeHooks?: DatafnRouteHooks<TContext>;

  /** Observability sink and options for DataFn request, rate-limit, authorization, sync, retention, and failure events. */
  observability?: ObservabilityConfig;

  /**
   * WebSocket connection limits, per-namespace limits, and heartbeat timing used by the sync transport.
   */
  ws?: WsManagerConfig;

  /**
   * Graceful shutdown drain timeout in milliseconds.
   * The server waits up to this long for in-flight requests to complete before closing.
   */
  shutdownTimeoutMs?: number;

  /**
   * SPV2 migration compatibility settings for read mode, write mode, and legacy share API warnings.
   */
  spv2Migration?: Spv2MigrationRuntimeConfig;

  /**
   * Search provider for full-text and semantic search queries.
   * When provided, search routes and mutation index updates use this provider.
   */
  searchProvider?: SearchProvider;

  /**
   * DATA-41: per-record revisions. Every write bumps revisions; with
   * `enabled: true` the server also issues them (`rev`, `$rev`) and announces
   * `capabilities: { revisions: true }` on its responses. Enable only once
   * every worker writing to the database runs this release. Default: off.
   */
  revisions?: DatafnRevisionsConfig;
}

/**
 * Server instance
 */
export interface DatafnServer<TContext = any> {
  router: Router<TContext>;
  /** Validated schema used by both HTTP and in-process execution. */
  readonly schema: DatafnSchema;
  /** Transport-neutral execution surface for trusted adapters such as McpFn. */
  readonly executor: DatafnExecutor<TContext>;
  /** Trusted host search. For caller-authorized search, use executor.search. */
  search(
    params: import("./execution/search/cross-resource.js").CrossResourceSearchParams & {
      namespace?: string;
    },
    ctx?: TContext,
  ): Promise<import("./execution/search/cross-resource.js").SearchResult>;
  websocketHandler: {
    /** SEC-001: addClient requires auth context. Reject unauthenticated connections with close code 4401 before calling. */
    /** SCA-005: Returns false (and closes with code 4503) when connection limits are exceeded. */
    addClient(client: WebSocketClient, authContext: WsAuthContext): boolean;
    /** Validates and pins namespace placement during a canonical-gateway handshake. */
    addRoutedClient(
      client: WebSocketClient,
      authContext: WsAuthContext,
      handshakeRequest?: Request,
    ): Promise<boolean>;
    /** Closes stale sessions so clients reconnect through the canonical gateway. */
    fenceNamespace(namespace: string, minimumEpoch?: number): number;
    /** Immediately revoke an admitted route ticket across this process. */
    revokeRouteTicket(ticketId: string): number;
    removeClient(client: WebSocketClient): void;
    handleMessage(client: WebSocketClient, data: string): void;
    /** REL-007: Called by WS transport on native pong frame receipt. */
    handlePong(client: WebSocketClient): void;
  };
  /**
   * DATA-98: erases everything DataFn stores for one namespace: resource rows
   * (including KV and other built-ins), join rows, the change log's payloads,
   * revisions, idempotency and seed rows, public links, the grants and
   * sharing edges the namespace issued, and those its principals hold in other
   * namespaces. Idempotent: a call after a partial failure completes the erase.
   * Emits `datafn.namespace.erased` with the counts removed.
   *
   * Clients are told as for any delete: each erased record gets an id-only
   * delete change (see `options.tombstones`), and each grant or membership
   * removed from another namespace gets the delete change an unshare records
   * there. The namespace's sequence counter is kept, so a reused namespace id
   * never repeats a sequence number a client holds as its cursor.
   *
   * Stop accepting the namespace's requests first (for example by revoking its
   * sessions): a write that commits while the erase runs can leave rows that a
   * second call removes. FileFn files are not DataFn data; erase them through
   * FileFn. Requires a database with row-level namespace isolation.
   */
  eraseNamespace(
    namespace: string,
    options?: DatafnNamespaceEraseOptions,
  ): Promise<DatafnNamespaceEraseResult>;
  /**
   * Graceful shutdown:
   * 1. Rejects new requests with 503
   * 2. Sends WS close frame 1001 to all clients
   * 3. Waits for in-flight requests to complete (up to shutdownTimeoutMs)
   * 4. Clears timers
   * REL-009
   */
  close(): Promise<void>;
}

/** DATA-41: a push read-back's abort signal and deadline. */
type ReadBackGuard = { signal: AbortSignal; deadline: number };

const readBackExpiredError = () => new Error("DATA-41: post-write read-back deadline passed");
const guardExpired = (guard?: ReadBackGuard) =>
  guard !== undefined && (guard.signal.aborted || Date.now() >= guard.deadline);

/**
 * Reads a whole body. Under a read-back guard, each chunk is read only while
 * the guard holds, and a body read past it is cancelled (a cancel that fails
 * changes nothing).
 */
async function readBodyBytes(reader: ReadableStreamDefaultReader<Uint8Array>, guard?: ReadBackGuard): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let onAbort: (() => void) | undefined;
  const aborted = guard && new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(readBackExpiredError());
    guard.signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted?.catch(() => undefined);
  try {
    for (;;) {
      if (guardExpired(guard)) throw readBackExpiredError();
      const chunk = await (aborted ? Promise.race([reader.read(), aborted]) : reader.read());
      if (chunk.done) break;
      chunks.push(chunk.value);
    }
  } catch (error) {
    cancelQuietly(reader);
    throw error;
  } finally {
    if (onAbort) guard?.signal.removeEventListener("abort", onAbort);
  }
  const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Cancels a body or reader no one reads any more; a failed cancel changes nothing. */
function cancelQuietly(body: { cancel(): Promise<void> } | null | undefined): void {
  try {
    body?.cancel().catch(() => undefined);
  } catch {
    // Already released or closed.
  }
}

/** The index just past the JSON string that starts (with its `"`) at `start`. */
function jsonStringEnd(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
  return i + 1;
}

/** The index of the first character at or after `start` that is not JSON whitespace. */
function skipJsonSpace(text: string, start: number): number {
  let i = start;
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
}

/** The index just past the JSON value that starts at `start` (`text` is valid JSON). */
function jsonValueEnd(text: string, start: number): number {
  const first = text[start];
  if (first === '"') return jsonStringEnd(text, start);
  if (first !== "{" && first !== "[") {
    let i = start;
    while (i < text.length && !/[\s,}\]]/.test(text[i])) i++;
    return i;
  }
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      i = jsonStringEnd(text, i);
      continue;
    }
    if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && --depth === 0) return i + 1;
    i++;
  }
  return text.length;
}

/**
 * The span of the value of the last top-level `capabilities` member of the
 * JSON object `body` (the one JSON.parse keeps), or undefined.
 */
function capabilitiesSpan(body: string): { start: number; end: number } | undefined {
  let span: { start: number; end: number } | undefined;
  let i = skipJsonSpace(body, 1);
  while (body[i] === '"') {
    const keyEnd = jsonStringEnd(body, i);
    const key = JSON.parse(body.slice(i, keyEnd)) as string;
    const start = skipJsonSpace(body, skipJsonSpace(body, keyEnd) + 1);
    const end = jsonValueEnd(body, start);
    if (key === "capabilities") span = { start, end };
    i = skipJsonSpace(body, end);
    if (body[i] === ",") i = skipJsonSpace(body, i + 1);
  }
  return span;
}

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The JSON envelope with `capabilities.revisions` set, as text: payload
 * values keep their exact tokens (the body is parsed only to check it).
 * Leading whitespace and byte order marks are skipped. An existing
 * capabilities object gets exactly one `revisions: true` member (that object
 * alone is serialized again); one with a non-object capabilities value is
 * left as it is; any other object gets the key spliced in. A body that is not
 * a JSON object is left as it is.
 */
function spliceRevisionCapability(text: string): string {
  const body = text.trimStart();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return text;
  }
  if (!isJsonObject(parsed)) return text;
  if (!("capabilities" in parsed)) {
    return `{"capabilities":{"revisions":true}${Object.keys(parsed).length === 0 ? "" : ","}${body.slice(1)}`;
  }
  const span = capabilitiesSpan(body);
  const capabilities = span ? (JSON.parse(body.slice(span.start, span.end)) as unknown) : undefined;
  if (!span || !isJsonObject(capabilities)) return text;
  return `${body.slice(0, span.start)}${JSON.stringify({ ...capabilities, revisions: true })}${body.slice(span.end)}`;
}

/**
 * The upstream JSON body with the revision capability spliced in, read only
 * when the body is first pulled, so router middleware gets the Response
 * (status and headers) at once. Under a read-back guard, the upstream is read
 * and the result served in slices only while the guard holds; once it
 * expires, reads of the stream (and of branches teed from it) are errored and
 * the upstream is cancelled. Slices a teed branch already buffered cannot be
 * revoked.
 */
function splicedBody(upstream: ReadableStream<Uint8Array>, guard?: ReadBackGuard): ReadableStream<Uint8Array> {
  const slice = guard ? 16 * 1024 : Number.POSITIVE_INFINITY;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let bytes: Uint8Array | undefined;
  let offset = 0;
  let release = () => {};
  const cancelUpstream = () => cancelQuietly(reader ?? upstream);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (guard) release = cancelOnAbort(guard, controller, cancelUpstream);
    },
    async pull(controller) {
      if (guardExpired(guard)) {
        release();
        cancelUpstream();
        controller.error(readBackExpiredError());
        return;
      }
      if (!bytes) {
        reader = upstream.getReader();
        const raw = await readBodyBytes(reader, guard);
        let text: string | undefined;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
        } catch {
          text = undefined;
        }
        bytes = text === undefined ? raw : new TextEncoder().encode(spliceRevisionCapability(text));
      }
      if (offset < bytes.byteLength) controller.enqueue(bytes.subarray(offset, offset + slice));
      offset += slice;
      if (offset >= bytes.byteLength) {
        release();
        controller.close();
      }
    },
    cancel() {
      release();
      cancelUpstream();
    },
  }, { highWaterMark: 0 });
}

/**
 * DATA-41: whether the capability can be spliced into a response body: a
 * JSON body with no Content-Encoding (other than identity) and no declared
 * charset other than UTF-8.
 */
function spliceable(response: Response): response is Response & { body: ReadableStream<Uint8Array> } {
  const type = response.headers.get("content-type")?.toLowerCase() ?? "";
  const encoding = response.headers.get("content-encoding")?.trim().toLowerCase();
  const charset = /;\s*charset\s*=\s*"?([^";\s]+)/.exec(type)?.[1];
  return response.body !== null && type.includes("application/json") &&
    (!encoding || encoding === "identity") && (!charset || charset === "utf-8" || charset === "utf8");
}

/** Headers that describe the exact bytes of a body, which a splice changes. */
const BODY_BYTES_HEADERS = ["content-length", "content-digest", "repr-digest", "digest"];

/**
 * Errors `controller` with the read-back's expiry and cancels `upstream` (its
 * reader once one is taken) as soon as `guard` aborts, without waiting on any
 * consumer; returns the listener's release.
 */
function cancelOnAbort(
  guard: ReadBackGuard,
  controller: ReadableStreamDefaultController<Uint8Array>,
  cancelUpstream: () => void,
): () => void {
  const onAbort = () => {
    try {
      controller.error(readBackExpiredError());
    } catch {
      // Already closed or errored.
    }
    cancelUpstream();
  };
  if (guard.signal.aborted) onAbort();
  else guard.signal.addEventListener("abort", onAbort, { once: true });
  return () => guard.signal.removeEventListener("abort", onAbort);
}

/**
 * A read-back body the DataFn route produced, passed through as it is, chunk
 * by chunk as it is pulled, which still ends at the deadline: once the guard
 * aborts, reads of it (and of branches teed from it) are errored and the
 * upstream is cancelled at once, even while a teed branch middleware kept is
 * left unread. Chunks a branch already buffered cannot be revoked. A body
 * middleware substitutes after this wrapper is not covered: it is told only
 * through the read-back request's aborted signal.
 */
function guardedPassThrough(response: Response, guard: ReadBackGuard): Response {
  if (!response.body) return response;
  const upstream = response.body;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let release = () => {};
  const cancelUpstream = () => cancelQuietly(reader ?? upstream);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      release = cancelOnAbort(guard, controller, cancelUpstream);
    },
    async pull(controller) {
      if (guardExpired(guard)) {
        release();
        cancelUpstream();
        controller.error(readBackExpiredError());
        return;
      }
      reader ??= upstream.getReader();
      const chunk = await reader.read();
      if (guard.signal.aborted) return;
      if (chunk.done) {
        release();
        controller.close();
      } else {
        controller.enqueue(chunk.value);
      }
    },
    cancel() {
      release();
      cancelUpstream();
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * DATA-41: with revisions on, every JSON envelope a DataFn route returns
 * (success or error, including auth and validation errors) announces
 * `capabilities: { revisions: true }`, so a client can tell a
 * revision-aware server from an older one. External requests and a push's
 * own read-back get the envelope from the same splice, so router middleware
 * sees the same body for both. A body with a Content-Encoding, a declared
 * charset other than UTF-8, or bytes that are not UTF-8 is passed through
 * unchanged, without the capability. A spliced body drops the headers that
 * describe its original bytes (length and digests). The Response is returned
 * as soon as the handler answers; its body is spliced when first read. A
 * read-back's body is read and served only until its deadline: then active
 * reads of it are errored and its upstream is cancelled.
 */
function withRevisionCapability<A extends unknown[]>(
  schema: DatafnSchema,
  handler: (...args: A) => Promise<Response>,
  readBackGuard?: (...args: A) => ReadBackGuard | undefined,
): (...args: A) => Promise<Response> {
  if (!revisionsEnabled(schema)) return handler;
  return async (...args: A) => {
    const response = await handler(...args);
    const guard = readBackGuard?.(...args);
    if (!spliceable(response)) return guard ? guardedPassThrough(response, guard) : response;
    const headers = new Headers(response.headers);
    for (const name of BODY_BYTES_HEADERS) headers.delete(name);
    return new Response(splicedBody(response.body, guard), {
      status: response.status, statusText: response.statusText, headers,
    });
  };
}

/**
 * DATA-41: the first-party public-link routes answer with DataFn envelopes,
 * so they announce the revision capability too (their rate-limit and
 * placement errors included). Other plugins' routes define their own
 * response bodies and are returned as they are.
 */
function withPluginRouteRevisionCapability<TContext>(
  schema: DatafnSchema,
  pluginName: string,
  route: DatafnComposableRoute<TContext>,
): DatafnComposableRoute<TContext> {
  if (pluginName !== "datafn-public-links") return route;
  return {
    ...route,
    handler: withRevisionCapability(schema, async (...args: Parameters<typeof route.handler>) => route.handler(...args)),
  };
}

/**
 * DATA-41: the read-back re-enters the router while the push is still in
 * flight, so router middleware that serializes requests (a lock held across
 * next()) would queue it behind the push. Every read-back of one push must
 * answer within this time; otherwise the push returns its revisions alone.
 */
const POST_WRITE_READ_TIMEOUT_MS = 2_000;

/** DATA-41: one post-write read-back request of a push. */
interface PostWriteRead {
  probe: PostWriteReadProbe;
  deadline: number;
  abort: AbortController;
}

/** The handler options of a push (its reader) or of a push's read-back (its probe). */
type PostWriteHandlerOptions = { readPostWriteRows?: PostWriteRowReader; postWriteReadProbe?: PostWriteReadProbe };
type AuthorizedHandlerOptions = PostWriteHandlerOptions & {
  kvAccess?: KvKeyAccess;
  queryKvAccess?: (KvKeyAccess | undefined)[];
};

/**
 * Reads a read-back response's JSON body. Ready chunks resume in microtasks
 * that can starve a timer, so `late` is checked on every chunk and after the
 * parse; undefined once it holds, or for a non-2xx answer.
 */
async function readBackBody(
  response: Response,
  late: () => boolean,
  onReader: (reader: ReadableStreamDefaultReader<Uint8Array>) => void,
): Promise<unknown> {
  if (late() || !response.ok || !response.body) {
    cancelQuietly(response.body);
    return undefined;
  }
  const reader = response.body.getReader();
  onReader(reader);
  const decoder = new TextDecoder();
  let text = "";
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    if (late()) return undefined;
    text += decoder.decode(chunk.value, { stream: true });
  }
  if (late()) return undefined;
  const parsed = JSON.parse(text + decoder.decode()) as unknown;
  return late() ? undefined : parsed;
}

/**
 * The rows of a read-back body for `chunk`, only when the read executed the
 * one query the push sent: the written resource, in the push's namespace,
 * without a shared-with-me mode or a namespace filter a hook added.
 */
function readBackRows(
  body: unknown,
  executed: PostWriteReadProbe["executed"],
  resource: string,
  pushNamespace: string,
  chunk: readonly string[],
): Array<Record<string, unknown>> {
  const query = executed?.queries.length === 1 ? executed.queries[0] : undefined;
  if (executed?.namespace !== pushNamespace || query?.resource !== resource) return [];
  if (query.accessMode === "sharedWithMe" || query.namespaceFilter) return [];
  const envelope = body as { ok?: boolean; result?: { data?: unknown } } | undefined;
  if (envelope?.ok !== true || !Array.isArray(envelope.result?.data)) return [];
  return (envelope.result.data as Array<Record<string, unknown>>)
    .filter((row) => row && typeof row.id === "string" && chunk.includes(row.id));
}

/** The `/query` URL next to a push's `/push` URL, or undefined. */
function readBackUrl(push: Request): URL | undefined {
  const url = new URL(push.url);
  let path = url.pathname;
  while (path.endsWith("/")) path = path.slice(0, -1);
  if (!path.endsWith("/push")) return undefined;
  url.pathname = `${path.slice(0, -"/push".length)}/query`;
  return url;
}

/**
 * DATA-41: a push returns a post-write row only when the caller's own `/query`
 * of that record returns it. The reader dispatches a versioned query for the
 * written ids through the DataFn router's current handle function, exactly
 * as an external request: router middleware (including middleware added
 * later with router.use), the context factory, placement and route-ticket
 * validation with the query scope, plugin and host authorization and query
 * hooks all apply. The push compares the response the router returns. A
 * routing assertion is bound to the push request's path and body and cannot
 * admit that query, so a push the gateway's assertion admitted gets
 * revisions only. Read-back requests are keyed by the Request object the
 * push created, so no header or body field a caller sends can mark one.
 */
class PostWriteReads {
  private readonly reads = new WeakMap<Request, PostWriteRead>();

  constructor(
    private readonly dispatch: (request: Request) => Promise<Response>,
    private readonly maxLimit: number | undefined,
    /** The routing assertion header of the server's placement. */
    private readonly assertionHeader: string,
  ) {}

  /** Whether a read-back's push stopped waiting for it. */
  static expired(read: PostWriteRead | undefined): boolean {
    return read !== undefined && Date.now() >= read.deadline;
  }

  /**
   * `value`, or undefined for a read-back: its push was rate limited, and its
   * body is generated, not the caller's.
   */
  static unlessReadBack<T>(read: PostWriteRead | undefined, value: T): T | undefined {
    return read ? undefined : value;
  }

  /** Runs `handle`, unless the read-back's push stopped waiting for it (504). */
  static async admit(read: PostWriteRead | undefined, handle: () => Promise<Response> | Response): Promise<Response> {
    return PostWriteReads.expired(read) ? new Response(null, { status: 504 }) : handle();
  }

  /**
   * `handler` for `action`, which answers a read-back that reaches admission
   * after its push stopped waiting with a 504 and does nothing else.
   */
  admitted<C>(action: DataFnAction, handler: (req: Request, ctx: C) => Promise<Response>): (req: Request, ctx: C) => Promise<Response> {
    return (req, ctx) => PostWriteReads.admit(this.of(req, action), () => handler(req, ctx));
  }

  /** The read-back `request` is, for a `/query`; undefined for any other request. */
  of(request: Request | undefined, action: DataFnAction): PostWriteRead | undefined {
    return action === "query" && request ? this.reads.get(request) : undefined;
  }

  /** The abort signal and deadline of the read-back `request` is, if any. */
  guard(request: Request | undefined): ReadBackGuard | undefined {
    const read = request ? this.reads.get(request) : undefined;
    return read && { signal: read.abort.signal, deadline: read.deadline };
  }

  /**
   * A push's reader (one that reads nothing for a push a routing assertion
   * admitted, when the request's placement is verified), or a read-back's
   * probe. Undefined for any other request.
   */
  handlerOptions(
    request: Request,
    action: DataFnAction,
    read: PostWriteRead | undefined,
    verifiedPlacement: boolean,
  ): PostWriteHandlerOptions | undefined {
    if (read) return { postWriteReadProbe: read.probe };
    if (action !== "push") return undefined;
    const admitted = verifiedPlacement && Boolean(request.headers.get(this.assertionHeader)?.trim());
    const url = admitted ? undefined : readBackUrl(request);
    return { readPostWriteRows: url ? this.reader(request, url) : async () => new Map() };
  }

  private reader(push: Request, url: URL): PostWriteRowReader {
    let deadline: number | undefined;
    return async (resource, ids, pushNamespace) => {
      deadline ??= Date.now() + POST_WRITE_READ_TIMEOUT_MS;
      const rows = new Map<string, Record<string, unknown>>();
      const chunkSize = Math.max(1, this.maxLimit ?? ids.length);
      for (let offset = 0; offset < ids.length && Date.now() < deadline; offset += chunkSize) {
        const chunk = ids.slice(offset, offset + chunkSize);
        const read: PostWriteRead = { probe: {}, deadline, abort: new AbortController() };
        const body = await this.readBack(this.request(push, url, resource, chunk, read.abort.signal), read);
        for (const row of readBackRows(body, read.probe.executed, resource, pushNamespace, chunk)) rows.set(row.id as string, row);
      }
      return rows;
    };
  }

  private request(push: Request, url: URL, resource: string, chunk: readonly string[], signal: AbortSignal): Request {
    const payload = {
      version: 1, resource, withRevisions: true, filters: { id: { $in: chunk } }, limit: chunk.length,
      // A written record may be trashed, archived or under an inactive ancestor.
      metadata: { includeTrashed: true, includeArchived: true, includeAncestorInactive: true },
    };
    const headers = new Headers(push.headers);
    headers.delete("content-length");
    return new Request(url, { method: "POST", headers, body: JSON.stringify(payload), signal });
  }

  /**
   * Dispatches a read-back through the router and reads its JSON body, both
   * before the deadline: the push never waits past it, whatever router
   * middleware does with the response. Undefined for a non-2xx answer, an
   * unreadable body or a missed deadline. Its single exit aborts the
   * read-back request whatever the outcome: abort-aware middleware is told,
   * and active reads of the body the DataFn route produced, route hooks
   * included (and of clones or tee branches middleware kept of it), are
   * errored and its upstream work cancelled. A replacement body that router
   * middleware created itself is outside that stream: it is told only
   * through the aborted request signal. Bytes a completed clone already buffered cannot be
   * revoked.
   */
  private async readBack(request: Request, read: PostWriteRead): Promise<unknown> {
    this.reads.set(request, read);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const late = () => read.abort.signal.aborted || Date.now() >= read.deadline;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), Math.max(0, read.deadline - Date.now()));
    });
    const body = Promise.resolve().then(() => this.dispatch(request)).then((response) => readBackBody(response, late, (r) => { reader = r; }));
    try {
      return await Promise.race([body.catch(() => undefined), timeout]);
    } finally {
      clearTimeout(timer);
      read.abort.abort();
      cancelQuietly(reader);
    }
  }
}

/**
 * DATA-41: revisions are keyed by namespace, so they are issued only where
 * each namespace's rows are its own: row-level namespace isolation is on, or
 * every request uses the one default namespace. `db` is `configured` wrapped
 * with row-level namespace isolation, or `configured` itself when its rows
 * are not partitioned by namespace. With rows shared across namespaces
 * (`rowLevelNamespace: false`, or a namespace provider without row-level
 * isolation), a write from one namespace would change a row whose revision
 * another namespace holds without raising it.
 */
function checkSharedRowRevisions(
  config: DatafnServerConfig<any>,
  logger: DatafnLogger,
  configured: Adapter | undefined,
  db: Adapter | undefined,
): void {
  if (!configured || db !== configured) return;
  const rowLevel = config.rowLevelNamespace;
  const shared = Boolean(config.namespaceProvider) || rowLevel === false ||
    (typeof rowLevel === "object" && rowLevel !== null && !rowLevel.enabled);
  if (!shared) return;
  if (config.revisions?.enabled === true) {
    throw new Error(
      "DataFn revisions.enabled requires row-level namespace isolation: rows shared across namespaces " +
        "(rowLevelNamespace: false, or a namespaceProvider without row-level isolation) cannot carry per-namespace revisions",
    );
  }
  // Its writes bump revisions under the request's namespace, not the one a
  // revision-issuing server keys the same row by, so they would leave that
  // server's revision naming two states. Enforcing this needs coordination
  // between servers; it is an operator contract (docs: sync/revisions).
  logger.warn(
    "DataFn rows are shared across namespaces: this server must not write to tables a server with " +
      "revisions.enabled also serves (keep it read-only there, or enable row-level namespace isolation)",
    { operation: "revisions-partition" },
  );
}

/**
 * Create a DataFn server
 */
export async function createDatafnServer<TContext = any>(
  config: DatafnServerConfig<TContext>,
): Promise<DatafnServer<TContext>> {
  // Validated before any startup side effect (pruning, timers).
  const legacyTransitionUntil = config.idempotency?.legacyTransition?.until;
  if (config.idempotency?.legacyTransition !== undefined) {
    const day = typeof legacyTransitionUntil === "string"
      ? /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(legacyTransitionUntil)
      : null;
    const calendar = day ? new Date(0) : null;
    calendar?.setUTCFullYear(+day![1]!, +day![2]! - 1, +day![3]!);
    if (
      !day || !calendar || calendar.getUTCFullYear() !== +day[1]! || calendar.getUTCMonth() !== +day[2]! - 1 ||
      calendar.getUTCDate() !== +day[3]! || !Number.isFinite(Date.parse(legacyTransitionUntil!))
    ) {
      throw new Error("DataFn idempotency.legacyTransition.until must be an ISO date or timestamp");
    }
  }
  const plugins = [...(config.plugins ?? [])];
  if (config.publicLinks && !plugins.includes(config.publicLinks)) {
    plugins.push(config.publicLinks);
  }
  const multiRegionRuntime = getDatafnMultiRegionRuntimeConfig(plugins);
  const permissionDirectoryRuntimeCandidates = [
    multiRegionRuntime,
    ...plugins.map((plugin) => plugin.permissionDirectoryRuntime ?? null),
  ].filter((runtime): runtime is import("./plugins/multi-region.js").DatafnMultiRegionRuntimeConfig =>
    runtime !== null
  );
  const permissionDirectoryRuntimesByRegion = new Map<
    string,
    import("./plugins/multi-region.js").DatafnMultiRegionRuntimeConfig
  >();
  for (const runtime of permissionDirectoryRuntimeCandidates) {
    const existing = permissionDirectoryRuntimesByRegion.get(runtime.regionId);
    if (existing && existing.directory !== runtime.directory) {
      throw new Error(
        `Permission directory configuration conflict: region ${runtime.regionId} uses multiple directory adapters`,
      );
    }
    permissionDirectoryRuntimesByRegion.set(runtime.regionId, runtime);
  }
  const permissionDirectoryRetryRuntimes = [
    ...permissionDirectoryRuntimesByRegion.values(),
  ];
  const schemaWithPluginResources = plugins.reduce(
    (schema, plugin) => plugin.withSchema ? plugin.withSchema(schema) : schema,
    config.schema,
  );

  // Validate schema at startup
  const schemaValidation = validateSchema(schemaWithPluginResources);
  if (!schemaValidation.ok) {
    throw new Error(
      `Schema validation failed: ${schemaValidation.error.message}`,
    );
  }

  const internalResourceNames = new Set<string>();
  for (const plugin of plugins) {
    for (const resourceName of plugin.internalResources ?? []) {
      internalResourceNames.add(resourceName);
    }
    if (typeof plugin.modelName === "string" && plugin.modelName.length > 0) {
      internalResourceNames.add(plugin.modelName);
    }
  }

  const schemaWithBuiltins = ensureBuiltinTemporal(ensureBuiltinKv(schemaValidation.result));
  // DATA-54: refuse a schema whose database cascades can remove a watched row.
  const commitEventsConfig = getDatafnCommitEventsConfig(plugins);
  if (commitEventsConfig) assertCommitEventsSchema(schemaWithBuiltins, commitEventsConfig);
  const validatedSchema = excludeInternalResources(schemaWithBuiltins, internalResourceNames);
  configureRevisions(validatedSchema, config.revisions);

  // Detailed errors are opt-in. Unset stays off in every environment, including an unset NODE_ENV.
  const debugMode = config.debug === true;

  const observabilityScope = normalizeObservability<DataFnEvent>(
    config.observability as ObservabilityInput<DataFnEvent>,
  )?.child({ component: "datafn" });
  const logger = datafnLoggerFromObservability(
    observabilityScope?.logger,
    createDefaultLogger(debugMode),
  );
  const emitDataFnEvent = async (event: DataFnEvent): Promise<void> => {
    try {
      await observabilityScope?.events.emit(event);
    } catch {
    }
  };

  // COMP-001/COMP-002: configure migration compatibility mode for this server instance.
  setSpv2MigrationRuntimeConfig(config.spv2Migration);

  const configuredDatabase = config.database ?? config.db;

  // Initialize database adapter if provided and implements Adapter interface
  if (
    configuredDatabase &&
    typeof configuredDatabase === "object" &&
    "initialize" in configuredDatabase &&
    typeof configuredDatabase.initialize === "function"
  ) {
    await configuredDatabase.initialize();
  }

  // Row-level namespace auto-wrapping (DFN-001)
  // When schema has namespace isolation enabled (the default) and rowLevelNamespace is not explicitly false,
  // wrap the adapter so all CRUD operations are namespace-isolated.
  // This activates for SQL-backed adapters (which have __ns NOT NULL columns from codegen)
  // regardless of whether a namespace provider is present — without one, the default "datafn"
  // namespace is used. For in-memory adapters (no schema constraints), wrapping is only
  // applied when a namespace/auth provider is present (explicit namespace isolation).
  let db = configuredDatabase;
  const crossNamespaceDb = configuredDatabase;
  let namespaceIsolated = false;
  let namespaceColumn = "__ns";
  const schemaIsNamespaced = isNamespaced(validatedSchema);
  const adapterHasSchemaConstraints = db?.capabilities?.schema?.constraints === true;
  const hasNamespaceProvider = !!config.namespaceProvider;
  const shouldWrapNamespace = db && schemaIsNamespaced && config.rowLevelNamespace !== false
    && (adapterHasSchemaConstraints || hasNamespaceProvider || (typeof config.rowLevelNamespace === 'object' && config.rowLevelNamespace));
  if (shouldWrapNamespace) {
    const rlnConfig: RowLevelNamespaceConfig =
      typeof config.rowLevelNamespace === 'object' && config.rowLevelNamespace
        ? config.rowLevelNamespace
        : { enabled: true, columnName: '__ns', mandatory: true };

    if (rlnConfig.enabled && db) {
      const internal = db.internal; // preserve original internal (already bypassed by wrapper, but be explicit)
      db = wrapWithRowLevelNamespace(db, rlnConfig);
      namespaceIsolated = true;
      namespaceColumn = rlnConfig.columnName ?? namespaceColumn;
      // Ensure internal is the original unwrapped internal
      (db as any).internal = internal;
    }
  }
  checkSharedRowRevisions(config, logger, configuredDatabase, db);
  if (db && observabilityScope) {
    db = instrumentAdapter(db, {
      observability: observabilityScope.child({ component: "datafn.db" }),
      kind: "db",
    });
  }
  if (db && namespaceIsolated) enableNamespaceEraseFence(db);
  const stores: RuntimeStores = {
    kv: config.stores?.kv && observabilityScope
      ? instrumentKVStore(config.stores.kv, {
          observability: observabilityScope.child({ component: "datafn.cache" }),
          kind: "cache",
        })
      : config.stores?.kv,
    atomicKv: config.stores?.atomicKv && observabilityScope
      ? instrumentKVStore(config.stores.atomicKv, {
          observability: observabilityScope.child({ component: "datafn.atomic" }),
          kind: "cache",
        })
      : config.stores?.atomicKv,
    directory: config.stores?.directory,
  };

  let permissionDirectoryRetryInterval: ReturnType<typeof setInterval> | null = null;
  if (db && permissionDirectoryRetryRuntimes.length > 0) {
    try {
      await ensurePermissionDirectoryOutbox(db);
    } catch (error) {
      logger.warn("Permission directory retry startup initialization failed", {
        error: String(error),
        operation: "permission-directory-outbox",
      });
    }
    for (const runtime of permissionDirectoryRetryRuntimes) {
      try {
        await drainPermissionDirectoryOutbox(db, runtime, logger);
      } catch (error) {
        logger.warn("Permission directory retry startup drain failed", {
          error: String(error),
          operation: "permission-directory-outbox",
          regionId: runtime.regionId,
        });
      }
    }
  }

  // Startup pruning (RET-004)
  if (config.retention?.pruneOnStartup && db) {
    try {
      const ct = new ChangeTrackingService(db!, "datafn", undefined, undefined, logger);
      if (config.retention.changeLogDays) {
        const deleted = await ct.pruneChanges(config.retention.changeLogDays);
        logger.info("Pruned change log entries", { deleted, operation: "startup-prune" });
        await emitDataFnEvent({
          domain: "datafn",
          type: "datafn.retention.pruned",
          severity: "info",
          outcome: "ok",
          metadata: {
            mode: "startup",
            target: "changes",
            deleted,
          },
        });
      }
      const idempotencyStoreForPrune = db
        ? new DbIdempotencyStore(db, "datafn", logger)
        : undefined;
      if (config.retention.idempotencyDays && idempotencyStoreForPrune) {
        const deleted = await idempotencyStoreForPrune.pruneIdempotencyAllNamespaces(config.retention.idempotencyDays);
        logger.info("Pruned idempotency entries", { deleted, operation: "startup-prune" });
        await emitDataFnEvent({
          domain: "datafn",
          type: "datafn.retention.pruned",
          severity: "info",
          outcome: "ok",
          metadata: {
            mode: "startup",
            target: "idempotency",
            deleted,
          },
        });
      }
    } catch (error) {
      logger.warn("Startup pruning failed", { error: String(error), operation: "startup-prune" });
      await emitDataFnEvent({
        domain: "datafn",
        type: "datafn.retention.prune_failed",
        severity: "warn",
        outcome: "error",
        metadata: {
          mode: "startup",
          error: String(error),
        },
      });
    }
  }

  // Initialize atomic store health check if provided
  if (stores.atomicKv?.isHealthy) {
    try {
      const healthy = await stores.atomicKv.isHealthy();
      if (!healthy) {
        logger.warn("Atomic store health check failed", { operation: "atomic-health" });
      }
    } catch (error) {
      logger.warn("Atomic store health check error", { error: String(error), operation: "atomic-health" });
    }
  }

  // Create sequence store based on configuration (atomic store/database)
  const sequenceStore = createSequenceStore({
    db,
    stores,
    policy: config.serverSeq,
    logger,
  });

  // VAL-001: allowUnknownResources — default false (deny-by-default)
  const allowUnknownResources = config.allowUnknownResources ?? false;

  // Compute limits with defaults
  const limits = {
    maxLimit: config.limits?.maxLimit ?? 100,
    maxTransactSteps: config.limits?.maxTransactSteps,
    maxPayloadBytes: config.limits?.maxPayloadBytes ?? 5_242_880, // VAL-010
    maxPullLimit: config.limits?.maxPullLimit ?? 1000,
    maxSelectTokens: config.limits?.maxSelectTokens ?? 50,
    maxFilterKeysPerLevel: config.limits?.maxFilterKeysPerLevel ?? 20,
    maxSortFields: config.limits?.maxSortFields ?? 10,
    maxAggregations: config.limits?.maxAggregations ?? 20,
    maxIdLength: config.limits?.maxIdLength ?? 255,
    maxBatchSize: config.limits?.maxBatchSize ?? 500,
    maxBatchQueryConcurrency: config.limits?.maxBatchQueryConcurrency ?? 20,
  };

  // Observability: create timing emitter (OBS-004)
  const timingEmitter = createTimingEmitter(readTimingConfig(config.observability), logger);

  // Rate limiting setup (RATE-001 through RATE-005)
  let rateLimitMiddleware: ((endpoint: string, ctx: TContext, event?: RateLimitEventInput) => Promise<Response | null>) | null = null;
  let memoryRateLimiter: MemoryRateLimiter | null = null;

  if (config.rateLimit?.enabled) {
    const mode = config.rateLimit.mode ?? (stores.atomicKv ? "strict" : "local");
    const nearLimit: NearLimitOptions = {
      nearLimit: config.rateLimit.nearLimit ?? {},
      onNearLimit: observabilityScope && (async ({ requestId, metadata: { action, limit, count, windowMs } }) => {
        // Plugin routes name no action, and send no datafn.rate_limited either.
        if (action === undefined) return;
        await emitDataFnEvent({
          domain: "datafn",
          type: "datafn.rate_limit_near",
          severity: "warn",
          requestId,
          outcome: "allowed",
          metadata: { action: action as DataFnAction, limit, count, windowMs },
        });
      }),
    };
    const limiter = (() => {
      if (mode === "strict") {
        if (!stores.atomicKv) {
          throw new Error("DATAFN_ATOMIC_STORE_REQUIRED: rateLimit strict mode requires stores.atomicKv");
        }
        return new AtomicRateLimiter(stores.atomicKv, nearLimit);
      }
      if (mode === "best-effort" && stores.kv) {
        return new CacheRateLimiter(stores.kv, nearLimit);
      }
      const m = new MemoryRateLimiter(undefined, nearLimit);
      memoryRateLimiter = m;
      return m;
    })();

    const defaultKeyExtractor = async (ctx: TContext): Promise<string> => {
      if (config.namespaceProvider) {
        try {
          return await config.namespaceProvider.getNamespace(ctx);
        } catch (error) {
          logger.warn("Namespace provider failed for rate limiting, using anonymous", {
            error: String(error),
            operation: "rate-limit-key",
          });
        }
      }
      return "anonymous";
    };

    rateLimitMiddleware = createRateLimitMiddleware({
      limiter,
      maxRequests: config.rateLimit.maxRequests ?? 100,
      windowSeconds: config.rateLimit.windowSeconds ?? 60,
      endpoints: config.rateLimit.endpoints,
      keyExtractor: config.rateLimit.keyExtractor ?? defaultKeyExtractor,
    });
  }

  // Periodic pruning interval (RET-005)
  let pruneInterval: ReturnType<typeof setInterval> | null = null;
  if (config.retention?.pruneIntervalMs && db) {
    const intervalMs = Math.max(config.retention.pruneIntervalMs, 60000);
    const dbForInterval = db;
    const retentionForInterval = config.retention;
    pruneInterval = setInterval(async () => {
      try {
        const ct = new ChangeTrackingService(dbForInterval, "datafn", undefined, undefined, logger);
        if (retentionForInterval.changeLogDays) {
          const deleted = await ct.pruneChanges(retentionForInterval.changeLogDays);
          logger.info("Periodic prune: removed change log entries", { deleted, operation: "periodic-prune" });
          await emitDataFnEvent({
            domain: "datafn",
            type: "datafn.retention.pruned",
            severity: "info",
            outcome: "ok",
            metadata: {
              mode: "periodic",
              target: "changes",
              deleted,
            },
          });
        }
        const idStore = new DbIdempotencyStore(dbForInterval, "datafn", logger);
        if (retentionForInterval.idempotencyDays) {
          const deleted = await idStore.pruneIdempotencyAllNamespaces(retentionForInterval.idempotencyDays);
          logger.info("Periodic prune: removed idempotency entries", { deleted, operation: "periodic-prune" });
          await emitDataFnEvent({
            domain: "datafn",
            type: "datafn.retention.pruned",
            severity: "info",
            outcome: "ok",
            metadata: {
              mode: "periodic",
              target: "idempotency",
              deleted,
            },
          });
        }
      } catch (e) {
        logger.warn("Periodic prune failed", { error: String(e), operation: "periodic-prune" });
        await emitDataFnEvent({
          domain: "datafn",
          type: "datafn.retention.prune_failed",
          severity: "warn",
          outcome: "error",
          metadata: {
            mode: "periodic",
            error: String(e),
          },
        });
      }
    }, intervalMs);
    // LOW-005: Unref so this timer does not keep the Node.js process alive
    if (pruneInterval && typeof (pruneInterval as NodeJS.Timeout).unref === "function") {
      (pruneInterval as NodeJS.Timeout).unref();
    }
  }

  // Helper to extract namespace
  const extractNamespace = async (ctx: TContext): Promise<string> => {
    if (config.namespaceProvider) {
      const ns = await config.namespaceProvider.getNamespace(ctx);
      if (typeof ns !== "string" || ns === "") {
        const err = new Error("Namespace provider returned empty namespace");
        (err as any).code = "NAMESPACE_INVALID";
        throw err;
      }
      return ns;
    }
    return "datafn";
  };

  // Helper to extract actor ID (audit attribution and access decisions).
  // DFN-04/DFN-20: a failing identity lookup fails the request. Continuing
  // without an actor would treat an authenticated caller as anonymous on some
  // paths and skip owner checks on others.
  const extractActorId = async (ctx: TContext): Promise<string | undefined> => {
    if (config.namespaceProvider?.getActorId) {
      try {
        return await config.namespaceProvider.getActorId(ctx);
      } catch (error) {
        logger.warn("Failed to extract actorId; rejecting the request", { error: String(error), operation: "extract-actor-id" });
        const err = new Error("Actor could not be resolved");
        (err as any).code = "ACTOR_UNRESOLVED";
        throw err;
      }
    }
    return undefined;
  };

  // Create route handlers
  const statusHandler = createStatusHandler(
    validatedSchema,
    {
      maxLimit: limits.maxLimit,
      maxTransactSteps: limits.maxTransactSteps,
      maxPayloadBytes: limits.maxPayloadBytes,
      maxPullLimit: limits.maxPullLimit,
    },
    config.getServerTime,
    db,
  );

  const queryHandler = createQueryHandler(
    validatedSchema,
    limits.maxLimit,
    extractNamespace,
    extractActorId,
    db,
    plugins,
    config.searchProvider,
    timingEmitter,
    {
      maxSelectTokens: limits.maxSelectTokens,
      maxFilterKeysPerLevel: limits.maxFilterKeysPerLevel,
      maxSortFields: limits.maxSortFields,
      maxAggregations: limits.maxAggregations,
      maxBatchQueryConcurrency: limits.maxBatchQueryConcurrency,
      allowUnknownResources,
      debug: debugMode,
      hasSearchProviderFallback: hasDbNativeSearchSupport(db),
    },
    logger,
    crossNamespaceDb,
  );

  // Create mutation handler and idempotency store
  const idempotencyStore = db
    ? new DbIdempotencyStore(
      db,
      "datafn",
      logger,
      false,
      undefined,
      legacyTransitionUntil === undefined
        ? undefined
        : {
          untilMs: Date.parse(legacyTransitionUntil),
          now: () => config.getServerTime?.() ?? Date.now(),
          dateFields: (resource) =>
            validatedSchema.resources.find((r) => r.name === resource)?.fields
              .filter((f) => f.type === "date").map((f) => f.name) ?? [],
        },
    )
    : undefined;

  const mutationHandler = createMutationHandler(
    validatedSchema,
    extractNamespace,
    extractActorId,
    db,
    idempotencyStore,
    plugins,
    sequenceStore,
    timingEmitter,
    {
      maxIdLength: limits.maxIdLength,
      maxBatchSize: limits.maxBatchSize,
      allowUnknownResources,
      debug: debugMode,
    },
    logger,
    config.searchProvider,
  );

  const transactHandler = createTransactHandler(
    validatedSchema,
    db,
    idempotencyStore,
    limits,
    extractNamespace,
    extractActorId,
    sequenceStore,
    plugins,
    {
      allowUnknownResources,
      debug: debugMode,
    },
    logger,
    config.searchProvider,
  );

  const cloneHandler = createCloneHandler(
    validatedSchema,
    extractNamespace,
    extractActorId,
    db,
    plugins,
    sequenceStore,
    logger,
  );
  const pullHandler = createPullHandler(
    validatedSchema,
    extractNamespace,
    extractActorId,
    db,
    plugins,
    sequenceStore,
    limits.maxPullLimit,
    timingEmitter,
    logger,
  );
  const reconcileHandler = createReconcileHandler(
    validatedSchema,
    extractNamespace,
    extractActorId,
    db,
    plugins,
    sequenceStore,
    logger,
  );

  // WebSocket Manager (SCA-005 limits, REL-007 heartbeat)
  const wsManager = new WebSocketManager(config.ws ?? {}, logger, config.databaseSupportsExactKvIds === true);

  const pushHandler = createPushHandler(
    validatedSchema,
    extractNamespace,
    extractActorId,
    db,
    idempotencyStore,
    plugins,
    sequenceStore,
    (seq, namespace, change) => wsManager.broadcastCursor(String(seq), namespace, { change }),
    timingEmitter,
    {
      maxIdLength: limits.maxIdLength,
      maxBatchSize: limits.maxBatchSize,
      allowUnknownResources,
      debug: debugMode,
      maxPostWriteReadConcurrency: limits.maxBatchQueryConcurrency,
    },
    logger,
  );
  const seedHandler = createSeedHandler(db, extractNamespace, logger);

  const searchHandler = createSearchHandler(
    validatedSchema,
    extractNamespace,
    extractActorId,
    queryHandler.resolveShareableAccessIds,
    db,
    plugins,
    config.searchProvider !== undefined,
    logger,
    { allowUnknownResources, debug: debugMode },
  );

  // Initialize search provider if configured
  if (config.searchProvider?.initialize) {
    const resources = validatedSchema.resources
      .map((r: DatafnResourceSchema) => ({
        name: r.name,
        searchFields:
          isIndexConfig(r.indices)
            ? [...(r.indices.search ?? [])]
            : [],
      }))
      .filter((resource: { name: string; searchFields: string[] }) => resource.searchFields.length > 0);
    try {
      await config.searchProvider.initialize({ resources });
    } catch (error) {
      throw new Error(`Search provider initialization failed: ${String(error)}`);
    }
  }

  // In-flight request tracking for graceful shutdown (REL-009)
  let inFlightCount = 0;
  let shuttingDown = false;
  let shutdownResolve: (() => void) | null = null;
  let shutdownTimer: ReturnType<typeof setTimeout> | null = null;

  // Authorization wrapper
  // AUTH-001: Parse JSON BEFORE authorization. Invalid JSON returns DFQL_INVALID, not FORBIDDEN.
  const isPlainObjectContext = (value: unknown): value is Record<string, unknown> => {
    if (!value || typeof value !== "object") {
      return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  };

  const createEnrichedContext = (
    ctx: TContext,
  ): TContext & { parsedBody?: unknown } => {
    if (isPlainObjectContext(ctx)) {
      return { ...ctx } as TContext & { parsedBody?: unknown };
    }

    if (ctx && typeof ctx === "object") {
      let parsedBody: unknown;
      let hasParsedBody = false;
      const target = ctx as Record<PropertyKey, unknown>;
      return new Proxy(target, {
        get(currentTarget, prop) {
          if (prop === "parsedBody") {
            if (hasParsedBody) {
              return parsedBody;
            }
            return Reflect.get(currentTarget, prop, currentTarget);
          }
          const value = Reflect.get(currentTarget, prop, currentTarget);
          return typeof value === "function" ? value.bind(currentTarget) : value;
        },
        set(currentTarget, prop, value) {
          if (prop === "parsedBody") {
            hasParsedBody = true;
            parsedBody = value;
            return true;
          }
          return Reflect.set(currentTarget, prop, value, currentTarget);
        },
        has(currentTarget, prop) {
          if (prop === "parsedBody") {
            return hasParsedBody || Reflect.has(currentTarget, prop);
          }
          return Reflect.has(currentTarget, prop);
        },
        ownKeys(currentTarget) {
          const keys = Reflect.ownKeys(currentTarget);
          if (hasParsedBody && !keys.includes("parsedBody")) {
            return [...keys, "parsedBody"];
          }
          return keys;
        },
        getOwnPropertyDescriptor(currentTarget, prop) {
          if (prop === "parsedBody") {
            if (!hasParsedBody) {
              return Reflect.getOwnPropertyDescriptor(currentTarget, prop);
            }
            return {
              configurable: true,
              enumerable: true,
              writable: true,
              value: parsedBody,
            };
          }
          return Reflect.getOwnPropertyDescriptor(currentTarget, prop);
        },
      }) as TContext & { parsedBody?: unknown };
    }

    return { parsedBody: undefined } as TContext & { parsedBody?: unknown };
  };

  const routeResponseHooks = Array.isArray(config.routeHooks?.afterResponse)
    ? [...config.routeHooks.afterResponse]
    : config.routeHooks?.afterResponse
      ? [config.routeHooks.afterResponse]
      : [];

  const completeDatafnResponse = async (input: {
    action: DataFnAction;
    request: Request;
    context: TContext & { parsedBody?: unknown };
    payload: unknown;
    response: Response;
  }): Promise<Response> => {
    let response = input.response;
    for (const hook of routeResponseHooks) {
      response = await hook({
        action: input.action,
        request: input.request,
        context: input.context,
        payload: input.payload,
        response,
      });
    }
    const configuredHeaders = typeof config.routeHooks?.headers === "function"
      ? await config.routeHooks.headers({
          action: input.action,
          request: input.request,
          context: input.context,
          payload: input.payload,
          response,
        })
      : config.routeHooks?.headers;
    if (!configuredHeaders) {
      return response;
    }
    const headers = new Headers(response.headers);
    for (const [key, value] of new Headers(configuredHeaders).entries()) {
      headers.set(key, value);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };

  const authorizePlugins = async (
    input: DatafnPluginAuthorizationInput<TContext>,
    readIndex?: number,
  ): Promise<{ ok: true } | { ok: false; error: DatafnError }> => {
    for (const plugin of plugins) {
      if (!plugin.runsOn.includes("server") || !plugin.authorize) {
        continue;
      }
      try {
        const authorized = await plugin.authorize(readIndex === undefined
          ? input
          : { ...input, payload: input.context.parsedBody });
        if (authorized === false) {
          return {
            ok: false,
            error: {
              code: "FORBIDDEN",
              message: "Authorization denied",
              details: { path: "$", plugin: plugin.name },
            },
          };
        }
      } catch (error) {
        return {
          ok: false,
          error: normalizePluginAuthorizationError(error, plugin.name),
        };
      }
      if (readIndex !== undefined) {
        const error = invalidCombinedRead(input.context.parsedBody, readIndex);
        if (error) return { ok: false, error };
      }
    }
    return { ok: true };
  };

  // DATA-41: a push's post-write read-backs, dispatched through the router.
  const postWriteReads = new PostWriteReads(
    (request) => router.handle(request),
    limits.maxLimit,
    multiRegionRuntime?.placement?.assertionHeader ?? DATAFN_ROUTING_ASSERTION_HEADER,
  );

  // REST delegates to a second handler with a new context.
  const restKvAccess = new WeakMap<object, KvKeyAccess>();
  // A relation can mutate KV indirectly through cascades or expose an
  // endpoint through join metadata. A scoped policy is for standalone KV.
  const hasKvRelations = validatedSchema.relations?.some((relation) =>
    [relation.from, relation.to].flat().some((resource) => resource.toLowerCase() === KV_RESOURCE_NAME),
  );
  // LOW-001: withAuth returns a handler with signature compatible with Route<TContext>.handler
  const withAuthUnannounced = (
    action: DataFnAction,
    handler: (
      req: Request,
      ctx: TContext & { parsedBody?: unknown },
      options?: AuthorizedHandlerOptions,
    ) => Promise<Response> | Response,
    origin: "http" | "executor" = "http",
    rest = false,
  ): ((req: Request, ctx: TContext) => Promise<Response>) => {
    return async (req: Request, ctx: TContext): Promise<Response> => {
      const enrichedCtx = createEnrichedContext(ctx);
      // DATA-41: only a push's own read-back request (marked in process, never
      // by anything the caller sends) gets a probe (a handler option; the
      // caller's context is never touched), skips the query rate limit (the
      // push was limited) and the caller body limit (its body is generated).
      const postWriteRead = postWriteReads.of(req, action);
      const maxPayloadBytes = PostWriteReads.unlessReadBack(postWriteRead, limits.maxPayloadBytes);
      const rateLimit = PostWriteReads.unlessReadBack(postWriteRead, rateLimitMiddleware);
      const parseBody = req.method === "POST" || req.method === "PUT" || req.method === "PATCH";
      const verifyHttpPlacement = multiRegionRuntime?.placement && origin === "http" && action !== "status";
      let placementRequest: Request | undefined;
      let payload: unknown = null;
      // REL-009: Reject new requests immediately when shutting down
      if (shuttingDown) {
        return completeDatafnResponse({
          action,
          request: req,
          context: enrichedCtx,
          payload,
          response: new Response(
            JSON.stringify({ ok: false, error: { code: "SERVICE_UNAVAILABLE", message: "Server is shutting down" } }),
            { status: 503, headers: { "Content-Type": "application/json" } },
          ),
        });
      }

      // Track in-flight request for graceful shutdown drain
      inFlightCount++;
      try {
        // Rate limiting — applied BEFORE JSON parsing and authorization (RATE-001)
        if (rateLimit) {
          const rateLimitResponse = await rateLimit(action, enrichedCtx, { action, requestId: requestId(req) });
          if (rateLimitResponse) {
            await emitDataFnEvent({
              domain: "datafn",
              type: "datafn.rate_limited",
              severity: "warn",
              requestId: requestId(req),
              outcome: "blocked",
              metadata: dataFnRateLimitedMetadata(req, action),
            });
            return completeDatafnResponse({
              action,
              request: req,
              context: enrichedCtx,
              payload,
              response: rateLimitResponse,
            });
          }
        }

        // Enforce payload limits (LIMIT-001) — single inline check, no sentinel pattern
        if (maxPayloadBytes) {
          const limitError = checkPayloadLimit(req, maxPayloadBytes);
          if (limitError) {
            await emitDataFnEvent({
              domain: "datafn",
              type: "datafn.payload.rejected",
              severity: "warn",
              requestId: requestId(req),
              outcome: "rejected",
              metadata: dataFnPayloadRejectedMetadata(
                req,
                action,
                "payload-too-large",
                "LIMIT_EXCEEDED",
              ),
            });
            return completeDatafnResponse({
              action,
              request: req,
              context: enrichedCtx,
              payload,
              response: limitError,
            });
          }
        }

        // For POST/PUT/PATCH endpoints, parse JSON body FIRST before authorization
        // AUTH-001: Invalid JSON must return DFQL_INVALID, never FORBIDDEN
        if (verifyHttpPlacement && (!parseBody || !maxPayloadBytes)) {
          placementRequest = req.clone();
        }
        if (parseBody) {
          if (maxPayloadBytes) {
            const bodyResult = await readLimitedBody(req, maxPayloadBytes, logger);
            if (!bodyResult.ok) {
              return completeDatafnResponse({
                action,
                request: req,
                context: enrichedCtx,
                payload,
                response: bodyResult.response,
              });
            }
            // Preserve the exact bounded bytes for a signed routing assertion.
            if (verifyHttpPlacement) {
              placementRequest = req.body ? new Request(req, { body: bodyResult.bytes }) : req;
            }
            try {
              payload = JSON.parse(new TextDecoder().decode(bodyResult.bytes));
            } catch {
              await emitDataFnEvent({
                domain: "datafn",
                type: "datafn.payload.rejected",
                severity: "warn",
                requestId: requestId(req),
                outcome: "rejected",
                metadata: dataFnPayloadRejectedMetadata(
                  req,
                  action,
                  "invalid-json",
                  "DFQL_INVALID",
                ),
              });
              return completeDatafnResponse({
                action,
                request: req,
                context: enrichedCtx,
                payload,
                response: errorResponse({
                  code: "DFQL_INVALID",
                  message: "Invalid JSON",
                  details: { path: "$" },
                }, 400),
              });
            }
          } else {
            const parseResult = await parseJsonBody(req);
            if (!parseResult.ok) {
              await emitDataFnEvent({
                domain: "datafn",
                type: "datafn.payload.rejected",
                severity: "warn",
                requestId: requestId(req),
                outcome: "rejected",
                metadata: dataFnPayloadRejectedMetadata(
                  req,
                  action,
                  "invalid-json",
                  parseResult.error.code,
                ),
              });
              return completeDatafnResponse({
                action,
                request: req,
                context: enrichedCtx,
                payload,
                response: errorResponse(parseResult.error, 400),
              });
            }
            payload = parseResult.data;
          }

        // Store parsed body in context so handler doesn't need to re-parse
          enrichedCtx.parsedBody = payload;
        }

        if (!rest && action === "query" && Array.isArray(payload) && payload.length > limits.maxBatchSize) {
          return completeDatafnResponse({
            action,
            request: req,
            context: enrichedCtx,
            payload,
            response: errorResponse({
              code: "LIMIT_EXCEEDED",
              message: `Batch size ${payload.length} exceeds limit ${limits.maxBatchSize}`,
              details: { path: "$" },
            }),
          });
        }

        // REST bodies are application records; their resource is owned by the
        // matched URL, not a coincidentally named field in the record.
        let structuralPayload = payload;
        if (rest) {
          let resource: string;
          try {
            const segment = sanitizePathSegment(new URL(req.url).pathname.split("/")[3] ?? "");
            if (!segment.ok) throw new Error("Invalid path segment");
            resource = segment.value;
          } catch {
            return completeDatafnResponse({
              action, request: req, context: enrichedCtx, payload,
              response: errorResponse({ code: "DFQL_INVALID", message: "Invalid path segment", details: { path: "resource" } }, 400),
            });
          }
          structuralPayload = { resource };
        }
        const parsedProtocol = parseDatafnRequest(action, structuralPayload, { schema: validatedSchema });
        if (!parsedProtocol.ok) {
          return completeDatafnResponse({
            action, request: req, context: enrichedCtx, payload,
            response: errorResponse(parsedProtocol.error, 400),
          });
        }
        const selection = collectStructuralResourceSelectors(parsedProtocol.result);
        if (selection.selectors.some((resource) => internalResourceNames.has(resource))) {
          await emitDataFnEvent({
            domain: "datafn",
            type: "datafn.authorization.denied",
            severity: "warn",
            requestId: requestId(req),
            outcome: "denied",
            metadata: dataFnAuthorizationDeniedMetadata(req, action, "internal-resource"),
          });
          return completeDatafnResponse({
            action,
            request: req,
            context: enrichedCtx,
            payload,
            response: errorResponse(
              { code: "FORBIDDEN", message: "Authorization denied", details: { path: "resource" } },
              403,
            ),
          });
        }

        if (multiRegionRuntime?.placement && action !== "status") {
          try {
            await validateDatafnPlacement({
              namespace: await extractNamespace(enrichedCtx),
              regionId: multiRegionRuntime.regionId,
              runtime: multiRegionRuntime.placement,
              request: placementRequest,
              scope: action,
              trustedInternal: origin === "executor",
            });
          } catch (error) {
            if (error instanceof DatafnRoutingError) {
              return completeDatafnResponse({
                action,
                request: req,
                context: enrichedCtx,
                payload,
                response: error.toResponse(),
              });
            }
            throw error;
          }
        }

        const reads = action === "query" && Array.isArray(structuralPayload) && structuralPayload.length > 0
          ? [...structuralPayload]
          : undefined;
        if (reads) enrichedCtx.parsedBody = reads;
        const authorizationPayloads = reads ?? [structuralPayload];
        const runAuthorization = <T>(index: number, authorize: () => Promise<T>) =>
          reads ? withQueryRuleBody(enrichedCtx, reads[index], async () => {
            const decision = await authorize();
            reads[index] = enrichedCtx.parsedBody;
            return decision;
          }) : authorize();

        for (const [index, read] of authorizationPayloads.entries()) {
          const pluginAuthorization = await runAuthorization(index, () => authorizePlugins({
            action,
            request: req,
            context: enrichedCtx,
            payload: read,
          }, reads ? index : undefined));
          if (!pluginAuthorization.ok) {
            const { error } = pluginAuthorization;
            if (error.code === "FORBIDDEN") {
              await emitDataFnEvent({
                domain: "datafn",
                type: "datafn.authorization.denied",
                severity: "warn",
                requestId: requestId(req),
                outcome: "denied",
                metadata: dataFnAuthorizationDeniedMetadata(req, action, "plugin-authorize"),
              });
            }
            return completeDatafnResponse({
              action,
              request: req,
              context: enrichedCtx,
              payload,
              response: errorResponse(error, error.code === "FORBIDDEN" ? 403 : 400),
            });
          }
        }

        let kvAccess: KvKeyAccess | undefined;
        const queryKvAccess: (KvKeyAccess | undefined)[] | undefined = reads ? [] : undefined;
        // Check authorization if configured - only called AFTER successful JSON parse
        const authorize = config.authorize;
        for (const [index, read] of authorizationPayloads.entries()) {
          if (!authorize) break;
          const authorized = await runAuthorization(index, async () => authorize.call(config, enrichedCtx, action, read));
          if (!authorized || (authorized !== true && (!authorized.kvKeys || hasKvRelations))) {
            await emitDataFnEvent({
              domain: "datafn",
              type: "datafn.authorization.denied",
              severity: "warn",
              requestId: requestId(req),
              outcome: "denied",
              metadata: dataFnAuthorizationDeniedMetadata(req, action, "authorize-callback"),
            });
            return completeDatafnResponse({
              action,
              request: req,
              context: enrichedCtx,
              payload,
              response: errorResponse(
                { code: "FORBIDDEN", message: "Authorization denied", details: { path: "$" } },
                403,
              ),
            });
          }
          const invalidRead = invalidCombinedRead(reads?.[index], reads ? index : undefined);
          if (invalidRead) {
            return completeDatafnResponse({
              action,
              request: req,
              context: enrichedCtx,
              payload,
              response: errorResponse(invalidRead),
            });
          }
          const access = authorized === true
            ? undefined
            : {
              readIds: kvKeyIds(authorized.kvKeys.read),
              writeIds: kvKeyIds(authorized.kvKeys.write),
              exactStorage: config.databaseSupportsExactKvIds === true,
            };
          if (queryKvAccess) {
            queryKvAccess.push(access);
          } else if (access) {
            kvAccess = access;
            if (action === "search") {
              return completeDatafnResponse({
                action, request: req, context: enrichedCtx, payload,
                response: kvAccessDenied("search"),
              });
            }
            if (rest) restKvAccess.set(enrichedCtx as object, kvAccess);
          }
        }

        // DATA-41: a push gets the reader of its post-write rows; a push's
        // own read-back gets its probe (see PostWriteReads.handlerOptions).
        const handlerOptions = {
          ...postWriteReads.handlerOptions(req, action, postWriteRead, Boolean(verifyHttpPlacement)),
          kvAccess,
          queryKvAccess,
        };
        return completeDatafnResponse({
          action,
          request: req,
          context: enrichedCtx,
          payload,
          response: await PostWriteReads.admit(postWriteRead, () => handler(req, enrichedCtx, handlerOptions)),
        });
      } catch (error) {
        await emitDataFnEvent({
          domain: "datafn",
          type: "datafn.request.failed",
          severity: "error",
          requestId: requestId(req),
          outcome: "error",
          metadata: dataFnRequestFailedMetadata(req, action, error),
        });
        throw error;
      } finally {
        inFlightCount--;
        // If shutdown is waiting and we were the last in-flight request, signal completion
        if (shuttingDown && inFlightCount === 0 && shutdownResolve) {
          const resolve = shutdownResolve;
          shutdownResolve = null;
          if (shutdownTimer) {
            clearTimeout(shutdownTimer);
            shutdownTimer = null;
          }
          resolve();
        }
      }
    };
  };
  // DATA-41: every DataFn route announces its capabilities, auth errors included.
  const withAuth = (...args: Parameters<typeof withAuthUnannounced>) =>
    withRevisionCapability(
      validatedSchema,
      postWriteReads.admitted(args[0], withAuthUnannounced(...args)),
      (req) => postWriteReads.guard(req),
    );

  const executeInProcess = async <TResult>(
    action: "query" | "mutation" | "transact" | "search",
    handler: (
      req: Request,
      ctx: TContext & { parsedBody?: unknown },
    ) => Promise<Response> | Response,
    payload: unknown,
    context?: TContext,
  ): Promise<TResult> => {
    let body: string;
    try {
      body = JSON.stringify(payload) ?? "null";
    } catch {
      throw new DatafnExecutorError({
        code: "DFQL_INVALID",
        message: "Payload must be JSON serializable",
        details: { path: "$" },
      });
    }

    const signal = action === "search" && payload && typeof payload === "object" &&
      (payload as { signal?: unknown }).signal instanceof AbortSignal
      ? (payload as { signal: AbortSignal }).signal
      : undefined;
    const request = new Request(`http://datafn.internal/datafn/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal,
    });
    let response: Response;
    try {
      const configuredContext = config.context;
      const executorContext = context ?? (
        typeof configuredContext === "function"
          ? await (configuredContext as (request: Request) => Promise<TContext> | TContext)(request)
          : configuredContext ?? ({} as TContext)
      );
      response = await withAuth(action, handler, "executor")(request, executorContext);
    } catch {
      throw new DatafnExecutorError(
        { code: "INTERNAL", message: "Internal Server Error" },
        500,
      );
    }
    let envelope: {
      ok: boolean;
      result?: TResult;
      error?: DatafnError;
    };
    try {
      envelope = await response.json() as typeof envelope;
    } catch {
      throw new DatafnExecutorError(
        { code: "INTERNAL", message: "DataFn execution returned an invalid response" },
        response.status,
      );
    }
    if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
      throw new DatafnExecutorError(
        { code: "INTERNAL", message: "DataFn execution returned an invalid response" },
        response.status,
      );
    }
    if (!envelope.ok || !Object.prototype.hasOwnProperty.call(envelope, "result")) {
      throw new DatafnExecutorError(
        envelope.error ?? { code: "INTERNAL", message: "DataFn execution failed" },
        response.status,
      );
    }
    return envelope.result as TResult;
  };

  const executor: DatafnExecutor<TContext> = {
    schema: validatedSchema,
    query: (payload, context) => executeInProcess("query", queryHandler, payload, context),
    mutate: (payload, context) => executeInProcess("mutation", mutationHandler, payload, context),
    transact: (payload, context) => executeInProcess("transact", transactHandler, payload, context),
    search: (payload, context) => executeInProcess("search", searchHandler, payload, context),
  };

  const withPluginRouteRateLimit = (
    route: DatafnComposableRoute<TContext>,
  ): DatafnComposableRoute<TContext> => {
    const limitRate = rateLimitMiddleware;
    if (!limitRate) return route;
    return {
      ...route,
      handler: async (request, context) => {
        const limited = await limitRate(route.path, context);
        return limited ?? route.handler(request, context);
      },
    };
  };

  const withPluginRoutePlacement = (
    route: DatafnComposableRoute<TContext>,
    placement: DatafnPluginRoutePlacement<TContext>,
  ): DatafnComposableRoute<TContext> => {
    const {
      handler: originalHandler,
      middleware: originalMiddleware,
      ...routeDefinition
    } = route;
    return {
      ...routeDefinition,
      handler: async (request, context) => {
        let prepared: PreparedDatafnRoutingRequest;
        try {
          prepared = await prepareDatafnRoutingRequest(
            request,
            multiRegionRuntime!.placement!.maxBodyBytes,
          );
        } catch (error) {
          if (error instanceof DatafnRoutingError) return error.toResponse();
          throw error;
        }
        const assertionRequest = prepared.createRequest();
        const placementRequest = prepared.createRequest();
        const handlerRequest = prepared.createRequest();
        const resolution = await placement.resolveNamespace(placementRequest, context);
        if (resolution instanceof Response) return resolution;
        try {
          await validateDatafnPlacement({
            namespace: resolution,
            regionId: multiRegionRuntime!.regionId,
            runtime: multiRegionRuntime!.placement!,
            request: assertionRequest,
          });
        } catch (error) {
          if (error instanceof DatafnRoutingError) return error.toResponse();
          throw error;
        }
        await placement.bindHandlerRequest?.(placementRequest, handlerRequest, context);
        return executeMiddlewareChain(
          originalMiddleware ?? [],
          handlerRequest,
          context,
          async () => originalHandler(handlerRequest, context),
        );
      },
    };
  };

  // Define routes
  const routes: Route<TContext>[] = [
    {
      method: "GET",
      path: "/datafn/status",
      handler: withAuth("status", statusHandler),
    },
    {
      method: "POST",
      path: "/datafn/query",
      handler: withAuth("query", queryHandler),
    },
    {
      method: "POST",
      path: "/datafn/mutation",
      handler: withAuth("mutation", mutationHandler),
    },
    {
      method: "POST",
      path: "/datafn/transact",
      handler: withAuth("transact", transactHandler),
    },
    {
      method: "POST",
      path: "/datafn/clone",
      handler: withAuth("clone", cloneHandler),
    },
    {
      method: "POST",
      path: "/datafn/pull",
      handler: withAuth("pull", pullHandler),
    },
    {
      method: "POST",
      path: "/datafn/push",
      handler: withAuth("push", pushHandler),
    },
    {
      method: "POST",
      path: "/datafn/reconcile",
      handler: withAuth("reconcile", reconcileHandler),
    },
    {
      method: "POST",
      path: "/datafn/seed",
      handler: withAuth("seed", seedHandler),
    },
    {
      method: "POST",
      path: "/datafn/search",
      handler: withAuth("search", searchHandler),
    },
  ];

  const publicLinkBodyLimit = multiRegionRuntime?.placement ? undefined : limits.maxPayloadBytes || undefined;
  let boundedResolveRoute: Route<TContext> | undefined;
  if (configuredDatabase) {
    for (const plugin of plugins) {
      if (!plugin.routes) {
        continue;
      }
      const pluginRoutes = plugin.routes({
        database: db ?? configuredDatabase,
        crossNamespaceDatabase: crossNamespaceDb,
        schema: validatedSchema,
        maxPayloadBytes: publicLinkBodyLimit,
      }) as DatafnComposableRoute<TContext>[];
      const announce = (route: DatafnComposableRoute<TContext>) =>
        withPluginRouteRevisionCapability(validatedSchema, plugin.name, route);
      for (const route of pluginRoutes) {
        const isPublicLinkResolve = plugin.name === "datafn-public-links" &&
          route.method === "POST" && route.path === PUBLIC_LINK_RESOLVE_PATH;
        const limitedRoute = withPluginRouteRateLimit(route);
        if (!multiRegionRuntime?.placement || route.meta?.datafnPlacement === "none") {
          const announced = announce(limitedRoute);
          routes.push(announced);
          if (publicLinkBodyLimit !== undefined && isPublicLinkResolve) {
            boundedResolveRoute = announced;
          }
          continue;
        }
        const declaration = route.meta?.datafnPlacement;
        if (!declaration) {
          throw new Error(
            `DATAFN_PLUGIN_ROUTE_PLACEMENT_REQUIRED: ${plugin.name} ${route.method} ${route.path}`,
          );
        }
        if (isPublicLinkResolve) {
          // Count all token resolutions, including those rejected by placement.
          routes.push(announce(withPluginRouteRateLimit(withPluginRoutePlacement(route, declaration))));
        } else {
          routes.push(announce(withPluginRoutePlacement(limitedRoute, declaration)));
        }
      }
    }
  }

  // Register REST routes if config.rest is true
  if (config.rest) {
    // FIX-SRV-001: Direct internal execution helpers — no synthetic Request construction.
    // Handlers use ctx.parsedBody exclusively; the Request parameter is never read in this path.
    const internalMutate = async (
      m: unknown,
      ctx?: TContext & { parsedBody?: unknown },
    ): Promise<unknown> => {
      const res = await mutationHandler(undefined as any, {
        ...(ctx ?? {} as TContext),
        parsedBody: m,
      }, { kvAccess: ctx && restKvAccess.get(ctx as object) });
      const env = await res.json() as { ok: boolean; error?: unknown; result?: unknown };
      if (!env.ok) throw env.error;
      return env.result;
    };
    const internalQuery = async (
      q: unknown,
      ctx?: TContext & { parsedBody?: unknown },
    ): Promise<unknown> => {
      const res = await queryHandler(undefined as any, {
        ...(ctx ?? {} as TContext),
        parsedBody: q,
      }, { kvAccess: ctx && restKvAccess.get(ctx as object), rest: true });
      const env = await res.json() as { ok: boolean; error?: unknown; result?: unknown };
      if (!env.ok) throw env.error;
      return env.result;
    };

    const restRoutes = createRestRoutes(
      validatedSchema,
      internalMutate,
      internalQuery,
      logger,
    );

    // Map REST routes to router format and apply auth if needed
    // REST wrappers are just alternative interfaces to mutation/query, so we check "mutation"/"query" action?
    // Or introduce "rest" action.
    // For granularity, let's map: GET -> "query", POST/PATCH/DELETE -> "mutation".
    for (const route of restRoutes) {
      const action: DataFnAction = route.method === "GET" ? "query" : "mutation";
      routes.push({
        method: route.method,
        path: route.path,
        meta: route.meta,
        // withAuth and the REST handler validate URL segments and complete DataFn response hooks.
        decodeParams: false,
        handler: withAuth(action, route.handler as any, "http", true),
      });
    }
  }

  // Create router
  const router = createRouter<TContext>({
    routes,
    basePath: "/",
    context: config.context,
    middleware: [
      publicLinkResolveBodyMiddleware,
      ...(observabilityScope
        ? [
            createObservabilityMiddleware({
              observability: observabilityScope,
              serverTiming: true,
              headers: { prefix: "x-datafn" },
            }),
          ]
        : []),
    ],
  });
  if (publicLinkBodyLimit !== undefined && boundedResolveRoute) {
    const handle = router.handle;
    const resolveRoute = boundedResolveRoute;
    const handleBoundedResolve = async (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      if (request.method !== "POST" ||
          (path !== PUBLIC_LINK_RESOLVE_PATH && path !== `${PUBLIC_LINK_RESOLVE_PATH}/`) ||
          router.match(request.method, path)?.route !== resolveRoute) {
        return handle(request);
      }
      return handle(preparePublicLinkResolveRequest(request, publicLinkBodyLimit));
    };
    router.handle = handleBoundedResolve;
    router.handler = handleBoundedResolve;
  }

  // REL-009: Graceful shutdown implementation
  const serverClose = async (): Promise<void> => {
    // Idempotent guard — safe to call from both direct close() and signal handlers
    if (shuttingDown) return;
    shuttingDown = true;
    process.off("SIGTERM", sigHandler);
    process.off("SIGINT", sigHandler);

    // Send WS close 1001 (Going Away) to all connected clients
    wsManager.close();

    // Drain in-flight requests (up to shutdownTimeoutMs)
    if (inFlightCount > 0) {
      const timeoutMs = config.shutdownTimeoutMs ?? 10_000;
      await new Promise<void>((resolve) => {
        shutdownResolve = resolve;
        shutdownTimer = setTimeout(() => {
          // Timeout reached — force-resolve even if requests are still in-flight
          if (shutdownResolve === resolve) {
            shutdownResolve = null;
            shutdownTimer = null;
            resolve();
          }
        }, timeoutMs);
        shutdownTimer.unref?.();
      });
    }

    // Dispose search provider
    if (config.searchProvider?.dispose) {
      try {
        await config.searchProvider.dispose();
      } catch (error) {
        logger.error("Search provider dispose failed", { error: String(error), operation: "search-dispose" });
      }
    }

    // Clean up timers
    if (pruneInterval) {
      clearInterval(pruneInterval);
      pruneInterval = null;
    }
    if (permissionDirectoryRetryInterval) {
      clearInterval(permissionDirectoryRetryInterval);
      permissionDirectoryRetryInterval = null;
    }
    if (memoryRateLimiter) {
      memoryRateLimiter.destroy();
      memoryRateLimiter = null;
    }
  };

  // REL-009: Register signal handlers for automatic graceful shutdown
  // process.once ensures each fires at most once; shuttingDown guard prevents double-execution
  const sigHandler = () => serverClose().catch((e) => logger.error("Graceful shutdown error", { error: String(e), operation: "shutdown" }));
  process.on("SIGTERM", sigHandler);
  process.on("SIGINT", sigHandler);

  const serverSearch = async (
    params: import("./execution/search/cross-resource.js").CrossResourceSearchParams & {
      namespace?: string;
    },
    _ctx?: TContext,
  ): Promise<import("./execution/search/cross-resource.js").SearchResult> => {
    if (!db) {
      throw new Error("Database is not configured");
    }
    const query = typeof params.query === "string" ? params.query.trim() : "";
    if (query === "") {
      throw new DatafnExecutionError(
        "DFQL_INVALID",
        "Search query must not be empty",
        "query",
      );
    }
    if (query.length > 1000) {
      throw new DatafnExecutionError(
        "LIMIT_EXCEEDED",
        "Search query exceeds maximum length",
        "query",
      );
    }
    const limit = Math.min(params.limit ?? 50, 10_000);
    const limitPerResource = Math.min(params.limitPerResource ?? limit, 1_000);
    // Without a context argument, use a static configured context like the
    // executor does; with none, the namespace resolver gets an empty object.
    // A configured null context counts as absent. An explicit null argument
    // runs anonymous and never falls back to the configured context.
    const staticCtx =
      _ctx === undefined && typeof config.context !== "function"
        ? (config.context ?? undefined)
        : undefined;
    const searchCtx = _ctx === undefined ? staticCtx : (_ctx ?? undefined);
    // An explicit null ctx reaches the namespace resolver as null, as on
    // earlier versions; {} is used only when no context is available.
    const ctxNamespace = async () =>
      extractNamespace((_ctx === null ? _ctx : (searchCtx ?? {})) as TContext);
    const namespaceOverride =
      params.namespace && params.namespace.trim() !== "" ? params.namespace : undefined;
    const namespace = namespaceOverride ?? (await ctxNamespace());
    if (multiRegionRuntime?.placement) {
      await validateDatafnPlacement({
        namespace,
        regionId: multiRegionRuntime.regionId,
        runtime: multiRegionRuntime.placement,
        trustedInternal: true,
      });
    }
    // The actor comes only from a real context: the caller's, or a static
    // configured context searched in its own namespace. Without one the
    // search runs anonymous and getActorId is not called, so a resolver that
    // reads ambient request state can never lend its actor to a contextless
    // (possibly cross-namespace) search.
    // A static namespace that can't be resolved here (a resolver that needs
    // an active request) counts as not matching: the search runs anonymous.
    const staticNamespaceMatches = async (target: string): Promise<boolean> => {
      try {
        return (await ctxNamespace()) === target;
      } catch {
        return false;
      }
    };
    const staticActorOutOfScope =
      staticCtx !== undefined &&
      namespaceOverride !== undefined &&
      config.namespaceProvider?.getActorId !== undefined &&
      !(await staticNamespaceMatches(namespaceOverride));
    const actorId =
      searchCtx === undefined || staticActorOutOfScope
        ? undefined
        : await extractActorId(searchCtx as TContext);

    const searchParams = {
      ...params,
      query,
      limit,
      limitPerResource,
      actorId,
    };

    if (config.searchProvider) {
      return executeCrossResourceSearch(
        searchParams,
        config.searchProvider,
        db,
        validatedSchema,
        namespace,
        logger,
        multiRegionRuntime,
      );
    }
    if (!hasDbNativeSearchSupport(db)) {
      throw new DatafnExecutionError(
        "DFQL_UNSUPPORTED",
        NO_PROVIDER_NATIVE_UNSUPPORTED_MESSAGE,
      );
    }
    return executeDbNativeCrossResourceSearch(
      searchParams,
      db,
      validatedSchema,
      namespace,
      logger,
    );
  };

  // Start recurring work only after every fallible construction step has
  // completed and the close path is available to own the timer.
  if (db && permissionDirectoryRetryRuntimes.length > 0) {
    permissionDirectoryRetryInterval = setInterval(() => {
      for (const runtime of permissionDirectoryRetryRuntimes) {
        void drainPermissionDirectoryOutbox(db!, runtime, logger).catch((error) => {
          logger.warn("Permission directory retry drain failed", {
            error: String(error),
            operation: "permission-directory-outbox",
            regionId: runtime.regionId,
          });
        });
      }
    }, 60_000);
    permissionDirectoryRetryInterval.unref?.();
  }

  const eraseNamespace = async (
    namespace: string,
    options?: DatafnNamespaceEraseOptions,
  ): Promise<DatafnNamespaceEraseResult> => {
    assertErasableNamespace(namespace);
    if (!db || !crossNamespaceDb || !namespaceIsolated) {
      throw new DatafnNamespaceEraseError(
        "DATAFN_NAMESPACE_ERASE_UNSUPPORTED",
        "eraseNamespace requires a database with row-level namespace isolation",
      );
    }
    // The highest change sequence each namespace was given: its connected
    // clients are woken to pull once the erase stops (interrupted too), as
    // after a push.
    const recorded = new Map<string, { seq: number; targets: Map<string, ChangeNotificationTarget> }>();
    const result = await eraseDatafnNamespace({
      namespace,
      options,
      db,
      crossNamespaceDb,
      namespaceColumn,
      schema: schemaWithBuiltins,
      searchProvider: config.searchProvider,
      searchRegionId: multiRegionRuntime?.regionId,
      pluginHooks: plugins.flatMap((plugin) => plugin.eraseNamespace
        ? [{ run: plugin.eraseNamespace.bind(plugin), publicLinks: isPublicLinkErase(plugin.eraseNamespace) }] : []),
      directories: permissionDirectoryRetryRuntimes,
      recordDeletes: async function recordDeletes(
        changeNamespace,
        changes,
        within,
        changeTracking = new ChangeTrackingService(db!, changeNamespace, sequenceStore),
      ): Promise<void> {
        if (within) {
          // Before the transaction: creating a table would commit it on MySQL,
          // and its snapshot shows no sequence row another write creates
          // meanwhile (ensureReady creates the namespace's row).
          await changeTracking.ensureReady();
          await changeTracking.ensureRevisionsReady();
          return within((tx) => recordDeletes(changeNamespace, changes, undefined, changeTracking.withDb(tx, false, true)));
        }
        const seqs = await changeTracking.getNextServerSeqBatch(changes.length);
        // Counted before the write: a batch that fails part way may have stored some.
        const last = seqs[seqs.length - 1];
        if (last !== undefined) {
          const entry = recorded.get(changeNamespace) ?? { seq: 0, targets: new Map() };
          entry.seq = Math.max(entry.seq, last);
          // What a KV-scoped client may read: each KV key (a KV grant's key, or
          // every key for a resource-wide one), and any other resource.
          for (const change of changes) {
            const kvGrant = change.resource.startsWith("__datafn_permissions") && isKvModel(change.record?.resourceType)
              ? change.record!
              : null;
            const target: ChangeNotificationTarget = kvGrant
              ? (typeof kvGrant.resourceId === "string"
                ? { resource: KV_RESOURCE_NAME, id: kvGrant.resourceId }
                : { resource: KV_RESOURCE_NAME, id: null, resourceWide: true })
              : { resource: change.resource, id: isKvModel(change.resource) ? change.id : null };
            entry.targets.set(JSON.stringify(target), target);
          }
          recorded.set(changeNamespace, entry);
        }
        await changeTracking.recordChanges(changes.map((change, index) => ({
          serverSeq: seqs[index],
          resource: change.resource,
          id: change.id,
          op: "delete" as const,
          record: change.record,
        })));
      },
      logger,
    }).finally(() => {
      for (const [changeNamespace, { seq, targets }] of recorded) {
        wsManager.broadcastCursor(String(seq), changeNamespace, { changes: [...targets.values()] });
      }
    });
    logger.info("Erased namespace", {
      operation: "namespace-erase",
      namespace,
      total: result.total,
    });
    await emitDataFnEvent({
      domain: "datafn",
      type: "datafn.namespace.erased",
      severity: "info",
      outcome: "ok",
      metadata: {
        namespace,
        deleted: { ...result.deleted },
        total: result.total,
        tombstones: result.tombstones,
        pendingDirectoryTasks: result.pendingDirectoryTasks,
        pendingPlanParts: result.pendingPlanParts,
      },
    });
    return result;
  };

  return {
    router,
    schema: validatedSchema,
    executor,
    search: serverSearch,
    eraseNamespace,
    websocketHandler: {
      addClient: (client, authContext) => {
        if (multiRegionRuntime?.placement) {
          try {
            client.close?.(
              4409,
              "Placement validation required; use addRoutedClient",
            );
          } catch {
          }
          return false;
        }
        return wsManager.addClient(client, authContext);
      },
      addRoutedClient: async (client, authContext, handshakeRequest) => {
        if (!multiRegionRuntime?.placement) {
          return wsManager.addClient(client, authContext);
        }
        if (typeof client.close !== "function") {
          return false;
        }
        const fenceGeneration = wsManager.getNamespaceFenceGeneration(
          authContext.namespace,
        );
        let added = false;
        try {
          const validated = await validateDatafnPlacement({
            namespace: authContext.namespace,
            regionId: multiRegionRuntime.regionId,
            runtime: multiRegionRuntime.placement,
            request: handshakeRequest,
            scope: "websocket",
            trustedInternal:
              !handshakeRequest && !multiRegionRuntime.placement.requireRoutingAssertion && !multiRegionRuntime.placement.routeTickets,
          });
          added = wsManager.addClient(client, {
            ...authContext,
            regionId: validated.placement.regionId,
            routingEpoch: validated.placement.epoch,
            routeTicket: validated.ticket ? {
              id: validated.ticket.ticketId,
              expiresAt: validated.ticket.expiresAt,
              now: multiRegionRuntime.placement.routeTickets?.now,
            } : undefined,
          });
          if (!added) return false;
          if (
            wsManager.getNamespaceFenceGeneration(authContext.namespace) !==
              fenceGeneration
          ) {
            wsManager.removeClient(client);
            try {
              client.close(
                4510,
                "DATAFN_REGION_MISMATCH: reconnect through canonical gateway",
              );
            } catch {
            }
            return false;
          }
          return true;
        } catch (error) {
          if (added) wsManager.removeClient(client);
          try {
            client.close(
              error instanceof DatafnRoutingError
                ? error.code === "DATAFN_ROUTE_RATE_LIMITED" ? 4503
                  : error.code === "DATAFN_ROUTE_TICKET_EXPIRED" ? 4511
                  : error.code.startsWith("DATAFN_ROUTE_") ? 4403 : 4510
                : 1011,
              error instanceof Error ? error.message : "Placement validation failed",
            );
          } catch {
          }
          return false;
        }
      },
      revokeRouteTicket: (ticketId) => wsManager.revokeRouteTicket(ticketId),
      fenceNamespace: (namespace, minimumEpoch) =>
        wsManager.fenceNamespace(namespace, minimumEpoch),
      removeClient: (client) => wsManager.removeClient(client),
      handleMessage: (client, data) => wsManager.handleMessage(client, data),
      handlePong: (client) => wsManager.handlePong(client),
    },
    close: serverClose,
  };
}

function readTimingConfig(
  observability: ObservabilityConfig | undefined,
): { timing?: boolean; onTiming?: import("./middleware/timing.js").TimingEmitter } | undefined {
  if (!observability || typeof observability !== "object") {
    return undefined;
  }
  return {
    timing: "timing" in observability ? observability.timing : undefined,
    onTiming: "onTiming" in observability ? observability.onTiming : undefined,
  };
}

function requestId(request: Request): string | undefined {
  return request.headers.get("x-request-id") ?? undefined;
}

function baseRequestEventMetadata(
  request: Request,
  action: DataFnAction,
): DataFnRequestEventMetadata {
  return {
    action,
    path: new URL(request.url).pathname,
    method: request.method,
  };
}

function dataFnRateLimitedMetadata(
  request: Request,
  action: DataFnAction,
): DataFnRateLimitedMetadata {
  return {
    ...baseRequestEventMetadata(request, action),
    reason: "rate-limit",
  };
}

function dataFnPayloadRejectedMetadata(
  request: Request,
  action: DataFnAction,
  reason: DataFnPayloadRejectedMetadata["reason"],
  code: string,
): DataFnPayloadRejectedMetadata {
  return {
    ...baseRequestEventMetadata(request, action),
    reason,
    code,
  };
}

function dataFnAuthorizationDeniedMetadata(
  request: Request,
  action: DataFnAction,
  reason: DataFnAuthorizationDeniedMetadata["reason"],
): DataFnAuthorizationDeniedMetadata {
  return {
    ...baseRequestEventMetadata(request, action),
    reason,
  };
}

function dataFnRequestFailedMetadata(
  request: Request,
  action: DataFnAction,
  error: unknown,
): DataFnRequestFailedMetadata {
  return {
    ...baseRequestEventMetadata(request, action),
    error: String(error),
  };
}

function datafnLoggerFromObservability(
  logger: ObservationLogger | undefined,
  fallback: DatafnLogger,
): DatafnLogger {
  return {
    info: (message, context) => logger?.info ? logger.info(message, context) : fallback.info(message, context),
    warn: (message, context) => logger?.warn ? logger.warn(message, context) : fallback.warn(message, context),
    error: (message, context) => logger?.error ? logger.error(message, context) : fallback.error(message, context),
    debug: (message, context) => logger?.debug ? logger.debug(message, context) : fallback.debug(message, context),
  };
}
