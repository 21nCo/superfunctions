import { wrapWithSchema, type Adapter, type FindManyParams, type WhereClause } from '@superfunctions/db';
import { ReportDepthError, redactId, redactReport } from './redaction.js';
import { DEFAULT_REPORT_TABLE, getCatchFnSchema } from './schema.js';
import type { BugReportEvent, BugSeverity } from './types.js';
import { columnText, isWellFormed, reportSchema } from './validation.js';

const SCAN_PAGE = 500;
/** One more than the longest page of 200, so that a caller can see whether another page follows. */
const MAX_LIST = 201;

export class CatchFnValidationError extends Error {
  /** `field` names the report field at fault; it is never text from the caller. */
  constructor(message: string, readonly field?: string) {
    super(message);
  }
}

export class CatchFnConflictError extends Error {}

export interface CatchFnServiceConfig {
  db: Adapter;
  tableName?: string;
  /** Bind this service to one application. This narrows `authorize` and does not replace it. */
  app?: string;
  /** The largest stored report, in bytes of JSON. */
  maxPayloadSize?: number;
  retentionDays?: number;
  now?: () => number;
}

export interface BugFilters {
  app?: string;
  severity?: BugSeverity;
  tags?: string[];
  from?: number;
  to?: number;
  sessionId?: string;
  replayId?: string;
  issueId?: string;
}

/** A report with the time the server received it, as the HTTP routes answer it. */
export interface ReceivedBug {
  report: BugReportEvent;
  receivedAt?: number;
}

interface StoredBug extends Record<string, unknown> {
  app: unknown;
  tags?: unknown;
  payload?: unknown;
}

// Lowercase hex: no LIKE wildcards and no case-insensitive collisions on any SQL backend.
const hex = (value: string) => Buffer.from(value).toString('hex');
const tagKey = (tag: string) => `|${hex(tag)}|`;
/**
 * Starts the `tags` column of every new row: the app name, exact under every
 * collation, as the Python server writes it. No tag filter matches it.
 */
const appKey = (app: string) => `|app:${hex(app)}|`;

/**
 * Matches a stored row by the `tags` it was read with, and no new row of another application:
 * that one starts with its own app key. Rows from before the key can hold nothing, or a list
 * from before the payload column, which not every database can compare. New rows always have both.
 */
function sameRow(tags: unknown): WhereClause {
  if (typeof tags === 'string') return { field: 'tags', operator: 'eq', value: tags };
  return { field: tags == null ? 'tags' : 'payload', operator: 'eq', value: null };
}

/** Rows written before the payload column existed hold the report's fields directly. */
function legacyReport(row: StoredBug): BugReportEvent {
  const { receivedAt: _receivedAt, payload: _payload, issueId: _issueId, app, tags, ...fields } = row;
  // Some drivers return BIGINT columns as bigint or text; reports carry them as numbers.
  const report: Record<string, unknown> = { ...fields, timestamp: Number(fields.timestamp) };
  if (app && typeof app === 'object') report.app = app;
  else if (typeof app === 'string' && app) report.app = { name: app };
  let list: unknown = tags;
  if (typeof tags === 'string' && tags.startsWith('[')) {
    try {
      list = JSON.parse(tags);
    } catch {
      // Not a legacy tag list.
    }
  }
  if (Array.isArray(list)) report.tags = list.filter((tag) => typeof tag === 'string' && tag);
  for (const [key, value] of Object.entries(report)) if (value === null) delete report[key];
  return report as unknown as BugReportEvent;
}

function received(row: StoredBug): ReceivedBug {
  const { payload } = row;
  return {
    // A JSON column gives the report decoded.
    report: payload == null ? legacyReport(row) : typeof payload === 'string' ? JSON.parse(payload) : payload,
    ...(row.receivedAt != null && { receivedAt: Number(row.receivedAt) }),
  };
}

const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item);

