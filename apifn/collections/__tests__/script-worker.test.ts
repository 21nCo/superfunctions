import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createCookieJar, runCollection, SCRIPT_TIMEOUT_MS } from "../src/index.js";
import { executeCollectionPreRequestScript } from "../src/runner/collection-script.js";
import type { Collection, CookieJar, HttpClientRequest } from "../src/types.js";

const request = { method: "GET", url: "http://localhost/", headers: {} };
const environment = { name: "Test", variables: {} };

function requestCollection(code: string): Collection {
  return {
    info: { name: "Trusted scripts", type: "collection" },
    rootDir: "/tmp",
    environments: {},
    items: ["first", "second"].map((name, index) => ({
      kind: "request",
      name,
      path: `${name}.yml`,
      request: {
        info: { name, type: "http", seq: index + 1 },
        http: { method: "GET", url: `${request.url}${name}` },
        runtime: index === 0 ? { scripts: [{ type: "pre-request", code }] } : undefined,
      },
    })),
  };
}

function response() {
  return { status: 200, headers: {}, body: "", size: 0, duration: 0 };
}

function runBuiltCollection(code: string, env = process.env, format: "commonjs" | "module" = "commonjs") {
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  const entry = format === "commonjs"
    ? "const { runCollection } = require('./node_modules/.cache/test-build/index.cjs');"
    : "import { runCollection } from './node_modules/.cache/test-build/index.js';";
  return promisify(execFile)(process.execPath, [`--input-type=${format}`, "-e", `
    ${entry}
    runCollection(${JSON.stringify(requestCollection(code))}, {
      environment: ${JSON.stringify(environment)}, allowScripts: true,
      httpClient: { send: async () => (${JSON.stringify(response())}) },
    }).then((report) => console.log(JSON.stringify(report.results.map(({ status, error }) => ({ status, error })))))
      .catch((error) => { console.error(error); process.exitCode = 1; });
  `], { cwd, env, timeout: 12_000 });
}

it("times out a busy loop after an await and sends the next collection request", async () => {
  const send = vi.fn(async (_request: HttpClientRequest) => response());
  const start = performance.now();
  const report = await runCollection(requestCollection("await null; while (true) {}"), {
    environment,
    allowScripts: true,
    httpClient: { send },
  });

  expect(performance.now() - start).toBeLessThan(SCRIPT_TIMEOUT_MS + 1_000);
  expect(report.results[0]).toMatchObject({
    status: "error",
    error: `Pre-request script failed: Script execution timed out after ${SCRIPT_TIMEOUT_MS}ms`,
  });
  expect(report.results[1]?.status).toBe("passed");
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: `${request.url}second` }));
}, SCRIPT_TIMEOUT_MS + 2_000);

it("times out a synchronous busy loop", async () => {
  const result = await executeCollectionPreRequestScript({
    code: "while (true) {}",
    req: structuredClone(request),
    env: {},
    timeoutMs: 250,
  });
  expect(result.error?.message).toBe("Pre-request script failed: Script execution timed out after 250ms");
});

it("preserves pre-request updates to the request, environment, and shared cookie jar", async () => {
  const collection = requestCollection(`
    env.set("item", "updated");
    cookies.set("item", "from-cookie", new URL(req.url));
    req.headers["x-item"] = cookies.get("item", new URL(req.url));
  `);
  collection.items[1]!.request!.http.url = `${request.url}{{item}}`;
  const jar = createCookieJar();
  const cookieJar: CookieJar = { ...jar, set(...args) { jar.set(...args); return cookieJar; } };
  const report = await runCollection(collection, {
    environment, allowScripts: true, cookieJar,
    httpClient: { send: async () => response() },
  });

  expect(report.results[0]?.request.headers["x-item"]).toBe("from-cookie");
  expect(report.results[1]?.request.url).toBe(`${request.url}updated`);
  expect(jar.get("item", request.url)).toBe("from-cookie");
});

it("reports a worker heap allocation failure without crashing the runner", async () => {
  // Node flags in the test harness can override Worker resourceLimits.
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const { stdout } = await runBuiltCollection(`
    const rows = [];
    for (let i = 0; i < 512; i++) rows.push(new Array(65536).fill(i));
    req.body = String(rows.length);
  `, env);

  const results = JSON.parse(stdout);
  expect(results[0].error).toMatch(/^Pre-request script failed: .*memory limit/i);
  expect(results[1].status).toBe("passed");
}, 13_000);

it.each(["commonjs", "module"] as const)("delivers all console output before completing the script (%s)", async (format) => {
  const { stdout, stderr } = await runBuiltCollection(`
    for (let i = 0; i < 30; i++) {
      console.log("stdout", i);
      console.error("stderr", i);
    }
  `, process.env, format);
  const lines = Array.from({ length: 30 }, (_, index) => index);
  const output = stdout.trim().split("\n");
  expect(output.slice(0, -1)).toEqual(lines.map((index) => `stdout ${index}`));
  expect(JSON.parse(output.at(-1)!)).toEqual([{ status: "passed" }, { status: "passed" }]);
  expect(stderr.trim().split("\n")).toEqual(lines.map((index) => `stderr ${index}`));
});

