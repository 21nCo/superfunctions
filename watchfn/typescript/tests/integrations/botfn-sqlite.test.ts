import { generateKeyPairSync, verify, webcrypto, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Kysely, SqliteDialect, sql, type KyselyPlugin } from "kysely";
import { kyselyAdapter } from "@superfunctions/db/adapters";
import { afterEach, expect, it, vi } from "vitest";
import { GitHubClient } from "../../../../botfn/github-integration/src/api";
import { LinearClient } from "../../../../botfn/linear-integration/src/api";
import { BUG_ISSUES_TABLE, BUG_REPORTS_TABLE, getSchema, type BotFnIssueRoute } from "../../src/bug-reports";
import { bug, cleanup, linkedIssue, readBody, ref, runCleanups, serve, setupDelivery, track } from "../bug-report-helpers";

afterEach(async () => {
  vi.unstubAllGlobals();
  await runCleanups();
});

it("declares an optional database peer with reliable Kysely affected-row counts", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  expect(manifest).toMatchObject({
    peerDependencies: { "@superfunctions/db": "^0.3.3 || ^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0" },
    peerDependenciesMeta: { "@superfunctions/db": { optional: true } },
  });
});

function connect(path: string, safeIntegers = false) {
  const native = new Database(path);
  native.defaultSafeIntegers(safeIntegers);
  native.pragma("journal_mode = WAL");
  native.pragma("busy_timeout = 2000");
  const db = new Kysely<any>({ dialect: new SqliteDialect({ database: native }) });
  cleanup(() => db.destroy());
  const adapter = kyselyAdapter({ db, dialect: "sqlite", schema: { [BUG_REPORTS_TABLE]: BUG_REPORTS_TABLE, [BUG_ISSUES_TABLE]: BUG_ISSUES_TABLE } });
  return { db, adapter };
}

/** The host's migration, built from the published schema. */
async function migrate(db: Kysely<any>, tables = [BUG_REPORTS_TABLE, BUG_ISSUES_TABLE]) {
  for (const { modelName, fields } of getSchema().schemas.filter((table) => tables.includes(table.modelName))) {
    let table = db.schema.createTable(modelName);
    for (const [name, field] of Object.entries(fields)) {
      table = table.addColumn(name, ["number", "date", "bigint"].includes(field.type) ? "integer" : "text", (column) => {
        if (name === "id") return column.primaryKey();
        if (name === "namespace") return column.notNull().modifyEnd(sql`collate nocase`);
        return field.required ? column.notNull() : column;
      });
    }
    await table.execute();
  }
}

async function databaseFile() {
  const directory = await mkdtemp(join(tmpdir(), "watchfn-botfn-"));
  cleanup(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "watch.sqlite");
  return { path, ...connect(path) };
}

it("accepts BIGINT strings from a Kysely adapter configured with the published schema", async () => {
  const { db } = await databaseFile();
  await migrate(db);
  // Model PostgreSQL's int8 decoder at the driver boundary, including INSERT RETURNING.
  const fields = ["receivedAt", "leaseExpiresAt", "createdAt", "updatedAt"];
  const int8AsText: KyselyPlugin = {
    transformQuery: ({ node }) => node,
    async transformResult({ result }) {
      for (const row of result.rows) {
        for (const field of fields) {
          if (typeof row[field] === "number") row[field] = String(row[field]);
        }
      }
      return result;
    },
  };
  const database = kyselyAdapter({
    db: db.withPlugin(int8AsText),
    dialect: "postgres",
    schema: { [BUG_REPORTS_TABLE]: BUG_REPORTS_TABLE, [BUG_ISSUES_TABLE]: BUG_ISSUES_TABLE },
    adapterSchema: getSchema(),
  });
  const setup = await setupDelivery({ database });
  expect((await setup.ingest(bug())).status).toBe(202);
  expect(await setup.bugReports.processBugIssues()).toEqual({ processed: 1 });
  expect(await setup.bugReports.getBugIssueStatus(ref)).toMatchObject({ state: "linked", ...linkedIssue });
});

it("keeps delivery namespaces distinct when the database compares them without case", async () => {
  const { db, adapter } = await databaseFile();
  await migrate(db);
  const upper = await setupDelivery({ database: adapter, namespace: "Checkout" });
  const lower = await setupDelivery({ database: adapter, namespace: "checkout" });
  expect((await lower.ingest(bug())).status).toBe(202);
  expect(await upper.bugReports.processBugIssues()).toEqual({ processed: 0 });
  expect(await lower.bugReports.getBugIssueStatus(ref)).toMatchObject({ state: "pending" });
  expect(await lower.bugReports.processBugIssues()).toEqual({ processed: 1 });
  expect(await lower.bugReports.getBugIssueStatus(ref)).toMatchObject({ state: "linked", ...linkedIssue });
  expect(upper.client.request).not.toHaveBeenCalled();
});

