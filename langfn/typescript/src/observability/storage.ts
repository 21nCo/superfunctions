import { Adapter, WhereClause } from "@superfunctions/db";

import { TraceNotFoundError, ValidationError } from "../core/errors.js";
import { Cost, TokenUsage, TraceScope } from "../core/types.js";
import { assertStorageKeyLength } from "../schema.js";
import { secureRandomUUID, secureSha256Hex } from "../utils/random.js";

export interface TraceRecord extends TraceScope {
  traceId: string;
  id?: string;
  kind?: string;
  provider?: string;
  model?: string;
  input?: string;
  output?: string;
  usage?: TokenUsage;
  cost?: Cost;
  metadata?: Record<string, unknown>;
  status?: "ok" | "error";
  error?: Record<string, unknown>;
  createdAt?: number;
}

export interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  metadata?: Record<string, unknown>;
  status: "ok" | "error";
  startedAt: number;
  endedAt: number;
  error?: Record<string, unknown>;
}

export interface FeedbackRecord extends TraceScope {
  scope?: TraceScope;
  traceId: string;
  clientKey?: string;
  rating: number;
  comment?: string;
  metadata?: Record<string, unknown>;
  createdAt?: number;
}

export interface TraceStorageOptions {
  /** Generate an ID for feedback without a client key. Enable this with getSchema() tables. */
  feedbackIds?: boolean;
}

export class TraceStorage {
  readonly supportsScope = true;
  private readonly traceTableName = "langfn_traces";
  private readonly spanTableName = "langfn_trace_spans";
  private readonly feedbackTableName = "langfn_trace_feedback";
  private readonly feedbackIds: boolean;

  constructor(private readonly db: Adapter, { feedbackIds = false }: TraceStorageOptions = {}) {
    this.feedbackIds = feedbackIds;
  }

  async save(trace: TraceRecord): Promise<void> {
    await this.saveTrace(trace);
  }

  async saveTrace(trace: TraceRecord): Promise<TraceRecord> {
    const record = {
      ...trace,
      traceId: trace.traceId,
      id: trace.id ?? trace.traceId,
      createdAt: trace.createdAt ?? Date.now()
    };
    assertStorageKeyLength(record.id, "Trace storage ID");
    assertStorageKeyLength(record.traceId, "Trace ID");
    await this.db.create({
      model: this.traceTableName,
      data: record
    });
    return record;
  }

  async saveSpan(span: SpanRecord): Promise<SpanRecord> {
    assertStorageKeyLength(span.traceId, "Trace ID");
    assertStorageKeyLength(span.spanId, "Span ID");
    await this.db.create({
      model: this.spanTableName,
      data: span
    });
    return span;
  }

  async saveFeedback(feedback: FeedbackRecord): Promise<FeedbackRecord> {
    assertStorageKeyLength(feedback.traceId, "Trace ID");
    const scope: TraceScope = {};
    for (const field of ["tenantId", "userId"] as const) {
      const top = feedback[field];
      const nested = feedback.scope?.[field];
      if (top !== undefined && nested !== undefined && top !== nested) {
        throw new ValidationError(`Conflicting feedback ${field}`);
      }
      scope[field] = top ?? nested;
    }
    const trace = await this.findOne(feedback.traceId, scope);
    if (!trace) {
      throw new TraceNotFoundError(undefined, { metadata: { traceId: feedback.traceId } });
    }

    const record = {
      ...feedback,
      scope,
      tenantId: trace.tenantId,
      userId: trace.userId,
      createdAt: feedback.createdAt ?? Date.now()
    };
    if (feedback.clientKey) {
      const id = `feedback_${await secureSha256Hex(JSON.stringify([
        feedback.traceId,
        feedback.clientKey,
        trace.tenantId ?? null,
        trace.userId ?? null,
      ]))}`;
      return await this.db.upsert<FeedbackRecord>({
        model: this.feedbackTableName,
        where: [{ field: "id", operator: "eq", value: id }],
        conflictTarget: "id",
        create: { ...record, id },
        update: {},
      });
    }

    const data = this.feedbackIds ? { ...record, id: `feedback_${secureRandomUUID()}` } : record;
    await this.db.create({
      model: this.feedbackTableName,
      data
    });
    return data;
  }

  async listFeedback(traceId: string): Promise<FeedbackRecord[]> {
    return this.db.findMany<FeedbackRecord>({
      model: this.feedbackTableName,
      where: [{ field: "traceId", operator: "eq", value: traceId }],
      orderBy: [{ field: "createdAt", direction: "desc" }]
    });
  }

  async findMany(options: {
    limit?: number;
    offset?: number;
    model?: string;
    provider?: string;
    tenantId?: string;
    userId?: string;
    /**
     * Keyset boundary: return only traces that sort after this one (older, or
     * equal `createdAt` with a smaller storage `id`, which defaults to the
     * traceId). Inserts newer than the boundary do not shift the page. Cannot
     * be combined with `offset`. `createdAt` must be a number within
     * +/-Number.MAX_SAFE_INTEGER, so every driver binds it exactly.
     */
    before?: { createdAt: number; id: string };
  } = {}): Promise<TraceRecord[]> {
    const where: WhereClause[] = scopeWhere(options);
    if (options.model) {
      where.push({ field: "model", operator: "eq", value: options.model });
    }
    if (options.provider) {
      where.push({ field: "provider", operator: "eq", value: options.provider });
    }
    // The unique storage id breaks createdAt ties so pages are stable.
    const orderBy = [{ field: "createdAt", direction: "desc" as const }, { field: "id", direction: "desc" as const }];
    const { before, limit } = options;
    if (!before) {
      return this.db.findMany<TraceRecord>({ model: this.traceTableName, where, limit, offset: options.offset, orderBy });
    }
    if (options.offset) throw new TypeError("TraceStorage.findMany: before cannot be combined with offset.");
    // Only epochs within +/-MAX_SAFE_INTEGER bind exactly in every driver (shortest-form text equals the value).
    const { createdAt } = before;
    if (typeof createdAt !== "number" || !Number.isFinite(createdAt) || Math.abs(createdAt) > Number.MAX_SAFE_INTEGER || typeof before.id !== "string") {
      throw new TypeError("TraceStorage.findMany: before needs a createdAt number within +/-Number.MAX_SAFE_INTEGER and a string id.");
    }
    // WhereClause has no grouping, so (createdAt = c AND id < i) OR (createdAt < c) is read as two bounded queries.
    const ties = await this.db.findMany<TraceRecord>({
      model: this.traceTableName,
      where: [...where, { field: "createdAt", operator: "eq", value: before.createdAt }, { field: "id", operator: "lt", value: before.id }],
      limit,
      orderBy: [orderBy[1]]
    });
    if (limit !== undefined && ties.length >= limit) return ties.slice(0, limit);
    const older = await this.db.findMany<TraceRecord>({
      model: this.traceTableName,
      where: [...where, { field: "createdAt", operator: "lt", value: before.createdAt }],
      limit: limit === undefined ? undefined : limit - ties.length,
      orderBy
    });
    return [...ties, ...older];
  }

  async findOne(traceId: string, scope?: TraceScope): Promise<TraceRecord | null> {
    return this.db.findOne<TraceRecord>({
      model: this.traceTableName,
      where: [{ field: "traceId", operator: "eq", value: traceId }, ...scopeWhere(scope)]
    });
  }
}

function scopeWhere(scope?: TraceScope): WhereClause[] {
  return (["tenantId", "userId"] as const).flatMap(field =>
    scope?.[field] === undefined ? [] : [{ field, operator: "eq" as const, value: scope[field] }]
  );
}