it("carries method, URL objects, headers and body through successive scripts to the client", async () => {
  const collection = requestCollection(`
    req.method = "POST";
    req.url = new URL("/updated", req.url);
    delete req.headers["x-remove"];
    req.headers["x-add"] = "updated";
    req.body = "test body";
    env.unset("obsolete");
  `);
  const first = collection.items[0]!.request!;
  first.http.headers = [{ name: "x-remove", value: "original" }];
  first.runtime!.scripts!.push({
    type: "pre-request",
    code: `
      if (!(req.url instanceof URL)) throw new Error("Expected a URL object");
      req.url.searchParams.set("tag", "test");
      if (env.get("obsolete") !== undefined) throw new Error("Expected the variable to be unset");
    `,
  }, {
    type: "tests",
    code: 'test("response script receives the URL", () => expect(req.url.pathname).to.equal("/updated"));',
  });
  const send = vi.fn(async (_request: HttpClientRequest) => response());
  const report = await runCollection(collection, {
    environment: { ...environment, variables: { obsolete: "original" } },
    allowScripts: true,
    httpClient: { send },
  });

  expect(send.mock.calls[0]?.[0]).toMatchObject({
    method: "POST", url: new URL("/updated?tag=test", request.url), body: "test body",
  });
  expect(send.mock.calls[0]?.[0].headers).toEqual({ "x-add": "updated" });
  expect(report.results[0]?.assertions).toMatchObject([{ name: "response script receives the URL", passed: true }]);
  expect(report.results[0]?.status).toBe("passed");
});

it("calls the same custom cookie jar with the original receiver and URL arguments in parallel runs", async () => {
  const code = `
    const url = new URL(req.url);
    cookies.set(url.pathname, "from-worker", url);
    req.headers["x-cookie"] = cookies.get(url.pathname, url);
  `;
  const collection = requestCollection(code);
  collection.items[1]!.request!.runtime = { scripts: [{ type: "pre-request", code }] };
  const jar = createCookieJar();
  const set = vi.fn(function (this: CookieJar, ...args: Parameters<CookieJar["set"]>) {
    expect(this).toBe(cookieJar);
    expect(args[2]).toBeInstanceOf(URL);
    jar.set(...args);
  });
  const get = vi.fn(function (this: CookieJar, ...args: Parameters<CookieJar["get"]>) {
    expect(this).toBe(cookieJar);
    expect(args[1]).toBeInstanceOf(URL);
    return jar.get(...args);
  });
  const cookieJar = { ...jar, set, get };
  const send = vi.fn(async (_request: HttpClientRequest) => response());
  const report = await runCollection(collection, {
    environment, allowScripts: true, parallel: true, concurrency: 2, cookieJar,
    httpClient: { send },
  });

  expect(report.summary.passed).toBe(2);
  expect(set).toHaveBeenCalledTimes(2);
  expect(get).toHaveBeenCalledTimes(2);
  expect(jar.get("/first", request.url)).toBe("from-worker");
  expect(jar.get("/second", request.url)).toBe("from-worker");
  expect(send.mock.calls.map(([req]) => req.headers["x-cookie"])).toEqual(["from-worker", "from-worker"]);
});

it("preserves chaining when a custom cookie jar returns itself", async () => {
  const jar = createCookieJar();
  const cookieJar: CookieJar = { ...jar, set(...args) { jar.set(...args); return cookieJar; } };
  const collection = requestCollection(`
    const url = new URL(req.url);
    req.headers["x-cookie"] = cookies.set("item", "from-worker", url).get("item", url);
  `);
  const report = await runCollection(collection, {
    environment, allowScripts: true, cookieJar,
    httpClient: { send: async () => response() },
  });

  expect(report.results[0]?.status).toBe("passed");
  expect(report.results[0]?.request.headers["x-cookie"]).toBe("from-worker");
  expect(jar.get("item", request.url)).toBe("from-worker");
});

it("keeps response values and assertions on the host after a pre-request worker", async () => {
  const collection = requestCollection('env.set("fromWorker", "test value");');
  collection.items[0]!.request!.runtime!.scripts!.push({
    type: "tests",
    code: `
      test("response status", () => expect(res.status).to.equal(200));
      test("parsed response body", () => expect(res.json()).to.equal(res.body));
      test("response script reads worker variables", () => expect(res.json().value).to.equal(env.get("fromWorker")));
      res.json().value = "edited on host";
    `,
  }, {
    type: "post-response",
    code: 'test("shared response body", () => expect(res.json().value).to.equal("edited on host"));',
  });
  const body = '{"value":"test value"}';
  const report = await runCollection(collection, {
    environment, allowScripts: true,
    httpClient: { send: async () => ({ ...response(), body, size: body.length }) },
  });
  expect(report.results[0]?.assertions).toMatchObject([
    { name: "response status", passed: true },
    { name: "parsed response body", passed: true },
    { name: "response script reads worker variables", passed: true },
    { name: "shared response body", passed: true },
  ]);
  expect(JSON.parse(report.results[0]!.response!.body)).toEqual({ value: "test value" });
});

it("shares the default jar between the worker, HTTP client and response scripts", async () => {
  const collection = requestCollection('cookies.set("sent", "from-worker", req.url);');
  collection.items[0]!.request!.runtime!.scripts!.push({
    type: "tests",
    code: 'test("response cookie", () => expect(cookies.get("received", req.url)).to.equal("from-response"));',
  });
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => new Response("{}", {
    headers: { "set-cookie": "received=from-response; Path=/" },
  }));
  vi.stubGlobal("fetch", fetch);
  try {
    const report = await runCollection(collection, { environment, allowScripts: true });
    expect(new Headers(fetch.mock.calls[0]?.[1].headers).get("cookie")).toBe("sent=from-worker");
    expect(new Headers(fetch.mock.calls[1]?.[1].headers).get("cookie")).toBe("sent=from-worker; received=from-response");
    expect(report.results[0]?.assertions).toMatchObject([{ name: "response cookie", passed: true }]);
    expect(report.summary.passed).toBe(2);
  } finally {
    vi.unstubAllGlobals();
  }
});