/**
 * zod leaves out a field named `__proto__`, which JSON can carry like any other.
 * This puts it back, as plain data, into every object that zod copied.
 */
function withProtoFields<T>(parsed: T, input: unknown): T {
  if (parsed === input || typeof parsed !== 'object' || parsed === null) return parsed;
  const source = input as Record<string, unknown>;
  for (const [key, value] of Object.entries(parsed)) withProtoFields(value, source[key]);
  const field = Object.getOwnPropertyDescriptor(source, '__proto__');
  if (field) Object.defineProperty(parsed, '__proto__', { ...field, configurable: true });
  return parsed;
}

/** The report as it is stored: validated, then redacted. */
function parseReport(input: unknown): BugReportEvent {
  const parsed = reportSchema.safeParse(input);
  if (!parsed.success) {
    const field = String(parsed.error.issues[0].path[0]);
    throw new CatchFnValidationError('Invalid bug report', field in reportSchema.shape ? field : undefined);
  }
  const { receivedAt: _receivedAt, ...report } = withProtoFields(parsed.data, input);
  let redacted: unknown;
  try {
    redacted = redactReport(report);
  } catch (error) {
    if (error instanceof ReportDepthError) throw new CatchFnValidationError(error.message);
    throw error;
  }
  // Both servers store the report as JSON in UTF-8 text.
  if (!isWellFormed(report)) throw new CatchFnValidationError('Invalid bug report');
  // A replacement can break a field's type, and then the Python server could not read the row.
  if (!reportSchema.safeParse(redacted).success) throw new CatchFnValidationError('Invalid bug report');
  return redacted as BugReportEvent;
}

export class CatchFnService {
  private readonly tableName: string;
  private readonly db: Adapter;
  /** Copied at construction: later changes to the caller's config never widen the scope. */
  private readonly app?: string;
  private readonly maxPayloadSize: number;
  private readonly retentionDays: number;
  private readonly now: () => number;
  /** Whether the database itself can keep the app scope exact, whatever its collation. */
  private readonly exactScope: boolean;

  constructor(config: CatchFnServiceConfig) {
    this.tableName = config.tableName || DEFAULT_REPORT_TABLE;
    const table = getCatchFnSchema(this.tableName)[this.tableName];
    // The codec refuses the bigint or text that some drivers return for these two columns.
    const { timestamp: _timestamp, receivedAt: _receivedAt, ...fields } = table.fields;
    this.db = wrapWithSchema(config.db, { [this.tableName]: { ...table, fields } });
    this.app = config.app;
    this.maxPayloadSize = config.maxPayloadSize ?? 262144;
    this.retentionDays = config.retentionDays ?? 30;
    this.now = config.now ?? Date.now;
    this.exactScope = config.db.capabilities?.operations?.exactStringEquality === true;
    if (!Number.isInteger(this.maxPayloadSize) || this.maxPayloadSize < 1) {
      throw new CatchFnValidationError('Invalid maxPayloadSize');
    }
    // A scope that redaction would change could never match a stored row.
    if (this.app !== undefined
      && (!columnText.safeParse(this.app).success || !this.app.trim() || redactId(this.app) !== this.app)) {
      throw new CatchFnValidationError('Invalid app scope; omit app for an unscoped service');
    }
    if (!Number.isFinite(this.retentionDays) || this.retentionDays < 0) {
      throw new CatchFnValidationError('Invalid retentionDays');
    }
  }

  async createBug(input: BugReportEvent): Promise<BugReportEvent> {
    return (await this.storeBug(input)).report;
  }

  async getBug(id: string): Promise<BugReportEvent | null> {
    return (await this.readBug(id))?.report ?? null;
  }

  async listBugs(limit = 50, offset = 0, filters: BugFilters = {}): Promise<BugReportEvent[]> {
    return (await this.readBugs(limit, offset, filters)).map(({ report }) => report);
  }