function reply(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

/** The bare PKCS#8 form: the GitHub client cannot sign with a PKCS#1 PEM file yet (SFNS-488). */
const clientKey = (key: KeyObject) => key.export({ type: "pkcs8", format: "der" }).toString("base64");

/** Sends the BotFn clients' requests to a local provider instead of the public APIs. */
function routeProviders(origins: Record<string, string>) {
  const originalFetch = globalThis.fetch;
  // The GitHub client signs with the global crypto, which Node 18 does not define.
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const local = origins[url.origin];
    if (!local) throw new Error("Unexpected external request");
    return originalFetch(local + url.pathname + url.search, init);
  });
}

async function githubSigningIntake() {
  const provider = await serve(async (request, response) => {
    if (request.url === "/app/installations/456/access_tokens") return reply(response, { token: "test-installation-token" });
    if (request.method === "GET" && request.url === "/repos/acme/bugs/issues?per_page=1") return reply(response, []);
    return reply(response, {}, 404);
  });
  routeProviders({ "https://api.github.com": provider });
  const { db, adapter } = await databaseFile();
  await migrate(db);
  return (key: string) => setupDelivery({
    database: adapter,
    routes: [{ app: "web", target: "github", project: "acme/bugs", client: new GitHubClient({ appId: "123", installationId: "456", privateKey: key }) }],
  });
}

it("refuses intake with an unusable GitHub App signing key and accepts a resend after correction", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const setupWithKey = await githubSigningIntake();
  const invalid = await setupWithKey(privateKey.export({ type: "pkcs1", format: "pem" }).toString());
  expect((await invalid.ingest([track, bug()])).status).toBe(503);
  expect([await invalid.envelopes(), await invalid.issues(), await invalid.events()]).toEqual([[], [], []]);

  const corrected = await setupWithKey(clientKey(privateKey));
  expect((await corrected.ingest([track, bug()])).status).toBe(202);
  expect(await invalid.bugReports.processBugIssues()).toEqual({ processed: 0 });
  expect(await corrected.bugReports.getBugIssueStatus(ref)).toMatchObject({ state: "pending", attempts: 0 });
  expect(await corrected.envelopes()).toEqual([bug()]);
});

it("requires global Web Crypto to accept a new GitHub report with a valid App key", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const setupWithKey = await githubSigningIntake();
  const intake = await setupWithKey(clientKey(privateKey));
  try {
    vi.stubGlobal("crypto", undefined);
    expect((await intake.ingest([track, bug()])).status).toBe(503);
    expect([await intake.envelopes(), await intake.issues(), await intake.events()]).toEqual([[], [], []]);
  } finally {
    vi.stubGlobal("crypto", webcrypto);
  }
  expect((await intake.ingest([track, bug()])).status).toBe(202);
  expect(await intake.envelopes()).toEqual([bug()]);
});

it("delivers through the real BotFn GitHub App and Linear clients and keeps the links across a reopen", async () => {
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const calls = { tokens: 0, github: 0, linear: 0 };
  const provider = await serve(async (request, response) => {
    if (request.url === "/github/app/installations/456/access_tokens") {
      calls.tokens += 1;
      const [header, payload, signature] = request.headers.authorization!.slice(7).split(".");
      expect(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), keys.publicKey, Buffer.from(signature, "base64url"))).toBe(true);
      expect(JSON.parse(Buffer.from(payload, "base64url").toString()).iss).toBe("123");
      return reply(response, { token: "test-installation-token" });
    }
    const githubIssuesPath = "/github/repos/acme/bugs/issues";
    if (request.url === (request.method === "GET" ? `${githubIssuesPath}?per_page=1` : githubIssuesPath)) {
      expect(request.headers.authorization).toBe("token test-installation-token");
      if (request.method === "GET") return reply(response, []);
      calls.github += 1;
      expect(request.method).toBe("POST");
      const input = JSON.parse((await readBody(request)).toString());
      expect(input.body).toContain("watchfn-bug:");
      expect(input.body).not.toContain("not for provider");
      return reply(response, { number: 23, html_url: "https://github.com/acme/bugs/issues/23", body: input.body }, 201);
    }
    if (request.url === "/linear/graphql") {
      calls.linear += 1;
      expect(request.headers.authorization).toBe("test-linear-key");
      const { variables } = JSON.parse((await readBody(request)).toString());
      expect(variables.teamId).toBe("team-123");
      const issue = { id: "issue-456", identifier: "ENG-1", url: "https://linear.app/acme/issue/ENG-1/broken-checkout", description: variables.description, team: { id: "team-123" } };
      return reply(response, { data: { issueCreate: { success: true, issue } } });
    }
    return reply(response, { error: "unexpected provider path" }, 404);
  });
  routeProviders({ "https://api.github.com": `${provider}/github`, "https://api.linear.app": `${provider}/linear` });
  const routes: BotFnIssueRoute[] = [
    {
      app: "web",
      target: "github",
      project: "acme/bugs",
      client: new GitHubClient({ appId: "123", installationId: "456", privateKey: clientKey(keys.privateKey) }),
    },
    { app: "mobile", target: "linear", project: "team-123", client: new LinearClient({ apiKey: "test-linear-key" }) },
  ];

  const file = await databaseFile();
  await migrate(file.db);
  const intake = await setupDelivery({ database: file.adapter, routes });
  expect((await intake.ingest([bug("gh"), bug("linear", "mobile")])).status).toBe(202);
  expect(calls).toEqual({ tokens: 1, github: 0, linear: 0 });
  await intake.bugReports.stop();
  await file.db.destroy();

  const reopened = connect(file.path, true);
  const worker = await setupDelivery({ database: reopened.adapter, routes });
  expect(await worker.bugReports.processBugIssues()).toEqual({ processed: 2 });
  expect(calls).toEqual({ tokens: 1, github: 1, linear: 1 });
  expect((await worker.ingest(bug("gh"))).status).toBe(202);
  expect((await worker.ingest({ ...bug("gh"), sessionId: "changed" })).status).toBe(409);
  await worker.bugReports.stop();
  await reopened.db.destroy();

  const final = connect(file.path);
  const reader = await setupDelivery({ database: final.adapter, routes });
  const envelopes = await reader.envelopes();
  expect(envelopes).toHaveLength(2);
  expect(envelopes).toEqual(
    expect.arrayContaining([
      { ...bug("gh"), integration: { target: "github", project: "acme/bugs", issueId: "23", issueUrl: "https://github.com/acme/bugs/issues/23" } },
      { ...bug("linear", "mobile"), integration: expect.objectContaining({ target: "linear", project: "team-123", issueId: "issue-456" }) },
    ]),
  );
  expect(await (await reader.status({ app: "mobile", reportId: "linear" })).json()).toMatchObject({ state: "linked", issueId: "issue-456" });
  const serializedIssues = JSON.stringify(await reader.issues());
  expect(serializedIssues).not.toMatch(/test-linear-key|test-installation-token|PRIVATE KEY/);
  expect(serializedIssues).not.toContain(clientKey(keys.privateKey));
  expect(await reader.bugReports.processBugIssues()).toEqual({ processed: 0 });
});

