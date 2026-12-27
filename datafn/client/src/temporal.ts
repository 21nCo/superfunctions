import {
  TIMEZONE_CHANGE_RESOURCE_NAME,
  createTimezoneResolver,
  resolveTemporalBucketKey,
  resolveTemporalLocalTime,
  resolveTemporalPeriodRange,
  time,
  timezoneChangeId,
  type DatafnEvent,
  type DatafnTemporalBucketInput,
  type DatafnTemporalPeriodInput,
  type DatafnTimezoneChangeRecord,
} from "@datafn/core";
import type { DatafnStorageAdapter } from "./storage.js";
import type { DatafnTable } from "./tables/table.js";

export type DatafnTemporalChangeSource = "manual" | "browser" | "system" | "import" | string;

export type RecordTimezoneChangeInput = {
  timezone: string;
  effectiveFrom?: number | string | Date;
  recordedAt?: number | string | Date;
  source?: DatafnTemporalChangeSource;
};

export interface DatafnTemporalApi {
  detectTimezone(): string | undefined;
  listTimezoneChanges(): Promise<DatafnTimezoneChangeRecord[]>;
  currentTimezone(instant?: number | string | Date): Promise<string>;
  resolveTimezone(instant?: number | string | Date): Promise<string>;
  recordTimezoneChange(
    input: RecordTimezoneChangeInput,
  ): Promise<{ ok: true; record: DatafnTimezoneChangeRecord } | { ok: false; error: unknown }>;
  setTimezone(
    timezone: string,
    options?: Omit<RecordTimezoneChangeInput, "timezone">,
  ): Promise<{ ok: true; changed: boolean; record?: DatafnTimezoneChangeRecord } | { ok: false; error: unknown }>;
  resolveRange(
    period: DatafnTemporalPeriodInput,
    options?: { timezone?: string; instant?: number | string | Date },
  ): Promise<{ start: number; end: number; timezone: string }>;
  resolveRangeSync(
    period: DatafnTemporalPeriodInput,
    options?: { timezone?: string; instant?: number | string | Date },
  ): { start: number; end: number; timezone: string };
  resolveBucket(
    input: DatafnTemporalBucketInput,
  ): Promise<number | string | Date | null>;
  resolveBucketSync(
    input: DatafnTemporalBucketInput,
  ): number | string | Date | null;
  resolveLocalTime(
    value: number | string | Date,
    options?: { timezone?: string; instant?: number | string | Date },
  ): Promise<number>;
  resolveLocalTimeSync(
    value: number | string | Date,
    options?: { timezone?: string; instant?: number | string | Date },
  ): number;
}

export interface TemporalApiDeps {
  storage?: DatafnStorageAdapter;
  temporalTable: DatafnTable;
  clientId: string;
  getTimestamp: () => number;
  defaultTimezone?: string | (() => string | undefined);
  detectTimezone?: () => string | undefined;
  /** Called each time the timezone changes that count have been read. */
  onChangesRead?: () => void;
}

/** Action of the event by which another tab tells that it cleared the storage they share. */
export const STORAGE_CLEARED = "clear";

/** Longest time a query waits for the timezone changes. */
const CHANGES_WAIT_MS = 3_000;

