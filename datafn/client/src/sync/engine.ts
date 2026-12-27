import { DATAFN_ROUTE_WS_PROTOCOL, DATAFN_ROUTE_WS_TICKET_PREFIX } from "@datafn/core";
import { indexStoredRecords, recordIds } from "../searchIndexQueue.js";
import { DefaultHttpTransport } from "../transport/http.js";
/**
 * Sync Engine
 *
 * Handles background synchronization tasks:
 * - Push engine (reading changelog -> pushing to remote)
 * - Pull engine (polling/cursor-based updates)
 * - Retries and error handling
 * - Sync event emission
 * Implements HOOK-001 and EVT-003: beforeSync/afterSync hooks and sync lifecycle events
 */

import type { ChangelogUpdate, DatafnChangelogEntry, DatafnStorageAdapter } from "../storage.js";
import type { DatafnRemoteAdapter, DatafnSyncConfig } from "../client.js";
import type { EventBus } from "../events/bus.js";
import type { DatafnFieldSchema, DatafnSchema, DatafnPlugin, SearchProvider } from "@datafn/core";
import {
  enumerateJoinStoreKeys, getJoinStoreKey, getRelationKeyName, TIMEZONE_CHANGE_RESOURCE_NAME,
} from "@datafn/core";
import {
  applyCloneResult,
  applyPullResult,
  setCursorMonotonically,
  GLOBAL_CURSOR_KEY,
  type CloneResult,
  type PullResult,
} from "./apply.js";
import { emitTimezoneDeletes } from "./timezoneDeletes.js";
import { computeBackoffDelay, retryRateLimitedClone } from "../remote/rate-limit-retry.js";
import { runBeforeSync, runAfterSync } from "../plugins/run-hooks.js";
import { CLEAR_EPOCH_CURSOR, REPAIR_EPOCH_CURSOR } from "../storage.js";
import { dependsOnRepair, mutationFootprint, overlaps } from "./outboxOrdering.js";
import { DEFAULT_PUSH_MAX_AGE_MS, needsReview } from "./outboxReview.js";
import { applyOptimisticMutationToStorage, validateOfflineMutation } from "../offline/mutate.js";
import {
  changelogTarget, fingerprintRepairScope, includeMissingSnapshotRows, OfflineRepairCheckpointMoved,
  readOfflineRepair,
} from "./reconcileOfflineRows.js";
import {
  buildSearchIndexFingerprint,
  clearSearchIndexCurrent,
  isSearchIndexMarkedCurrent,
  deriveSearchProviderResources,
  markSearchIndexCurrent,
  type DatafnSearchIndexResource,
} from "../searchIndex.js";
import {
  decryptCloneResultForE2ee,
  decryptPullResultForE2ee,
  encryptPushPayloadForE2ee,
  type DatafnE2eeConfig,
} from "../e2ee.js";
import type { DatafnSyncPhase } from "./status.js";
// CLI-008: buildEvent import removed (was unused)

const ACTOR_FEED_CURSOR_KEY = "__datafn_actor_feed__";
const PUSH_AGE_LIMIT_REACHED = Symbol("push-age-limit-reached");
const LEGACY_RECEIPT_CUTOFF = "(legacy-receipt-cutoff)";

const OUTBOX_CONTEXT_CHANGED = Symbol("outbox-context-changed");
const MAX_REPAIR_TIMER_RETRIES = 6;

/** The fields without which a timezone change cannot count. */
const TIMEZONE_CHANGE_FIELDS = ["timezone", "effectiveFrom", "recordedAt"];

/** A repair finished while a snapshot was being read, so the snapshot is stale. */
class RepairEpochChanged extends Error {
  constructor() {
    super("An offline repair finished while this snapshot was read");
  }
}
const REFUSAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function isNativeBackedSearchProvider(
  searchProvider: SearchProvider | undefined,
): boolean {
  return (
    typeof searchProvider === "object" &&
    searchProvider !== null &&
    (searchProvider as { __datafnNativeBacked?: unknown }).__datafnNativeBacked === true
  );
}

/**
 * Helper: Sleep for a given number of milliseconds (PHASE_08)
 */
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A copy of a keyed map without the given keys (undefined stays undefined). */
function omitKeys<T>(map: Record<string, T>, keys: Set<string>): Record<string, T>;
function omitKeys<T>(map: Record<string, T> | undefined, keys: Set<string>): Record<string, T> | undefined;
function omitKeys<T>(map: Record<string, T> | undefined, keys: Set<string>) {
  if (!map || keys.size === 0) return map;
  const kept: Record<string, T> = Object.create(null);
  for (const [key, value] of Object.entries(map)) {
    if (!keys.has(key)) kept[key] = value;
  }
  return kept;
}

/** A canonical pull result without the changes and cursors of the given keys. */
function omitPullResultKeys(result: any, keys: Set<string>): any {
  if (!result || typeof result !== "object" || !result.cursors || Array.isArray(result.changes)) {
    return result;
  }
  return {
    ...result,
    records: omitKeys(result.records, keys) ?? {},
    merged: omitKeys(result.merged, keys),
    deleted: omitKeys(result.deleted, keys) ?? {},
    joins: omitKeys(result.joins, keys),
    cursors: omitKeys(result.cursors, keys),
  };
}

type RecordMutationOperation = "insert" | "merge" | "replace";

type PushMutationError = {
  mutationId?: string;
  code?: string;
  message?: string;
  path?: string;
  retryable?: boolean;
};

type PushSyncResult = {
  ok: boolean;
  applied?: string[];
  errors?: PushMutationError[];
  cursor?: string;
  cursorBefore?: string;
  cursors?: Record<string, string>;
};

function isRecordMutationOperation(operation: unknown): operation is RecordMutationOperation {
  return operation === "insert" || operation === "merge" || operation === "replace";
}

function cloneDefaultValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => cloneDefaultValue(item));
  }

  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, cloneDefaultValue(child)]),
    );
  }

  return value;
}

function resolveFieldDefault(field: DatafnFieldSchema): { hasDefault: boolean; value?: unknown } {
  if (Object.prototype.hasOwnProperty.call(field, "default")) {
    return { hasDefault: true, value: cloneDefaultValue(field.default) };
  }

  if (field.required && field.type === "array") {
    return { hasDefault: true, value: [] };
  }

  return { hasDefault: false };
}

function buildWritableRecordFieldsByResource(
  schema: DatafnSchema,
): Map<string, Set<string>> {
  const fieldsByResource = new Map<string, Set<string>>();

  for (const resource of schema.resources) {
    const fields = new Set<string>(["id"]);
    for (const field of resource.fields) {
      if (!field.readonly) fields.add(field.name);
    }
    fieldsByResource.set(resource.name, fields);
  }

  for (const relation of schema.relations ?? []) {
    const fromResources = Array.isArray(relation.from)
      ? relation.from
      : [relation.from];
    for (const fromResource of fromResources) {
      const fields = fieldsByResource.get(fromResource);
      if (!fields) continue;
      const fkField = relation.fkField || relation.foreignKey;
      if (typeof fkField === "string" && fkField.length > 0) {
        fields.add(fkField);
      }
      if (
        relation.type === "htree" &&
        typeof relation.pathField === "string" &&
        relation.pathField.length > 0
      ) {
        fields.add(relation.pathField);
      }
    }
  }

  return fieldsByResource;
}

function buildWritableRecordDefaultsByResource(
  schema: DatafnSchema,
): Map<string, Map<string, unknown>> {
  const defaultsByResource = new Map<string, Map<string, unknown>>();

  for (const resource of schema.resources) {
    const defaults = new Map<string, unknown>();
    for (const field of resource.fields) {
      if (field.readonly) continue;
      const fieldDefault = resolveFieldDefault(field);
      if (fieldDefault.hasDefault) defaults.set(field.name, fieldDefault.value);
    }
    if (defaults.size > 0) defaultsByResource.set(resource.name, defaults);
  }

  return defaultsByResource;
}

function buildWritableRelationMetadataByResource(
  schema: DatafnSchema,
): Map<string, Map<string, Set<string>>> {
  const relationMetadataByResource = new Map<string, Map<string, Set<string>>>();

  for (const relation of schema.relations ?? []) {
    if (!relation.relation) continue;
    const fromResources = Array.isArray(relation.from)
      ? relation.from
      : [relation.from];
    for (const fromResource of fromResources) {
      const relationMap =
        relationMetadataByResource.get(fromResource) ?? new Map<string, Set<string>>();
      relationMap.set(
        relation.relation,
        new Set(relation.metadata?.map((item) => item.name) ?? []),
      );
      relationMetadataByResource.set(fromResource, relationMap);
    }
  }

  return relationMetadataByResource;
}

function sanitizeRelationPayloadMetadata(
  value: unknown,
  allowedMetadata: Set<string>,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeRelationPayloadMetadata(item, allowedMetadata));
  }

  if (typeof value !== "object" || value === null) return value;
  const item = value as Record<string, unknown>;
  if (typeof item.$ref !== "string") return value;
  return Object.fromEntries(
    Object.entries(item).filter(
      ([key]) => key === "$ref" || allowedMetadata.has(key),
    ),
  );
}

function sanitizeChangelogMutationForSchema(
  fieldsByResource: Map<string, Set<string>>,
  defaultsByResource: Map<string, Map<string, unknown>>,
  relationMetadataByResource: Map<string, Map<string, Set<string>>>,
  mutation: unknown,
): unknown {
  if (typeof mutation !== "object" || mutation === null || Array.isArray(mutation)) {
    return mutation;
  }

  const entry = mutation as Record<string, unknown>;
  if (typeof entry.resource !== "string") return mutation;
  let changed = false;
  let nextEntry = entry;

  if (
    isRecordMutationOperation(entry.operation) &&
    typeof entry.record === "object" &&
    entry.record !== null &&
    !Array.isArray(entry.record)
  ) {
    const fields = fieldsByResource.get(entry.resource);
    if (fields) {
      const record = entry.record as Record<string, unknown>;
      const nextRecord: Record<string, unknown> = {};

      for (const [key, value] of Object.entries(record)) {
        if (fields.has(key)) {
          nextRecord[key] = value;
        } else {
          changed = true;
        }
      }

      if (entry.operation === "insert" || entry.operation === "replace") {
        const defaults = defaultsByResource.get(entry.resource);
        if (defaults) {
          for (const [key, value] of defaults) {
            if (!(key in nextRecord)) {
              nextRecord[key] = cloneDefaultValue(value);
              changed = true;
            }
          }
        }
      }

      if (changed) {
        nextEntry = {
          ...nextEntry,
          record: nextRecord,
        };
      }
    }
  }

  if (
    typeof entry.relations === "object" &&
    entry.relations !== null &&
    !Array.isArray(entry.relations)
  ) {
    const relationMetadata = relationMetadataByResource.get(entry.resource);
    if (relationMetadata) {
      const relations = entry.relations as Record<string, unknown>;
      const nextRelations: Record<string, unknown> = {};
      for (const [relationName, value] of Object.entries(relations)) {
        const allowedMetadata = relationMetadata.get(relationName);
        if (!allowedMetadata) {
          nextRelations[relationName] = value;
          continue;
        }
        const nextValue = sanitizeRelationPayloadMetadata(value, allowedMetadata);
        nextRelations[relationName] = nextValue;
        if (nextValue !== value) changed = true;
      }
      if (changed) {
        nextEntry = {
          ...nextEntry,
          relations: nextRelations,
        };
      }
    }
  }

  return changed ? nextEntry : mutation;
}

function getChangelogClientId(entry: DatafnChangelogEntry): string {
  return typeof entry.mutation?.clientId === "string" ? entry.mutation.clientId : entry.clientId;
}

function getChangelogMutationId(entry: {
  mutationId?: string;
  mutation?: Record<string, unknown>;
}): string | undefined {
  const mutationId =
    typeof entry.mutation?.mutationId === "string"
      ? entry.mutation.mutationId
      : entry.mutationId;
  return typeof mutationId === "string" ? mutationId : undefined;
}

function hasTerminalMutationError(result: PushSyncResult): boolean {
  return (result.errors ?? []).some((error) => error.retryable === false);
}

export class SyncEngine {
  private inFlight = false;
  private pullInFlight = false;
  private readonly localWrites = new Set<Promise<unknown>>();
  private outboxGeneration = 0;
  private outboxPaused = false;
  private contextSwitching = false;
  private get outboxSuspended() { return this.outboxPaused || this.contextSwitching; }
  private readonly outboxUpdates = new Map<number, ChangelogUpdate>();
  private pushAttempt?: Promise<unknown>;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private deferredPushTimer: ReturnType<typeof setTimeout> | undefined;
  /** Refused or expired entries wait here for an authoritative read. */
  private repairing?: Promise<Array<[string, string[], boolean]>>;
  private repairWanted = false;
  private repairAbort?: AbortController;
  private repairRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private repairFailures = 0;
  private repairFailedAt = 0;
  private pullRetryTimer: ReturnType<typeof setTimeout> | undefined;
  /** True from the start of start() until its initial sync ends. */
  private startingSync = false;
  /** Repaired rows whose search index waits for the initial sync, which indexes the same resources. */
  private deferredIndexing: Array<[string, string[], boolean]> = [];
  /** Counts applied repairs, so a pull that read before one does not write over it. */
  private repairApplies = 0;
  /**
   * Lets a snapshot read now tell, when it applies, whether a repair finished
   * meanwhile, here or in another client of the same database.
   */
  repairEpoch = async () => {
    const shared = await this.readSharedRepairEpoch();
    // An odd count means a repair is applying (or stopped before it finished): no
    // snapshot read meanwhile may be applied, so it never matches another reading.
    // The clear epoch too: a clear resets the repair counts, which could repeat an earlier reading.
    return Number(shared) % 2 === 1 ? `busy:${Math.random()}` : `${this.repairApplies}:${shared}:${await this.readClearEpoch()}`;
  };

