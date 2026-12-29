import { createHash, randomUUID } from "node:crypto";
import { wrapWithSchema, type Adapter, type WhereClause } from "@superfunctions/db";
import { bugReportSchema, canonicalJson, type BugReport } from "../../core/bug-report.js";
import { decodeEnvelope, decodeIdentity, encodeEnvelope, encodeIdentity, type StoredEnvelope } from "./payload.js";
import {
  checkGitHubIssueAccess,
  createBotFnIssue,
  issueBody,
  MAX_GITHUB_BODY_LENGTH,
  sameProject,
  verifyBotFnIssue,
} from "./provider.js";
import { BUG_ISSUES_TABLE, BUG_REPORTS_TABLE, getSchema } from "./schema.js";
import {
  BugIssueConflictError,
  BugIssueValidationError,
  type BotFnIssueConfig,
  type BotFnIssueRoute,
  type BugIssueLink,
  type BugIssueStatus,
  type BugReportReference,
} from "./types.js";

interface IssueRow extends BugIssueStatus {
  id: string;
  fingerprint: string;
  eventId: string;
  routeKey: string;
  revision: number;
  leaseToken: string | null;
  leaseExpiresAt: number;
}

type Reader = Pick<Adapter, "findOne">;

const RELEASED = { leaseToken: null, leaseExpiresAt: 0n };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const text = (value: unknown, max: number): value is string => typeof value === "string" && !!value.trim() && value.length <= max;
const byId = (id: string): WhereClause[] => [{ field: "id", operator: "eq", value: id }];

/** Durable bug report intake and delivery state. The host owns the database's durability and migration. */
export class BotFnBugIssues {
  private readonly database: Adapter;
  private readonly namespace: string;
  private readonly namespaceKey: string;
  private readonly routes = new Map<string, BotFnIssueRoute>();
  private readonly githubChecks = new Map<BotFnIssueRoute, Promise<void>>();
  private readonly timeoutMs: number;
  private readonly leaseMs: number;
  private active?: Promise<{ processed: number }>;
  private cursor?: string;

  constructor(database: Adapter, config: BotFnIssueConfig) {
    if (!database?.capabilities?.transactions?.supported || typeof database.transaction !== "function") {
      throw new TypeError("Bug report delivery requires a @superfunctions/db adapter with transactions");
    }
    if (!text(config.namespace, 128) || !Array.isArray(config.routes) || !config.routes.length || config.routes.length > 100) {
      throw new TypeError("Invalid BotFn issue configuration");
    }
    this.namespace = config.namespace;
    // Fixed-width lowercase hex preserves distinct namespaces under case-insensitive SQL collations.
    this.namespaceKey = hash(JSON.stringify(config.namespace));
    this.timeoutMs = config.timeoutMs ?? 10_000;
    this.leaseMs = config.leaseMs ?? 30_000;
    if (
      !Number.isSafeInteger(this.timeoutMs) ||
      this.timeoutMs < 10 ||
      this.timeoutMs > 60_000 ||
      !Number.isSafeInteger(this.leaseMs) ||
      this.leaseMs < this.timeoutMs + 100 ||
      this.leaseMs > 300_000
    ) {
      throw new TypeError("Invalid BotFn issue timeout/lease");
    }
    for (const route of config.routes) this.addRoute(route);
    this.database = wrapWithSchema(database, getSchema());
  }

  private addRoute(route: BotFnIssueRoute): void {
    if (!route || !text(route.app, 200) || !text(route.project, 200) || typeof route.client?.request !== "function" || !["github", "linear"].includes(route.target)) {
      throw new TypeError("Invalid BotFn issue route");
    }
    const project = route.target === "github" ? /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/ : /^[A-Za-z0-9_-]{1,128}$/;
    if (!project.test(route.project)) throw new TypeError("Invalid BotFn issue project");
    const key = this.routeKey({
      app: route.app,
      target: route.target,
      project: route.target === "github" ? route.project.toLowerCase() : route.project,
    });
    if (this.routes.has(key)) throw new TypeError("Duplicate BotFn issue route");
    // Copy only trusted routing fields; the client stays in memory, never in database state.
    this.routes.set(key, { app: route.app, target: route.target, project: route.project, client: route.client } as BotFnIssueRoute);
  }

