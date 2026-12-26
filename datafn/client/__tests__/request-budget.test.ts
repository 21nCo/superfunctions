import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PassThrough } from "node:stream";
import { build } from "tsup";
import { describe, expect, it, vi } from "vitest";
import manifest from "../package.json";
import { DefaultHttpTransport } from "../src/transport/http.js";
import { eachStorageMode, expectRequests, writeRequestCounts } from "../src/testing/index.js";
import buildConfig from "../tsup.config.js";

const endpoint = "https://example.test/datafn";
const session = "https://example.test/api/session";
const query = { resource: "tasks", version: 1, filters: { id: "test-record-id", title: "test-filter-value" } };
const fetchStub: typeof fetch = async () => Response.json({ ok: true, result: [] });
const timers = { quietMs: 5, timeoutMs: 1000 };
const fetchOptions = { ...timers, fetch: fetchStub, sessionPath: "/api/session" };

function queries(fetch: typeof globalThis.fetch) {
  const remote = new DefaultHttpTransport(endpoint, { fetch });
  return Promise.all(Array.from({ length: 3 }, () => remote.query(query)));
}

function browserRequest(url: string, method: string, body: unknown = null) {
  return {
    url: () => url,
    method: () => method,
    postData: () => body === null ? null : JSON.stringify(body),
  };
}

/** A fetch whose headers arrive at once and whose body takes `delayMs`. */
function slowAnswer(delayMs: number): typeof fetch {
  return async () => new Response(new ReadableStream({
    async start(controller) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      controller.enqueue(new TextEncoder().encode('{"ok":true,"result":[]}'));
      controller.close();
    },
  }));
}