export function createTemporalApi(deps: TemporalApiDeps): DatafnTemporalApi & {
  /**
   * The timezone changes for a query to the server: those in storage once it
   * has the table. Until then, and without storage, loads them from the server
   * once, and gives those known so far when that fails or takes too long.
   */
  timezoneChangesForQuery(): Promise<readonly DatafnTimezoneChangeRecord[]>;
  /** The timezone changes for a read from storage: the same ones, without a load. */
  timezoneChangesForLocalRead(): Promise<readonly DatafnTimezoneChangeRecord[]>;
  /**
   * The timezone changes as last read; undefined before the first read. What a
   * read from storage found while they are still loading comes only with
   * `alsoUnfinished`: a query to the server may be read in another timezone.
   */
  knownTimezoneChanges(alsoUnfinished?: boolean): readonly DatafnTimezoneChangeRecord[] | undefined;
  /** Follows writes and syncs that can change the timezone changes. */
  handleEvent(event: DatafnEvent): void;
  /** Lets go of the changes this client wrote or loaded, after its storage was cleared. */
  forgetWrites(): void;
} {
  let cachedChanges: DatafnTimezoneChangeRecord[] = [];
  let hasReadChanges = false;
  // Whether a query to the server is read with the changes as last read.
  let areChangesSettled = false;
  // Counts what can change the outcome of a read that is under way.
  let changesVersion = 0;
  // What the kept load gave, without the changes deleted since.
  let serverChanges: DatafnTimezoneChangeRecord[] = [];
  let startedLoads = 0;
  // The load whose answer is kept; 0 while none has succeeded.
  let keptLoad = 0;
  // The last load started before storage was cleared: up to it, answers may hold cleared rows.
  let discardedLoads = 0;
  let changesWait: Promise<void> | undefined;
  // Changes this client has recorded, with the last load started before: its answer may lack them.
  const writtenChanges = new Map<string, { record: DatafnTimezoneChangeRecord; load: number }>();
  // Those of them that storage has not shown yet.
  const awaitedChanges = new Map<string, DatafnTimezoneChangeRecord>();
  // Deleted changes, with the last load started before: its answer may still have them.
  const deletedChanges = new Map<string, number>();
  // Changes being written; one deleted or cleared meanwhile is taken out.
  const pendingWrites = new Set<string>();

  const detectTimezone =
    deps.detectTimezone ??
    (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone;
      } catch {
        return undefined;
      }
    });

  const toMs = (value: number | string | Date | undefined): number => {
    if (value === undefined) return deps.getTimestamp();
    if (value instanceof Date) return value.getTime();
    if (typeof value === "number") return value;
    const trimmed = value.trim();
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return Number(trimmed);
    }
    return Date.parse(value);
  };

  const fallbackTimezone = (): string =>
    detectTimezone() ??
    (typeof deps.defaultTimezone === "function"
      ? deps.defaultTimezone()
      : deps.defaultTimezone) ??
    "UTC";

  const normalizeTimezone = (timezone: string): string | undefined => {
    const normalized = timezone.trim();
    if (!normalized) return undefined;
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: normalized }).format(0);
      return normalized;
    } catch {
      return undefined;
    }
  };

  const loadChanges = async (): Promise<DatafnTimezoneChangeRecord[]> => {
    if (!deps.storage) await loadServerChanges();
    return readChanges();
  };

  const loadServerChanges = async (): Promise<void> => {
    const load = ++startedLoads;
    const result = (await deps.temporalTable.query({
      select: ["id", "timezone", "effectiveFrom", "recordedAt", "source"],
      sort: ["effectiveFrom:asc"],
    } as any)) as { data?: Record<string, unknown>[] };
    if (load > keptLoad && load > discardedLoads) {
      keptLoad = load;
      serverChanges = normalizeChanges(result.data ?? [])
        .filter(({ id }) => (deletedChanges.get(id) ?? 0) < load);
      readChangesAgain();
    }
  };

  const readStoredChanges = async () => {
    // The state first: once it is "ready", the records are complete.
    const state = await deps.storage?.getHydrationState(TIMEZONE_CHANGE_RESOURCE_NAME);
    const records = await deps.storage?.listRecords(TIMEZONE_CHANGE_RESOURCE_NAME);
    return { isComplete: state === "ready", changes: normalizeChanges(records ?? []) };
  };

  /** Storage first, then what it does not have yet. */
  const mergeKnownChanges = (stored: Awaited<ReturnType<typeof readStoredChanges>>) => {
    for (const { id } of stored.changes) awaitedChanges.delete(id);
    const written = [...writtenChanges.values()]
      .filter(({ load }) => load >= keptLoad)
      .map(({ record }) => record);
    const loaded = stored.isComplete ? [] : mergeChanges(serverChanges, written);
    return mergeChanges(mergeChanges(loaded, stored.changes), [...awaitedChanges.values()]);
  };

  /**
   * The one place that decides which timezone changes count. With `forQuery`
   * it loads them when they are not known, and does without a storage that fails.
   */
  const readChanges = async (forQuery = false): Promise<DatafnTimezoneChangeRecord[]> => {
    let mayLoad = forQuery;
    for (;;) {
      const version = changesVersion;
      const stored = await readStoredChanges().catch((error: unknown) => {
        if (!forQuery) throw error;
        return { isComplete: false, changes: [] };
      });
      if (mayLoad && !stored.isComplete && !keptLoad) {
        const discarded = discardedLoads;
        await (changesWait ??= loadWithinLimit());
        // Once, unless a clear discarded that load.
        mayLoad = discarded !== discardedLoads;
      } else if (version === changesVersion) {
        cachedChanges = mergeKnownChanges(stored);
        hasReadChanges = true;
        areChangesSettled ||= forQuery || stored.isComplete || keptLoad > 0;
        deps.onChangesRead?.();
        return cachedChanges;
      }
    }
  };

  /** Before the first read nothing follows the changes yet. */
  const readChangesAgain = (): void => {
    changesVersion++;
    if (hasReadChanges) void readChanges().catch(() => {});
  };

  const handleEvent = (event: DatafnEvent): void => {
    if (event.type !== "mutation_applied" && event.type !== "sync_applied") return;
    if (event.resource === TIMEZONE_CHANGE_RESOURCE_NAME) {
      if (event.action === STORAGE_CLEARED) {
        if (deps.storage) forgetWrites();
        return;
      }
      // The sync engine reports a refused change that was queued as a delete. Any
      // other failed write says nothing about a change recorded before it.
      for (const id of event.action === "delete" ? event.ids ?? [] : []) {
        deletedChanges.set(id, startedLoads);
        serverChanges = serverChanges.filter((change) => change.id !== id);
        writtenChanges.delete(id);
        awaitedChanges.delete(id);
        pendingWrites.delete(id);
      }
    } else if (event.type !== "sync_applied") return;
    readChangesAgain();
  };

  const forgetWrites = (): void => {
    pendingWrites.clear();
    writtenChanges.clear();
    awaitedChanges.clear();
    // While the table loads, an answer also has the rows storage had. The next
    // query loads again, which brings those the server has.
    serverChanges = [];
    discardedLoads = startedLoads;
    changesWait = undefined;
    keptLoad = 0;
    readChangesAgain();
  };

  const loadWithinLimit = async (): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CHANGES_WAIT_MS);
    });
    const discarded = discardedLoads;
    const settle = () => {
      clearTimeout(timer);
      if (discarded === discardedLoads) changesWait = undefined;
    };
    await Promise.race([loadServerChanges().then(settle, settle), limit]);
  };

  const resolverForChanges = (changes: readonly DatafnTimezoneChangeRecord[]) =>
    createTimezoneResolver(changes, {
      defaultTimezone: fallbackTimezone,
    });

  const resolveTimezoneFromChanges = (
    changes: readonly DatafnTimezoneChangeRecord[],
    instant?: number | string | Date,
  ) =>
    resolverForChanges(changes)({
      instant: toMs(instant),
      field: "effectiveFrom",
      resource: TIMEZONE_CHANGE_RESOURCE_NAME,
    }) ?? fallbackTimezone();

  const resolveRangeWithChanges = (
    changes: readonly DatafnTimezoneChangeRecord[],
    period: DatafnTemporalPeriodInput,
    options?: { timezone?: string; instant?: number | string | Date },
  ) => {
    const timezone = options?.timezone && options.timezone !== "user"
      ? options.timezone
      : resolveTimezoneFromChanges(changes, options?.instant ?? period.at);
    const range = resolveTemporalPeriodRange(period, timezone);
    return { ...range, timezone };
  };

  const resolveBucketWithChanges = (
    changes: readonly DatafnTimezoneChangeRecord[],
    input: DatafnTemporalBucketInput,
  ) =>
    resolveTemporalBucketKey(input, {
      timezone: fallbackTimezone,
      timezoneResolver: resolverForChanges(changes),
    });

  const dateParts = (value: number | string | Date) => {
    const date = new Date(toMs(value));
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      second: date.getSeconds(),
      millisecond: date.getMilliseconds(),
    };
  };

  const resolveLocalTimeWithChanges = (
    changes: readonly DatafnTimezoneChangeRecord[],
    value: number | string | Date,
    options?: { timezone?: string; instant?: number | string | Date },
  ) => {
    const instant = options?.instant ?? value;
    const timezone = options?.timezone && options.timezone !== "user"
      ? options.timezone
      : resolveTimezoneFromChanges(changes, instant);
    return resolveTemporalLocalTime(dateParts(value), timezone);
  };

  return {
    detectTimezone,

    timezoneChangesForQuery: () => readChanges(true),

    timezoneChangesForLocalRead: () => readChanges(),

    knownTimezoneChanges: (alsoUnfinished = false) =>
      areChangesSettled || (alsoUnfinished && hasReadChanges) ? cachedChanges : undefined,

    handleEvent,

    forgetWrites,

    async listTimezoneChanges(): Promise<DatafnTimezoneChangeRecord[]> {
      return loadChanges();
    },

    async currentTimezone(instant?: number | string | Date): Promise<string> {
      return this.resolveTimezone(instant);
    },

    async resolveTimezone(instant?: number | string | Date): Promise<string> {
      return resolveTimezoneFromChanges(await loadChanges(), instant);
    },

    async recordTimezoneChange(input: RecordTimezoneChangeInput) {
      const timezone = typeof input.timezone === "string"
        ? normalizeTimezone(input.timezone)
        : undefined;
      if (!timezone) {
        return {
          ok: false as const,
          error: {
            code: "DFQL_INVALID",
            message: "Timezone must be a supported IANA timezone identifier",
            details: { path: "timezone" },
          },
        };
      }

      const effectiveFrom = toMs(input.effectiveFrom);
      const recordedAt = toMs(input.recordedAt);
      if (!Number.isFinite(effectiveFrom)) {
        return {
          ok: false as const,
          error: {
            code: "DFQL_INVALID",
            message: "effectiveFrom must resolve to a finite timestamp",
            details: { path: "effectiveFrom" },
          },
        };
      }
      if (!Number.isFinite(recordedAt)) {
        return {
          ok: false as const,
          error: {
            code: "DFQL_INVALID",
            message: "recordedAt must resolve to a finite timestamp",
            details: { path: "recordedAt" },
          },
        };
      }
      const record: DatafnTimezoneChangeRecord = {
        id: timezoneChangeId(
          effectiveFrom,
          timezone,
          `${recordedAt}:${deps.clientId}`,
        ),
        timezone,
        effectiveFrom,
        recordedAt,
        source: input.source ?? "manual",
      };

      // What counted before, so that live queries notice the difference.
      if (!hasReadChanges) await readChanges().catch(() => {});

      pendingWrites.add(record.id);
      try {
        const result = (await deps.temporalTable.mutate({
          operation: "insert",
          id: record.id,
          record,
          clientId: deps.clientId,
          mutationId: `temporal-tz-${record.id}`,
          context: "temporal_timezone_change",
        } as any)) as any;

        if (result && typeof result === "object" && "ok" in result && !result.ok) {
          return { ok: false as const, error: result };
        }

        if (pendingWrites.has(record.id)) {
          writtenChanges.set(record.id, { record, load: startedLoads });
          deletedChanges.delete(record.id);
          if (deps.storage) awaitedChanges.set(record.id, record);
        }
        changesVersion++;
        await readChanges().catch(() => {});
        return { ok: true as const, record };
      } catch (error) {
        return { ok: false as const, error };
      } finally {
        pendingWrites.delete(record.id);
      }
    },

    async setTimezone(timezone: string, options?: Omit<RecordTimezoneChangeInput, "timezone">) {
      const effectiveFrom = toMs(options?.effectiveFrom);
      const existing = await this.resolveTimezone(effectiveFrom);
      if (existing === timezone) {
        return { ok: true as const, changed: false };
      }

      const result = await this.recordTimezoneChange({
        timezone,
        effectiveFrom,
        recordedAt: options?.recordedAt,
        source: options?.source ?? "manual",
      });

      if (!result.ok) {
        return result;
      }

      return { ok: true as const, changed: true, record: result.record };
    },

    async resolveRange(period, options) {
      return resolveRangeWithChanges(await loadChanges(), period, options);
    },

    resolveRangeSync(period, options) {
      return resolveRangeWithChanges(cachedChanges, period, options);
    },

    async resolveBucket(input) {
      return resolveBucketWithChanges(await loadChanges(), input);
    },

    resolveBucketSync(input) {
      return resolveBucketWithChanges(cachedChanges, input);
    },

    async resolveLocalTime(value, options) {
      return resolveLocalTimeWithChanges(await loadChanges(), value, options);
    },

    resolveLocalTimeSync(value, options) {
      return resolveLocalTimeWithChanges(cachedChanges, value, options);
    },
  };
}

export { time };

function mergeChanges(
  changes: readonly DatafnTimezoneChangeRecord[],
  written: readonly DatafnTimezoneChangeRecord[],
): DatafnTimezoneChangeRecord[] {
  return normalizeChanges([
    ...changes.filter((change) => !written.some(({ id }) => id === change.id)),
    ...written,
  ]);
}

function normalizeChanges(records: readonly Record<string, unknown>[]): DatafnTimezoneChangeRecord[] {
  return records
    .filter((record): record is DatafnTimezoneChangeRecord =>
      typeof record.id === "string" &&
      typeof record.timezone === "string" &&
      typeof record.effectiveFrom === "number" &&
      typeof record.recordedAt === "number",
    )
    .sort((a, b) => a.effectiveFrom - b.effectiveFrom);
}
