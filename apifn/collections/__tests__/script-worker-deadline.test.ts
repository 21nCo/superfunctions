import { executeCollectionPreRequestScript } from "../src/runner/collection-script.js";

const worker = vi.hoisted(() => ({ url: "" }));
vi.mock("../src/runner/script-worker-url.js", () => ({ getScriptWorkerUrl: async () => worker.url }));

// Stands in for a worker whose script finished but whose console output is still being delivered.
function stubWorker(resultDelayMs: number): string {
  return `data:text/javascript,${encodeURIComponent(`
    import { parentPort, workerData } from "node:worker_threads";
    const headers = { ...workerData.req.headers, "x-kept": "yes" };
    setTimeout(() => parentPort.postMessage({
      kind: "result",
      req: { ...workerData.req, headers, body: "kept" },
      urlIsObject: workerData.urlIsObject,
      env: { ...workerData.env, kept: "yes" },
      originalHeaders: headers,
    }), ${resultDelayMs});
    setTimeout(() => {}, 30_000);
  `)}`;
}

function run() {
  const req = { method: "GET", url: "http://localhost/", headers: {} as Record<string, string>, body: undefined as unknown };
  const env: Record<string, string> = {};
  return executeCollectionPreRequestScript({ code: "", req, env, timeoutMs: 300 }).then((result) => ({ result, req, env }));
}

it("keeps a result received before the deadline while the worker is still running", async () => {
  worker.url = stubWorker(0);
  const start = performance.now();
  const { result, req, env } = await run();

  expect(performance.now() - start).toBeLessThan(5_000);
  expect(result).toEqual({});
  expect(req).toMatchObject({ headers: { "x-kept": "yes" }, body: "kept" });
  expect(env).toEqual({ kept: "yes" });
});

it("discards a result received after the deadline", async () => {
  worker.url = stubWorker(1_000);
  const { result, req, env } = await run();

  expect(result.error?.message).toBe("Pre-request script failed: Script execution timed out after 300ms");
  expect(req.headers).toEqual({});
  expect(env).toEqual({});
});
