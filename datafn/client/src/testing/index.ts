import { MemoryStorageAdapter } from "../adapters/memoryStorage.js";
import { measureNetwork } from "./network-quiet.js";
import { requestDetails, requestType, requestTypes, type RequestDetails, type RequestType } from "./request-details.js";

export type { RequestType } from "./request-details.js";
export type RequestCounts = Readonly<Record<RequestType, number>>;
export type RequestMax = number | Readonly<Partial<Record<RequestType, number>>>;
export type StorageMode = "direct" | "local-copy";

export interface BudgetPageRequest {
  url(): string;
  method(): string;
  postData(): string | null;
}

type RequestEvent = "request" | "requestfinished" | "requestfailed";

export interface BudgetPage {
  on(event: RequestEvent, listener: (request: BudgetPageRequest) => void): unknown;
  off(event: RequestEvent, listener: (request: BudgetPageRequest) => void): unknown;
}

interface BudgetOptions {
  max: RequestMax;
  name?: string;
  datafnPath?: string;
  sessionPath?: string;
  quietMs?: number;
  timeoutMs?: number;
  storageMode?: StorageMode;
}

export type FetchBudgetOptions = BudgetOptions & { fetch?: typeof fetch; page?: never };
export type PageBudgetOptions = BudgetOptions & { page: BudgetPage; fetch?: never };

interface FlowCounts {
  name: string;
  storageMode: StorageMode | null;
  counts: RequestCounts;
  max: RequestMax;
}

const measuredFlows: FlowCounts[] = [];

function checkMax(max: RequestMax): RequestMax {
  const valid = (limit: unknown): limit is number => Number.isSafeInteger(limit) && Number(limit) >= 0;
  if (valid(max)) return max;
  if (max === null || typeof max !== "object" || Array.isArray(max)) {
    throw new Error("Request max must be a non-negative integer or limits by request type.");
  }
  const limits: Partial<Record<RequestType, number>> = {};
  for (const [type, limit] of Object.entries(max)) {
    if (!requestTypes.includes(type as RequestType) || !valid(limit)) {
      throw new Error("Request limits must use known request types and non-negative integers.");
    }
    limits[type as RequestType] = limit;
  }
  return limits;
}

