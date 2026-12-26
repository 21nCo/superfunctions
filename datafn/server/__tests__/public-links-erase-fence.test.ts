import type { DatafnSchema } from "@datafn/core";
import type { Adapter, TransactionAdapter } from "@superfunctions/db";
import { createMemoryIndexedDirectoryStore, kyselyAdapter } from "@superfunctions/db/adapters";
import BetterSqlite3 from "better-sqlite3";
import { Kysely, MysqlDialect, SqliteDialect } from "kysely";
import mysql from "mysql2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drainPermissionDirectoryOutbox } from "../src/execution/mutation/permission-directory-outbox.js";
import { ensureInternalTable, INTERNAL_TABLE_SCHEMAS } from "../src/execution/internal-tables.js";
import { createDatafnPublicLinksPlugin, createDatafnServer, type DatafnPublicLinkPrincipal } from "../src/index.js";
import { createPostgresKysely, postgresUrl } from "./helpers/postgres.js";

const namespace = "team:blue";
const recordId = "tag:test";
const grants = "__datafn_permissions_global";
const outbox = "__datafn_permission_directory_outbox";
const resourceRegion = "region:test";
const mysqlUrl = process.env.DATAFN_TEST_MYSQL_URL;
const shareable = {
  levels: ["viewer", "editor", "owner"], default: "private", visibilityDefault: "private",
  supportsScopeGrants: true, crossNsShareable: true, principalMode: "opaque-id",
} as const;
const schema: DatafnSchema = {
  resources: [{
    name: "linkTag", version: 1, idPrefix: "tag", capabilities: ["timestamps", "audit", { shareable }],
    fields: [{ name: "label", type: "string" }],
  }],
  relations: [],
};
/** Column names per table; those ending in `At` hold timestamps. */
const tables = {
  linkTag: ["id", "__ns", "label", "createdAt", "createdBy", "updatedAt", "updatedBy", "visibility"],
  publicLink: ["id", "__ns", "principalId", "resource", "recordId", "scope", "level", "tokenHash", "expiresAt",
    "revokedAt", "resourceRegion", "createdAt", "createdBy", "updatedAt", "updatedBy"],
  [grants]: ["id", "__ns", "resourceType", "resourceNs", "resourceId", "principalId", "level", "grantKind", "sourceRef",
    "grantedBy", "grantedAt", "revokedAt", "grantIncarnation", "grantIdentity", "resourceRegion"],
  __datafn_principal_memberships: ["id", "__ns", "actorId", "principalId", "revokedAt"],
  __datafn_principal_hierarchy: ["id", "__ns", "principalId", "parentPrincipalId", "revokedAt"],
};

type TestContext = { publicLink: DatafnPublicLinkPrincipal | null; refused: boolean };
type LinkStep = "snapshot" | "link" | "grant" | "activation";
type Hook = (step: LinkStep, when: "before" | "after") => Promise<void>;

/** `db` that calls `hook` around each step of a link's creation, in a transaction or not. */
function aroundLinkSteps(db: Adapter, hook: Hook): Adapter {
  const wrap = <T extends Adapter | TransactionAdapter>(target: T, inTransaction: boolean): T => {
    const around = async <R>(step: LinkStep | false, work: () => Promise<R>): Promise<R> => {
      if (step) await hook(step, "before");
      const result = await work();
      if (step) await hook(step, "after");
      return result;
    };
    return {
      ...target,
      findOne: (input) => around(!inTransaction && input.model === grants && "snapshot", () => target.findOne(input)),
      create: (input) => around(input.model === "publicLink" ? "link" : input.model === grants && "grant", () => target.create(input)),
      update: (input) => around(input.model === "publicLink" && input.data.revokedAt === null && "activation", () => target.update(input)),
    } as T;
  };
  return { ...wrap(db, false), transaction: (work, options) => db.transaction((tx) => work(wrap(tx, true)), options) };
}

const linkEntry = "datafn:publicLink:";

/**
 * Starts `work` at one step and lets the creation go on once it finished, or,
 * at a write whose transaction it has to wait for, after a moment.
 */
function startAt(step: LinkStep, when: "before" | "after", work: () => Promise<unknown>) {
  const started: { result?: Promise<unknown> } = {};
  const hook: Hook = async (at, moment) => {
    if (started.result || at !== step || moment !== when) return;
    started.result = work().then(() => "erased", (error: Error) => error.message);
    await (step === "snapshot"
      ? started.result
      : Promise.race([started.result, new Promise((resolve) => setTimeout(resolve, 200))]));
  };
  return { hook, started };
}