  private routeKey(route: Pick<BotFnIssueRoute, "app" | "target" | "project">): string {
    // Preserve the persisted key for workers still running the previous version.
    return hash(JSON.stringify([this.namespace, route.app, route.target, route.project]));
  }

  /** Compares the stored destination, because a stored route key may come from another spelling of the repository. */
  private routeOf(row: IssueRow): BotFnIssueRoute | undefined {
    return [...this.routes.values()].find(
      (route) => route.target === row.target && sameProject(route.target, route.project, row.project) && encodeIdentity(route.app) === row.app,
    );
  }

  private id(ref: BugReportReference): string {
    if (!text(ref?.app, 200) || !text(ref.reportId, 256)) throw new BugIssueValidationError("Invalid bug reference");
    return hash(JSON.stringify([this.namespace, ref.app, ref.reportId]));
  }

  private where(id: string): WhereClause[] {
    return [{ field: "namespace", operator: "eq", value: this.namespaceKey }, ...byId(id)];
  }

  private async read(id: string, database: Reader = this.database): Promise<IssueRow | null> {
    const row = await database.findOne<IssueRow>({ model: BUG_ISSUES_TABLE, where: this.where(id) });
    return row && { ...row, leaseExpiresAt: Number(row.leaseExpiresAt), attempts: Number(row.attempts), revision: Number(row.revision) };
  }

  /** Fingerprints of the stored reports among `ids`, read with one query. */
  private async fingerprints(ids: string[]): Promise<Map<string, string>> {
    const rows = await this.database.findMany<IssueRow>({
      model: BUG_ISSUES_TABLE,
      where: [
        { field: "namespace", operator: "eq", value: this.namespaceKey },
        { field: "id", operator: "in", value: ids },
      ],
    });
    return new Map(rows.map((row) => [row.id, row.fingerprint]));
  }

  private async envelope(row: IssueRow, database: Reader = this.database): Promise<BugReport | undefined> {
    const stored = await database.findOne<StoredEnvelope>({ model: BUG_REPORTS_TABLE, where: byId(row.eventId) });
    if (!stored) return undefined;
    try {
      const event = decodeEnvelope(stored);
      return bugReportSchema.safeParse(event).success ? event : undefined;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return undefined;
    }
  }

  private routeFor(event: BugReport): BotFnIssueRoute {
    const hint = event.integration;
    const routes = [...this.routes.values()].filter(
      (route) =>
        route.app === event.app.name &&
        (hint?.target === undefined || hint.target === route.target) &&
        (hint?.project === undefined || sameProject(route.target, route.project, hint.project as string)),
    );
    if (routes.length !== 1) throw new BugIssueValidationError("No unique authorized issue route");
    return routes[0];
  }

  private async checkRoute(route: BotFnIssueRoute): Promise<void> {
    if (route.target !== "github") return;
    let check = this.githubChecks.get(route);
    if (!check) {
      check = this.timed((signal) => checkGitHubIssueAccess(route, signal)).catch((error: unknown) => {
        // A failed read is safe to retry. Only successful checks are kept.
        this.githubChecks.delete(route);
        throw error;
      });
      this.githubChecks.set(route, check);
    }
    await check;
  }

