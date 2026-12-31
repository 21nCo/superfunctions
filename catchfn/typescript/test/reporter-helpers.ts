import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, vi } from "vitest";
import { catchFn, type CatchFn, type CatchFnConfig, type WatchBugReportEvent } from "../src/reporter/index.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A reporter stopped after the test. */
export function reporter(config: Partial<CatchFnConfig> = {}): CatchFn {
  const catcher = catchFn({ name: "test-app", ...config });
  cleanups.push(() => catcher.stop());
  return catcher;
}

/** A reporter with an injected client, and the envelopes that client received. */
export function clientReporter(config: Partial<CatchFnConfig> = {}) {
  const capture = vi.fn(async (_event: WatchBugReportEvent): Promise<void> => undefined);
  const catcher = reporter({ watch: { client: { capture } }, ...config });
  return { catcher, capture, sent: (index = 0) => capture.mock.calls[index]![0] };
}

/** A fake WatchFn ingest endpoint: answers `status` and keeps every batch it received. */
export async function fakeWatch(status: number) {
  const state = { status, batches: [] as WatchBugReportEvent[][], authorization: [] as Array<string | undefined>, url: "" };
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url?.split("?", 1)[0] !== "/ingest") {
      response.writeHead(404).end();
      return;
    }
    request.setEncoding("utf8");
    let body = "";
    for await (const chunk of request) body += String(chunk);
    let batch: WatchBugReportEvent[];
    try {
      batch = JSON.parse(body) as WatchBugReportEvent[];
    } catch {
      response.writeHead(400).end();
      return;
    }
    state.batches.push(batch);
    state.authorization.push(request.headers.authorization);
    response.writeHead(state.status).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ingest`;
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return state;
}
