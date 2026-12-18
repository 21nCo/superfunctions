/**
 * Commit-event delivery: claims due events, resolves them in a fenced
 * transaction and hands authorized ones to the application's idempotent sink.
 *
 * Every transition (claim, authorization, defer, retry, isolation) is a
 * conditional update in a transaction, followed by a read-back that must
 * equal the row the drainer expects, computed from a verified baseline: the
 * scanned row, checked against the keyed seals capture and authorization
 * wrote. A read-back that differs rolls the transition back, so the original
 * event survives. A scanned row that no longer matches its seals is never
 * adopted as a new baseline: it is isolated as "rejected" and later drains
 * skip it.
 */
import { randomUUID } from "crypto";
import type { Adapter } from "@superfunctions/db";

import type { DatafnLogger } from "../logger.js";
import {
  canProtectCommitEventDeletes,
  COMMIT_EVENT_OUTBOX_TABLE,
  commitEventNamespaceKey,
  type CommitEventJson,
  DatafnCommitEventsError,
  ensureCommitEventTables,
  forgetCommitEventFenceRow,
  invalidCommitEvents,
  requireCommitEventSealKeys,
  supportsCommitEventTransactions,
  updateCommitEventFence,
} from "./commit-events.js";
import {
  commitEventDecisionSealMatches,
  commitEventSealMatches,
  sealCommitEventDecision,
  type CommitEventSealKeys,
} from "./commit-event-seal.js";

const DEFAULT_DRAIN_LIMIT = 50;
const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const DEFAULT_RETRY_BASE_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 5 * 60 * 1000;
const MAX_ERROR_LENGTH = 1_000;
/** The longest lease, retry delay or defer DataFn schedules: ten years, well inside the Date range. */
export const MAX_COMMIT_EVENT_DELAY_MS = 10 * 365 * 24 * 60 * 60 * 1000;

/** The states a drain acts on. A "rejected" row is kept for its operator and never scanned. */
const ACTIVE_STATES = ["queued", "authorized"];

export interface DatafnCommitEvent {
  /** Stable id assigned when the event was enqueued with its write; the sink's idempotency key. */
  id: string;
  namespace: string;
  type: string;
  resource: string;
  recordId: string;
  payload: CommitEventJson;
  createdAt: string;
  /** Claims so far, this one included. */
  attempts: number;
  /** The current claim's fencing token; it rises with every claim. */
  generation: number;
}

export interface DatafnAuthorizedCommitEvent extends DatafnCommitEvent {
  /** The payload `resolve` returned with its "cleanup" decision. */
  decision: CommitEventJson;
}

export type DatafnCommitEventDecision =
  /** Authorized: record it durably and deliver. Final for this event. */
  | { action: "cleanup"; payload?: CommitEventJson }
  /** Nothing to do (for example, the object is referenced again): drop the event. */
  | { action: "skip" }
  /** Ask again later, after `delayMs` (default: the retry backoff). */
  | { action: "defer"; delayMs?: number };

export interface DrainCommitEventsOptions {
  /** The secret (or rotation list) the server's datafnCommitEventsPlugin was given. */
  secret: string | readonly string[];
  /**
   * Rechecks authoritative ownership and references and decides the event.
   * Runs inside a database transaction on `ctx.db` that has fenced this
   * event's claim and taken the namespace's commit-event fence; the decision
   * is written in the same transaction. Read through `ctx.db` only; a throw
   * retries the event with backoff.
   */
  resolve(event: DatafnCommitEvent, ctx: { db: Adapter }): Promise<DatafnCommitEventDecision>;
  /**
   * Performs the authorized external cleanup, outside any transaction. Called
   * again with the same event, decision and `idempotencyKey` (the event id)
   * after a failure, a lost acknowledgement or an expired lease, so it must
   * be idempotent. A throw retries the delivery; the decision is not
   * re-resolved.
   */
  deliver(
    event: DatafnAuthorizedCommitEvent,
    ctx: { idempotencyKey: string; generation: number; attempt: number },
  ): Promise<void>;
  /**
   * Other namespaces whose references `resolve` reads for `event`. Their
   * fences are taken with the event's own, in sorted order, before any read.
   */
  fenceNamespaces?(event: DatafnCommitEvent): readonly string[];
  /** Only events of this namespace (default: every namespace). */
  namespace?: string;
  /** Most events claimed in one call, a positive integer (default 50). */
  limit?: number;
  /** How long a claim keeps other drainers away (default 5 minutes). */
  leaseMs?: number;
  /** Exponential retry backoff: first delay and cap (defaults 1 second and 5 minutes). */
  retry?: { baseMs?: number; maxMs?: number };
  /** Clock in epoch milliseconds (default Date.now). */
  now?: () => number;
  logger?: DatafnLogger;
}