  /** `createBug` with the receipt time. A repeat of a stored report returns the stored one. */
  async storeBug(input: BugReportEvent): Promise<ReceivedBug> {
    const report = parseReport(input);
    const payload = JSON.stringify(report);
    if (Buffer.byteLength(payload) > this.maxPayloadSize) {
      throw new CatchFnValidationError('Bug report exceeds maxPayloadSize');
    }
    const app = report.app?.name ?? this.app ?? 'default';
    if (this.app !== undefined && app !== this.app) {
      throw new CatchFnValidationError('Application does not match service scope');
    }
    const existing = await this.repeated(report);
    if (existing) return existing;
    const receivedAt = this.now();
    try {
      // Columns take the redacted values only.
      await this.db.create({
        model: this.tableName,
        data: {
          id: report.id,
          app,
          timestamp: report.timestamp,
          receivedAt,
          severity: report.severity,
          tags: appKey(app) + (report.tags ?? []).map(tagKey).join(''),
          sessionId: report.sessionId ?? null,
          replayId: report.replayId ?? null,
          issueId: report.integration?.issueId ?? null,
          payload,
        },
      });
    } catch (error) {
      const duplicate = await this.repeated(report);
      if (duplicate) return duplicate;
      // Ids are unique across the table: one that another app holds is a conflict.
      if (await this.db.findOne({ model: this.tableName, where: [{ field: 'id', operator: 'eq', value: report.id }] })) {
        throw new CatchFnConflictError('Bug id already exists');
      }
      throw error;
    }
    return { report, receivedAt };
  }

  /** `getBug` with the receipt time. */
  async readBug(id: string): Promise<ReceivedBug | null> {
    // A row from before redaction can hold the id as it was sent, and lists show it so.
    for (const value of new Set([id, redactId(id)])) {
      if (!columnText.safeParse(value).success) continue;
      const row = await this.db.findOne<StoredBug>({
        model: this.tableName,
        where: this.scope([{ field: 'id', operator: 'eq', value }]),
      });
      if (row && this.owns(row)) return received(row);
    }
    return null;
  }