const unavailable = async (): Promise<never> => { throw new Error("test connection lost"); };
const dialects = ["sqlite", "postgres", "mysql"] as const;

describe.each(dialects)("public links and a namespace erase on %s", { timeout: 30_000 }, (dialect) => {
  const skipped = (dialect === "postgres" && !postgresUrl) || (dialect === "mysql" && !mysqlUrl);
  const name = `data259_${process.pid}_${Date.now()}`;
  const quote = dialect === "mysql" ? "`" : '"';
  const connections: Kysely<any>[] = [];
  const servers: Array<{ close(): Promise<void> }> = [];
  /** The keys the link and permission directories hold. */
  let entries: Set<string>;
  let directory: ReturnType<typeof createMemoryIndexedDirectoryStore>;
  let owner: Adapter;
  let connect: () => Adapter;
  let drop: (() => Promise<unknown>) | undefined;

  function adapt(db: Kysely<any>): Adapter {
    connections.push(db);
    return kyselyAdapter({ db, dialect, schema: Object.fromEntries(Object.keys(tables).map((table) => [table, table])) });
  }
  const mysqlDb = (uri: string) =>
    adapt(new Kysely({ dialect: new MysqlDialect({ pool: mysql.createPool({ uri, connectionLimit: 1 }) }) }));

  beforeEach(async () => {
    if (skipped) return;
    const store = createMemoryIndexedDirectoryStore();
    entries = new Set();
    directory = {
      ...store,
      put: async (record) => { await store.put(record); entries.add(record.key); },
      delete: async (key) => { await store.delete(key); entries.delete(key); },
    };
    if (dialect === "sqlite") {
      // One connection, which its transactions take turns on.
      const db = adapt(new Kysely({ dialect: new SqliteDialect({ database: new BetterSqlite3(":memory:") }) }));
      connect = () => db;
    } else {
      const admin = dialect === "mysql" ? mysqlDb(mysqlUrl!) : adapt(createPostgresKysely(postgresUrl, 1));
      const kind = dialect === "mysql" ? "DATABASE" : "SCHEMA";
      await admin.rawSql!.execute(`CREATE ${kind} ${name}`);
      drop = () => admin.rawSql!.execute(`DROP ${kind} ${name}${dialect === "mysql" ? "" : " CASCADE"}`);
      const url = new URL(dialect === "mysql" ? mysqlUrl! : postgresUrl!);
      if (dialect === "mysql") url.pathname = `/${name}`;
      else url.searchParams.set("options", `-c search_path=${name}`);
      connect = () => dialect === "mysql" ? mysqlDb(url.toString()) : adapt(createPostgresKysely(url.toString(), 1));
    }
    owner = connect();
    const create = (table: string, columns: string[]) =>
      owner.rawSql!.execute(`CREATE TABLE ${quote}${table}${quote} (${columns.join(", ")})`);
    for (const [table, columns] of Object.entries(tables)) {
      await create(table, columns.map((column) =>
        `${quote}${column}${quote} ${column === "id" ? "varchar(191) PRIMARY KEY" : column.endsWith("At") ? "bigint" : "varchar(191)"}`));
    }
    for (const [table, columns] of Object.entries(INTERNAL_TABLE_SCHEMAS)) {
      // MySQL needs a bounded primary key.
      if (dialect !== "mysql") await ensureInternalTable(owner, table);
      else await create(table, columns.map(({ name, type, primaryKey }) =>
        `\`${name}\` ${primaryKey ? "varchar(191) PRIMARY KEY" : type === "integer" ? "int" : "text"}`));
    }
  });

  afterEach(async () => {
    try {
      await Promise.all(servers.splice(0).map((server) => server.close()));
      await drop?.();
    } finally {
      drop = undefined;
      await Promise.all(connections.splice(0).map((db) => db.destroy()));
    }
  });

  async function serve(database: Adapter, linkDirectory = directory) {
    const publicLinks = createDatafnPublicLinksPlugin<{ actorId: string }>({
      authenticateOwner: () => ({ actorId: "test-actor" }),
      getOwnerActorId: (session) => session.actorId,
      getOwnerNamespace: () => namespace,
      directory: linkDirectory,
      resourceRegion,
    });
    const server = await createDatafnServer<TestContext>({
      schema, database, publicLinks, allowUnknownResources: true,
      authorize: (context) => !context.refused,
      context: async (request: Request) => {
        const token = publicLinks.readToken(request);
        const publicLink = token ? await publicLinks.resolve(database, token) : null;
        return { publicLink, refused: token !== null && !publicLink };
      },
      namespaceProvider: {
        getNamespace: (context) => context.publicLink?.namespace ?? namespace,
        getActorId: (context) => context.publicLink?.actorId ?? "test-actor",
      },
    });
    servers.push(server);
    const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      const response = await server.router.handle(new Request(`http://localhost/datafn/${path}`, {
        method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
      }), {} as TestContext);
      return { status: response.status, body: await response.json() };
    };
    return {
      erase: () => server.eraseNamespace(namespace),
      createLink: () => post("public-links", { resource: "linkTag", recordId }),
      resolve: (token: string) => post("public-links/resolve", { token }),
      /** The labels a request with the link's token reads, or the refusal's code. */
      async read(token: string) {
        const { body } = await post("query", { resource: "linkTag", version: 1, filters: { id: recordId } }, { "x-datafn-public-link-token": token });
        return body.ok ? body.result.data.map((row: { label: string }) => row.label) : body.error.code;
      },
      async insert(label: string) {
        const { body } = await post("mutation", {
          version: 1, operation: "insert", resource: "linkTag", id: recordId, record: { label },
          clientId: "test-client", mutationId: `test-${label}`,
        });
        expect(body).toMatchObject({ ok: true, result: { ok: true } });
      },
    };
  }

  /** No link, grant, directory task or directory entry is stored. */
  async function expectNothingStored() {
    for (const model of ["publicLink", grants]) expect(await owner.findMany({ model, where: [] }), model).toEqual([]);
    expect(await owner.internal.findMany(outbox, [])).toEqual([]);
    expect([...entries]).toEqual([]);
  }

  /** A directory that refuses every write, with the keys it was asked for. */
  function directoryOutage() {
    const calls: string[] = [];
    return {
      calls,
      directory: {
        ...directory,
        put: async (record: { key: string }) => { calls.push(record.key); return unavailable(); },
        delete: async (key: string) => { calls.push(key); return unavailable(); },
      },
    };
  }

  /** The directory, with `around` called about each write of a link's entry. */
  function aroundLinkEntry(around: (put: () => Promise<void>) => Promise<void>) {
    return {
      ...directory,
      put: (record: Parameters<typeof directory.put>[0]) =>
        record.key.startsWith(linkEntry) ? around(() => directory.put(record)) : directory.put(record),
    };
  }

  /** An erase that has removed the links and grants, and stays there until `stop`. */
  async function stoppedErase() {
    let reached!: () => void;
    let stop!: (error: Error) => void;
    const running = new Promise<void>((resolve) => { reached = resolve; });
    const stopped = new Promise<never>((_resolve, reject) => { stop = reject; });
    const base = connect();
    const eraser = await serve({
      ...base,
      findMany: ((input) => {
        if (input.model !== "linkTag") return base.findMany(input);
        reached();
        return stopped;
      }) as Adapter["findMany"],
    });
    return {
      async start() {
        const erased = eraser.erase().then(() => "erased", (error: Error) => error.message);
        await running;
        return async () => {
          stop(new Error("test connection lost"));
          expect(await erased).toContain("test connection lost");
        };
      },
    };
  }

  const refusal = { status: 409, body: { ok: false, error: { code: "CONFLICT", details: { retryable: true } } } };

  it.skipIf(skipped).each([
    ["link", "before"], ["link", "after"], ["grant", "before"], ["grant", "after"], ["activation", "before"], ["activation", "after"],
  ] as const)("leaves nothing of a link when an erase starts at the %s write (%s it)", async (step, when) => {
    const eraser = await serve(connect());
    const { hook, started } = startAt(step, when, eraser.erase);
    const creator = await serve(aroundLinkSteps(owner, hook));
    await creator.insert("first");

    const created = await creator.createLink();
    expect(await started.result).toBe("erased");
    await expectNothingStored();

    // The erase waits for the link's transaction, then may claim the namespace before or after the entry is checked.
    if (created.status !== 200) return expect(created).toMatchObject(refusal);
    await creator.insert("second");
    const { token } = created.body.result;
    expect(await creator.resolve(token)).toMatchObject({ status: 404 });
    expect(await creator.read(token)).toBe("FORBIDDEN");
  });

  it.skipIf(skipped).each([
    ["finished", "before"], ["finished", "after"], ["claimed", "before"], ["claimed", "after"],
  ] as const)("refuses a committed link and removes its entry when an erase was %s %s the entry was put", async (state, when) => {
    const eraser = await serve(connect());
    const stopped = await stoppedErase();
    let end: (() => Promise<void>) | undefined;
    const erase = async () => {
      if (state === "finished") await eraser.erase();
      else end = await stopped.start();
    };
    const creator = await serve(owner, aroundLinkEntry(async (put) => {
      if (when === "before") await erase();
      await put();
      expect([...entries]).toContainEqual(expect.stringContaining(linkEntry));
      if (when === "after") await erase();
    }));
    await creator.insert("first");
    expect(await creator.createLink()).toMatchObject(refusal);
    await expectNothingStored();
    await end?.();
  });

  it.skipIf(skipped).each([
    ["keeps the link when the erase state stays unreadable after the entry is put", Infinity],
    ["reads the erase state again after a failed read", 2],
  ] as const)("%s", async (_name, failures) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const eraser = await serve(connect());
      let put = false;
      let failed = 0;
      const creator = await serve({
        ...owner,
        internal: {
          ...owner.internal,
          findMany: async (table, ...rest) => {
            if (put && table === "__datafn_meta" && failed < failures) { failed++; return unavailable(); }
            return owner.internal.findMany(table, ...rest);
          },
        },
      }, aroundLinkEntry(async (write) => {
        await write();
        if (failures !== Infinity) await eraser.erase();
        put = true;
      }));
      await creator.insert("first");
      const created = await creator.createLink();
      put = false;
      if (failures !== Infinity) {
        expect(created).toMatchObject(refusal);
        return await expectNothingStored();
      }
      expect(created).toMatchObject({ status: 200, body: { ok: true } });
      expect(failed).toBeGreaterThan(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("erase state"), expect.objectContaining({ namespace }));
      expect(await creator.read(created.body.result.token)).toEqual(["first"]);
      expect([...entries]).toContainEqual(expect.stringContaining(linkEntry));
    } finally {
      warn.mockRestore();
    }
  });

  it.skipIf(skipped)("keeps the link and its grant when the directory entry cannot be put", async () => {
    const server = await serve(owner, aroundLinkEntry(unavailable));
    await server.insert("first");
    expect((await server.createLink()).status).toBe(500);
    expect(await owner.findMany({ model: "publicLink", where: [] })).toEqual([expect.objectContaining({ revokedAt: null })]);
    expect(await owner.findMany({ model: grants, where: [] })).toHaveLength(1);
    expect(await owner.internal.findMany(outbox, [])).toEqual([]);
    await server.erase();
    await expectNothingStored();
  });

  it.skipIf(skipped)("keeps the permission task from other drainers until the request settles it, past its first lease", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const drainer = connect();
      const tasks = () => drainer.internal.findMany(outbox, []);
      const drained: unknown[] = [];
      const server = await serve({
        ...owner,
        transaction: async (work, options) => {
          const result = await owner.transaction(work, options);
          let [task] = await tasks();
          if (!task) return result;
          const lease = Date.parse(String(task.next_attempt_at));
          while (Date.now() <= lease) {
            const held = task.next_attempt_at;
            vi.advanceTimersByTime(100_000);
            await vi.waitFor(async () => {
              [task] = await tasks();
              expect(task.next_attempt_at).not.toBe(held);
            });
          }
          drained.push(await drainPermissionDirectoryOutbox(drainer, { directory, regionId: resourceRegion }), await tasks(), [...entries]);
          return result;
        },
      });
      await server.insert("first");
      expect(await server.createLink()).toMatchObject({ status: 200 });
      expect(drained).toEqual([{ processed: 0, pending: 0 }, [expect.objectContaining({ attempts: 0 })], []]);
      expect(await tasks()).toEqual([]);
      expect(entries.size).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(skipped)("copies the grant to the directory when the answer to a lease renewal was lost", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let renewed = false;
      const server = await serve({
        ...owner,
        internal: {
          ...owner.internal,
          update: async (table, ...rest) => {
            const updated = await owner.internal.update(table, ...rest);
            if (table !== outbox || renewed) return updated;
            renewed = true;
            return unavailable();
          },
        },
        transaction: async (work, options) => {
          const result = await owner.transaction(work, options);
          if ((await owner.internal.findMany(outbox, [])).length > 0) {
            vi.advanceTimersByTime(100_000);
            await vi.waitFor(() => expect(renewed).toBe(true));
          }
          return result;
        },
      });
      await server.insert("first");
      expect(await server.createLink()).toMatchObject({ status: 200 });
      expect(renewed).toBe(true);
      expect([...entries]).toContainEqual(expect.stringContaining("datafn:permission:"));
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(skipped)("refuses a link when an erase ran since the request looked at the namespace", async () => {
    const eraser = await serve(connect());
    const { hook, started } = startAt("snapshot", "before", eraser.erase);
    // A refused link has nothing to clean up, in the database or the directory.
    const outage = directoryOutage();
    const creator = await serve({ ...aroundLinkSteps(owner, hook), delete: unavailable }, outage.directory);
    await creator.insert("first");
    expect(await creator.createLink()).toMatchObject(refusal);
    expect(outage.calls).toEqual([]);
    expect(await started.result).toBe("erased");
    await expectNothingStored();
  });

  it.skipIf(skipped)("refuses a link until a running erase completes, then creates and erases one", async () => {
    const stopped = await stoppedErase();
    const server = await serve(owner);
    await server.insert("first");

    const end = await stopped.start();
    expect(await server.createLink()).toMatchObject(refusal);
    await expectNothingStored();
    await end();
    expect(await server.createLink()).toMatchObject(refusal);
    await expectNothingStored();

    await server.erase();
    expect(await server.createLink()).toMatchObject({ status: 400, body: { error: { code: "DFQL_INVALID" } } });
    await expectNothingStored();
    await server.insert("second");
    const { status, body } = await server.createLink();
    expect(status).toBe(200);
    expect(await server.read(body.result.token)).toEqual(["second"]);
    await server.erase();
    await expectNothingStored();
    expect(await server.resolve(body.result.token)).toMatchObject({ status: 404 });
  });

  it.skipIf(skipped).each(["before", "after"] as const)("stores nothing when the connection is lost %s the commit", async (when) => {
    let failing = false;
    const lost = () => {
      if (!failing) return;
      failing = false;
      throw new Error("test commit failed");
    };
    const server = await serve({
      ...owner,
      transaction: async (work, options) => {
        const result = await owner.transaction(async (tx) => {
          const written = await work(tx);
          if (when === "before") lost();
          return written;
        }, options);
        lost();
        return result;
      },
    });
    await server.insert("first");
    failing = true;
    expect((await server.createLink()).status).toBe(500);
    expect(failing).toBe(false);
    await expectNothingStored();
  });

  it.skipIf(skipped)("cleans up the directory once, after the transaction, when the grant cannot be written", async () => {
    const calls: Array<{ key: string; open: boolean }> = [];
    let open = false;
    const database = aroundLinkSteps(owner, async (step) => { if (step === "grant") await unavailable(); });
    const server = await serve({
      ...database,
      transaction: async (work, options) => {
        open = true;
        try {
          return await database.transaction(work, options);
        } finally {
          open = false;
        }
      },
    }, {
      ...directory,
      put: async (record) => { calls.push({ key: record.key, open }); return directory.put(record); },
      delete: async (key) => { calls.push({ key, open }); return directory.delete(key); },
    });
    await server.insert("first");
    expect((await server.createLink()).status).toBe(500);
    expect(calls).toEqual([{ key: expect.stringContaining("datafn:permission:"), open: false }]);
    await expectNothingStored();
  });

  it.skipIf(skipped)("answers that a record is missing without a write to the directory, and rolls the link row back", async () => {
    const server = await serve(owner);
    const outage = directoryOutage();
    const committed: unknown[] = [];
    const watched = await serve({
      ...owner,
      delete: async (input) => {
        committed.push(...await owner.findMany({ model: "publicLink", where: [] }));
        return owner.delete(input);
      },
    }, outage.directory);
    expect(await watched.createLink()).toMatchObject({ status: 400, body: { error: { code: "DFQL_INVALID" } } });
    expect(committed).toEqual([]);
    expect(outage.calls).toEqual([]);
    await expectNothingStored();
    await server.insert("first");
    expect(await server.createLink()).toMatchObject({ status: 200 });
  });

  it.skipIf(skipped)("refuses a link clearly on an adapter that reports transactions but has no rawSql", async () => {
    await (await serve(owner)).insert("first");
    const server = await serve({ ...owner, rawSql: undefined });
    expect(await server.createLink()).toMatchObject({
      status: 500,
      body: { error: { code: "INTERNAL", message: expect.stringContaining("has no rawSql"), details: { retryable: false } } },
    });
    await expectNothingStored();
  });
});