export interface DrainCommitEventsResult {
  /** Events this call claimed. */
  claimed: number;
  /** Delivered and acknowledged. */
  delivered: number;
  /** Resolved as "skip" and dropped. */
  skipped: number;
  /** Resolved as "defer". */
  deferred: number;
  /** Failed to resolve or deliver, or a transition was rolled back; the retry was scheduled. */
  retried: number;
  /**
   * Claim lost to another drainer (at claim time or later), or delivered but
   * not acknowledged; another drain settles it.
   */
  lost: number;
  /**
   * Could not be claimed (a database error), or failed and the retry or
   * isolation could not be recorded; a later drain tries it again.
   */
  stalled: number;
  /** No longer matched its seals and was isolated; no drain acts on it again. */
  rejected: number;
}

export interface CommitEventDrainer {
  /** Claims and settles due events once. */
  drain(): Promise<DrainCommitEventsResult>;
}

/** One outbox row, as stored. Integers are read as numbers; everything else as text. */
interface OutboxRow {
  id: string;
  namespace: string;
  namespaceKey: string;
  type: string;
  resource: string;
  recordId: string;
  payload: string;
  createdAt: string;
  eventSeal: string;
  state: string;
  decision: string;
  decisionSeal: string;
  generation: number;
  attempts: number;
  nextAttemptAt: string;
  lastError: string;
}

const COLUMNS: ReadonlyArray<[keyof OutboxRow, string]> = [
  ["id", "id"],
  ["namespace", "namespace"],
  ["namespaceKey", "namespace_key"],
  ["type", "type"],
  ["resource", "resource"],
  ["recordId", "record_id"],
  ["payload", "payload"],
  ["createdAt", "created_at"],
  ["eventSeal", "event_seal"],
  ["state", "state"],
  ["decision", "decision"],
  ["decisionSeal", "decision_seal"],
  ["generation", "generation"],
  ["attempts", "attempts"],
  ["nextAttemptAt", "next_attempt_at"],
  ["lastError", "last_error"],
];

function readRow(raw: Record<string, unknown>): OutboxRow {
  const text = (column: string) => (raw[column] === null || raw[column] === undefined ? "" : String(raw[column]));
  const int = (column: string) => (raw[column] === null || raw[column] === undefined ? Number.NaN : Number(raw[column]));
  return {
    id: text("id"),
    namespace: text("namespace"),
    namespaceKey: text("namespace_key"),
    type: text("type"),
    resource: text("resource"),
    recordId: text("record_id"),
    payload: text("payload"),
    createdAt: text("created_at"),
    eventSeal: text("event_seal"),
    state: text("state"),
    decision: text("decision"),
    decisionSeal: text("decision_seal"),
    generation: int("generation"),
    attempts: int("attempts"),
    nextAttemptAt: text("next_attempt_at"),
    lastError: text("last_error"),
  };
}

/** A transition whose read-back differs from the expected row: rolled back, never acted on. */
class RewrittenRowError extends DatafnCommitEventsError {
  constructor(column: string) {
    super(
      "DATAFN_COMMIT_EVENTS_STORAGE_MISMATCH",
      `The commit event's stored ${column} was not what the drain wrote; the change was rolled back`,
    );
  }
}

/** A scanned row that does not verify against its seals. */
class RejectedRowError extends DatafnCommitEventsError {
  constructor(reason: string) {
    super("DATAFN_COMMIT_EVENTS_STORAGE_MISMATCH", `The commit event does not match its seals: ${reason}`);
  }
}