it("rolls back a failed intake, fences two workers and recovers an unknown outcome after a reopen", async () => {
  const file = await databaseFile();
  const peer = connect(file.path);
  let creates = 0;
  let issueBody = "";
  let repository = "other/repo";
  const provider = await serve(async (request, response) => {
    const githubIssuesPath = "/repos/acme/bugs/issues";
    if (request.method === "GET" && request.url?.split("?", 1)[0] === githubIssuesPath) {
      if (request.url === `${githubIssuesPath}?per_page=1`) return reply(response, []);
      return reply(response, {}, 404);
    }
    if (request.method === "POST" && request.url === githubIssuesPath) {
      creates += 1;
      issueBody = JSON.parse((await readBody(request)).toString()).body;
      // The provider commits, then its response is lost. This create must never be sent again.
      request.socket.destroy();
      return;
    }
    if (request.method === "POST") return reply(response, { token: "test-installation-token" });
    return reply(response, { number: 8, html_url: `https://github.com/${repository}/issues/8`, body: issueBody });
  });
  routeProviders({ "https://api.github.com": provider });
  const privateKey = clientKey(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey);
  const routes: BotFnIssueRoute[] = [{ app: "web", target: "github", project: "acme/bugs", client: new GitHubClient({ appId: "123", installationId: "456", privateKey }) }];

  await migrate(file.db, [BUG_REPORTS_TABLE]);
  const intake = await setupDelivery({ database: file.adapter, routes });
  const worker = await setupDelivery({ database: peer.adapter, routes });
  expect((await intake.ingest([track, bug("missing-table")])).status).toBe(503);
  await migrate(file.db, [BUG_ISSUES_TABLE]);
  await sql`CREATE TRIGGER reject_bug_outbox BEFORE INSERT ON watchfn_bug_issues BEGIN SELECT RAISE(ABORT, 'outbox rejected'); END`.execute(file.db);
  expect((await intake.ingest([track, bug("rolled-back")])).status).toBe(503);
  expect([await intake.envelopes(), await intake.events()]).toEqual([[], []]);
  await sql`DROP TRIGGER reject_bug_outbox`.execute(file.db);

  expect((await intake.ingest(bug("unknown"))).status).toBe(202);
  await Promise.all([intake.bugReports.processBugIssues(), worker.bugReports.processBugIssues()]);
  expect(creates).toBe(1);
  const reference = { app: "web", reportId: "unknown" };
  expect(await worker.bugReports.getBugIssueStatus(reference)).toMatchObject({ state: "reconciliation", attempts: 1 });
  for (const instance of [intake, worker]) await instance.bugReports.stop();
  for (const connection of [file, peer]) await connection.db.destroy();

  const recovery = await setupDelivery({ database: connect(file.path).adapter, routes });
  await recovery.bugReports.processBugIssues();
  expect(creates).toBe(1);
  await expect(recovery.bugReports.reconcileBugIssue(reference, "8")).rejects.toThrow("Invalid issue URL");
  repository = "acme/bugs";
  expect(await recovery.bugReports.reconcileBugIssue(reference, "8")).toBe(true);
  expect(await recovery.bugReports.getBugIssueStatus(reference)).toMatchObject({ state: "linked", issueId: "8", attempts: 1 });
  expect((await recovery.envelopes())[0]?.integration?.issueId).toBe("8");
});