  /**
   * Stores a batch's validated reports in one transaction. A conflict with stored,
   * co-batched or concurrently committed content rolls back every report of the
   * batch, so a refused batch leaves none of them (or their delivery obligations).
   */
  async ingestAll(events: readonly BugReport[]): Promise<void> {
    const conflict = () => new BugIssueConflictError("Bug report content conflicts");
    const seen = new Map<string, string>();
    const items = events.map((event) => {
      if (!text(event.report.title, 255)) throw new BugIssueValidationError("Bug report title is too long");
      const hint = event.integration;
      if (
        hint !== undefined &&
        (Object.keys(hint).some((key) => !["target", "project"].includes(key)) ||
          (hint.target !== undefined && !["github", "linear"].includes(hint.target as string)) ||
          (hint.project !== undefined && !text(hint.project, 200)))
      ) {
        throw new BugIssueValidationError("Invalid integration hint");
      }
      const ref = { app: event.app.name, reportId: event.id };
      const id = this.id(ref);
      const fingerprint = hash(canonicalJson(event));
      if ((seen.get(id) ?? fingerprint) !== fingerprint) throw conflict();
      seen.set(id, fingerprint);
      return { event, columns: encodeEnvelope(event), ref, id, fingerprint };
    });
    if (items.length === 0) return;
    // Resolve stored identities before looking up routes for new reports.
    const ids = [...seen.keys()];
    const known = await this.fingerprints(ids);
    const newReports = items.filter(({ id, fingerprint }) => {
      const existing = known.get(id);
      if (existing !== undefined && existing !== fingerprint) throw conflict();
      return existing === undefined;
    });
    const routes = new Map<string, BotFnIssueRoute>();
    for (const { id, event } of newReports) {
      const route = this.routeFor(event);
      if (route.target === "github" && issueBody("github", event, id).length > MAX_GITHUB_BODY_LENGTH) {
        throw new BugIssueValidationError("Rendered GitHub issue body is too long");
      }
      routes.set(id, route);
    }
    for (const route of new Set(routes.values())) await this.checkRoute(route);
    const write = () =>
      this.database.transaction(async (tx) => {
        const now = BigInt(Date.now());
        const written = new Set<string>();
        for (const { columns, ref, id, fingerprint } of items) {
          if (written.has(id)) continue;
          const existing = await this.read(id, tx);
          if (existing) {
            if (existing.fingerprint !== fingerprint) throw conflict();
            continue;
          }
          const route = routes.get(id);
          if (!route) throw new Error("Stored bug report disappeared before the write");
          await tx.create({ model: BUG_REPORTS_TABLE, data: { id: `bug_${id}`, ...columns, receivedAt: now } });
          await tx.create({
            model: BUG_ISSUES_TABLE,
            data: {
              id,
              namespace: this.namespaceKey,
              app: encodeIdentity(ref.app),
              reportId: encodeIdentity(ref.reportId),
              fingerprint,
              eventId: `bug_${id}`,
              routeKey: this.routeKey(route),
              target: route.target,
              project: route.project,
              state: "pending",
              revision: 0,
              attempts: 0,
              ...RELEASED,
              createdAt: now,
              updatedAt: now,
              issueId: null,
              issueUrl: null,
              failure: null,
            },
          });
          written.add(id);
        }
      });
    for (;;) {
      try {
        await write();
        return;
      } catch (error) {
        if (error instanceof BugIssueConflictError) throw error;
        // Classify every attempt: a new conflict may appear while a retry is writing.
        // A retry needs a report that was not known to be stored before, so this ends.
        const stored = await this.fingerprints(ids);
        let raced = false;
        for (const [id, fingerprint] of seen) {
          const winner = stored.get(id);
          if (winner === undefined) continue;
          if (winner !== fingerprint) throw conflict();
          raced ||= !known.has(id);
          known.set(id, winner);
        }
        if (!raced) throw error;
      }
    }
  }

  async status(ref: BugReportReference): Promise<BugIssueStatus | null> {
    const row = await this.read(this.id(ref));
    if (!row) return null;
    const { app, reportId, state, attempts, target, project, issueId, issueUrl, failure } = row;
    return { app: decodeIdentity(app), reportId: decodeIdentity(reportId), state, attempts, target, project, issueId, issueUrl, failure };
  }

  /** Compare-and-swap on the row's revision; false when another writer changed it first. */
  private async cas(row: IssueRow, data: Record<string, unknown>, database: Pick<Adapter, "updateMany"> = this.database): Promise<boolean> {
    const count = await database.updateMany({
      model: BUG_ISSUES_TABLE,
      where: [...this.where(row.id), { field: "revision", operator: "eq", value: row.revision }],
      data: { ...data, revision: row.revision + 1, updatedAt: BigInt(Date.now()) },
    });
    if (count > 1) throw new Error("Issue state update affected multiple records");
    return count === 1;
  }