class LostClaimError extends Error {}

/** A fence row went missing after the drainer ensured it; recreated on the next attempt. */
class MissingFenceError extends Error {}

function assertSameRow(actual: OutboxRow, expected: OutboxRow): void {
  for (const [field, column] of COLUMNS) {
    // Object.is, so a missing counter (NaN) on both sides reads as unchanged.
    if (!Object.is(actual[field], expected[field])) throw new RewrittenRowError(column);
  }
}

/**
 * Error text for `last_error`: at most `max` code points, never ending in half
 * a surrogate pair, with lone surrogates and NUL replaced, so PostgreSQL
 * stores exactly what the read-back expects.
 */
function storedText(text: string, max: number): string {
  return Array.from(text).slice(0, max).join("").replace(/\p{Surrogate}|\u0000/gu, "\uFFFD");
}

function parseJson(text: string): CommitEventJson | undefined {
  try {
    return JSON.parse(text) as CommitEventJson;
  } catch {
    return undefined;
  }
}

function nonNegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) invalidCommitEvents(`${name} must be a positive integer`);
  return value;
}

/** A positive delay of at most MAX_COMMIT_EVENT_DELAY_MS, so every scheduled time is a valid Date. */
function positiveDelay(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > MAX_COMMIT_EVENT_DELAY_MS) {
    invalidCommitEvents(`${name} must be a positive number of milliseconds, at most ${MAX_COMMIT_EVENT_DELAY_MS}`);
  }
  return value;
}

type NormalizedDecision =
  | { action: "cleanup"; payload: string }
  | { action: "skip" }
  | { action: "defer"; delayMs?: number };

function normalizeDecision(decision: DatafnCommitEventDecision): NormalizedDecision {
  const action = (decision as { action?: unknown } | null | undefined)?.action;
  if (action === "skip") return { action };
  if (action === "cleanup") {
    // Stored, sealed and delivered as JSON text, so the first delivery and
    // every replay see the same value.
    let payload: string | undefined;
    try {
      payload = JSON.stringify((decision as { payload?: CommitEventJson }).payload ?? null);
    } catch {
      payload = undefined;
    }
    if (payload === undefined) invalidCommitEvents("a cleanup decision's payload must be JSON");
    return { action, payload };
  }
  if (action === "defer") {
    const delayMs = (decision as { delayMs?: number }).delayMs;
    if (delayMs !== undefined && (typeof delayMs !== "number" || Number.isNaN(delayMs) || delayMs < 0)) {
      invalidCommitEvents("a defer decision's delayMs must be a non-negative number");
    }
    return { action, delayMs: delayMs === undefined ? undefined : Math.min(delayMs, MAX_COMMIT_EVENT_DELAY_MS) };
  }
  return invalidCommitEvents("resolve returned an unknown decision");
}

/**
 * Throws DATAFN_COMMIT_EVENTS_REQUIRE_TRANSACTIONS or
 * DATAFN_COMMIT_EVENTS_UNSUPPORTED_ADAPTER for an adapter the delivery path
 * cannot use: one without transactions, or one whose deletes commit events
 * cannot capture (only the memory adapter and PostgreSQL adapters with
 * transactions are supported).
 */
export function assertCommitEventDeliveryAdapter(db: Adapter): void {
  if (!supportsCommitEventTransactions(db)) {
    throw new DatafnCommitEventsError(
      "DATAFN_COMMIT_EVENTS_REQUIRE_TRANSACTIONS",
      "Draining commit events needs database transactions, and this adapter does not support them",
    );
  }
  const internal = db.internal as Partial<Adapter["internal"]> | undefined;
  const storage = ["ensureTable", "create", "findOne", "findMany", "update", "delete"] as const;
  if (!canProtectCommitEventDeletes(db) || !internal || storage.some((name) => typeof internal[name] !== "function")) {
    throw new DatafnCommitEventsError(
      "DATAFN_COMMIT_EVENTS_UNSUPPORTED_ADAPTER",
      "Commit events need the memory adapter or a PostgreSQL adapter with transactions and internal table storage",
    );
  }
}

