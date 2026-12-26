import { MemoryStorageAdapter } from "../adapters/memoryStorage.js";
import { measureNetwork } from "./network-quiet.js";
import { mountPath, requestDetails, requestType, requestTypes, type RequestDetails, type RequestType } from "./request-details.js";
import { addToReport } from "./request-report.js";
import { onResponseEnd } from "./response-end.js";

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

type FetchFlow = (fetch: typeof globalThis.fetch) => void | Promise<void>;

/** Measure a browser flow or provide an instrumented fetch to a unit-test flow. */
export function expectRequests(flow: () => void | Promise<void>, options: PageBudgetOptions): Promise<RequestCounts>;
export function expectRequests(
  flow: FetchFlow,
  options: FetchBudgetOptions,
): Promise<RequestCounts>;
export async function expectRequests(
  flow: FetchFlow,
  options: FetchBudgetOptions | PageBudgetOptions,
): Promise<RequestCounts> {
  const { counts, exceeded } = await measureRequests(flow, options);
  if (exceeded) throw new Error(exceeded);
  return counts;
}

interface Measurement {
  counts: RequestCounts;
  /** The failure message when the flow made more requests than its limit. */
  exceeded?: string;
}

async function measureRequests(
  flow: FetchFlow,
  options: FetchBudgetOptions | PageBudgetOptions,
): Promise<Measurement> {
  const {
    page, name = flow.name || "anonymous", storageMode = null, quietMs = 1000, timeoutMs = 25000,
  } = options;
  const max = checkMax(options.max);
  const datafnPath = mountPath("datafnPath", options.datafnPath ?? "/datafn");
  const sessionPath = options.sessionPath === undefined ? undefined : mountPath("sessionPath", options.sessionPath);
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
          return onResponseEnd(await fetch(input, init), finish, started);
        } catch (error) {
          finish();
          throw error;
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
    return { counts, exceeded: `Request budget exceeded (${exceeded.join(", ")}).\n${lines.join("\n")}` };
  }
  return { counts };
}

export interface StorageModeContext {
  storageMode: StorageMode;
  storage: MemoryStorageAdapter | undefined;
  expectRequests(
    flow: FetchFlow,
    options: Omit<FetchBudgetOptions, "storageMode">,
  ): Promise<RequestCounts>;
}

interface ModeOutcome {
  counts?: RequestCounts;
  exceeded?: string;
  error?: unknown;
}

function describeMode(storageMode: StorageMode, { counts, exceeded, error }: ModeOutcome): string {
  const made = counts
    ? requestTypes.filter((type) => counts[type] > 0).map((type) => `${type} ${counts[type]}`).join(", ") || "no requests"
    : "not counted";
  const result = exceeded ?? (error === undefined ? "Within its budget." : "The flow failed for another reason.");
  return `${storageMode}: ${made}. ${result}`;
}

/**
 * Run the same test in direct mode and with a fresh in-memory local copy. When
 * a mode exceeds its budget, the failure shows the counts of both.
 */
export async function eachStorageMode(
  flow: (context: StorageModeContext) => Promise<RequestCounts>,
): Promise<Readonly<Record<StorageMode, RequestCounts>>> {
  const run = async (storageMode: StorageMode, storage?: MemoryStorageAdapter): Promise<ModeOutcome> => {
    const outcome: ModeOutcome = {};
    try {
      outcome.counts = await flow({
        storageMode,
        storage,
        expectRequests: async (measure, options) => {
          const { counts, exceeded } = await measureRequests(measure, { ...options, storageMode });
          // Keep the counts of the measurement that failed, not of a later one.
          if (!outcome.exceeded) Object.assign(outcome, { counts, exceeded });
          if (exceeded) throw new Error(exceeded);
          return counts;
        },
      });
      // The flow handled the failure itself.
      delete outcome.exceeded;
    } catch (error) {
      outcome.error = error ?? new Error("The flow failed without an error.");
    }
    return outcome;
  };

  const direct = await run("direct");
  if (direct.error !== undefined && !direct.exceeded) throw direct.error;
  const local = await run("local-copy", new MemoryStorageAdapter());
  if (direct.exceeded || local.exceeded) {
    throw new AggregateError(
      [direct.error, local.error].filter((error) => error !== undefined),
      `${describeMode("direct", direct)}\n${describeMode("local-copy", local)}`,
    );
  }
  if (local.error !== undefined) throw local.error;
  return { direct: direct.counts!, "local-copy": local.counts! };
}

/**
 * Add the measurements collected in this process, including exceeded budgets,
 * to the report at `path`. Flows already in the report stay, so test workers
 * can share one path. Delete the report before a new test run.
 */
export async function writeRequestCounts(path = ".superfunctions/request-counts.json"): Promise<void> {
  await addToReport(path, measuredFlows);
}