  private async claim(id: string): Promise<{ row: IssueRow; route: BotFnIssueRoute } | null> {
    const row = await this.read(id);
    if (!row) return null;
    if (row.state === "processing") {
      if (row.leaseExpiresAt <= Date.now()) await this.cas(row, { state: "reconciliation", failure: "lease_expired", ...RELEASED });
      return null;
    }
    if (row.state !== "pending") return null;
    const route = this.routeOf(row);
    // Workers may have different routes or credentials for the same namespace.
    if (!route || !(await this.checkRoute(route).then(() => true, () => false))) return null;
    const next = { state: "processing" as const, attempts: row.attempts + 1, leaseToken: randomUUID(), leaseExpiresAt: Date.now() + this.leaseMs };
    if (!(await this.cas(row, { ...next, leaseExpiresAt: BigInt(next.leaseExpiresAt) }))) return null;
    return { row: { ...row, ...next, revision: row.revision + 1 }, route };
  }

  private async park(claim: IssueRow, failure: string): Promise<void> {
    const current = await this.read(claim.id);
    if (current?.state === "processing" && current.leaseToken === claim.leaseToken) {
      await this.cas(current, { state: "reconciliation", failure, ...RELEASED });
    }
  }

  private link(row: IssueRow, result: BugIssueLink, expectedState: "processing" | "reconciliation"): Promise<boolean> {
    return this.database.transaction(async (tx) => {
      const current = await this.read(row.id, tx);
      if (!current || current.state !== expectedState || current.revision !== row.revision) return false;
      if (expectedState === "processing" && (current.leaseToken !== row.leaseToken || current.leaseExpiresAt <= Date.now())) return false;
      if (!(await this.cas(current, { state: "linked", ...result, failure: null, ...RELEASED }, tx))) return false;
      const event = await this.envelope(current, tx);
      if (!event) throw new Error("Bug report envelope is unavailable");
      const data = encodeEnvelope({ ...event, integration: { target: current.target, project: current.project, ...result } });
      const updated = await tx.updateMany({ model: BUG_REPORTS_TABLE, where: byId(current.eventId), data });
      if (updated !== 1) throw new Error("Bug report envelope update failed");
      return true;
    });
  }

  private async timed<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(() => operation(controller.signal)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("Provider outcome unknown"));
          }, this.timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** One bounded page. Multiple workers use CAS claims; an uncertain create is never sent again. */
  process(limit = 20): Promise<{ processed: number }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return Promise.reject(new TypeError("Issue processing limit must be 1–100"));
    this.active ??= this.processPage(limit).finally(() => {
      this.active = undefined;
    });
    return this.active;
  }

  private async processPage(limit: number): Promise<{ processed: number }> {
    const rows = await this.database.findMany<IssueRow>({
      model: BUG_ISSUES_TABLE,
      where: [
        { field: "namespace", operator: "eq", value: this.namespaceKey },
        { field: "state", operator: "in", value: ["pending", "processing"] },
        ...(this.cursor ? [{ field: "id", operator: "gt" as const, value: this.cursor }] : []),
      ],
      orderBy: [{ field: "id", direction: "asc" }],
      limit,
    });
    this.cursor = rows.length === limit ? rows[rows.length - 1].id : undefined;
    let processed = 0;
    for (const candidate of rows) {
      const claim = await this.claim(candidate.id);
      if (!claim) continue;
      processed += 1;
      await this.deliver(claim.row, claim.route);
    }
    return { processed };
  }

  private async deliver(claim: IssueRow, route: BotFnIssueRoute): Promise<void> {
    const event = await this.envelope(claim);
    if (!event) return this.park(claim, "event_unavailable");
    const current = await this.read(claim.id);
    if (current?.state !== "processing" || current.leaseToken !== claim.leaseToken || current.revision !== claim.revision) return;
    if (current.leaseExpiresAt <= Date.now()) return this.park(claim, "lease_expired");
    try {
      const result = await this.timed((signal) => createBotFnIssue(route, event, claim.id, signal));
      if (!(await this.link(claim, result, "processing"))) await this.park(claim, "lease_expired");
    } catch {
      await this.park(claim, "provider_outcome_unknown");
    }
  }

  /** Privileged server method: verifies provider state, never accepts an arbitrary operator URL. */
  async reconcile(ref: BugReportReference, issueId: string): Promise<boolean> {
    const row = await this.read(this.id(ref));
    if (!row || row.state !== "reconciliation") return false;
    const route = this.routeOf(row);
    if (!route) throw new Error("Issue route unavailable");
    const result = await this.timed((signal) => verifyBotFnIssue(route, issueId, row.id, signal));
    return this.link(row, result, "reconciliation");
  }
}