/** The response of a fetch package that brings its own class, with a web stream as its body. */
class OtherResponse {
  readonly #response: Response;
  constructor(response: Response) { this.#response = response; }
  get ok() { return this.#response.ok; }
  get status() { return this.#response.status; }
  get headers() { return this.#response.headers; }
  get body() { return this.#response.body; }
  get bodyUsed() { return this.#response.bodyUsed; }
  json() { return this.#response.json(); }
}

/** The testing entry as another test worker sees it, with its own list of flows. */
async function loadWorker(): Promise<typeof import("../src/testing/index.js")> {
  vi.resetModules();
  return import("../src/testing/index.js");
}

async function inTemporaryFolder(run: (folder: string) => Promise<void>, parent = tmpdir()) {
  const folder = await mkdtemp(join(parent, "datafn-request-budget-"));
  try {
    await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Build the package with its own settings, inside it so that its dependencies resolve. */
function inBuiltPackage(run: (folder: string) => Promise<void>) {
  return inTemporaryFolder(async (folder) => {
    await build({ ...buildConfig, config: false, dts: false, silent: true, metafile: true, outDir: folder });
    await run(folder);
  }, join(process.cwd(), "node_modules"));
}

type BuiltFiles = Record<string, { inputs: Record<string, unknown>; imports: { path: string; external?: boolean }[] }>;

/** The testing sources in a built file and in every chunk it loads. */
function testingSources(outputs: BuiltFiles, entry: string): string[] {
  const files = new Set([entry]);
  for (const file of files) {
    expect(outputs).toHaveProperty([file]);
    for (const { path, external } of outputs[file].imports) if (!external) files.add(path);
  }
  return [...files].flatMap((file) => Object.keys(outputs[file].inputs))
    .filter((source) => source.startsWith("src/testing/"));
}

describe("request budgets", () => {
  it("permits three requests at the limit and lists all three above it", async () => {
    const flow = async (fetch: typeof globalThis.fetch) => { await queries(fetch); };
    expect((await expectRequests(flow, { ...fetchOptions, max: 3 })).query).toBe(3);
    await expect(expectRequests(flow, { ...fetchOptions, max: 2 })).rejects.toThrow(
      /^Request budget exceeded \(total 3 > 2\)\.\n1\. POST query \["tasks"\] \(1 queries, 0 saves\)\n2\. POST query .*\n3\. POST query /,
    );
  });

  it("counts five queries in a single HTTP request and distinguishes session checks", async () => {
    const flow = async (fetch: typeof globalThis.fetch) => {
      const remote = new DefaultHttpTransport(endpoint, { fetch });
      await remote.query(Array.from({ length: 5 }, () => query));
      await fetch(session + "?source=test-record-id");
    };
    const counts = await expectRequests(flow, { ...fetchOptions, max: { query: 1, session: 1 } });
    expect(counts).toMatchObject({ query: 1, session: 1 });
    await expect(expectRequests(flow, { ...fetchOptions, max: { query: 0 } })).rejects.toThrow(
      /query 1 > 0.*\n1\. POST query \["tasks"\] \(5 queries, 0 saves\)\n2\. GET session/,
    );
  });

  it("gives page events and fetch the same counts, including failed requests", async () => {
    const page = new EventEmitter();
    const viaPage = await expectRequests(() => {
      const failed = browserRequest(endpoint + "/query", "POST", query);
      const checked = browserRequest(session, "GET");
      for (const request of [failed, checked]) page.emit("request", request);
      page.emit("requestfailed", failed);
      page.emit("requestfinished", checked);
    }, { ...timers, page, sessionPath: "/api/session", max: 2 });

    const viaFetch = await expectRequests(async (fetch) => {
      const request = new Request(endpoint + "/query", { method: "POST", body: JSON.stringify(query) });
      await fetch(request);
      await fetch(session);
    }, { ...fetchOptions, max: 2 });
    expect(viaPage).toEqual(viaFetch);
    expect(page.eventNames()).toEqual([]);
  });

  it("waits for in-flight requests and observes new requests after the flow returns", async () => {
    const page = new EventEmitter();
    const first = browserRequest(endpoint + "/query", "POST", query);
    const second = browserRequest(endpoint + "/query", "POST", query);
    const counts = await expectRequests(() => {
      page.emit("request", first);
      setTimeout(() => {
        page.emit("requestfinished", first);
        page.emit("request", second);
        page.emit("requestfinished", second);
      }, 20);
    }, { ...timers, page, max: 2 });
    expect(counts.query).toBe(2);
  });

  it("times out a request that never settles, even while the flow is still waiting", async () => {
    const page = new EventEmitter();
    await expect(expectRequests(async () => {
      page.emit("request", browserRequest(endpoint + "/query", "POST", query));
      await new Promise<void>(() => {});
    }, { quietMs: 5, timeoutMs: 40, page, max: 1 })).rejects.toThrow(
      "Network did not go quiet within 40 ms.",
    );
    expect(page.eventNames()).toEqual([]);
  });

  it("reports separate storage modes and saves only safe measurement fields", async () => {
    const folder = await mkdtemp(join(tmpdir(), "datafn-request-budget-"));
    try {
      const counts = await eachStorageMode(async ({ storage, expectRequests: measure }) => {
        const queries = storage ? [] : [query];
        return measure(async (fetch) => {
          const remote = new DefaultHttpTransport(endpoint, { fetch });
          for (const query of queries) await remote.query(query);
          await remote.mutation({
            resource: "tasks", operation: "insert", version: 1,
            record: { id: "test-record-id", title: "test-record-content" },
          });
        }, { ...fetchOptions, name: "storage run", max: 2 });
      });
      expect(counts.direct).toMatchObject({ query: 1, mutation: 1 });
      expect(counts["local-copy"]).toMatchObject({ query: 0, mutation: 1 });

      const path = join(folder, "report", "counts.json");
      await writeRequestCounts(path);
      const json = await readFile(path, "utf8");
      for (const marker of ["test-record-id", "test-record-content", "test-filter-value"]) {
        expect(json).not.toContain(marker);
      }
      expect(JSON.parse(json)).toMatchObject({
        schemaVersion: 1,
        flows: expect.arrayContaining([
          { name: "storage run", storageMode: "direct", counts: counts.direct, max: 2 },
          { name: "storage run", storageMode: "local-copy", counts: counts["local-copy"], max: 2 },
        ]),
      });
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("counts a request that a slow answer causes after a timer", async () => {
    const page = new EventEmitter();
    const first = browserRequest(endpoint + "/query", "POST", query);
    const second = browserRequest(endpoint + "/query", "POST", query);
    const counts = await expectRequests(() => {
      page.emit("request", first);
      setTimeout(() => {
        page.emit("requestfinished", first);
        setTimeout(() => {
          page.emit("request", second);
          page.emit("requestfinished", second);
        }, 10);
      }, 80);
    }, { quietMs: 50, timeoutMs: 2000, page, max: 2 });
    expect(counts.query).toBe(2);
  });

  it("keeps a fetch in flight until its body has arrived", async () => {
    const answer = slowAnswer(120);
    const counts = await expectRequests((fetch) => {
      const remote = new DefaultHttpTransport(endpoint, { fetch });
      void remote.query(query).then(() => remote.query(query));
    }, { quietMs: 30, timeoutMs: 2000, fetch: answer, max: 2 });
    expect(counts.query).toBe(2);
  });

  it("times out while a body never ends, and finishes when it is cancelled or fails", async () => {
    const endless: typeof fetch = async () => new Response(new ReadableStream());
    const options = { quietMs: 5, timeoutMs: 60, fetch: endless, sessionPath: "/api/session", max: 1 };
    await expect(expectRequests(async (fetch) => { await fetch(session); }, options)).rejects.toThrow(
      "Network did not go quiet within 60 ms.",
    );
    const cancelled = await expectRequests(async (fetch) => {
      await (await fetch(session)).body!.cancel();
    }, options);
    expect(cancelled.session).toBe(1);

    const broken: typeof fetch = async () => new Response(new ReadableStream({
      start: (controller) => controller.error(new Error("connection lost")),
    }));
    const failed = await expectRequests(async (fetch) => {
      await expect((await fetch(session)).text()).rejects.toThrow("connection lost");
    }, { ...options, fetch: broken });
    expect(failed.session).toBe(1);
  });

  it("hands the app the same response, also when it copies it", async () => {
    const original = Response.json({ ok: true }, { status: 201, statusText: "Made", headers: { "x-test": "kept" } });
    Object.defineProperty(original, "url", { value: session });
    await expectRequests(async (fetch) => {
      const response = await fetch(session);
      for (const copy of [response.clone(), response]) {
        expect(copy).toMatchObject({ url: session, status: 201, statusText: "Made", ok: true, redirected: false });
        expect(copy.headers.get("x-test")).toBe("kept");
        expect(await copy.json()).toEqual({ ok: true });
      }
    }, { ...fetchOptions, fetch: async () => original, max: 1 });
  });

  it("counts an address with a slash at the end as the server routes it", async () => {
    const counts = await expectRequests(async (fetch) => {
      await fetch(endpoint + "/query/", { method: "POST", body: JSON.stringify(query) });
      await fetch(session + "/");
      // The router drops one slash only, so this address reaches no action.
      await fetch(endpoint + "/query//", { method: "POST", body: JSON.stringify(query) });
    }, { ...fetchOptions, max: 2 });
    expect(counts).toMatchObject({ query: 1, session: 1 });
  });

  it("names the tables of clone and reconcile requests that include joins", async () => {
    await expect(expectRequests(async (fetch) => {
      const remote = new DefaultHttpTransport(endpoint, { fetch });
      await remote.clone({ clientId: "test-client", tables: ["tasks", "labels"], includeJoins: true });
      await remote.clone({
        clientId: "test-client", tables: ["notes"], includeJoins: true,
        page: { table: "notes", afterId: "test-record-id", limit: 10 },
      });
      await remote.reconcile({ clientId: "test-client", resources: ["tasks", "notes"], includeJoins: true });
    }, { ...fetchOptions, max: 0 })).rejects.toThrow([
      "Request budget exceeded (total 3 > 0).",
      '1. POST clone ["tasks","labels"] (0 queries, 0 saves)',
      '2. POST clone ["notes"] (0 queries, 0 saves)',
      '3. POST reconcile ["tasks","notes"] (0 queries, 0 saves)',
    ].join("\n"));
  });

  it.each([
    { over: "direct", directQueries: 2, localQueries: 1 },
    { over: "local-copy", directQueries: 1, localQueries: 2 },
    { over: "both", directQueries: 2, localQueries: 3 },
  ])("shows the counts of both storage modes when over budget: $over", async ({ directQueries, localQueries }) => {
    const modes: string[] = [];
    const failure = await eachStorageMode(({ storageMode, storage, expectRequests: measure }) => {
      modes.push(storageMode);
      return measure(async (fetch) => {
        const remote = new DefaultHttpTransport(endpoint, { fetch });
        for (let i = 0; i < (storage ? localQueries : directQueries); i++) await remote.query(query);
      }, { ...fetchOptions, max: 1 });
    }).then(() => undefined, (error: Error) => error);
    expect(modes).toEqual(["direct", "local-copy"]);
    expect(failure?.message).toContain(`direct: query ${directQueries}.`);
    expect(failure?.message).toContain(`local-copy: query ${localQueries}.`);
    expect(failure?.message).toContain("Request budget exceeded (total 2 > 1).\n1. POST query [\"tasks\"]");
  });

  it("passes on a storage-mode failure that is not about the budget", async () => {
    const failure = new Error("setup failed");
    await expect(eachStorageMode(async () => { throw failure; })).rejects.toBe(failure);
  });

  it("keeps the flows of every test worker that saves to the same path", async () => {
    await inTemporaryFolder(async (folder) => {
      const path = join(folder, "counts.json");
      const names = ["worker 1", "worker 2", "worker 3", "worker 4"];
      const workers: Awaited<ReturnType<typeof loadWorker>>[] = [];
      for (const _ of names) workers.push(await loadWorker());
      expect(new Set(workers.map((worker) => worker.writeRequestCounts)).size).toBe(names.length);
      await Promise.all(workers.map(async (worker, i) => {
        const name = names[i];
        await worker.expectRequests(async (fetch) => { await fetch(session); }, { ...fetchOptions, name, max: 1 });
        await worker.writeRequestCounts(path);
        // A second save must not repeat the flows of the first.
        await worker.writeRequestCounts(path);
      }));
      const { schemaVersion, flows } = JSON.parse(await readFile(path, "utf8"));
      expect(schemaVersion).toBe(1);
      expect(flows.map((flow: { name: string }) => flow.name).sort()).toEqual(names);
      await expect(readFile(path + ".lock")).rejects.toThrow("ENOENT");
    });
  });

  it("leaves a file that is not a report alone", async () => {
    await inTemporaryFolder(async (folder) => {
      const path = join(folder, "counts.json");
      await writeFile(path, "test-record-content");
      const failure = await writeRequestCounts(path).then(() => undefined, (error: Error) => error);
      expect(failure?.message).toMatch(/is not a request count report/);
      expect(failure?.message).not.toContain("test-record-content");
      expect(await readFile(path, "utf8")).toBe("test-record-content");
      await expect(readFile(path + ".lock")).rejects.toThrow("ENOENT");
    });
  });

  it("counts a request that starts just after an idle flow returns", async () => {
    await expect(expectRequests(async (fetch) => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      setTimeout(() => void fetch(session), 10);
    }, { ...fetchOptions, quietMs: 50, max: 0 })).rejects.toThrow("Request budget exceeded (total 1 > 0).");
  });

  it.each(["datafnPath", "sessionPath"])("accepts %s without its first slash and refuses one that cannot match", async (option) => {
    const url = option === "sessionPath" ? session : endpoint + "/query";
    const run = (path: string) => expectRequests(async (fetch) => {
      await fetch(url, { method: "POST", body: JSON.stringify(query) });
    }, { ...timers, fetch: fetchStub, max: 0, [option]: path });
    const path = option === "sessionPath" ? "api/session" : "datafn";
    for (const accepted of [path, `/${path}`, `/${path}/`]) {
      await expect(run(accepted)).rejects.toThrow("Request budget exceeded (total 1 > 0).");
    }
    for (const refused of [
      `https://example.test/${path}`, `//example.test/${path}`, `localhost:3000/${path}`,
      `/${path}?mode=test`, `/${path}#top`, `/other/../${path}`,
    ]) {
      await expect(run(refused)).rejects.toThrow(`${option} must be a URL pathname`);
    }
  });

  it.each([
    ["a plain object", (json: string) => ({
      ok: true, status: 200,
      json: () => new Promise((resolve) => setTimeout(resolve, 120, JSON.parse(json))),
    })],
    ["a Node stream", (json: string) => {
      const body = new PassThrough();
      setTimeout(() => body.end(json), 120);
      return {
        ok: true, status: 200, body,
        async json() {
          let received = "";
          for await (const chunk of this.body) received += chunk;
          return JSON.parse(received);
        },
      };
    }],
  ])("waits for the answer of a fetch that returns %s", async (_kind, answer) => {
    const fetch = (async () => answer('{"ok":true,"result":[]}')) as unknown as typeof globalThis.fetch;
    const counts = await expectRequests((measured) => {
      const remote = new DefaultHttpTransport(endpoint, { fetch: measured });
      void remote.query(query).then(() => remote.query(query));
    }, { quietMs: 30, timeoutMs: 2000, fetch, max: 2 });
    expect(counts.query).toBe(2);
  });

  it("follows a web stream of another Response class, also when the body is looked at first", async () => {
    const answer = slowAnswer(120);
    const fetch = (async (input, init) => new OtherResponse(await answer(input, init))) as unknown as typeof globalThis.fetch;
    const counts = await expectRequests((measured) => {
      void measured(session).then(async (response) => {
        expect(response.body).toBeTruthy();
        expect(await response.json()).toEqual({ ok: true, result: [] });
        await measured(session);
      });
    }, { quietMs: 30, timeoutMs: 2000, fetch, sessionPath: "/api/session", max: 2 });
    expect(counts.session).toBe(2);
  });

  it.each([
    ["no global Response", undefined],
    ["a global Response without web streams", class { body = new PassThrough(); }],
  ])("works with %s", async (_kind, globalResponse) => {
    const body = new PassThrough();
    const answer = Object.assign(globalResponse ? new globalResponse() : {}, {
      ok: true, body, json: async () => ({ ok: true, result: [] }),
    });
    vi.stubGlobal("Response", globalResponse);
    try {
      const counts = await expectRequests(async (fetch) => {
        expect(await new DefaultHttpTransport(endpoint, { fetch }).query(query)).toEqual({ ok: true, result: [] });
      }, { ...timers, fetch: (async () => answer) as unknown as typeof fetch, max: 1 });
      expect(counts.query).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not wait for a Node body that is only looked at, and reads a frozen stub", async () => {
    const stub = Object.freeze({ ok: true, body: new PassThrough(), json: async () => "read" });
    const counts = await expectRequests(async (fetch) => {
      const response = await fetch(session);
      expect(response.body).toBe(stub.body);
      expect(await response.json()).toBe("read");
    }, { ...fetchOptions, timeoutMs: 200, fetch: (async () => stub) as unknown as typeof fetch, max: 1 });
    expect(counts.session).toBe(1);
  });

  it("names the table of a clone page when the request lists no tables", async () => {
    await expect(expectRequests(async (fetch) => {
      const remote = new DefaultHttpTransport(endpoint, { fetch });
      await remote.clone({ includeJoins: true, page: { table: "tasks", afterId: "test-record-id", limit: 1 } });
    }, { ...fetchOptions, max: 0 })).rejects.toThrow('1. POST clone ["tasks"] (0 queries, 0 saves)');
  });

  it("keeps the testing files out of the built main entry", async () => {
    await inBuiltPackage(async (folder) => {
      const dist = relative(process.cwd(), folder);
      const main = manifest.exports["."];
      const testing = manifest.exports["./testing"];
      for (const [format, mainFile, testingFile] of [
        ["esm", main.import, testing.import.default],
        ["cjs", main.require, testing.require.default],
      ]) {
        const { outputs } = JSON.parse(await readFile(join(folder, `metafile-${format}.json`), "utf8"));
        const built = (file: string) => testingSources(outputs, join(dist, relative("dist", file)));
        expect(built(mainFile)).toEqual([]);
        expect(built(testingFile)).toContain("src/testing/index.ts");
      }
    });
  }, 60_000);

  it("gives a CommonJS test a storage that the built main entry works with", async () => {
    await inBuiltPackage(async (folder) => {
      const load = createRequire(join(folder, "index.cjs"));
      const { createDatafnClient }: typeof import("../src/index.js") = load("./index.cjs");
      const testing: typeof import("../src/testing/index.js") = load("./testing.cjs");
      const saved = vi.fn();
      await testing.eachStorageMode(async ({ storage, expectRequests: measure }) => {
        if (storage) {
          // A test that records local writes calls the original adapter.
          const upsert = storage.upsertRecord.bind(storage);
          storage.upsertRecord = async (...write) => { saved(write[0]); return upsert(...write); };
          const client = createDatafnClient({
            schema: {
              resources: [{ name: "tasks", version: 1, fields: [{ name: "title", type: "string", required: true }] }],
              relations: [],
            },
            clientId: "test-client",
            storage,
            sync: { offlinability: true, remote: endpoint },
          });
          const result = await client.mutate({
            resource: "tasks", version: 1, operation: "insert", id: "tasks:test", record: { title: "test-title" },
          });
          expect(result).toMatchObject({ ok: true });
          await client.destroy();
        }
        return measure(() => {}, { ...fetchOptions, max: 0 });
      });
      expect(saved).toHaveBeenCalledWith("tasks");
    });
  }, 60_000);
});