  /**
   * The count other clients of the database share. A failed read is a failure: reading
   * it as zero would let an older snapshot pass. An adapter that shares no locks
   * has no other client, so for it a missing or unreadable count is zero.
   */
  private async readSharedRepairEpoch(): Promise<string> {
    try {
      return await this.storage.getCursor(REPAIR_EPOCH_CURSOR) ?? "0";
    } catch (error) {
      if (this.storage.withSyncLock) throw error;
      return "0";
    }
  }

  /** Marks a repair as applying (odd) before it changes rows, and as done (even) after. */
  private async advanceSharedRepairEpoch(done: boolean, onlyIfApplying = false) {
    try {
      const count = Number(await this.readSharedRepairEpoch());
      if (onlyIfApplying && count % 2 === 0) return;
      const next = done ? (count % 2 === 1 ? count + 1 : count + 2) : (count % 2 === 1 ? count : count + 1);
      if (next !== count) await this.storage.setCursor(REPAIR_EPOCH_CURSOR, String(next));
    } catch (error) {
      if (this.storage.withSyncLock) throw error;
    }
  }

  /** Applies a snapshot read since `epoch` unless a repair finished in between. */
  private applyUnlessRepaired<T>(epoch: string, apply: () => Promise<T>): Promise<T> {
    return this.withLocalWrite(async () => {
      if (await this.repairEpoch() !== epoch) throw new RepairEpochChanged();
      return apply();
    });
  }
  /**
   * Tables a clone pass is writing (with the number of passes writing each).
   * Pulls leave these tables, and the join stores that touch them, to the
   * clone: a pull applied between two clone batches could otherwise advance
   * the table's cursor past a change that a later batch overwrites.
   */
  private cloningTables = new Map<string, number>();
  /** A pull skipped cloning tables; pull again once no clone is running. */
  private pullAfterClone = false;
  /** Clone passes started per table, so a pull can tell one began and ended meanwhile. */
  private cloneStarts = new Map<string, number>();
  /**
   * The storage writes of the pull result being applied now, if any. A clone
   * waits for them before it starts, so a pull that did not leave a table to
   * it cannot write its older rows over the cloned ones.
   */
  private pullApplying: Promise<void> | null = null;
  private pullAfterReconnect = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pushBatchSize = 100;
  readonly maxPushAgeMs: number;
  private pushMaxRetries = 3;
  private pushInterval: number | undefined;
  private boundOnVisibilityChange: () => void;
  private boundOnWindowFocus: () => void;
  private boundOnOnline: () => void;
  private boundOnOffline: () => void;
  private isOnline = typeof navigator !== "undefined" ? (navigator.onLine ?? true) : true;
  private pushPausedForOffline = false;
  private ws: WebSocket | null = null;
  private wsUrl: string | undefined;
  private wsGeneration = 0;
  private started = false;
  /** Advanced by every start() and stop(); identifies the start that owns `started`. */
  private startSession = 0;
  private wsRouteUnsubscribe?: () => void;
  private wsExpiryTimer?: ReturnType<typeof setTimeout>;
  private hydrationPlan?: {
    bootResources?: string[];
    backgroundResources?: string[];
    clonePageSize?: number | Record<string, number>;
  };
  private plugins: DatafnPlugin[] = [];
  private getTimestamp: () => number;
  private searchProvider?: SearchProvider;
  private wsReconnectAttempt = 0;
  private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private wsReconnectEnabled = true;
  private config?: DatafnSyncConfig;
  private pushConsecutiveFailures = 0;
  private pushIntervalBackoffActive = false;
  private pushRerunRequested = false;
  private writableRecordFieldsByResource: Map<string, Set<string>>;
  private writableRecordDefaultsByResource: Map<string, Map<string, unknown>>;
  private writableRelationMetadataByResource: Map<string, Map<string, Set<string>>>;
  private searchIndexVersion?: string;
  private searchProviderResourceByName: Map<string, DatafnSearchIndexResource>;