  /** `listBugs` with the receipt times. */
  async readBugs(limit = 50, offset = 0, filters: BugFilters = {}): Promise<ReceivedBug[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST || !Number.isSafeInteger(offset) || offset < 0) {
      throw new CatchFnValidationError('Invalid pagination');
    }
    if (this.app !== undefined && filters.app != null && filters.app !== this.app) {
      throw new CatchFnValidationError('Application does not match service scope');
    }
    const where = this.scope();
    for (const field of ['app', 'severity', 'sessionId', 'replayId', 'issueId'] as const) {
      const value = filters[field];
      if (value == null) continue;
      if (!columnText.safeParse(value).success) throw new CatchFnValidationError('Invalid filter');
      where.push({ field, operator: 'eq', value });
    }
    for (const [field, operator] of [['from', 'gte'], ['to', 'lte']] as const) {
      const time = filters[field];
      if (time === undefined) continue;
      if (!Number.isFinite(time)) throw new CatchFnValidationError('Invalid time filter');
      // Times are whole milliseconds, and PostgreSQL compares a BIGINT column with nothing else.
      const whole = field === 'from' ? Math.ceil(time) : Math.floor(time);
      const value = Math.min(Math.max(whole, -Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
      where.push({ field: 'timestamp', operator, value });
    }
    for (const tag of filters.tags ?? []) {
      if (typeof tag !== 'string' || !tag || !isWellFormed(tag)) throw new CatchFnValidationError('Invalid tag filter');
      where.push({ field: 'tags', operator: 'contains', value: tagKey(tag) });
    }
    return (await this.ownRows(where, limit, offset)).map(received);
  }

  /** Deletes the reports received longer ago than `retentionDays` and returns their number. */
  async cleanup(retentionDays = this.retentionDays): Promise<number> {
    if (!Number.isFinite(retentionDays) || retentionDays < 0) throw new CatchFnValidationError('Invalid retentionDays');
    const model = this.tableName;
    const before = Math.floor(this.now() - retentionDays * 86400000);
    const where = this.scope([{ field: 'receivedAt', operator: 'lt', value: before }]);
    if (this.scopeIsExact()) return this.db.deleteMany({ model, where });
    const found = new Map<string, { same: WhereClause; ids: unknown[] }>();
    // Pages follow the last id: an offset would skip rows when another cleanup deletes some meanwhile.
    for (let after: WhereClause[] = [], more = true; more;) {
      const rows = await this.find({
        where: [...where, ...after],
        select: ['id', 'app', 'tags'],
        orderBy: [{ field: 'id', direction: 'asc' }],
        limit: SCAN_PAGE,
      });
      for (const { id, tags } of rows.filter((row) => this.owns(row))) {
        const same = sameRow(tags);
        const key = JSON.stringify(same);
        const group = found.get(key);
        if (group) group.ids.push(id);
        else found.set(key, { same, ids: [id] });
      }
      more = rows.length === SCAN_PAGE;
      after = [{ field: 'id', operator: 'gt', value: rows.at(-1)?.id }];
    }
    let deleted = 0;
    for (const { same, ids } of found.values()) {
      // An id can be freed and taken by a new report in between. The delete itself checks that
      // the row is still old and still this application's.
      for (let start = 0; start < ids.length; start += SCAN_PAGE) {
        const value = ids.slice(start, start + SCAN_PAGE);
        deleted += await this.db.deleteMany({ model, where: [...where, same, { field: 'id', operator: 'in', value }] });
      }
    }
    return deleted;
  }

  private async repeated(report: BugReportEvent): Promise<ReceivedBug | null> {
    const existing = await this.readBug(report.id);
    if (existing && stable(existing.report) !== stable(report)) {
      throw new CatchFnConflictError('Bug id already exists with different content');
    }
    return existing;
  }

  private scope(extra: WhereClause[] = []): WhereClause[] {
    if (this.app === undefined) return extra;
    const own = { field: 'app', value: this.app };
    return [
      // The plain clause can use the index; the exact one settles case, accents and padding.
      { ...own, operator: 'eq' },
      ...(this.exactScope ? [{ ...own, operator: 'eq_exact' as const }] : []),
      ...extra,
    ];
  }

  private owns(row: StoredBug): boolean {
    return this.app === undefined || row.app === this.app;
  }

  private scopeIsExact(): boolean {
    return this.app === undefined || this.exactScope;
  }

  private find(params: Omit<FindManyParams, 'model'>): Promise<StoredBug[]> {
    return this.db.findMany<StoredBug>({
      model: this.tableName,
      orderBy: [{ field: 'timestamp', direction: 'desc' }, { field: 'id', direction: 'asc' }],
      ...params,
    });
  }

  /**
   * A page of this service's rows. Where the database cannot match the scope exactly,
   * rows of an app such as `SHOP` come along with `shop`: they are left out here, and
   * neither fill the page nor count for the offset.
   */
  private async ownRows(where: WhereClause[], limit: number, offset: number): Promise<StoredBug[]> {
    if (this.scopeIsExact()) return this.find({ where, limit, offset });
    let position = 0;
    for (let skip = offset; skip > 0;) {
      const page = await this.find({ where, select: ['app'], limit: SCAN_PAGE, offset: position });
      for (const row of page) {
        if (skip === 0) break;
        position += 1;
        if (this.owns(row)) skip -= 1;
      }
      if (skip > 0 && page.length < SCAN_PAGE) return [];
    }
    const rows: StoredBug[] = [];
    for (let more = true; more && rows.length < limit;) {
      const page = await this.find({ where, limit, offset: position });
      rows.push(...page.filter((row) => this.owns(row)));
      position += page.length;
      more = page.length === limit;
    }
    return rows.slice(0, limit);
  }
}