/**
 * Validates `options` and the adapter once, when the worker starts, and
 * returns a drainer. Throws before touching the database for an adapter the
 * delivery path cannot use or for invalid options.
 */
export function createCommitEventDrainer(db: Adapter, options: DrainCommitEventsOptions): CommitEventDrainer {
  if (typeof options?.resolve !== "function" || typeof options.deliver !== "function") {
    invalidCommitEvents("drainCommitEvents needs resolve and deliver functions");
  }
  const keys = requireCommitEventSealKeys(options.secret, "drainCommitEvents");
  assertCommitEventDeliveryAdapter(db);
  if (options.namespace !== undefined && typeof options.namespace !== "string") invalidCommitEvents("namespace must be a string");
  const scopeKey = options.namespace === undefined ? undefined : commitEventNamespaceKey(options.namespace);
  if (options.fenceNamespaces !== undefined && typeof options.fenceNamespaces !== "function") {
    invalidCommitEvents("fenceNamespaces must be a function");
  }
  const settings: DrainSettings = {
    keys,
    scopeKey,
    limit: positiveInteger(options.limit, DEFAULT_DRAIN_LIMIT, "limit"),
    leaseMs: positiveDelay(options.leaseMs, DEFAULT_LEASE_MS, "leaseMs"),
    baseMs: positiveDelay(options.retry?.baseMs, DEFAULT_RETRY_BASE_MS, "retry.baseMs"),
    maxMs: positiveDelay(options.retry?.maxMs, DEFAULT_RETRY_MAX_MS, "retry.maxMs"),
    clock: options.now ?? Date.now,
  };
  return { drain: () => drainOnce(db, options, settings) };
}

/**
 * Claims due commit events and settles each: unresolved events are resolved
 * in a fenced transaction, authorized events are delivered and then
 * acknowledged by deleting them. See createCommitEventDrainer for a worker
 * that validates its configuration once at startup.
 */
export async function drainCommitEvents(db: Adapter, options: DrainCommitEventsOptions): Promise<DrainCommitEventsResult> {
  return createCommitEventDrainer(db, options).drain();
}

interface DrainSettings {
  keys: CommitEventSealKeys;
  scopeKey: string | undefined;
  limit: number;
  leaseMs: number;
  baseMs: number;
  maxMs: number;
  clock: () => number;
}