  constructor(
    private storage: DatafnStorageAdapter,
    private remote: DatafnRemoteAdapter,
    private eventBus: EventBus,
    private clientId: string,
    private schema: DatafnSchema,
    config?: DatafnSyncConfig,
    plugins?: DatafnPlugin[],
    getTimestamp?: () => number,
    searchProvider?: SearchProvider,
    searchIndexVersion?: string,
    private e2ee?: DatafnE2eeConfig,
  ) {
    this.config = config;
    this.pushBatchSize = config?.pushBatchSize ?? 100;
    this.maxPushAgeMs = config?.pushMaxAgeMs ?? DEFAULT_PUSH_MAX_AGE_MS;
    this.pushMaxRetries = config?.pushMaxRetries ?? 3;
    this.pushInterval = config?.pushInterval;
    this.boundOnVisibilityChange = this.onVisibilityChange.bind(this);
    this.boundOnWindowFocus = this.onWindowFocus.bind(this);
    this.boundOnOnline = this.onOnline.bind(this);
    this.boundOnOffline = this.onOffline.bind(this);
    this.hydrationPlan = config?.hydration;
    this.plugins = plugins || [];
    this.getTimestamp = getTimestamp || (() => Date.now());
    this.searchProvider = searchProvider;
    this.searchIndexVersion = searchIndexVersion;
    this.writableRecordFieldsByResource =
      buildWritableRecordFieldsByResource(schema);
    this.writableRecordDefaultsByResource =
      buildWritableRecordDefaultsByResource(schema);
    this.writableRelationMetadataByResource =
      buildWritableRelationMetadataByResource(schema);
    this.searchProviderResourceByName = new Map(
      deriveSearchProviderResources(schema).map((resource) => [
        resource.name,
        resource,
      ]),
    );

    if (config?.ws && config.wsUrl) {
      this.wsUrl = config.wsUrl;
    } else if (config?.ws && config?.remote) {
      const remote = config.remote;
      const wsProtocol = remote.startsWith("https") ? "wss" : "ws";
      // Replace protocol (handles http/https)
      const base = remote.replace(/^http(s)?:\/\//, "");
      this.wsUrl = `${wsProtocol}://${base}/ws`;
    }
  }

  /**
   * Start the sync loop (if interval is configured)
   */
  async start() {
    // REL-005: Guard against duplicate push timers — if start() is called twice, skip
    if (this.started || this.contextSwitching) return;
    this.started = true;
    this.outboxPaused = false;
    this.wsReconnectEnabled = true;
    const generation = this.wsGeneration;
    const session = ++this.startSession;

    // An interrupted repair leaves the shared epoch odd and no snapshot can apply until it
    // is finished, so resume it before the initial sync reads anything.
    this.startingSync = true;
    const repairApplying = async () => Number(await this.readSharedRepairEpoch().catch(() => "0")) % 2 === 1;
    for (let attempt = 0; attempt < 3 && !this.outboxSuspended && await repairApplying(); attempt++) {
      clearTimeout(this.repairRetryTimer);
      this.repairRetryTimer = undefined;
      void this.settleRepairs(true).catch(() => {});
      // The storage part only: indexing the repaired rows does not hold up startup.
      await this.repairing?.catch(() => {});
      if (await repairApplying()) await sleep(1_000);
    }

    // A stop during the repair wait ends this start: it must not go on to read or close storage.
    if (!this.started || session !== this.startSession) return;

    // 1. Initial sync
    try { await this.initializeSync(); }
    catch (error) {
      // Only the start that still owns `started` may clear it: a start that
      // stop() superseded must not reset a newer start's state.
      if (session === this.startSession) this.started = false;
      throw error;
    } finally {
      // Only the current start owns the queue; a start that stop() superseded leaves it to the next.
      if (session === this.startSession) {
        // The repaired rows' search index can be updated now that the initial sync has indexed its own.
        this.startingSync = false;
        const deferred = this.deferredIndexing.splice(0);
        if (deferred.length > 0) void this.indexRepairedRows(deferred, new AbortController().signal).catch(() => {});
      }
    }
    if (!this.started || generation !== this.wsGeneration) return;

    // 2. Start push loop
    if (this.pushInterval) {
      this.timer = setInterval(() => this.processPush(), this.pushInterval);
    }

    // 3. Register visibility listener, focus listener, and online/offline listeners
    if (typeof document !== "undefined" && document.addEventListener) {
      document.addEventListener(
        "visibilitychange",
        this.boundOnVisibilityChange,
      );
    }
    if (typeof window !== "undefined" && window.addEventListener) {
      window.addEventListener("focus", this.boundOnWindowFocus);
      // Read current connectivity state
      this.isOnline = typeof navigator !== "undefined" ? (navigator.onLine ?? true) : true;
      window.addEventListener("online", this.boundOnOnline);
      window.addEventListener("offline", this.boundOnOffline);
    }

    this.schedulePush();

    // 4. Connect WebSocket
    if (this.wsUrl || (this.config?.ws && this.config.routeProvider)) {
      void this.connectWs();
    }
  }

  /**
   * Stop the sync loop
   */
  stop() {
    // Disable reconnection
    this.wsReconnectEnabled = false;
    this.started = false;
    this.outboxPaused = true;
    // Supersede any start() still running its initial sync.
    this.startSession++;
    this.pullAfterReconnect = false;
    this.pushRerunRequested = false;
    this.wsGeneration++;
    this.outboxGeneration++;
    this.wsRouteUnsubscribe?.();
    this.wsRouteUnsubscribe = undefined;
    clearTimeout(this.wsExpiryTimer);
    this.clearDeferredPush();
    clearTimeout(this.expiryTimer);
    this.stopRepairs();
    clearTimeout(this.pullRetryTimer);
    
    // Clear reconnection timer
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
    
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (typeof document !== "undefined" && document.removeEventListener) {
      document.removeEventListener(
        "visibilitychange",
        this.boundOnVisibilityChange,
      );
    }
    if (typeof window !== "undefined" && window.removeEventListener) {
      window.removeEventListener("focus", this.boundOnWindowFocus);
      window.removeEventListener("online", this.boundOnOnline);
      window.removeEventListener("offline", this.boundOnOffline);
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  /**
   * Connect WebSocket for real-time updates
   */
  private async connectWs() {
    const routes = this.remote instanceof DefaultHttpTransport ? this.remote.regionalRoutes : undefined;
    if (typeof WebSocket === "undefined" || (!this.wsUrl && !routes) || !this.wsReconnectEnabled) return;
    const generation = ++this.wsGeneration;

    try {
      const route = await routes?.get();
      if (!this.wsReconnectEnabled || generation !== this.wsGeneration) return;
      const url = route?.wsUrl ?? (route ? undefined : this.wsUrl);
      // An HTTP-only descriptor does not advertise a socket service. Keep HTTP sync active.
      if (!url) {
        // Wake on descriptor changes without polling an HTTP-only route.
        this.wsRouteUnsubscribe?.();
        this.wsRouteUnsubscribe = routes?.subscribe(() => {
          this.wsRouteUnsubscribe?.();
          this.wsRouteUnsubscribe = undefined;
          if (this.wsReconnectEnabled && this.config?.wsReconnect?.enabled !== false && generation === this.wsGeneration) void this.connectWs();
        });
        return;
      }
      const authProtocols = [...await this.config?.wsProtocols?.() ?? []];
      if (!this.wsReconnectEnabled || generation !== this.wsGeneration) return;
      // Credentials may take longer than a renewal or migration. Never pin the old grant.
      if (routes && await routes.get() !== route) {
        if (this.wsReconnectEnabled && generation === this.wsGeneration) void this.connectWs();
        return;
      }
      if (!this.wsReconnectEnabled || generation !== this.wsGeneration) return;
      const socket = route
        ? new WebSocket(url, [DATAFN_ROUTE_WS_PROTOCOL, `${DATAFN_ROUTE_WS_TICKET_PREFIX}${route.ticket}`, ...authProtocols])
        : new WebSocket(url, authProtocols);
      const reconnectAttempt = this.wsReconnectAttempt;
      this.ws = socket;
      if (route) {
        this.wsExpiryTimer = setTimeout(() => socket.close(4511, "DATAFN_ROUTE_TICKET_EXPIRED"), Math.max(0, route.expiresAt - Date.now()));
        this.wsRouteUnsubscribe = routes!.subscribe(() => {
          // HTTP renewal/invalidation also refreshes the pinned socket. Close handler re-bootstraps.
          socket.close(1000, "Regional route changed");
        });
      }

      this.ws.onopen = async () => {
        // Reset reconnection attempt counter on successful connection
        this.wsReconnectAttempt = 0;

        let cursors: Awaited<ReturnType<SyncEngine["buildPullCursors"]>>;
        try { cursors = await this.buildPullCursors(); }
        catch { socket.close(1011, "Sync checkpoint unavailable"); return; }
        if (this.ws !== socket || socket.readyState !== 1) return;
        
        // Send hello with current cursors
        socket.send(
          JSON.stringify({
            type: "hello",
            clientId: this.clientId,
            cursors,
          }),
        );
        
        // Hello is not a catch-up protocol: recover writes missed before this socket opened.
        // If an earlier pull is still running, queue a fresh checkpoint-based pull behind it.
        void this.pullNow(true);

        // Emit ws_connected event
        this.eventBus.emit({
          type: "ws_connected",
          timestampMs: this.getTimestamp(),
        });
      };

      this.ws.onmessage = async (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === "cursor" && msg.cursor) {
            const stored =
              (await this.storage.getCursor(GLOBAL_CURSOR_KEY)) || "0";
            // After stop() during the read, this cursor wakes nothing.
            if (!this.started) return;
            const serverSeq = parseInt(msg.cursor, 10);
            const storedSeq = parseInt(stored, 10);

          if (serverSeq > storedSeq) {
              // REL-015: use .catch() to prevent unhandled promise rejection in WS message handler.
              // A pull already running may have read before this cursor: queue one behind it.
              this.pullNow(true).catch((err) =>
                console.warn("[datafn] pullNow error in WS message handler:", err)
              );
            }
          }
        } catch (e) {
          // Ignore invalid messages
        }
      };

      this.ws.onerror = (e) => {
        if (route) console.error("Regional WebSocket connection failed");
        else console.error("WebSocket error:", e);
      };

      this.ws.onclose = (event) => {
        if (this.ws !== socket) return;
        this.wsRouteUnsubscribe?.();
        this.wsRouteUnsubscribe = undefined;
        clearTimeout(this.wsExpiryTimer);
        if ([4401, 4403, 4510, 4511].includes(event.code)) routes?.invalidate(route);
        this.ws = null;
        // An upgrade may open before admission rejects it. Preserve the attempt count
        // across throttled admissions instead of resetting backoff on every open event.
        if (event?.code === 4503 || event?.code === 1013) {
          this.wsReconnectAttempt = Math.max(this.wsReconnectAttempt, reconnectAttempt);
        }
        if (route && (event.code === 4403 || event.code === 4401)) this.wsReconnectEnabled = false;
        
        // Emit ws_disconnected event
        this.eventBus.emit({
          type: "ws_disconnected",
          timestampMs: this.getTimestamp(),
        });
        
        // Schedule reconnection if enabled
        if (this.wsReconnectEnabled && this.config?.wsReconnect?.enabled !== false) {
          this.scheduleReconnect();
        }
      };
    } catch (e) {
      if (this.wsReconnectEnabled && this.config?.wsReconnect?.enabled !== false) this.scheduleReconnect();
    }
  }

  /**
   * Schedule WebSocket reconnection with exponential backoff and jitter
   */
  private scheduleReconnect() {
    const { 
      baseDelayMs = 1000, 
      multiplier = 2, 
      maxDelayMs = 60000, 
      jitterMs = 500 
    } = this.config?.wsReconnect ?? {};
    
    // Calculate delay with exponential backoff: baseDelayMs * multiplier^attempt
    const exponentialDelay = baseDelayMs * Math.pow(multiplier, this.wsReconnectAttempt);
    
    // Add random jitter to prevent thundering herd
    const jitter = Math.random() * jitterMs;
    
    // Cap at maxDelayMs
    const delay = Math.min(exponentialDelay + jitter, maxDelayMs);
    
    if (this.wsReconnectTimer) clearTimeout(this.wsReconnectTimer);
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectAttempt++;
      this.connectWs();
    }, delay);
  }

  /**
   * Visibility change handler (TV-PULL-002)
   */
  private onVisibilityChange() {
    if (document.visibilityState === "visible") {
      this.pullNow();
    }
  }

  /**
   * Window focus handler — triggers pull when user returns to the app window.
   * Mirrors the Nucleus `onAppear` pattern (`<svelte:window on:focus={onAppear} />`).
   * pullNow() has an in-flight guard so rapid focus events won't cause duplicate pulls.
   */
  private onWindowFocus() {
    this.pullNow();
  }

  /**
   * Online handler — emits connectivity_changed, resumes push loop, triggers immediate sync.
   */
  private onOnline() {
    this.isOnline = true;
    this.eventBus.emit({
      type: "connectivity_changed",
      timestampMs: this.getTimestamp(),
      context: { isOnline: true },
    });

    // Resume push interval if it was paused for offline
    if (this.pushPausedForOffline && this.pushInterval) {
      this.pushPausedForOffline = false;
      this.timer = setInterval(() => this.processPush(), this.pushInterval);
    }

    // Trigger immediate sync
    this.pullNow();
    setTimeout(() => this.processPush(), 0);
  }

  /**
   * Offline handler — emits connectivity_changed and pauses the push interval.
   */
  private onOffline() {
    this.isOnline = false;
    this.eventBus.emit({
      type: "connectivity_changed",
      timestampMs: this.getTimestamp(),
      context: { isOnline: false },
    });

    // Pause the regular push interval to save battery (skip backoff timer — it will expire on its own)
    if (this.timer && this.pushInterval && !this.pushIntervalBackoffActive) {
      clearInterval(this.timer);
      this.timer = null;
      this.pushPausedForOffline = true;
    }
  }

  private async buildPullCursors(): Promise<Record<string, string>> {
    const cursors: Record<string, string> = Object.create(null);

    for (const res of this.schema.resources) {
      if (res.isRemoteOnly) continue;
      const cursor = await this.storage.getCursor(res.name) || "0";
      cursors[res.name] = cursor;
    }

    if (this.schema.relations) {
      for (const joinStoreKey of enumerateJoinStoreKeys(this.schema.relations)) {
        cursors[joinStoreKey] = await this.storage.getCursor(joinStoreKey) || "0";
      }
    }

    cursors[ACTOR_FEED_CURSOR_KEY] =
      await this.storage.getCursor(ACTOR_FEED_CURSOR_KEY) || "0";

    return cursors;
  }

  /**
   * Initialize sync: Clone if fresh, Pull if hydrated (SYNC-PULL-001)
   * Supports hydration plan: clone bootResources first, then backgroundResources (SYNC-002)
   */
  async initializeSync() {
    // If hydration plan is provided, use it
    if (this.hydrationPlan?.bootResources || this.hydrationPlan?.backgroundResources) {
      await this.initializeWithHydrationPlan();
      return;
    }

    // Default behavior: check if all tables need clone
    let needsClone = false;

    for (const res of this.schema.resources) {
      if (res.isRemoteOnly) continue;
      const state = await this.storage.getHydrationState(res.name);
      if (state !== "ready") {
        needsClone = true;
        break;
      }
    }

    if (needsClone) {
      await this.cloneNow();
    } else {
      await this.pullNow();
    }
  }

  /**
   * Initialize with hydration plan (SYNC-002)
   * Only clones resources that are not yet in "ready" state; pulls for the rest.
   */
  private async initializeWithHydrationPlan() {
    const { bootResources = [], backgroundResources = [] } = this.hydrationPlan!;

    // Auto-include schema resources not listed in any plan bucket and not remote-only.
    // Framework-injected resources (e.g. "kv") are never added to user hydration plans,
    // so they would otherwise stay at "notStarted" forever, causing every query to fall
    // back to the remote server (RC-1 / issue 2026-03-02-k7m4x9r8).
    const plannedResources = new Set([...bootResources, ...backgroundResources]);
    const unplannedResources = this.schema.resources
      .filter((r) => !r.isRemoteOnly && !plannedResources.has(r.name))
      .map((r) => r.name);

    // Merge unplanned resources into boot (they are typically small — kv is tiny)
    const effectiveBootResources = [...bootResources, ...unplannedResources];

    // Partition boot resources into those needing clone vs already ready
    const bootNeedingClone: string[] = [];
    for (const table of effectiveBootResources) {
      const state = await this.storage.getHydrationState(table);
      if (state !== "ready") {
        bootNeedingClone.push(table);
      }
    }

    if (bootNeedingClone.length > 0) {
      await this.cloneResources(bootNeedingClone);
    }

    // If all boot resources were already ready, do a pull to catch up on missed changes
    if (bootNeedingClone.length === 0 && effectiveBootResources.length > 0) {
      await this.pullNow();
    }

    // Partition background resources the same way
    const bgNeedingClone: string[] = [];
    for (const table of backgroundResources) {
      const state = await this.storage.getHydrationState(table);
      if (state !== "ready") {
        bgNeedingClone.push(table);
      }
    }

    if (bgNeedingClone.length > 0) {
      this.cloneResourcesInBackground(bgNeedingClone);
    }
  }

  /**
   * Clone specific resources and wait for completion
   * Implements HOOK-001 and EVT-003
   */
  private async cloneResources(tables: string[]) {
    // A repair by another client during the read makes the pages stale: read again.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.cloneResourcesOnce(tables);
      } catch (error) {
        if (!(error instanceof RepairEpochChanged) || attempt >= 2) throw error;
      }
    }
  }

  private async cloneResourcesOnce(tables: string[]) {
    for (const table of tables) {
      this.cloningTables.set(table, (this.cloningTables.get(table) ?? 0) + 1);
      this.cloneStarts.set(table, (this.cloneStarts.get(table) ?? 0) + 1);
    }
    try {
      while (this.pullApplying) await this.pullApplying;
      await this.runCloneResources(tables);
    } finally {
      for (const table of tables) {
        const passes = (this.cloningTables.get(table) ?? 1) - 1;
        if (passes > 0) this.cloningTables.set(table, passes);
        else this.cloningTables.delete(table);
      }
      // Changes a pull left to the clone are replayed from the cursor the
      // clone stored.
      if (this.cloningTables.size === 0 && this.pullAfterClone) {
        this.pullAfterClone = false;
        void this.pullNow(true);
      }
    }
  }

  /**
   * Sync keys (tables and join stores) that pulls leave to a clone: the
   * given tables (by default those a clone is writing now) and the join
   * stores that touch them, keyed as buildPullCursors keys them.
   */
  private cloningSyncKeys(tables: ReadonlySet<string> = new Set(this.cloningTables.keys())): Set<string> {
    const keys = new Set<string>(tables);
    if (keys.size === 0) return keys;
    for (const relation of this.schema.relations ?? []) {
      if (relation.type !== "many-many") continue;
      const froms = Array.isArray(relation.from) ? relation.from : [relation.from];
      const tos = Array.isArray(relation.to) ? relation.to : [relation.to];
      for (const from of froms as string[]) {
        for (const to of tos as string[]) {
          if (tables.has(from) || tables.has(to)) {
            keys.add(getJoinStoreKey(from, getRelationKeyName(relation, to), to));
          }
        }
      }
    }
    return keys;
  }

  private async runCloneResources(tables: string[]) {
    try {
      const sortedResources = [...tables].sort((left, right) => left.localeCompare(right));
      this.emitSyncStarted("clone", { resources: sortedResources });

      // Mark tables as hydrating
      for (const table of tables) {
        await this.storage.setHydrationState(table, "hydrating");
      }

      // Prepare payload for hooks
      const payload = {
        clientId: this.clientId,
        tables,
        includeJoins: true,
      };

      // Run beforeSync hooks (fail-closed) (HOOK-001)
      const transformedPayload = await runBeforeSync(
        this.plugins,
        this.schema,
        "clone",
        payload,
      );

      // Clone with pagination if configured
      const pageSize = this.getClonePageSize(tables[0]); // Use first table for now
      const skipCloneIndexing = this.config?.skipCloneIndexing === true;
      const searchProvider = this.searchProvider;
      const shouldManageSearchIndices =
        !!searchProvider && !isNativeBackedSearchProvider(searchProvider);
      const failedSearchIndexResources = new Set<string>();
      const usesPaginatedClone = !!pageSize && pageSize < 1000;
      let result: CloneResult;
      
      if (usesPaginatedClone) {
        // Use pagination
        for (const table of tables) {
          await this.cloneTablePaginated(table, pageSize, !skipCloneIndexing);
        }
        result = { ok: true, data: {}, cursors: {}, next: {} };
      } else {
        // Clone all at once
        const epoch = await this.repairEpoch();
        const response: any = await this.cloneWithRateLimitRetry(transformedPayload);

        if (response.ok && response.result?.ok) {
          result = await decryptCloneResultForE2ee(
            this.schema,
            this.e2ee,
            response.result as CloneResult,
          );
          // When the server capped the response (SCA-002 auto-pagination), a
          // table with a next marker is incomplete: it stays "hydrating" and
          // is continued page by page below.
          const continuations = (result as { paginated?: boolean }).paginated
            ? Object.entries(result.next ?? {}).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              )
            : [];
          await this.applyUnlessRepaired(epoch, () => applyCloneResult(this.storage, result, {
            markReady: continuations.length === 0,
            // A clone may restart a table an earlier pass left incomplete;
            // keep that pass's older cursor so a pull replays its gap.
            keepEarliestCursor: true,
          }));
          if (shouldManageSearchIndices) {
            if (!skipCloneIndexing) {
              for (const [resource, records] of Object.entries(result.data)) {
                if (records.length > 0) {
                  try {
                    await indexStoredRecords(searchProvider, this.storage, resource, recordIds(records));
                  } catch {
                    failedSearchIndexResources.add(resource);
                    await this.clearSearchIndexComplete(resource);
                    // fail-soft
                  }
                }
              }
            }
          }
          for (const [table, afterId] of continuations) {
            const indexed = await this.cloneTablePaginated(
              table,
              pageSize,
              !skipCloneIndexing,
              afterId === "" ? null : afterId,
              // A failure indexing the first batch keeps the index incomplete.
              !failedSearchIndexResources.has(table),
            );
            if (!indexed) failedSearchIndexResources.add(table);
          }
        } else {
          throw new Error(response.error?.message || "Clone rejected by server");
        }
      }

      // Ensure every requested table reaches "ready" even if the server returned no
      // records for it (RC-4 / issue 2026-03-02-k7m4x9r8).  applyCloneResult only
      // marks a resource "ready" when it appears in the response data object, so a
      // resource with zero records would be left stuck at "hydrating".
      for (const table of tables) {
        const state = await this.storage.getHydrationState(table);
        if (state !== "ready") {
          await this.storage.setHydrationState(table, "ready");
        }
      }

      if (shouldManageSearchIndices && !skipCloneIndexing && !usesPaginatedClone) {
        for (const table of tables) {
          if (!failedSearchIndexResources.has(table)) {
            await this.markSearchIndexComplete(table);
          }
        }
      }

      // Run afterSync hooks (fail-open) (HOOK-001)
      await runAfterSync(
        this.plugins,
        this.schema,
        "clone",
        transformedPayload,
        result,
      );

      // Emit sync_applied event (EVT-003)
      this.eventBus.emit({
        type: "sync_applied",
        timestampMs: this.getTimestamp(),
        context: {
          phase: "clone",
          resources: tables.sort(), // Stable sort for determinism
          cursors: result.cursors || {},
        },
      });
    } catch (err: any) {
      this.eventBus.emit({
        type: "sync_failed",
        timestampMs: this.getTimestamp(),
        context: {
          phase: "clone",
          error: {
            code: err.code || "INTERNAL",
            message: err.message || "Clone failed",
          },
        },
      });
      throw err;
    }
  }

  /**
   * Clone resources in the background (non-blocking)
   */
  private cloneResourcesInBackground(tables: string[]) {
    // REL-006: Schedule async clone with error handling
    setTimeout(async () => {
      try {
        await this.cloneResources(tables);
      } catch (error: any) {
        this.eventBus.emit({
          type: "sync_failed",
          timestampMs: this.getTimestamp(),
          context: {
            phase: "clone",
            operation: "background",
            error: {
              code: error.code || "INTERNAL",
              message: error.message || "Background clone failed",
            },
            tables,
          },
        });
        // Mark tables as failed, not stuck in hydrating
        for (const table of tables) {
          try {
            await this.storage.setHydrationState(table, "notStarted");
          } catch {
            // Best-effort state update
          }
        }
      }
    }, 0);
  }

  /**
   * Send a clone request, waiting and retrying while the server answers that
   * the client is rate limited. Honours the server's Retry-After (surfaced by
   * the HTTP transport as `error.details.retryAfterMs`) in full, otherwise
   * backs off exponentially. Returns the last response once retries are exhausted.
   */
  private cloneWithRateLimitRetry(payload: unknown): Promise<any> {
    return retryRateLimitedClone(() => this.remote.clone(payload), this.config?.cloneRateLimitRetry);
  }

  /**
   * Clone a single table with pagination
   */
  private async cloneTablePaginated(
    table: string,
    pageSize: number,
    indexAfterPage: boolean,
    startAfterId: string | null = null,
    initialSearchIndexComplete = true,
  ): Promise<boolean> {
    let afterId: string | null = startAfterId;
    let hasMore = true;
    let searchIndexComplete = initialSearchIndexComplete;

    while (hasMore) {
      const epoch = await this.repairEpoch();
      const response: any = await this.cloneWithRateLimitRetry({
        clientId: this.clientId,
        tables: [table],
        page: {
          table,
          afterId,
          limit: pageSize,
        },
        includeJoins: true,
      });

      if (response.ok && response.result?.ok) {
        const cloneResult = await decryptCloneResultForE2ee(
          this.schema,
          this.e2ee,
          response.result as CloneResult,
        );
        // A page never marks the table ready: until the last page lands the
        // table is incomplete, and an interrupted clone must start it again.
        // Pages are read at different server sequences and a pass may resume
        // an interrupted one, so the stored cursor stays at the earliest.
        await this.applyUnlessRepaired(epoch, () => applyCloneResult(this.storage, cloneResult, {
          markReady: false,
          keepEarliestCursor: true,
        }));
        if (indexAfterPage && this.searchProvider && !isNativeBackedSearchProvider(this.searchProvider)) {
          const records = cloneResult.data?.[table] ?? [];
          if (records.length > 0) {
            try {
              await indexStoredRecords(this.searchProvider, this.storage, table, recordIds(records));
            } catch {
              searchIndexComplete = false;
              await this.clearSearchIndexComplete(table);
              // fail-soft
            }
          }
        }
        
        // Check if there are more pages
        const nextMarker = response.result.next?.[table];
        if (nextMarker === null || nextMarker === undefined) {
          hasMore = false;
        } else {
          afterId = nextMarker;
        }
      } else {
        throw new Error(response.error?.message || "Clone rejected by server");
      }
    }

    // Every page has been applied: the table is complete.
    await this.storage.setHydrationState(table, "ready");

    if (
      indexAfterPage &&
      this.searchProvider &&
      !isNativeBackedSearchProvider(this.searchProvider) &&
      searchIndexComplete
    ) {
      await this.markSearchIndexComplete(table);
    }
    return searchIndexComplete;
  }

  /**
   * Get clone page size for a specific table
   */
  private getClonePageSize(table: string): number {
    const config = this.hydrationPlan?.clonePageSize;
    
    if (typeof config === "number") {
      return config;
    }
    
    if (typeof config === "object" && config[table]) {
      return config[table];
    }
    
    return 1000; // Default
  }

  private getSearchIndexFingerprint(resource: string): string | undefined {
    const resourceConfig = this.searchProviderResourceByName.get(resource);
    if (!resourceConfig) {
      return undefined;
    }
    return buildSearchIndexFingerprint({
      providerName: this.searchProvider?.name,
      resource: resourceConfig,
      version: this.searchIndexVersion,
    });
  }

  private async markSearchIndexComplete(resource: string): Promise<void> {
    const fingerprint = this.getSearchIndexFingerprint(resource);
    if (!fingerprint) {
      return;
    }
    await markSearchIndexCurrent({
      storage: this.storage,
      resource,
      fingerprint,
    });
  }

  private async clearSearchIndexComplete(resource: string): Promise<void> {
    if (!this.searchProviderResourceByName.has(resource)) {
      return;
    }
    await clearSearchIndexCurrent({
      storage: this.storage,
      resource,
    });
  }

  private async compactDeletedRecordMutations(
    mutations: any[],
  ): Promise<{
    mutations: any[];
    omittedMutationIds: Set<string>;
    replacingDeleteIdsByMutationId: Map<string, Set<string>>;
    supersedingWriteIdsByMutationId: Map<string, Set<string>>;
  }> {
    const replacingDeletesByKey = new Map<
      string,
      Array<{ index: number; mutationId: string }>
    >();
    for (const [index, mutation] of mutations.entries()) {
      if (
        mutation &&
        typeof mutation.resource === "string" &&
        typeof mutation.id === "string" &&
        mutation.operation === "delete"
      ) {
        const key = `${mutation.resource}\u0000${mutation.id}`;
        if (typeof mutation.mutationId === "string") {
          const deletes = replacingDeletesByKey.get(key) ?? [];
          deletes.push({ index, mutationId: mutation.mutationId });
          replacingDeletesByKey.set(key, deletes);
        }
      }
    }

    if (replacingDeletesByKey.size === 0) {
      return {
        mutations,
        omittedMutationIds: new Set(),
        replacingDeleteIdsByMutationId: new Map(),
        supersedingWriteIdsByMutationId: new Map(),
      };
    }

    const existingByKey = new Map<string, boolean>();
    const compacted: any[] = [];
    const omittedMutationIds = new Set<string>();
    const replacingDeleteIdsByMutationId = new Map<string, Set<string>>();
    const supersedingWriteIdsByMutationId = new Map<string, Set<string>>();
    for (const [index, mutation] of mutations.entries()) {
      if (
        mutation &&
        typeof mutation.resource === "string" &&
        typeof mutation.id === "string" &&
        isRecordMutationOperation(mutation.operation)
      ) {
        const key = `${mutation.resource}\u0000${mutation.id}`;
        const laterDeletes = (replacingDeletesByKey.get(key) ?? [])
          .filter((candidate) => candidate.index > index);
        const laterDeleteIds = laterDeletes.map(
          (candidate) => candidate.mutationId,
        );
        if (laterDeleteIds.length > 0) {
          if (!existingByKey.has(key)) {
            const existing = await this.storage.getRecord(mutation.resource, mutation.id);
            existingByKey.set(key, existing !== null);
          }
          if (existingByKey.get(key) === false) {
            if (typeof mutation.mutationId === "string") {
              omittedMutationIds.add(mutation.mutationId);
              replacingDeleteIdsByMutationId.set(
                mutation.mutationId,
                new Set(laterDeleteIds),
              );
              const firstDeleteIndex = laterDeletes[0].index;
              const supersedingWriteIds = mutations
                .slice(firstDeleteIndex + 1)
                .filter((candidate) =>
                  candidate &&
                  candidate.resource === mutation.resource &&
                  candidate.id === mutation.id &&
                  isRecordMutationOperation(candidate.operation) &&
                  typeof candidate.mutationId === "string"
                )
                .map((candidate) => candidate.mutationId as string);
              supersedingWriteIdsByMutationId.set(
                mutation.mutationId,
                new Set(supersedingWriteIds),
              );
            }
            continue;
          }
        }
      }
      compacted.push(mutation);
    }

    return {
      mutations: compacted,
      omittedMutationIds,
      replacingDeleteIdsByMutationId,
      supersedingWriteIdsByMutationId,
    };
  }

  /**
   * Perform a full clone
   * Implements HOOK-001 and EVT-003
   */
  async cloneNow() {
    const tables = this.schema.resources
      .filter((r) => !r.isRemoteOnly)
      .map((r) => r.name);

    if (tables.length === 0) {
      this.emitSyncStarted("clone", { resources: [] });
      // No tables to clone, emit success event
      this.eventBus.emit({
        type: "sync_applied",
        timestampMs: this.getTimestamp(),
        context: { phase: "clone", resources: [] },
      });
      return;
    }

    // Delegate to cloneResources which handles hooks and events
    await this.cloneResources(tables);
  }

  /**
   * Perform an incremental pull (SYNC-PULL-003)
   * Uses per-table cursors when storage is enabled (PHASE_05)
   * Implements HOOK-001 and EVT-003
   */
  async pullNow(ensureAfterInFlight = false) {
    if (this.pullInFlight) {
      if (ensureAfterInFlight) this.pullAfterReconnect = true;
      return;
    }
    this.pullInFlight = true;
    this.emitSyncStarted("pull");

    try {
      const cursors = await this.buildPullCursors();

      // Use canonical per-table cursor pull if we have cursors
      if (Object.keys(cursors).length > 0) {
        await this.pullWithPerTableCursors(cursors);
      } else {
        // No resources to pull, emit success event
        this.eventBus.emit({
          type: "sync_applied",
          timestampMs: this.getTimestamp(),
          context: { phase: "pull", resources: [] },
        });
      }
    } catch (err: any) {
      this.eventBus.emit({
        type: "sync_failed",
        timestampMs: this.getTimestamp(),
        context: {
          phase: "pull",
          error: {
            code: err.code || "INTERNAL",
            message: err.message || "Pull failed",
          },
        },
      });
    } finally {
      this.pullInFlight = false;
      // Tables this pull left to a clone that has since ended: pull again.
      if (this.pullAfterClone && this.cloningTables.size === 0) {
        this.pullAfterClone = false;
        this.pullAfterReconnect = true;
      }
      if (this.pullAfterReconnect) {
        this.pullAfterReconnect = false;
        void this.pullNow();
      }
    }
  }

  /**
   * Pull using per-table cursors (canonical protocol, PHASE_05)
   * Implements catch-up loop (CLIENT-PULL-002, CLIENT-PULL-003, CLIENT-PULL-004)
   * and HOOK-001/EVT-003 once across all iterations.
   */
  private async pullWithPerTableCursors(cursors: Record<string, string>) {
    // Taken before any request, so a stop while one is out is seen when it returns.
    const pullGeneration = this.wsGeneration;
    try {
      // Prepare payload for hooks
      // CFG-001: Use configurable pullBatchSize, default to 200
      const payload = {
        clientId: this.clientId,
        cursors,
        limit: this.config?.pullBatchSize ?? 200,
        includeJoins: true,
      };

      // Run beforeSync hooks once before the loop (CLIENT-PULL-004, HOOK-001)
      const transformedPayload = await runBeforeSync(
        this.plugins,
        this.schema,
        "pull",
        payload,
      );

      // Catch-up loop (CLIENT-PULL-002, CLIENT-PULL-003)
      const maxIterations = this.config?.maxPullIterations ?? 50;
      let iterationCursors: Record<string, string> = { ...(transformedPayload as any).cursors };
      let hasMore = true;
      let iterations = 0;
      let lastResult: any = null;

      while (hasMore && iterations < maxIterations) {
        iterations++;

        // Tables a clone is writing are left to it (see cloningTables).
        const skippedKeys = this.cloningSyncKeys();
        const requestCursors = omitKeys(iterationCursors, skippedKeys);
        let leftToClone =
          Object.keys(requestCursors).length < Object.keys(iterationCursors).length;
        // Set before the request: the clone may end while it is out, and its
        // completion only schedules the catch-up pull if this is already set.
        if (leftToClone) this.pullAfterClone = true;
        const clonesStartedBefore = new Map(this.cloneStarts);
        const repairsBefore = await this.repairEpoch();
        const iterPayload = { ...(transformedPayload as object), cursors: requestCursors };
        const response: any = await this.remote.pull(iterPayload);

        if (response.ok && response.result?.ok) {
          lastResult = await decryptPullResultForE2ee(
            this.schema,
            this.e2ee,
            response.result,
          );
          // Recomputed: a clone may have started (and even ended) while the
          // request was out; its rows are newer than this response's.
          const clonedMeanwhile = new Set(this.cloningTables.keys());
          for (const [table, starts] of this.cloneStarts) {
            if (starts !== (clonesStartedBefore.get(table) ?? 0)) clonedMeanwhile.add(table);
          }
          const keysAtApply = this.cloningSyncKeys(clonedMeanwhile);
          if (keysAtApply.size > 0) leftToClone = true;
          if (leftToClone) {
            // The actor feed cursor stays where it was: the server derives
            // share and unshare effects only for requested tables, so the
            // pull after the clone must read those feed entries again for
            // the tables left out here.
            lastResult = omitPullResultKeys(
              lastResult,
              new Set([...keysAtApply, ACTOR_FEED_CURSOR_KEY]),
            );
            this.pullAfterClone = true;
          }
          const applying = this.withLocalWrite(async () => {
            // A repair applied since this response was read would be overwritten with older rows.
            if (await this.repairEpoch() !== repairsBefore) return false;
            await applyPullResult(this.storage, lastResult);
            return true;
          });
          const applied = applying.then(
            () => undefined,
            () => undefined,
          );
          this.pullApplying = applied;
          let appliedRows: boolean;
          try {
            appliedRows = await applying;
          } finally {
            if (this.pullApplying === applied) this.pullApplying = null;
          }
          if (!appliedRows) {
            lastResult = null;
            // Stopped while the request was out: no retry.
            if (pullGeneration !== this.wsGeneration) break;
            // While a repair is marked as applying, ask again later rather than in a tight loop.
            const busy = (await this.repairEpoch().catch(() => "")).startsWith("busy:");
            clearTimeout(this.pullRetryTimer);
            if (pullGeneration !== this.wsGeneration) break;
            this.pullRetryTimer = setTimeout(() => {
              if (pullGeneration === this.wsGeneration) void this.pullNow();
            }, busy ? 1_000 : 0);
            break;
          }
          emitTimezoneDeletes(this.eventBus, lastResult, "pull", this.getTimestamp);
          if (this.searchProvider && !isNativeBackedSearchProvider(this.searchProvider) && lastResult) {
            if (lastResult.records) {
              for (const [resource, records] of Object.entries(lastResult.records as Record<string, unknown[]>)) {
                if ((records as unknown[]).length > 0) {
                  try {
                    await indexStoredRecords(this.searchProvider, this.storage, resource, recordIds(records as unknown[]));
                  } catch {
                    await this.clearSearchIndexComplete(resource);
                    // fail-soft
                  }
                }
              }
            }
            if (lastResult.deleted) {
              for (const [resource, ids] of Object.entries(lastResult.deleted as Record<string, string[]>)) {
                try {
                  // In its turn: removed if still deleted, re-indexed if a
                  // later write recreated it.
                  await indexStoredRecords(this.searchProvider, this.storage, resource, recordIds(
                    (ids as unknown[]).map((id) => ({ id })),
                  ));
                } catch {
                  await this.clearSearchIndexComplete(resource);
                  // fail-soft
                }
              }
            }
          }

          // A pull that left tables to a clone stops here; the pull after
          // the clone catches up from the cursors it kept.
          hasMore = lastResult.hasMore === true && !leftToClone;
          if (hasMore && lastResult.cursors) {
            // Advance cursors for the next iteration (monotonic)
            iterationCursors = { ...iterationCursors, ...lastResult.cursors };
          }
        } else {
          throw new Error(response.error?.message || "Pull rejected by server");
        }
      }

      // CLIENT-PULL-003: warn if max iterations reached while hasMore is still true
      if (iterations >= maxIterations && hasMore) {
        console.warn(
          `[datafn] Pull catch-up reached max iterations (${maxIterations}), stopping. Will resume on next sync cycle.`,
        );
      }

      if (!lastResult) {
        return;
      }

      // Run afterSync hooks once after loop exits (CLIENT-PULL-004, HOOK-001)
      await runAfterSync(
        this.plugins,
        this.schema,
        "pull",
        transformedPayload,
        lastResult,
      );

      // Calculate aggregated cursor delta (initial cursors vs final cursors)
      const cursorDelta: Record<string, number> = Object.create(null);
      if (lastResult.cursors) {
        for (const [resource, newCursor] of Object.entries(lastResult.cursors)) {
          const oldCursor = cursors[resource] || "0";
          const delta =
            parseInt(newCursor as string, 10) - parseInt(oldCursor, 10);
          if (delta > 0) {
            cursorDelta[resource] = delta;
          }
        }
      }

      // Emit sync_applied once after all iterations (CLIENT-PULL-004, EVT-003)
      this.eventBus.emit({
        type: "sync_applied",
        timestampMs: this.getTimestamp(),
        context: {
          phase: "pull",
          cursors: lastResult.cursors || {},
          cursorDelta,
          resources: lastResult.records
            ? Object.keys(lastResult.records).sort()
            : [],
        },
      });
    } catch (err: any) {
      this.eventBus.emit({
        type: "sync_failed",
        timestampMs: this.getTimestamp(),
        context: {
          phase: "pull",
          error: {
            code: err.code || "INTERNAL",
            message: err.message || "Pull failed",
          },
        },
      });
      throw err;
    }
  }

  /**
   * Perform reconcile to detect and repair drift (SYNC-007)
   * Compares local counts with server counts and triggers re-clone for mismatches
   * Implements HOOK-001 and EVT-003
   */
  async reconcileNow() {
    try {
      this.emitSyncStarted("reconcile");

      // Run beforeSync hooks (fail-closed) (HOOK-001)
      const payload = {
        clientId: this.clientId,
        resources: this.schema.resources
          .filter((r) => !r.isRemoteOnly)
          .map((r) => r.name),
        includeJoins: true,
      };

      const transformedPayload = await runBeforeSync(
        this.plugins,
        this.schema,
        "reconcile",
        payload,
      );

      // Check if remote adapter supports reconcile
      if (!this.remote.reconcile) {
        throw new Error("Remote adapter does not support reconcile");
      }

      // Call server reconcile endpoint
      const response: any = await this.remote.reconcile(transformedPayload);

      if (!response.ok || !response.result?.ok) {
        throw new Error(response.error?.message || "Reconcile rejected by server");
      }

      const result = response.result;
      const serverCounts = result.counts || {};
      const serverJoinCounts = result.joinCounts || {};

      // Compare local counts with server counts
      const mismatchedResources: string[] = [];
      const resources = (transformedPayload as any).resources;

      for (const resource of resources) {
        const localCount = await this.storage.countRecords(resource);
        const serverCount = serverCounts[resource] || 0;

        if (localCount !== serverCount) {
          mismatchedResources.push(resource);
        }
      }

      // Check join counts if includeJoins was requested
      if (this.schema.relations) {
        for (const relation of this.schema.relations) {
          if (relation.type !== "many-many") continue;

          // DI-004: from/to may be string[] — enumerate all join store key combinations
          const fromArr = Array.isArray(relation.from)
            ? relation.from as string[]
            : [relation.from as string];
          const toArr = Array.isArray(relation.to)
            ? relation.to as string[]
            : [relation.to as string];

          for (const fromTable of fromArr) {
            for (const toTable of toArr) {
              const joinStoreKey = getJoinStoreKey(fromTable, relation.relation!, toTable);
              const localJoinCount = await this.storage.countJoinRows(joinStoreKey);
              const serverJoinCount = serverJoinCounts[joinStoreKey] || 0;

              if (localJoinCount !== serverJoinCount) {
                if (!mismatchedResources.includes(fromTable)) {
                  mismatchedResources.push(fromTable);
                }
                if (!mismatchedResources.includes(toTable)) {
                  mismatchedResources.push(toTable);
                }
              }
            }
          }
        }
      }

      // Trigger re-clone for mismatched resources
      if (mismatchedResources.length > 0) {
        await this.cloneResources(mismatchedResources);
      }

      // Prepare result for hooks and events
      const reconcileResult = {
        ...result,
        reclonedResources: mismatchedResources,
      };

      // Run afterSync hooks (fail-open) (HOOK-001)
      await runAfterSync(
        this.plugins,
        this.schema,
        "reconcile",
        transformedPayload,
        reconcileResult,
      );

      // Emit sync_applied event (EVT-003)
      this.eventBus.emit({
        type: "sync_applied",
        timestampMs: this.getTimestamp(),
        context: {
          phase: "reconcile",
          reclonedResources: mismatchedResources.sort(), // Stable sort for determinism
        },
      });
    } catch (err: any) {
      // Emit sync_failed event (EVT-003)
      this.eventBus.emit({
        type: "sync_failed",
        timestampMs: this.getTimestamp(),
        context: {
          phase: "reconcile",
          error: {
            code: err.code || "INTERNAL",
            message: err.message || "Reconcile failed",
          },
        },
      });
      throw err;
    }
  }

  /**
   * Schedule a push attempt.
   * If interval is set, this is a no-op (loop handles it).
   * If no interval, schedules immediate execution.
   */
  schedulePush() {
    if (this.pushInterval || this.inFlight) void this.expireOutbox();
    if (!this.pushInterval) setTimeout(() => void this.processPush(), 0);
  }

  /**
   * Compute interval backoff delay when push keeps failing
   */
  private computePushIntervalBackoff(): number {
    if (!this.pushInterval || this.pushConsecutiveFailures === 0) {
      return this.pushInterval || 0;
    }

    const backoffConfig = {
      baseMultiplier: this.config?.pushIntervalBackoff?.baseMultiplier ?? 2,
      maxDelayMs: this.config?.pushIntervalBackoff?.maxDelayMs ?? 300000, // 5 minutes
      jitterMs: this.config?.pushIntervalBackoff?.jitterMs ?? 1000,
    };

    // Exponential backoff: pushInterval * multiplier^consecutiveFailures
    const exponentialDelay =
      this.pushInterval *
      Math.pow(backoffConfig.baseMultiplier, this.pushConsecutiveFailures);

    // Add jitter
    const jitter = Math.random() * backoffConfig.jitterMs;

    // Cap at maxDelayMs
    return Math.min(exponentialDelay + jitter, backoffConfig.maxDelayMs);
  }

  withLocalWrite<T>(work: () => Promise<T>): Promise<T> {
    if (this.storage.withSyncLock) return this.storage.withSyncLock("write", work);
    const operation = Promise.allSettled(this.localWrites).then(work);
    this.localWrites.add(operation);
    const release = () => this.localWrites.delete(operation);
    void operation.then(release, release);
    return operation;
  }

  private stopRepairs() {
    this.repairAbort?.abort();
    clearTimeout(this.repairRetryTimer);
    this.repairRetryTimer = undefined;
  }

  suspendOutbox() {
    this.contextSwitching = true;
    this.outboxGeneration++;
    this.pushRerunRequested = false;
    this.stopRepairs();
    return () => {
      this.contextSwitching = false;
      if (!this.outboxSuspended) void this.processPush();
    };
  }

  private clearDeferredPush() {
    clearTimeout(this.deferredPushTimer);
    this.deferredPushTimer = undefined;
  }

  private async readOutbox(): Promise<DatafnChangelogEntry[]> {
    const entries = await this.storage.changelogList({ limit: 0xffffffff, includeDeferred: true });
    return entries.map((entry) => ({ ...entry, ...this.outboxUpdates.get(entry.seq) }));
  }

  private async updateOutbox(updates: ChangelogUpdate[]) {
    if (updates.length === 0) return;
    if (this.storage.changelogUpdate) await this.storage.changelogUpdate(updates);
    else for (const update of updates) {
      this.outboxUpdates.set(update.seq, { ...this.outboxUpdates.get(update.seq), ...update });
    }
  }

  private async clearSettledPrefix(entries?: DatafnChangelogEntry[]) {
    let throughSeq: number | undefined;
    const journal = entries ?? await this.readOutbox();
    // A locally refused write keeps its identity, and so its original send
    // deadline, for a retry under the same mutation ID.
    // Only while this adapter can drop other entries around it, and not for ever.
    const now = this.getTimestamp();
    const refusal = (entry: DatafnChangelogEntry) => !!this.storage.changelogPruneSettled && entry.settled && entry.staging &&
      now < this.pushDeadline(entry) + REFUSAL_RETENTION_MS;
    if (this.storage.changelogPruneSettled && journal.some((entry) =>
      (entry.repairPending && !entry.settled) || refusal(entry) || this.held(entry, now))) {
      const settled = journal.filter((entry) => entry.settled && !refusal(entry)).map(({ seq }) => seq);
      if (settled.length > 0) await this.storage.changelogPruneSettled(settled);
      return;
    }
    for (const entry of journal) {
      if (!entry.settled || refusal(entry)) break;
      throughSeq = entry.seq;
    }
    if (throughSeq === undefined) return;
    await this.storage.changelogAck({ throughSeq });
    for (const seq of this.outboxUpdates.keys()) if (seq <= throughSeq) this.outboxUpdates.delete(seq);
  }

  async clearLocalStorage() {
    this.stopRepairs();
    await this.withLocalWrite(async () => {
      this.outboxGeneration++;
      const epoch = Number(await this.readClearEpoch());
      await this.storage.clearAll();
      // Adapters that validate cursor keys keep the identity check alone.
      await this.storage.setCursor(CLEAR_EPOCH_CURSOR, String(epoch + 1)).catch(() => {});
      this.outboxUpdates.clear();
      this.clearDeferredPush();
      clearTimeout(this.expiryTimer);
    });
  }

  private async readClearEpoch(): Promise<string> {
    return (await this.storage.getCursor(CLEAR_EPOCH_CURSOR).catch(() => null)) ?? "0";
  }

  /**
   * When an edit stops being retried. Only an edit that was sent at least once has an unknown outcome
   * that age can expire, counted from that first send (the server's receipt starts then). An edit that
   * was never sent never expires. A write whose local apply never finished is never sent either, so it
   * expires from when it was written. An entry queued by an older client has no mark: it is bounded by
   * its queued time, and past that it is held rather than expired (see `held`). An adapter that cannot
   * store the sent mark across a restart keeps the old rule for everything, because after a restart it
   * cannot tell a resend from a first send, and a resend past the server's receipts would apply twice.
   */
  private pushDeadline(entry: DatafnChangelogEntry): number {
    const queued = Number.isFinite(entry.timestampMs) ? entry.timestampMs + this.maxPushAgeMs : Infinity;
    if (!this.storage.changelogUpdate) return queued;
    if (typeof entry.sentAt === "number") return entry.sentAt + this.maxPushAgeMs;
    return entry.staging || entry.sentAt === undefined ? queued : Infinity;
  }

  private held(entry: DatafnChangelogEntry, now: number): boolean {
    return !!this.storage.changelogUpdate && needsReview(entry, now, this.maxPushAgeMs);
  }

  /** Edits waiting for the app to resend or discard them (see `needsReview`). */
  async listHeldEdits(): Promise<DatafnChangelogEntry[]> {
    const now = this.getTimestamp();
    return (await this.readOutbox()).filter((entry) => this.held(entry, now));
  }

  /**
   * Settles held edits. "send" resends them, which applies twice if the server already applied one and
   * dropped its receipt; "discard" drops the edit and lets repair restore the server's copy of its rows.
   */
  async resolveHeldEdits(action: "send" | "discard", mutationIds?: readonly string[]): Promise<number> {
    if (action !== "send" && action !== "discard") throw new Error(`Unknown held edit action: ${String(action)}`);
    const resolved = await this.withLocalWrite(async () => {
      const held = (await this.listHeldEdits()).filter((entry) => {
        const id = getChangelogMutationId(entry);
        return !mutationIds || (id !== undefined && mutationIds.includes(id));
      });
      await this.updateOutbox(held.map(({ seq }) => action === "send" ? { seq, sentAt: null } : { seq, repairPending: true }));
      if (action === "discard" && held.length > 0) this.repairWanted = true;
      return held.length;
    });
    if (resolved > 0) this.schedulePush();
    return resolved;
  }

  private async expireOutbox() {
    const generation = this.outboxGeneration;
    try {
      await this.withLocalWrite(async () => {
        if (this.outboxSuspended || generation !== this.outboxGeneration) return;
        const active = (await this.readOutbox()).filter((entry) => !entry.settled && !entry.repairPending);
        const now = this.getTimestamp();
        const expired = active.filter((entry) => this.pushDeadline(entry) <= now && !this.held(entry, now));
        await this.updateOutbox(expired.map(({ seq, staging }) => ({
          seq, repairPending: true, deferredUntil: undefined, retryAfter: undefined, ...(staging && { staging: false }),
        })));
        const next = active.reduce((delay, entry) => {
          const age = this.pushDeadline(entry) - now;
          return age > 0 ? Math.min(age, delay) : delay;
        }, Infinity);
        clearTimeout(this.expiryTimer);
        if (Number.isFinite(next) && !this.outboxSuspended && generation === this.outboxGeneration) {
          this.expiryTimer = setTimeout(() => void this.expireOutbox().then(() => {
            if (this.repairWanted && !this.inFlight) void this.settleRepairs();
          }), Math.min(next, 2 ** 31 - 1));
          if (typeof this.expiryTimer === "object") this.expiryTimer.unref?.();
        }
        if (expired.length > 0) this.repairWanted = true;
        if (expired.length > 0) this.eventBus.emit({
          type: "sync_failed", timestampMs: now,
          context: { phase: "push", error: { code: "CONFLICT", message: "Offline changes exceeded the retry age" } },
        });
      });
    } catch (error) {
      console.error("Could not expire the DataFn outbox", error);
    }
  }

  /**
   * Process pending changelog entries
   */
  async processPush() {
    if (this.inFlight) {
      this.pushRerunRequested = true;
      return;
    }
    if (this.outboxSuspended) return;
    this.inFlight = true;
    const generation = this.outboxGeneration;
    const assertCurrent = () => {
      if (generation !== this.outboxGeneration) throw OUTBOX_CONTEXT_CHANGED;
    };

    let clearEpoch = "0";
    // Merges that will create their row, so a creation default can order them.
    let createsRow = new Set<string>();
    const pushPending = async () => {
      assertCurrent();
      const pending = await this.withLocalWrite(async () => {
        assertCurrent();
        clearEpoch = await this.readClearEpoch();
        const entries = await this.readOutbox();
        await this.clearSettledPrefix(entries);
        if (entries.some((entry) => entry.repairPending && !entry.settled)) this.repairWanted = true;
        const now = this.getTimestamp();
        const wallTime = Date.now();
        const active = entries.filter((entry) => !entry.settled);
        createsRow = this.mergesThatCreate(active);
        const blocked: ReturnType<typeof mutationFootprint>[] = [];
        const repairs: ReturnType<typeof mutationFootprint>[] = [];
        const released: ChangelogUpdate[] = [];
        const pending: DatafnChangelogEntry[] = [];
        let wakeAfter = Infinity;
        for (const entry of active) {
          if (!this.isOnline) break;
          const deferDelay = (entry.deferredUntil ?? 0) - wallTime;
          const retryDelay = (entry.retryAfter ?? 0) - now;
          const delay = Math.max(deferDelay, retryDelay);
          const footprint = mutationFootprint(this.schema, entry.mutation, entry.unlinks, entry.cascades);
          if (entry.staging || entry.repairPending || this.pushDeadline(entry) <= now ||
              repairs.some((repair) => dependsOnRepair(this.schema, entry.mutation, footprint, repair, createsRow))) {
            repairs.push(footprint);
            continue;
          }
          if (delay > 0 || blocked.some((previous) => overlaps(previous, footprint))) {
            if (delay > 0) wakeAfter = Math.min(wakeAfter, delay);
            blocked.push(footprint);
            continue;
          }
          if (entry.deferredUntil !== undefined) released.push({ seq: entry.seq, deferredUntil: undefined });
          pending.push(entry);
        }
        await this.updateOutbox(released);
        this.scheduleDeferredPush(wakeAfter);
        return pending;
      });
      if (pending.length === 0 || !this.isOnline) {
        // A pass that finds nothing eligible must not leave the loop on a one-shot backoff timer.
        if (pending.length === 0) this.restorePushInterval();
        return;
      }
      this.emitSyncStarted("push", { pendingCount: pending.length });

      const batchClientId = getChangelogClientId(pending[0]);
      const batchEnd = pending.findIndex((entry) => getChangelogClientId(entry) !== batchClientId);
      const candidates = pending.slice(0, Math.min(
        this.pushBatchSize, batchEnd === -1 ? pending.length : batchEnd,
      ));
      const targetKey = ({ mutation }: DatafnChangelogEntry) => JSON.stringify([mutation.resource, mutation.id]);
      const compacting = new Set<string>();
      const deleteTargets = candidates.flatMap(({ mutation: { operation, resource, id } }) =>
        operation === "delete" && typeof resource === "string" && typeof id === "string" &&
          this.writableRecordFieldsByResource.has(resource) ? [{ resource, id }] : []);
      // Independent targets are read together, not one storage round trip at a time.
      const present = await Promise.all(deleteTargets.map(({ resource, id }) => this.storage.getRecord(resource, id)));
      deleteTargets.forEach(({ resource, id }, index) => {
        if (!present[index]) compacting.add(JSON.stringify([resource, id]));
      });
      const selectBatch = (entries = candidates, allowCompaction = true) => {
        const selected: Array<{ entry: DatafnChangelogEntry; footprint: ReturnType<typeof mutationFootprint> }> = [];
        const skipped: ReturnType<typeof mutationFootprint>[] = [];
        return entries.filter((entry) => {
          const key = targetKey(entry);
          const footprint = mutationFootprint(this.schema, entry.mutation, entry.unlinks, entry.cascades);
          const dependent = selected.some((earlier) =>
            targetKey(earlier.entry) === key ? !(allowCompaction && compacting.has(key)) :
              dependsOnRepair(this.schema, entry.mutation, footprint, earlier.footprint, createsRow) ||
              dependsOnRepair(this.schema, earlier.entry.mutation, earlier.footprint, footprint, createsRow));
          if (dependent || skipped.some((earlier) => overlaps(earlier, footprint))) {
            skipped.push(footprint);
            return false;
          }
          selected.push({ entry, footprint });
          return true;
        });
      };
      const sanitizeBatch = (entries: DatafnChangelogEntry[]) => entries.map((p) => {
        const mutation = sanitizeChangelogMutationForSchema(
          this.writableRecordFieldsByResource,
          this.writableRecordDefaultsByResource,
          this.writableRelationMetadataByResource,
          p.mutation,
        );
        const mutationId = getChangelogMutationId(p);
        if (
          !mutationId ||
          typeof mutation !== "object" ||
          mutation === null ||
          Array.isArray(mutation) ||
          typeof (mutation as Record<string, unknown>).mutationId === "string"
        ) {
          return mutation;
        }
        return { ...mutation, mutationId };
      });
      let batchPending: DatafnChangelogEntry[];
      let sanitizedMutations: ReturnType<typeof sanitizeBatch>;
      let compacted: Awaited<ReturnType<typeof this.compactDeletedRecordMutations>>;
      for (;;) {
        batchPending = selectBatch();
        sanitizedMutations = sanitizeBatch(batchPending);
        compacted = await this.compactDeletedRecordMutations(sanitizedMutations);
        const confirmed = new Set(batchPending.filter((entry) =>
          compacted.omittedMutationIds.has(getChangelogMutationId(entry) ?? ""),
        ).map(targetKey));
        const remainingWrites = new Set<string>();
        for (const entry of batchPending) {
          if (compacted.omittedMutationIds.has(getChangelogMutationId(entry) ?? "") ||
              !isRecordMutationOperation(entry.mutation.operation)) continue;
          const key = targetKey(entry);
          if (remainingWrites.has(key)) confirmed.delete(key);
          remainingWrites.add(key);
        }
        const invalid = [...compacting].filter((key) => !confirmed.has(key));
        if (invalid.length === 0) break;
        // Selection can withhold a replacing delete. Rebuild without any
        // exception that the actual compacted payload did not earn.
        for (const key of invalid) compacting.delete(key);
      }
      let mutations = compacted.mutations;
      const retryUntil = batchPending.reduce((deadline, entry) => Math.min(deadline, this.pushDeadline(entry)), Infinity);

      // The default transport also checks immediately before each fetch.
      const beforeSend = () => {
        assertCurrent();
        if (this.getTimestamp() >= retryUntil) throw PUSH_AGE_LIMIT_REACHED;
      };
      const settled = new Set<string>();
      const refused = new Set<string>();
      const hasMore = batchPending.length < pending.length;
      const liveBatch = async () => {
        // A clear, here or in another tab, ends this batch even if a new entry
        // reuses its sequence and mutation identity.
        if (await this.readClearEpoch() !== clearEpoch) return [];
        const live = new Map((await this.readOutbox()).map((entry) => [entry.seq, entry]));
        return batchPending.filter(({ seq, clientId, mutationId }) =>
          live.get(seq)?.clientId === clientId && live.get(seq)?.mutationId === mutationId);
      };
      const deferUnresolved = () => this.withLocalWrite(async () => {
        assertCurrent();
        const retryAt = this.getTimestamp() + Math.max(1, computeBackoffDelay(this.pushConsecutiveFailures, {
          baseDelayMs: this.config?.pushRetryBackoff?.baseDelayMs ?? 1_000,
          multiplier: this.config?.pushRetryBackoff?.multiplier ?? 2,
          maxDelayMs: this.config?.pushRetryBackoff?.maxDelayMs ?? 60_000,
          jitterMs: this.config?.pushRetryBackoff?.jitterMs ?? 0,
        }));
        const updates = (await liveBatch()).flatMap((entry) => {
          const id = getChangelogMutationId(entry);
          if (id && (settled.has(id) || refused.has(id))) return [];
          return [{ seq: entry.seq, retryAfter: Math.min(retryAt, this.pushDeadline(entry)) }];
        });
        if (updates.length > 0 || hasMore) {
          await this.updateOutbox(updates);
          this.pushRerunRequested = true;
        }
      });
      const markSent = async (sent: ReadonlySet<string>) => {
        const marked = await this.withLocalWrite(async () => {
          assertCurrent();
          const now = this.getTimestamp();
          const updates = (await liveBatch()).flatMap((entry) => {
            const id = getChangelogMutationId(entry);
            return entry.sentAt === null && id !== undefined && sent.has(id) ? [{ seq: entry.seq, sentAt: now }] : [];
          });
          await this.updateOutbox(updates);
          return updates.length > 0;
        });
        // The age limit starts here, so the idle expiry timer has to be set for it.
        if (marked) void this.expireOutbox();
      };
      const persistResult = (result: PushSyncResult, sent: ReadonlySet<string>) => this.withLocalWrite(async () => {
        const applied = new Set<string | undefined>((result.ok ? mutations.map(getChangelogMutationId) : result.applied ?? [])
          .filter((id) => id !== undefined && sent.has(id)));
        const errors = new Map(result.errors?.filter((error) => error.mutationId !== undefined && sent.has(error.mutationId)).map((error) => [error.mutationId, error]));
        const ambiguousDeletes = new Set<string>();
        for (const deletes of compacted.replacingDeleteIdsByMutationId.values()) {
          if ([...deletes].some((id) => applied.has(id))) continue;
          for (const id of deletes) if (errors.get(id)?.retryable !== false) ambiguousDeletes.add(id);
        }
        const updates: ChangelogUpdate[] = [];
        const refusedTimezones: DatafnChangelogEntry[] = [];
        const laterEdits = async (entry: DatafnChangelogEntry) => (await this.readOutbox()).filter((later) =>
          later.seq > entry.seq && targetKey(later) === targetKey(entry) && !later.settled && !later.repairPending);
        for (const entry of await liveBatch()) {
          const id = getChangelogMutationId(entry);
          if (!id || settled.has(id) || refused.has(id)) continue;
          const error = errors.get(id);
          const deletes = compacted.replacingDeleteIdsByMutationId.get(id) ?? [];
          const successors = compacted.supersedingWriteIdsByMutationId.get(id) ?? [];
          const superseded = [...deletes, ...successors].some((successor) => applied.has(successor));
          const isRefusedTimezone = error?.retryable === false && !applied.has(id) && !superseded &&
            entry.mutation.resource === TIMEZONE_CHANGE_RESOURCE_NAME;
          if (isRefusedTimezone && ["insert", "merge", "replace"].includes(entry.mutation.operation as string)) {
            refusedTimezones.push(entry);
          }
          const cutoffIds = (candidate: string) => errors.get(candidate)?.retryable === false &&
            errors.get(candidate)?.message?.endsWith(LEGACY_RECEIPT_CUTOFF);
          if (applied.has(id) || superseded) {
            settled.add(id);
            updates.push({ seq: entry.seq, settled: true, retryAfter: undefined });
          } else if (cutoffIds(id) || ambiguousDeletes.has(id) ||
              [...deletes].some((candidate) => cutoffIds(candidate) || ambiguousDeletes.has(candidate)) ||
              (entry.mutation.operation === "delete" && error?.retryable !== false &&
                batchPending.some((later) => later.seq > entry.seq && targetKey(later) === targetKey(entry) &&
                  applied.has(getChangelogMutationId(later)))) ||
              // Only the server can tell which timezone change it has after a conflict or a refused edit,
              // and a later edit may hold just some fields: it waits until the server's row is back.
              (isRefusedTimezone && (error.code === "CONFLICT" || entry.mutation.operation !== "insert" ||
                (await laterEdits(entry)).length > 0))) {
            // Preserve ambiguous compacted writes for repair. Replaying them
            // could resurrect a deleted record or delete a confirmed recreate.
            refused.add(id);
            this.repairWanted = true;
            updates.push({ seq: entry.seq, repairPending: true, retryAfter: undefined });
          } else if (error?.retryable === false) {
            settled.add(id);
            updates.push({ seq: entry.seq, settled: true, retryAfter: undefined });
          }
        }
        // Every date is read in the stored timezone changes, so a refused one may not stay, not even
        // until a repair has read the server's. First, as a settled entry is not looked at again
        // after a restart.
        const refusedIds = refusedTimezones.map(({ mutation }) => mutation.id as string);
        for (const entry of refusedTimezones) {
          await this.storage.deleteRecord(TIMEZONE_CHANGE_RESOURCE_NAME, entry.mutation.id as string);
          // Later edits of it, made while the request was under way, are still to be sent.
          for (const later of await laterEdits(entry)) if (!later.staging) await this.reapplyEdit(later);
        }
        await this.updateOutbox(updates);
        await this.clearSettledPrefix();
        emitTimezoneDeletes(this.eventBus, {
          ok: true, records: {}, deleted: { [TIMEZONE_CHANGE_RESOURCE_NAME]: refusedIds }, cursors: {},
        }, "reconcile", this.getTimestamp);
      });
      let pushResult = await this.pushWithRetries(mutations, batchClientId, retryUntil, beforeSend, persistResult, markSent);
      if (pushResult === PUSH_AGE_LIMIT_REACHED) {
        this.pushRerunRequested = true;
        return;
      }
      assertCurrent();

      if (
        pushResult &&
        !pushResult.ok &&
        compacted.omittedMutationIds.size > 0
      ) {
        const unresolved = batchPending.filter((entry) => {
          const id = getChangelogMutationId(entry);
          return id !== undefined && !settled.has(id) && !refused.has(id);
        });
        if (unresolved.some((entry) => compacted.omittedMutationIds.has(getChangelogMutationId(entry)!)) &&
            selectBatch(unresolved, false).length === unresolved.length) {
          // A rejected delete may leave several edits pending on one record.
          // Let the normal outbox pass handle them if they cannot travel together.
          mutations = sanitizedMutations.filter((_, index) => {
            const id = getChangelogMutationId(batchPending[index]);
            return id === undefined || (!refused.has(id) && (!compacted.omittedMutationIds.has(id) || !settled.has(id)));
          });
          pushResult = await this.pushWithRetries(mutations, batchClientId, retryUntil, beforeSend, persistResult, markSent);
          if (pushResult === PUSH_AGE_LIMIT_REACHED) {
            this.pushRerunRequested = true;
            return;
          }
          if (!pushResult) {
            this.pushConsecutiveFailures++;
            this.applyPushIntervalBackoff();
            return;
          }
          assertCurrent();
        }
      }

      if (pushResult) {
        assertCurrent();
        await deferUnresolved();
        if (settled.size === 0 && refused.size === 0) {
          this.pushConsecutiveFailures++;
          this.applyPushIntervalBackoff();
          return;
        }

        // Success: reset consecutive failures
        this.pushConsecutiveFailures = 0;

        // If we were in backoff mode, re-establish the regular interval
        this.restorePushInterval();

        // 3a. Advance per-table cursors from push response (FIX-B)
        // This prevents the client from re-fetching its own changes on the next pull.
        if (pushResult.cursors) {
          for (const [resource, cursor] of Object.entries(pushResult.cursors)) {
            await setCursorMonotonically(this.storage, resource, cursor);
          }
        }

        // Trigger pull if foreign changes exist since last sync (SYNC-PULL-002)
        if (pushResult.cursor) {
          const stored =
            (await this.storage.getCursor(GLOBAL_CURSOR_KEY)) || "0";
          const storedSeq = parseInt(stored, 10);

          if (pushResult.cursorBefore !== undefined) {
            // cursorBefore = global seq before this push allocated any sequences.
            // If cursorBefore == storedSeq, no other client wrote changes since our last
            // pull — advance the global cursor locally and skip the redundant pull.
            // If cursorBefore != storedSeq, foreign changes exist — pull to fetch them.
            const beforeSeq = parseInt(pushResult.cursorBefore, 10);
            if (beforeSeq === storedSeq) {
              // No foreign changes — advance cursor locally (global) and skip pull
              await setCursorMonotonically(this.storage, GLOBAL_CURSOR_KEY, pushResult.cursor);
            } else {
              // Foreign changes exist — pull to fetch them
              setTimeout(() => this.pullNow(), 0);
            }
          } else {
            // Server did not return cursorBefore; use cursor comparison.
            const serverSeq = parseInt(pushResult.cursor, 10);
            if (serverSeq > storedSeq) {
              setTimeout(() => this.pullNow(), 0);
            }
          }
        }

      } else {
        // Failure: increment consecutive failures and apply interval backoff
        this.pushConsecutiveFailures++;
        this.applyPushIntervalBackoff();
      }
    };
    try {
      await this.expireOutbox();
      if (this.storage.withSyncLock) await this.storage.withSyncLock("outbox", pushPending);
      else await pushPending();
    } catch (err) {
      if (err !== OUTBOX_CONTEXT_CHANGED) console.error("Sync engine internal error", err);
    } finally {
      this.inFlight = false;
      if (this.pushRerunRequested) {
        this.pushRerunRequested = false;
        const nextGeneration = this.outboxGeneration;
        setTimeout(() => {
          if (nextGeneration === this.outboxGeneration) void this.processPush();
        }, 0);
      }
    }
    if (this.repairWanted && generation === this.outboxGeneration) await this.settleRepairs();
  }

  /**
   * Repairs refused and expired offline edits from an authoritative read.
   * The read holds no storage lock. Applying it takes the write lock and fails
   * if the local rows changed meanwhile, so the repair retries on its timer
   * instead of mixing states.
   */
  private settleRepairs(fromTimer = false): Promise<void> {
    if (this.repairing) return this.repairing.then(() => {});
    // An entry with a send in flight has no outcome yet. The push pass ends by coming back here.
    if (this.pushAttempt) return Promise.resolve();
    if (this.repairRetryTimer || this.outboxSuspended || !this.isOnline) return Promise.resolve();
    // Past the timer retries, a push pass may try again, but not on every tick.
    if (!fromTimer && this.repairFailures > MAX_REPAIR_TIMER_RETRIES && Date.now() - this.repairFailedAt < 60_000) return Promise.resolve();
    const generation = this.outboxGeneration;
    const assertCurrent = () => {
      if (generation !== this.outboxGeneration || this.repairAbort?.signal.aborted) throw OUTBOX_CONTEXT_CHANGED;
    };
    const controller = new AbortController();
    this.repairAbort = controller;
    const repairing = (async (): Promise<Array<[string, string[], boolean]>> => {
      try {
        this.repairWanted = false;
        const repaired = await this.repairOnce(controller.signal, assertCurrent);
        this.repairFailures = 0;
        return repaired;
      } catch (error) {
        if (error === OUTBOX_CONTEXT_CHANGED || controller.signal.aborted || generation !== this.outboxGeneration || !this.isOnline) return [];
        this.repairWanted = true;
        this.repairFailures++;
        this.repairFailedAt = Date.now();
        // After a few attempts the next push pass, reconnect or restart retries.
        if (this.repairFailures <= MAX_REPAIR_TIMER_RETRIES) {
          clearTimeout(this.repairRetryTimer);
          this.repairRetryTimer = setTimeout(() => {
            this.repairRetryTimer = undefined;
            void this.settleRepairs(true);
          }, Math.min(60_000, 1_000 * 2 ** (this.repairFailures - 1)));
          if (typeof this.repairRetryTimer === "object") this.repairRetryTimer.unref?.();
        }
        if (!(error instanceof OfflineRepairCheckpointMoved)) this.eventBus.emit({
          type: "sync_failed", timestampMs: this.getTimestamp(),
          context: { phase: "reconcile", error: { message: "Offline changes could not be reconciled" } },
        });
        return [];
      } finally {
        if (this.repairAbort === controller) this.repairAbort = undefined;
      }
    })();
    // The slot covers the storage work only; indexing below never holds up another repair.
    this.repairing = repairing;
    const release = () => { if (this.repairing === repairing) this.repairing = undefined; };
    void repairing.then(release, release);
    return repairing.then(async (repaired) => {
      if (repaired.length === 0) return;
      this.eventBus.emit({
        type: "sync_applied", timestampMs: this.getTimestamp(),
        context: { phase: "reconcile", resources: repaired.map(([resource]) => resource) },
      });
      // Dependent edits that waited for the repair can go now.
      if (!this.outboxSuspended) setTimeout(() => void this.processPush(), 0);
      if (this.startingSync) {
        // A slow provider here would queue the initial sync's own index updates behind it.
        this.deferredIndexing.push(...repaired);
        return;
      }
      await this.indexRepairedRows(repaired, controller.signal);
    });
  }

  private async repairOnce(signal: AbortSignal, assertCurrent: () => void): Promise<Array<[string, string[], boolean]>> {
    const begin = await this.withLocalWrite(async () => {
      assertCurrent();
      const outbox = await this.readOutbox();
      const entries = outbox.filter((entry) => entry.repairPending && !entry.settled);
      if (entries.length === 0) {
        // Nothing waits for repair, so an applying marker left by an interrupted one is stale.
        await this.advanceSharedRepairEpoch(true, true);
        return undefined;
      }
      return {
        entries, clearEpoch: await this.readClearEpoch(),
        fingerprint: await fingerprintRepairScope(this.storage, this.schema, entries, outbox),
      };
    });
    if (!begin) return [];
    const reads = {
      query: (payload: unknown) => this.readForRepair((_signal) => this.remote.query(payload), signal),
      clone: (payload: unknown) => this.readForRepair((_signal) => this.remote.clone(payload), signal),
    };
    const snapshot = await readOfflineRepair(this.schema, this.e2ee, reads, begin.entries, this.clientId, assertCurrent);
    // The outbox lock first, as a push pass takes it: a send still in flight, in
    // this tab or another, must record its outcome before its entry is repaired.
    const applying = <T>(work: () => Promise<T>) => this.storage.withSyncLock ? this.storage.withSyncLock("outbox", work) : work();
    return applying(() => this.withLocalWrite(async () => {
      assertCurrent();
      const outbox = await this.readOutbox();
      // A clear in this or another tab since the read began makes it stale, even if the same rows came back.
      if (await this.readClearEpoch() !== begin.clearEpoch ||
          await fingerprintRepairScope(this.storage, this.schema, begin.entries, outbox) !== begin.fingerprint) {
        throw new OfflineRepairCheckpointMoved();
      }
      // Before any row changes, so another client's older snapshot cannot overwrite them.
      await this.advanceSharedRepairEpoch(false);
      // The index no longer matches once the rows change. Clear its marker now, stored with them, so a
      // reload before the index update rebuilds it; the update marks it current again.
      const indexWasCurrent = await this.invalidateSearchIndexes(snapshot.resources);
      const rejected: DatafnChangelogEntry[] = [];
      try {
        await includeMissingSnapshotRows(this.storage, snapshot);
        await applyPullResult(this.storage, snapshot.changes);
        emitTimezoneDeletes(this.eventBus, snapshot.changes, "reconcile", this.getTimestamp);
        for (const entry of outbox) {
          if (entry.settled || entry.repairPending || entry.staging) continue;
          const target = changelogTarget(entry);
          if (!target || (!snapshot.targets.has(target.key) && !snapshot.tables.has(target.resource))) continue;
          const definition = this.schema.resources.find(({ name }) => name === target.resource);
          const version = entry.mutation.version;
          if (!definition || (version !== undefined && version !== definition.version)) {
            rejected.push(entry);
            continue;
          }
          // A storage failure ends this attempt: the repair entries stay pending and it runs again.
          await this.reapplyEdit(entry);
        }
        assertCurrent();
      } catch (error) {
        // Only this repair's entries stay pending. Leaving the applying mark set would
        // keep every snapshot of the database from applying for as long as it fails.
        await this.advanceSharedRepairEpoch(true).catch(() => {});
        throw error;
      }
      // Done: a snapshot another client began while this apply ran is stale too.
      await this.advanceSharedRepairEpoch(true);
      this.repairApplies++;
      await this.updateOutbox([
        ...begin.entries.map(({ seq }) => ({ seq, settled: true, repairPending: false })),
        ...rejected.map(({ seq }) => ({ seq, settled: true })),
      ]);
      await this.clearSettledPrefix();
      for (const entry of rejected) this.eventBus.emit({
        type: "mutation_rejected", resource: entry.mutation.resource, ids: [entry.mutation.id],
        mutationId: getChangelogMutationId(entry), clientId: getChangelogClientId(entry),
        timestampMs: this.getTimestamp(), action: entry.mutation.operation,
        context: { code: "CONFLICT", message: "Offline change was written for an older schema version", path: "$" },
      } as any);
      return snapshot.resources.map((resource): [string, string[], boolean] => [resource, [
        ...recordIds(snapshot.changes.records[resource] ?? []),
        ...(snapshot.changes.deleted[resource] ?? []),
      ], indexWasCurrent.has(resource)]);
    }));
  }

  /** Shows a queued edit in storage again after the row it changes was put back or removed. */
  private async reapplyEdit(entry: DatafnChangelogEntry): Promise<void> {
    const { resource, id, operation, record } = entry.mutation as { [key: string]: any };
    if (resource === TIMEZONE_CHANGE_RESOURCE_NAME && operation === "merge" &&
        TIMEZONE_CHANGE_FIELDS.some((field) => record?.[field] == null) &&
        !(await this.storage.getRecord(resource, id))) {
      // Without its row, some of the fields would make a broken one. The edit stays queued.
      return;
    }
    try {
      await validateOfflineMutation(this.storage, this.schema, entry.mutation);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== "NOT_FOUND" && code !== "RELATION_RESTRICTED" &&
          code !== "DFQL_UNKNOWN_RELATION" && code !== "DFQL_UNSUPPORTED" && code !== "DFQL_INVALID") throw error;
      // Keep the younger write queued. A discarded predecessor may have
      // created the relation it depended on, so it cannot be shown locally.
      return;
    }
    await applyOptimisticMutationToStorage(
      this.storage, this.schema, entry.mutation, entry.timestampMs, entry.actorId ?? getChangelogClientId(entry),
    );
  }

  private async readForRepair<T>(read: (signal: AbortSignal) => Promise<T>, stopped: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const stop = () => controller.abort();
    stopped.addEventListener("abort", stop);
    const timer = setTimeout(stop, 15_000);
    try {
      if (stopped.aborted) throw OUTBOX_CONTEXT_CHANGED;
      const interrupted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(new Error("Offline repair read interrupted")), { once: true });
      });
      return await Promise.race([read(controller.signal), interrupted]);
    } finally {
      clearTimeout(timer);
      stopped.removeEventListener("abort", stop);
    }
  }

  /** Clears the stored current-marker of each search index among `resources`; returns those that had it. */
  private async invalidateSearchIndexes(resources: readonly string[]): Promise<Set<string>> {
    const was = new Set<string>();
    if (!this.searchProvider || isNativeBackedSearchProvider(this.searchProvider)) return was;
    for (const resource of resources) {
      const fingerprint = this.getSearchIndexFingerprint(resource);
      if (!fingerprint) continue;
      if (await isSearchIndexMarkedCurrent({ storage: this.storage, resource, fingerprint })) was.add(resource);
      await this.clearSearchIndexComplete(resource);
    }
    return was;
  }

  private async indexRepairedRows(repaired: Array<[string, string[], boolean]>, signal: AbortSignal) {
    const searchProvider = this.searchProvider;
    if (!searchProvider || isNativeBackedSearchProvider(searchProvider)) return;
    for (const [resource, ids, wasCurrent] of repaired) {
      if (signal.aborted) return;
      try {
        await indexStoredRecords(searchProvider, this.storage, resource, ids);
        // The marker was cleared when the rows changed, so a reload before this point rebuilds the index.
        if (wasCurrent) await this.markSearchIndexComplete(resource);
      } catch {
        await this.clearSearchIndexComplete(resource);
      }
    }
  }

  private scheduleDeferredPush(delay: number) {
    this.clearDeferredPush();
    if (delay === Infinity) return;
    this.deferredPushTimer = setTimeout(() => void this.processPush(), Math.min(Math.max(0, delay), 2 ** 31 - 1));
    if (typeof this.deferredPushTimer === "object") this.deferredPushTimer.unref?.();
  }

  async closeStorage(shouldClose: () => boolean = () => true) {
    const close = () => this.withLocalWrite(async () => {
      // Judged under the write lock: a newer client may have taken the adapter meanwhile.
      if (shouldClose()) await this.storage.close();
    });
    if (!this.pushAttempt) return close();
    // A context switch can finish while its old connection records a reply.
    void this.pushAttempt.then(close, close).catch(() => {});
  }

  private async sendOutboxAttempt(
    payload: unknown,
    beforeSend: () => void,
    markSent: () => Promise<void>,
    record: (response: any) => Promise<void>,
  ): Promise<any> {
    beforeSend();
    const attempt = (async () => {
      // The sent mark is stored just before the request leaves, after any header, route and credential
      // setup that can still fail without sending anything.
      const response = await (this.remote instanceof DefaultHttpTransport
        ? this.remote.pushOutbox(payload, async () => { beforeSend(); await markSent(); })
        : markSent().then(() => this.remote.push(payload)));
      await record(response);
      return response;
    })();
    this.pushAttempt = attempt;
    try { return await attempt; } finally { this.pushAttempt = undefined; }
  }

  /**
   * Push mutations with retry policy
   * Returns result if successful, null if exhausted retries
   * Implements HOOK-001, EVT-003, and RET-001 (exponential backoff)
   */
  private async pushWithRetries(
    mutations: any[],
    clientId: string,
    retryUntil: number,
    beforeSend: () => void,
    persistResult: (result: PushSyncResult, sent: ReadonlySet<string>) => Promise<void>,
    markSent: (sent: ReadonlySet<string>) => Promise<void>,
  ): Promise<PushSyncResult | null | typeof PUSH_AGE_LIMIT_REACHED> {
    let attempt = 0;
    // Initial attempt (0) + retries
    const maxAttempts = 1 + this.pushMaxRetries;

    // Get backoff configuration (PHASE_08: RET-001)
    const backoffConfig = {
      baseDelayMs: this.config?.pushRetryBackoff?.baseDelayMs ?? 1000,
      multiplier: this.config?.pushRetryBackoff?.multiplier ?? 2,
      maxDelayMs: this.config?.pushRetryBackoff?.maxDelayMs ?? 60000,
      jitterMs: this.config?.pushRetryBackoff?.jitterMs ?? 500,
    };

    // Prepare payload for hooks
    const payload = {
      clientId,
      mutations,
    };

    // Run beforeSync hooks (fail-closed) (HOOK-001)
    let transformedPayload: any;
    let payloadForRemote: any;
    try {
      transformedPayload = await runBeforeSync(
        this.plugins,
        this.schema,
        "push",
        payload,
      );
      payloadForRemote = await encryptPushPayloadForE2ee(
        this.schema,
        this.e2ee,
        transformedPayload,
      );
    } catch (err: any) {
      if (this.getTimestamp() >= retryUntil) return PUSH_AGE_LIMIT_REACHED;
      // beforeSync failed, emit sync_failed and return
      this.eventBus.emit({
        type: "sync_failed",
        timestampMs: this.getTimestamp(),
        context: {
          phase: "push",
          error: {
            code: err.code || "INTERNAL",
            message: err.message || "Push beforeSync hook failed",
          },
        },
      });
      return null;
    }

    while (attempt < maxAttempts) {
      if (this.getTimestamp() >= retryUntil) return PUSH_AGE_LIMIT_REACHED;
      attempt++;
      let committing = false;
      try {
        const sentIds = new Set<string>((payloadForRemote?.mutations ?? [])
          .map((mutation: { mutationId?: unknown }) => mutation?.mutationId)
          .filter((id: unknown): id is string => typeof id === "string"));
        const response: any = await this.sendOutboxAttempt(payloadForRemote, beforeSend, () => markSent(sentIds), async (response) => {
          const result = response.result;
          if (result && (response.ok || result.applied?.length || hasTerminalMutationError(result) ||
            (attempt === maxAttempts && result.errors?.some((error: PushMutationError) => error.retryable === true)))) {
            committing = true;
            // A hook may have changed what travels, so only that can be acknowledged.
            await persistResult(result, new Set<string>((payloadForRemote?.mutations ?? [])
              .map((mutation: { mutationId?: unknown }) => mutation?.mutationId)
              .filter((id: unknown): id is string => typeof id === "string")));
          }
        });

        if (committing) {
          const result = response.result as PushSyncResult;
          // Run afterSync hooks (fail-open) (HOOK-001)
          await runAfterSync(
            this.plugins,
            this.schema,
            "push",
            transformedPayload,
            result,
          );

          // Emit sync_applied/sync_failed event (EVT-003)
          this.eventBus.emit({
            type: result.ok ? "sync_applied" : "sync_failed",
            timestampMs: this.getTimestamp(),
            context: {
              phase: "push",
              cursor: result.cursor || null,
              appliedCount: result.applied ? result.applied.length : 0,
              errors: result.errors ?? [],
            },
          });

          return result;
        } else {
          // Protocol error (e.g. invalid clientId) or server rejection
          throw Object.assign(new Error(response.error?.message || "Push rejected by server"), {
            code: response.error?.code, retryable: response.error?.details?.retryable,
          });
        }
      } catch (err: any) {
        if (committing || err === OUTBOX_CONTEXT_CHANGED) throw err;
        if (err === PUSH_AGE_LIMIT_REACHED || this.getTimestamp() >= retryUntil) return PUSH_AGE_LIMIT_REACHED;
        // If this was the last attempt
        if (attempt === maxAttempts || err.retryable === false) {
          this.eventBus.emit({
            type: "sync_failed",
            timestampMs: this.getTimestamp(),
            context: {
              phase: "push",
              attempts: attempt,
              error: {
                code: err.code || "INTERNAL",
                message: err.message || "Push failed",
              },
            },
          });
          return null;
        }
        
        // Compute backoff delay (PHASE_08: RET-001)
        // Note: attempt is 1-indexed (first attempt is 1), so use attempt-1 for backoff calculation
        const delay = computeBackoffDelay(attempt - 1, backoffConfig);
        
        // Emit sync_retry event (PHASE_08: RET-001)
        this.eventBus.emit({
          type: "sync_retry",
          timestampMs: this.getTimestamp(),
          context: {
            phase: "push",
            attempt,
            delayMs: delay,
          },
        });
        
        // Wait before next retry
        await sleep(Math.min(delay, Math.max(0, retryUntil - this.getTimestamp())));
        // Loop to retry
      }
    }

    return null;
  }

  /** Keys of the records that queued merges create rather than update. Unknown counts as creating. */
  private mergesThatCreate(entries: readonly DatafnChangelogEntry[]): Set<string> {
    return new Set(entries.flatMap(({ mutation: { operation, resource, id }, creates }) =>
      operation === "merge" && creates !== false && typeof resource === "string" && typeof id === "string"
        ? [JSON.stringify([resource, id])] : []));
  }

  private restorePushInterval(): void {
    if (!this.pushIntervalBackoffActive || !this.pushInterval || this.outboxSuspended) return;
    this.pushIntervalBackoffActive = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setInterval(() => this.processPush(), this.pushInterval);
  }

  private applyPushIntervalBackoff(): void {
    if (!this.pushInterval) return;

    if (this.timer && !this.pushIntervalBackoffActive) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.pushIntervalBackoffActive = true;

    const backoffDelay = this.computePushIntervalBackoff();
    this.timer = setTimeout(() => {
      this.processPush();
    }, backoffDelay);
  }

  private emitSyncStarted(
    phase: DatafnSyncPhase,
    context: Record<string, unknown> = {},
  ): void {
    this.eventBus.emit({
      type: "sync_started",
      timestampMs: this.getTimestamp(),
      context: {
        ...context,
        phase,
      },
    });
  }
}
