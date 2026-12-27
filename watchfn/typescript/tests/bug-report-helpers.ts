import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import type { Adapter } from "@superfunctions/db";
import { vi } from "vitest";
import { createBugReports, BUG_ISSUES_TABLE, BUG_REPORTS_TABLE, type BotFnGitHubClient, type BotFnIssueRoute, type BugReportDelivery, type BugReports } from "../src/bug-reports";
import { createWatchRouter } from "../src/http";
import { createMemoryStorage, createWatch, type StorageAdapter, type Watch } from "../src/index";
import { decodeEnvelope, decodeIdentity, type StoredEnvelope } from "../src/integrations/botfn/payload";

const cleanups: Array<() => unknown> = [];
/** Runs in reverse order after each test. */
export const cleanup = (task: () => unknown) => void cleanups.push(task);
export async function runCleanups(): Promise<void> {
  for (const task of cleanups.splice(0).reverse()) await task();
}

export const bug = (id = "report-1", app = "web") => ({
  id,
  type: "bug_report" as const,
  timestamp: "2026-10-20T00:00:00Z",
  app: { name: app, version: "1" },
  sessionId: "session",
  report: { title: "Broken checkout", description: "Details", severity: "high" as const, steps: ["Open", "Pay"], tags: ["checkout"] },
  context: { custom: { private: "not for provider" } },
});
export type Bug = ReturnType<typeof bug>;
export const ref = { app: "web", reportId: "report-1" };
export const track = { type: "checkout", attributes: { step: "pay" } };

export const AUTH = { authorization: "Bearer test-ingest-key" };
/** `body` is sent as JSON; a string is sent as it is. */
export function post(path: string, body: unknown, headers: Record<string, string> = AUTH): Request {
  return new Request(`http://local${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
}

/** A GitHub client that creates issue 7 in acme/bugs and echoes its body. */
export const githubClient = () => ({
  request: vi.fn(async (_path: string, options?: RequestInit): Promise<any> => ({
    number: 7,
    html_url: "https://github.com/acme/bugs/issues/7",
    body: JSON.parse(options!.body as string).body,
  })),
});
export const linkedIssue = { issueId: "7", issueUrl: "https://github.com/acme/bugs/issues/7" };

/** Model a healthy signing setup without counting the read as a create or reconciliation. */
export function githubRoute(request: BotFnGitHubClient["request"], project = "acme/bugs", app = "web"): BotFnIssueRoute {
  return {
    app, target: "github", project,
    client: { request: (path, options) => options?.method === "GET" && path.endsWith("/issues?per_page=1") ? Promise.resolve([] as any) : request(path, options) },
  };
}

export interface Setup {
  watch: Watch;
  bugReports: BugReports;
  /** POST /ingest */
  ingest(body: unknown, headers?: Record<string, string>): Promise<Response>;
  /** POST /issues/status */
  status(body: unknown, headers?: Record<string, string>): Promise<Response>;
  handle(request: Request): Promise<Response>;
  /** Runtime events, oldest first. */
  events(): Promise<Array<{ type: string; data?: unknown }>>;
}

async function start(bugReports: BugReports, storage: StorageAdapter): Promise<Setup> {
  const watch = createWatch({ storage });
  await watch.start();
  cleanup(() => watch.stop());
  cleanup(() => bugReports.stop());
  const router = createWatchRouter(watch, { authorize: (request) => request.headers.get("authorization") === AUTH.authorization, bugReports });
  return {
    watch,
    bugReports,
    handle: (request) => router.handle(request),
    ingest: (body, headers) => router.handle(post("/ingest", body, headers)),
    status: (body, headers) => router.handle(post("/issues/status", body, headers)),
    events: async () => (await watch.query({ order: "asc" })).events,
  };
}

export const setupWithoutDelivery = (storage: StorageAdapter = createMemoryStorage()) => start(createBugReports(), storage);

export async function setupDelivery(options: Partial<BugReportDelivery> = {}) {
  const database = options.database ?? memoryAdapter();
  const client = githubClient();
  const delivery: BugReportDelivery = { namespace: "tenant-1", routes: [githubRoute(client.request)], ...options, database };
  return { ...(await start(createBugReports({ delivery }), createMemoryStorage())), database, client, ...stored(database) };
}

/** Reads the delivery tables directly. */
export function stored(database: Adapter) {
  return {
    envelopes: async () => (await database.findMany<StoredEnvelope>({ model: BUG_REPORTS_TABLE, where: [] })).map(decodeEnvelope),
    issues: async () => (await database.findMany<any>({ model: BUG_ISSUES_TABLE, where: [] })).map((row) => ({
      ...row,
      app: decodeIdentity(row.app),
      reportId: decodeIdentity(row.reportId),
    })),
  };
}

export async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** Serves a handler on a local port until the test ends. */
export async function serve(handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>): Promise<string> {
  const server = createServer((request, response) => {
    handler(request, response).catch(() => {
      response.statusCode = 500;
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export const serveWatch = (setup: Pick<Setup, "handle">) =>
  serve(async (request, response) => {
    const result = await setup.handle(
      new Request(`http://local${request.url}`, { method: "POST", headers: request.headers as Record<string, string>, body: (await readBody(request)).toString() }),
    );
    response.writeHead(result.status, Object.fromEntries(result.headers as unknown as Iterable<[string, string]>));
    response.end(Buffer.from(await result.arrayBuffer()));
  });

/** A promise with its resolver, for holding a request open. */
export function gate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { opened, release };
}