async function drainOnce(db: Adapter, options: DrainCommitEventsOptions, settings: DrainSettings): Promise<DrainCommitEventsResult> {
  const { keys, scopeKey, limit, leaseMs, baseMs, maxMs, clock } = settings;
  const at = (offsetMs = 0) => new Date(clock() + offsetMs).toISOString();
  const backoff = (attempts: number) => Math.min(baseMs * 2 ** Math.min(Math.max(attempts - 1, 0), 30), maxMs);
  const transactionOptions = db.rawSql?.dialect === "postgres" ? { isolationLevel: "read_committed" as const } : undefined;
  const result: DrainCommitEventsResult = {
    claimed: 0, delivered: 0, skipped: 0, deferred: 0, retried: 0, lost: 0, stalled: 0, rejected: 0,
  };
  const log = (message: string, error: unknown, row: Pick<OutboxRow, "id">) =>
    options.logger?.error(message, { error: String(error), operation: "commit-events.drain", eventId: row.id });

  await ensureCommitEventTables(db);

  const inTransaction = <T>(run: (tx: Adapter) => Promise<T>): Promise<T> =>
    db.transaction(async (trx) => run(trx as unknown as Adapter), transactionOptions);

  /**
   * Updates `before` (matched by id, generation and `match`) with `changes`
   * in `tx`, then reads the row back and requires it to equal `after`.
   * Throws LostClaimError when no row matched, RewrittenRowError otherwise.
   */
  const transition = async (
    tx: Adapter,
    before: OutboxRow,
    match: ReadonlyArray<keyof OutboxRow>,
    changes: Record<string, unknown>,
    after: OutboxRow,
  ): Promise<void> => {
    // A row whose generation is missing or invalid (only ever isolated) is matched without it.
    const where = [
      { field: "id", op: "eq" as const, value: before.id },
      ...(nonNegativeInteger(before.generation) ? [{ field: "generation", op: "eq" as const, value: before.generation }] : []),
      ...match.map((field) => ({ field: COLUMNS.find(([name]) => name === field)![1], op: "eq" as const, value: before[field] })),
    ];
    // A fresh token, so drivers that count only changed rows (MySQL) report it.
    const updated = await tx.internal.update(COMMIT_EVENT_OUTBOX_TABLE, where, {
      ...changes,
      fence_token: randomUUID(),
      updated_at: at(),
    });
    if (updated === 0) throw new LostClaimError();
    if (updated !== 1) throw new RewrittenRowError("id");
    // Read back by id alone, so a rewritten generation reads as a rewrite, not a lost claim.
    const stored = await tx.internal.findOne(COMMIT_EVENT_OUTBOX_TABLE, [{ field: "id", op: "eq", value: before.id }]);
    if (!stored) throw new RewrittenRowError("id");
    assertSameRow(readRow(stored), after);
  };

  /** Throws RejectedRowError unless `row` is an event capture sealed, in a state the drain acts on. */
  const verifyBaseline = (row: OutboxRow): void => {
    let namespaceKey: string | undefined;
    try {
      namespaceKey = commitEventNamespaceKey(row.namespace);
    } catch {
      // A stored namespace that is not well-formed has no exact key.
    }
    if (namespaceKey === undefined || namespaceKey !== row.namespaceKey) throw new RejectedRowError("namespace_key");
    if (options.namespace !== undefined && row.namespace !== options.namespace) throw new RejectedRowError("namespace");
    if (!commitEventSealMatches(keys, row, row.eventSeal)) throw new RejectedRowError("event_seal");
    if (parseJson(row.payload) === undefined) throw new RejectedRowError("payload");
    if (!nonNegativeInteger(row.generation) || !nonNegativeInteger(row.attempts)) throw new RejectedRowError("generation");
    if (row.state === "queued") {
      if (row.decision !== "" || row.decisionSeal !== "") throw new RejectedRowError("decision");
      return;
    }
    if (row.state !== "authorized") throw new RejectedRowError("state");
    // An authorized row skips the resolver, so its decision must carry the drainer's seal.
    if (!commitEventDecisionSealMatches(keys, row.id, row.eventSeal, row.decision, row.decisionSeal)) {
      throw new RejectedRowError("decision_seal");
    }
    if (parseJson(row.decision) === undefined) throw new RejectedRowError("decision");
  };

  const eventFor = (row: OutboxRow): DatafnCommitEvent => ({
    id: row.id,
    namespace: row.namespace,
    type: row.type,
    resource: row.resource,
    recordId: row.recordId,
    payload: parseJson(row.payload) as CommitEventJson,
    createdAt: row.createdAt,
    attempts: row.attempts,
    generation: row.generation,
  });

  /** Moves a row that failed verification out of every later scan, keeping its contents for its operator. */
  const isolate = async (row: OutboxRow, reason: unknown): Promise<"rejected" | "lost" | "stalled"> => {
    const lastError = storedText(`rejected (was ${storedText(row.state, 40)}): ${String(reason)}`, MAX_ERROR_LENGTH);
    try {
      await inTransaction((tx) =>
        transition(tx, row, ["state", "nextAttemptAt"], { state: "rejected", last_error: lastError }, { ...row, state: "rejected", lastError }),
      );
      return "rejected";
    } catch (error) {
      if (error instanceof LostClaimError) return "lost";
      log("Commit event could not be isolated", error, row);
      return "stalled";
    }
  };

  /** Records a retry of `row` (the verified row this drainer holds), with the error. */
  const scheduleRetry = async (row: OutboxRow, error: unknown): Promise<"retried" | "lost" | "stalled"> => {
    const nextAttemptAt = at(backoff(row.attempts));
    const lastError = storedText(String(error), MAX_ERROR_LENGTH);
    try {
      await inTransaction((tx) =>
        transition(
          tx,
          row,
          ["state", "nextAttemptAt"],
          { last_error: lastError, next_attempt_at: nextAttemptAt },
          { ...row, nextAttemptAt, lastError },
        ),
      );
      return "retried";
    } catch (retryError) {
      // A later claim superseded this one; that drainer settles the event.
      if (retryError instanceof LostClaimError) return "lost";
      // Rolled back or failed: the lease (or due time) still passes, so a later drain retries it.
      log("Commit event retry could not be scheduled", retryError, row);
      return "stalled";
    }
  };

  /** Claims `scanned` (verified): one more attempt, a raised generation and a lease. */
  const claim = async (scanned: OutboxRow): Promise<OutboxRow> => {
    const claimed: OutboxRow = {
      ...scanned,
      generation: scanned.generation + 1,
      attempts: scanned.attempts + 1,
      nextAttemptAt: at(leaseMs),
    };
    await inTransaction((tx) =>
      transition(
        tx,
        scanned,
        ["state", "nextAttemptAt"],
        { generation: claimed.generation, attempts: claimed.attempts, next_attempt_at: claimed.nextAttemptAt },
        claimed,
      ),
    );
    return claimed;
  };

  const fencesFor = (row: OutboxRow): string[] => {
    // A configured callback must name its namespaces: anything but an array
    // retries the event rather than resolving it unfenced.
    const extra: unknown = options.fenceNamespaces ? options.fenceNamespaces(eventFor(row)) : [];
    if (!Array.isArray(extra)) invalidCommitEvents("fenceNamespaces must return an array of namespaces");
    for (const namespace of extra) {
      if (typeof namespace !== "string" || namespace.length === 0) invalidCommitEvents("fenceNamespaces must return non-empty strings");
    }
    const byKey = new Map<string, string>();
    for (const namespace of [row.namespace, ...(extra as string[])]) byKey.set(commitEventNamespaceKey(namespace), namespace);
    return [...byKey.keys()].sort().map((fenceId) => byKey.get(fenceId)!);
  };

  /**
   * Takes every fence by updating its row, never inserting one: an insert can
   * read the row back on some adapters, fixing a snapshot before the later
   * fences are held. A row removed since it was ensured fails this attempt.
   */
  const holdFences = async (tx: Adapter, namespaces: readonly string[]): Promise<void> => {
    const now = at();
    for (const namespace of namespaces) {
      const fenceId = commitEventNamespaceKey(namespace);
      if (await updateCommitEventFence(tx, fenceId, now)) continue;
      forgetCommitEventFenceRow(db, fenceId);
      throw new MissingFenceError("A commit-event fence row is missing; it is recreated on retry");
    }
  };

  type Resolved = { outcome: "authorized"; row: OutboxRow } | { outcome: "skipped" | "deferred" };

  const resolveClaimed = async (claimed: OutboxRow): Promise<Resolved> => {
    const fences = fencesFor(claimed);
    // Fence rows are created outside the decision's transaction.
    for (const namespace of fences) await ensureCommitEventTables(db, namespace);
    return inTransaction(async (tx): Promise<Resolved> => {
      // Locks the event row until the decision commits; fails if a later
      // claim superseded this one or the row changed since the claim.
      await transition(tx, claimed, ["state"], {}, claimed);
      // Then the namespace fences, before any read the resolver makes.
      await holdFences(tx, fences);
      const decision = normalizeDecision(await options.resolve(eventFor(claimed), { db: tx }));
      if (decision.action === "skip") {
        const removed = await tx.internal.delete(COMMIT_EVENT_OUTBOX_TABLE, [
          { field: "id", op: "eq", value: claimed.id },
          { field: "generation", op: "eq", value: claimed.generation },
          { field: "state", op: "eq", value: "queued" },
        ]);
        if (removed === 0) throw new LostClaimError();
        return { outcome: "skipped" };
      }
      if (decision.action === "defer") {
        const nextAttemptAt = at(decision.delayMs ?? backoff(claimed.attempts));
        await transition(tx, claimed, ["state"], { next_attempt_at: nextAttemptAt, last_error: "" }, { ...claimed, nextAttemptAt, lastError: "" });
        return { outcome: "deferred" };
      }
      const authorized: OutboxRow = {
        ...claimed,
        state: "authorized",
        decision: decision.payload,
        decisionSeal: sealCommitEventDecision(keys, claimed.id, claimed.eventSeal, decision.payload),
      };
      // A decision stored differently rolls back: the event stays queued and is retried.
      await transition(
        tx,
        claimed,
        ["state"],
        { state: authorized.state, decision: authorized.decision, decision_seal: authorized.decisionSeal },
        authorized,
      );
      return { outcome: "authorized", row: authorized };
    });
  };

  const deliverClaimed = async (row: OutboxRow): Promise<void> => {
    // The verified stored text, freshly parsed: a replay under the same key
    // receives exactly the same event and decision.
    await options.deliver(
      { ...eventFor(row), decision: parseJson(row.decision) as CommitEventJson },
      { idempotencyKey: row.id, generation: row.generation, attempt: row.attempts },
    );
    let acknowledged = 0;
    try {
      acknowledged = await db.internal.delete(COMMIT_EVENT_OUTBOX_TABLE, [
        { field: "id", op: "eq", value: row.id },
        { field: "generation", op: "eq", value: row.generation },
        { field: "state", op: "eq", value: "authorized" },
      ]);
    } catch (error) {
      // Delivered but not acknowledged: the lease expires and the event is
      // delivered again with the same idempotency key.
      log("Commit event delivered but not acknowledged", error, row);
      throw new LostClaimError();
    }
    if (acknowledged === 0) throw new LostClaimError();
    result.delivered += 1;
  };

  // Due events, oldest first, at most `limit`. A scoped drain compares the
  // exact namespace key, so other namespaces' backlogs cannot starve it.
  const due = await db.internal.findMany(
    COMMIT_EVENT_OUTBOX_TABLE,
    [
      { field: "next_attempt_at", op: "lte", value: at() },
      { field: "state", op: "in", value: ACTIVE_STATES },
      ...(scopeKey !== undefined ? [{ field: "namespace_key", op: "eq" as const, value: scopeKey }] : []),
    ],
    { orderBy: "next_attempt_at", limit },
  );

  const scannedRows = due.map(readRow);
  // Fail closed on a misconfigured secret: when no due row's event seal
  // verifies, isolating them all would stop every cleanup until each row was
  // repaired by hand. Rows rewritten outside DataFn are isolated once any
  // event in the scan verifies.
  if (scannedRows.length > 0 && !scannedRows.some((row) => commitEventSealMatches(keys, row, row.eventSeal))) {
    throw new DatafnCommitEventsError(
      "DATAFN_COMMIT_EVENTS_INVALID",
      "No due commit event matches the drainer's secret; check that the drainer has the secret the server seals with",
    );
  }
  for (const scanned of scannedRows) {
    try {
      verifyBaseline(scanned);
    } catch (error) {
      // Never adopted as a baseline: a later drain would otherwise act on
      // the changed values.
      log("Commit event rejected", error, scanned);
      const outcome = await isolate(scanned, error);
      result[outcome] += 1;
      continue;
    }
    let claimed: OutboxRow;
    try {
      claimed = await claim(scanned);
    } catch (error) {
      if (error instanceof LostClaimError) {
        result.lost += 1;
        continue;
      }
      log("Commit event could not be claimed", error, scanned);
      // The claim rolled back and the event is unchanged. A rewrite in the
      // claim is recorded so the event leaves the due scan for a while; any
      // other failure leaves it for the next drain.
      result[error instanceof RewrittenRowError ? await scheduleRetry(scanned, error) : "stalled"] += 1;
      continue;
    }
    result.claimed += 1;
    let current = claimed;
    try {
      if (claimed.state !== "authorized") {
        const resolved = await resolveClaimed(claimed);
        if (resolved.outcome !== "authorized") {
          result[resolved.outcome] += 1;
          continue;
        }
        current = resolved.row;
      }
      await deliverClaimed(current);
    } catch (error) {
      if (error instanceof LostClaimError) {
        result.lost += 1;
        continue;
      }
      log("Commit event deferred for retry", error, claimed);
      // `current` is the row as this drainer last verified it in the database.
      result[await scheduleRetry(current, error)] += 1;
    }
  }
  return result;
}