/** Measure a browser flow or provide an instrumented fetch to a unit-test flow. */
export function expectRequests(flow: () => void | Promise<void>, options: PageBudgetOptions): Promise<RequestCounts>;
export function expectRequests(
  flow: (fetch: typeof globalThis.fetch) => void | Promise<void>,
  options: FetchBudgetOptions,
): Promise<RequestCounts>;
export async function expectRequests(
  flow: (fetch: typeof globalThis.fetch) => void | Promise<void>,
  options: FetchBudgetOptions | PageBudgetOptions,
): Promise<RequestCounts> {
  const {
    page, name = flow.name || "anonymous", storageMode = null, sessionPath,
    datafnPath = "/datafn", quietMs = 1000, timeoutMs = 25000,
  } = options;
  const max = checkMax(options.max);
  if (!Number.isSafeInteger(quietMs) || !Number.isSafeInteger(timeoutMs) ||
      quietMs < 0 || timeoutMs <= quietMs || timeoutMs > 2_147_483_647) {
    throw new Error("Request budget requires 0 <= quietMs < timeoutMs within the timer range.");
  }

  const requests: RequestDetails[] = [];
  const pending = new Map<BudgetPageRequest, () => void>();
  let measuring = true;
  const endpoint = datafnPath.replace(/\/+$/, "");
  const classify = (url: string, method: string) => requestType(url, method, endpoint, sessionPath);
  let onRequest: ((request: BudgetPageRequest) => void) | undefined;
  const onFinish = (request: BudgetPageRequest) => {
    const finish = pending.get(request);
    if (pending.delete(request)) finish?.();
  };

  try {
    await measureNetwork(async (started) => {
      if (page) {
        onRequest = (request) => {
          if (pending.has(request)) return;
          pending.set(request, started());
          const method = request.method().toUpperCase();
          const type = classify(request.url(), method);
          if (type) requests.push(requestDetails(method, type, type === "session" ? null : request.postData()));
        };
        page.on("request", onRequest);
        page.on("requestfinished", onFinish);
        page.on("requestfailed", onFinish);
        await (flow as () => void | Promise<void>)();
        return;
      }

      const fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
      const wrapped: typeof fetch = async (input, init) => {
        if (!measuring) return fetch(input, init);
        const finish = started();
        try {
          const request = typeof input === "object" && "url" in input ? input : undefined;
          const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
          const type = classify(request?.url ?? String(input), method);
          if (type) {
            const body = init?.body;
            const index = requests.push(requestDetails(method, type, typeof body === "string" ? body : null)) - 1;
            if (type !== "session" && body == null && request?.body && !request.bodyUsed && !request.body.locked) {
              const copy = request.clone();
              const parsed = started();
              void copy.text().then((text) => {
                if (measuring) requests[index] = requestDetails(method, type, text);
              }, () => {}).finally(parsed);
            }
          }
          return await fetch(input, init);
        } finally {
          finish();
        }
      };
      await flow(wrapped);
    }, quietMs, timeoutMs);
  } finally {
    measuring = false;
    if (page && onRequest) {
      page.off("request", onRequest);
      page.off("requestfinished", onFinish);
      page.off("requestfailed", onFinish);
    }
  }

  const counts = Object.fromEntries(requestTypes.map((type) => [type, 0])) as Record<RequestType, number>;
  for (const request of requests) counts[request.type]++;
  Object.freeze(counts);
  measuredFlows.push({ name, storageMode, counts, max });

  const exceeded = typeof max === "number"
    ? (requests.length > max ? [`total ${requests.length} > ${max}`] : [])
    : requestTypes.flatMap((type) => {
      const limit = max[type];
      return limit !== undefined && counts[type] > limit ? [`${type} ${counts[type]} > ${limit}`] : [];
    });
  if (exceeded.length) {
    const lines = requests.map(({ method, type, resources, queries, saves }, i) =>
      `${i + 1}. ${method} ${type} ${JSON.stringify(resources)} (${queries} queries, ${saves} saves)`);
    throw new Error(`Request budget exceeded (${exceeded.join(", ")}).\n${lines.join("\n")}`);
  }
  return counts;
}

export interface StorageModeContext {
  storageMode: StorageMode;
  storage: MemoryStorageAdapter | undefined;
  expectRequests(
    flow: (fetch: typeof globalThis.fetch) => void | Promise<void>,
    options: Omit<FetchBudgetOptions, "storageMode">,
  ): Promise<RequestCounts>;
}

/** Run the same test in direct mode and with a fresh in-memory local copy. */
export async function eachStorageMode(
  flow: (context: StorageModeContext) => Promise<RequestCounts>,
): Promise<Readonly<Record<StorageMode, RequestCounts>>> {
  const run = (storageMode: StorageMode, storage?: MemoryStorageAdapter) => flow({
    storageMode,
    storage,
    expectRequests: (measure, options) => expectRequests(measure, { ...options, storageMode }),
  });
  const direct = await run("direct");
  const local = await run("local-copy", new MemoryStorageAdapter());
  return { direct, "local-copy": local };
}

/** Save the measurements collected in this process, including exceeded budgets. */
export async function writeRequestCounts(path = ".superfunctions/request-counts.json"): Promise<void> {
  const json = JSON.stringify({ schemaVersion: 1, flows: measuredFlows }, null, 2);
  // Keep browser bundlers from resolving Node built-ins for the testing entry.
  const filesystem = "node:fs/promises";
  const paths = "node:path";
  const [{ mkdir, writeFile }, { dirname }] = await Promise.all([
    import(/* @vite-ignore */ filesystem) as Promise<typeof import("node:fs/promises")>,
    import(/* @vite-ignore */ paths) as Promise<typeof import("node:path")>,
  ]);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, json + "\n", "utf8");
}
