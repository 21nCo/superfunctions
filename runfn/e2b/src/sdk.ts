import { createConnectTransport } from "@connectrpc/connect-web";
import {
  ApiClient, AuthenticationError, type Commands, ConnectionConfig, type Filesystem, GuestUnresponsiveError,
  InvalidArgumentError, NotEnoughSpaceError, NotFoundError, RateLimitError, SandboxError,
  SandboxNotRunningError, SandboxUnreachableError, ServiceBusyError, TemplateError, TemplateNotFoundError,
  type CommandResult, type CommandStartOpts, type ConnectionOpts, type FilesystemReadOpts,
  type FilesystemWriteOpts, Sandbox, type SandboxApiOpts, type SandboxConnectOpts,
  type SandboxListOpts, type SandboxOpts, type SandboxPauseOpts, type SnapshotListOpts, type WriteInfo,
  type components,
} from "e2b";
import { RunFnError, type RunFnErrorCode } from "@runfn/core";

type Detail = components["schemas"]["SandboxDetail"];
type Allocation = components["schemas"]["Sandbox"];

export interface GuestProcess {
  readonly pid: number;
  wait(): Promise<Pick<CommandResult, "exitCode">>;
  disconnect(): Promise<void>;
}

export interface SandboxHandle {
  readonly sandboxId: string;
  readonly trafficAccessToken?: string;
  getHost(port: number): string;
  readonly commands: {
    run(command: string, options: CommandStartOpts & { background: true; retainOutput: false }): Promise<GuestProcess>;
    run(command: string, options: CommandStartOpts & { background?: false; retainOutput: false }): Promise<Pick<CommandResult, "exitCode">>;
    kill(pid: number, options?: { requestTimeoutMs?: number }): Promise<boolean>;
  };
  readonly files: {
    read(path: string, options: FilesystemReadOpts & { format: "stream" }): Promise<ReadableStream<Uint8Array>>;
    write(path: string, source: ReadableStream<Uint8Array>, options?: FilesystemWriteOpts): Promise<WriteInfo>;
  };
}

export interface SandboxDetail {
  readonly sandboxId: string;
  readonly state: "running" | "paused";
  readonly metadata: Readonly<Record<string, string>>;
  readonly endAt: number;
  readonly pausedExpiresAt?: number;
  readonly pausedRetentionMs?: number;
  readonly killOnTimeout: boolean;
  readonly autoResume: boolean;
  readonly publicTraffic?: boolean;
  readonly guest?: SandboxHandle;
}

interface SandboxAllocation {
  readonly sandboxId: string;
  readonly guest?: SandboxHandle;
}

export interface E2BSandbox {
  create(template: string, options: SandboxOpts): Promise<SandboxAllocation>;
  getInfo(id: string, options?: SandboxApiOpts): Promise<SandboxDetail | null>;
  list(options?: SandboxListOpts): Pick<ReturnType<typeof Sandbox.list>, "nextItems" | "hasNext" | "nextToken">;
  kill(id: string, options?: SandboxApiOpts): Promise<boolean>;
  setTimeout(id: string, milliseconds: number, options?: SandboxApiOpts): Promise<void>;
  setPausedRetention(id: string, milliseconds: number | null, options?: SandboxApiOpts): Promise<void>;
  pause(id: string, options?: SandboxPauseOpts): Promise<boolean>;
  connect(id: string, options: SandboxConnectOpts & { timeoutMs: number }): Promise<SandboxAllocation>;
  createSnapshot(id: string, options?: Parameters<typeof Sandbox.createSnapshot>[1]): ReturnType<typeof Sandbox.createSnapshot>;
  listSnapshots(options?: SnapshotListOpts): Pick<ReturnType<typeof Sandbox.listSnapshots>, "nextItems" | "nextToken">;
  deleteSnapshot(id: string, options?: SandboxApiOpts): Promise<boolean>;
}

export class E2BResponseError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs?: number,
    readonly semanticCode?: string,
    readonly retryable?: boolean,
  ) {
    super("E2B rejected the request.");
  }
}

function apiError(response: Response, body?: { error_code?: string }, definitelyRetryable = false): E2BResponseError {
  const delay = response.headers.get("Retry-After");
  const ms = delay !== null && /^\d+$/.test(delay) ? Number(delay) * 1000 : undefined;
  const shouldRetry = response.headers.get("Should-Retry");
  return new E2BResponseError(response.status, Number.isSafeInteger(ms) ? ms : undefined, body?.error_code,
    definitelyRetryable || shouldRetry === "true" ? true : shouldRetry === "false" ? false : undefined);
}

function statusOf(error: unknown): number | undefined {
  if (error instanceof E2BResponseError) return error.status;
  if (error instanceof AuthenticationError) return 401;
  if (error instanceof RateLimitError) return 429;
  return error instanceof SandboxError || error instanceof ServiceBusyError ? error.statusCode : undefined;
}

/** Whether E2B answered that it did not perform the request. Any other failure has an unknown outcome. */
export function wasRefused(error: unknown): boolean {
  if (error instanceof GuestUnresponsiveError || error instanceof InvalidArgumentError ||
      error instanceof NotFoundError || error instanceof ServiceBusyError) return true;
  const status = statusOf(error);
  if (error instanceof E2BResponseError) {
    if (error.semanticCode === "idempotency_request_mismatch") return false;
    if (error.semanticCode === GuestUnresponsiveError.code) return true;
    if (status === 503) return error.retryable === true;
  }
  return status !== undefined && [400, 401, 402, 403, 404, 429].includes(status);
}

export function mapError(error: unknown, fallback: RunFnErrorCode = "PROVIDER_UNAVAILABLE"): RunFnError {
  if (error instanceof RunFnError) return new RunFnError(error.code, {
    mayHaveRun: error.mayHaveRun,
    retryAfterMs: error.retryAfterMs,
    providerCode: error.providerCode,
  });
  const status = statusOf(error);
  const semanticCode = error instanceof E2BResponseError ? error.semanticCode : undefined;
  const providerCode = semanticCode ?? status?.toString();
  if (error instanceof GuestUnresponsiveError || semanticCode === GuestUnresponsiveError.code) return new RunFnError("UNSUPPORTED");
  if (status === 401 || status === 403) return new RunFnError("AUTH_FAILED", { providerCode });
  // 402 reports the spending limit. The status stays visible so a caller can
  // tell it from a rate limit, which carries the wait time.
  if (status === 402 || status === 409 || status === 429 || status === 503) {
    return new RunFnError("PROVIDER_BUSY", {
      providerCode,
      retryAfterMs: error instanceof E2BResponseError ? error.retryAfterMs : undefined,
    });
  }
  if (error instanceof SandboxNotRunningError) return new RunFnError("MACHINE_LOST");
  if (error instanceof SandboxUnreachableError) return new RunFnError("PROVIDER_UNAVAILABLE");
  if (error instanceof NotFoundError || error instanceof TemplateNotFoundError || status === 404) return new RunFnError("NOT_FOUND");
  if (error instanceof InvalidArgumentError || status === 400) return new RunFnError("INVALID_INPUT");
  if (error instanceof TemplateError) return new RunFnError("UNSUPPORTED");
  if (error instanceof NotEnoughSpaceError || status === 507) return new RunFnError("TRANSFER_FAILED", { providerCode: "507" });
  return new RunFnError(fallback);
}

function guest(options: ConnectionOpts, response: Allocation | Detail): SandboxHandle | undefined {
  const sandboxDomain = response.domain ?? options.domain!;
  if (!/^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i.test(sandboxDomain) || sandboxDomain.includes("..") ||
      !/^[a-z\d-]+$/i.test(response.sandboxID)) return undefined;
  const connection = new ConnectionConfig(options);
  if (connection.sandboxUrl) return undefined;
  const sandboxId = response.sandboxID;
  const address = connection.getSandboxUrl(sandboxId, { sandboxDomain, envdPort: 49983 });
  const origin = new URL(address).origin;
  const headers = {
    "User-Agent": connection.headers?.["User-Agent"] ?? "",
    "E2b-Sandbox-Id": sandboxId,
    "E2b-Sandbox-Port": "49983",
    ...(response.envdAccessToken && { "X-Access-Token": response.envdAccessToken }),
  };
  const redirect = (request: Request) => {
    if (new URL(request.url).origin !== origin) throw new RunFnError("PROVIDER_UNAVAILABLE");
    return new Request(request, { redirect: "error" });
  };
  const guestConnection = new ConnectionConfig({ ...options, apiUrl: address, headers });
  // A guest request authenticates only with the guest token.
  Object.defineProperty(guestConnection, "apiKey", { value: undefined });
  const { api } = new ApiClient(guestConnection, { requireApiKey: false });
  api.use({ onRequest: ({ request }) => redirect(request) });
  // ApiClient uses the same HTTP client as envd. The generated schema is
  // specific to the control API; these SDK modules supply the guest paths.
  const envd = { api, version: response.envdVersion } as unknown as ConstructorParameters<typeof Commands>[1];
  const transport = createConnectTransport({
    baseUrl: address,
    useBinaryFormat: false,
    fetch(input, init) {
      const request = redirect(new Request(input, init));
      for (const [key, value] of Object.entries(headers)) request.headers.set(key, value);
      return globalThis.fetch(request);
    },
  }) as unknown as ConstructorParameters<typeof Commands>[0];
  // The pinned SDK exports the classes as types and exposes their instances
  // on Sandbox. Obtain the constructors without passing any guest credentials.
  const unbound = new Sandbox({ ...options, sandboxId, sandboxDomain, envdVersion: response.envdVersion });
  const GuestCommands = unbound.commands.constructor as typeof Commands;
  const GuestFilesystem = unbound.files.constructor as typeof Filesystem;
  return {
    sandboxId,
    trafficAccessToken: "trafficAccessToken" in response ? response.trafficAccessToken ?? undefined : undefined,
    getHost: (port) => connection.getHost(sandboxId, port, sandboxDomain),
    commands: new GuestCommands(transport, envd, guestConnection, transport),
    files: new GuestFilesystem(transport, envd, guestConnection),
  };
}

function paginate<T>(nextToken: string | undefined, load: (cursor?: string) => Promise<{ response: Response; items: T[] }>) {
  let hasNext = true;
  return {
    get hasNext() { return hasNext; },
    get nextToken() { return nextToken; },
    async nextItems() {
      const { response, items } = await load(nextToken);
      nextToken = response.headers.get("x-next-token") || undefined;
      hasNext = nextToken !== undefined;
      return items;
    },
  };
}

export function createSdkSandbox(options: ConnectionOpts): E2BSandbox {
  const config = new ConnectionConfig(options);
  if (config.sandboxUrl) throw new RunFnError("INVALID_INPUT");
  const { api } = new ApiClient(config);
  // All control calls use this client. The custom API key header is not
  // stripped by Fetch when it follows a redirect to another origin.
  api.use({ onRequest: ({ request }) => new Request(request, { redirect: "error" }) });
  const signalFor = (request?: SandboxApiOpts) => config.getSignal(request?.requestTimeoutMs, request?.signal);
  const pathFor = (sandboxID: string) => ({ path: { sandboxID } });
  const allocation = (data: Allocation): SandboxAllocation => ({ sandboxId: data.sandboxID, guest: guest(options, data) });
  const check = ({ response, error }: { response: Response; error?: { error_code?: string } }) => {
    if (!response.ok) throw apiError(response, error);
  };
  return {
    async create(template, request) {
      // The SDK's typed client preserves Retry-After and semantic codes from the
      // same v2 endpoint used by Sandbox.create, whose error wrapper drops them.
      const reply = await api.POST("/v2/sandboxes", {
        params: { header: { "Idempotency-Key": request.idempotencyKey } },
        body: {
          templateID: template,
          metadata: request.metadata,
          timeout: (request.timeoutMs!) / 1000,
          autoPause: false,
          autoResume: { enabled: false },
          network: { allowPublicTraffic: false },
        },
        signal: config.getSignal(request.requestTimeoutMs, request.signal),
      });
      if (!reply.data) throw apiError(reply.response, reply.error);
      return allocation(reply.data);
    },
    async getInfo(id, request) {
      // A read-only lookup can supply envd credentials to a fresh SDK handle.
      // Sandbox.connect resumes paused sandboxes and can extend running ones.
      const reply = await api.GET("/sandboxes/{sandboxID}", {
        params: { path: { sandboxID: id } },
        signal: config.getSignal(request?.requestTimeoutMs, request?.signal),
      });
      if (reply.response.status === 404) return null;
      const result = reply.data;
      if (!result) throw apiError(reply.response, reply.error);
      return {
        sandboxId: result.sandboxID,
        state: result.state,
        metadata: result.metadata ?? {},
        endAt: Date.parse(result.endAt),
        pausedExpiresAt: result.expiresAt ? Date.parse(result.expiresAt) : undefined,
        pausedRetentionMs: typeof result.pausedRetentionSeconds === "number" ? result.pausedRetentionSeconds * 1000 : undefined,
        killOnTimeout: result.lifecycle?.onTimeout === "kill",
        autoResume: result.lifecycle?.autoResume ?? true,
        publicTraffic: result.network?.allowPublicTraffic ?? undefined,
        guest: result.state === "running" && result.envdAccessToken ? guest(options, result) : undefined,
      };
    },
    list(request) {
      const labels = request?.query?.metadata;
      const metadata = labels && new URLSearchParams(Object.entries(labels).map(([key, value]) =>
        [encodeURIComponent(key), encodeURIComponent(value)])).toString();
      return paginate(request?.nextToken, async (nextToken) => {
        const reply = await api.GET("/v2/sandboxes", {
          params: { query: { metadata, nextToken } },
          signal: signalFor(request),
        });
        if (!reply.data) throw apiError(reply.response, reply.error);
        const items = reply.data.map(item => ({
          sandboxId: item.sandboxID, templateId: item.templateID, metadata: item.metadata ?? {},
          state: item.state, startedAt: new Date(item.startedAt), endAt: new Date(item.endAt),
          pausedExpiresAt: item.expiresAt ? new Date(item.expiresAt) : undefined,
          cpuCount: item.cpuCount, memoryMB: item.memoryMB, envdVersion: item.envdVersion,
          volumeMounts: item.volumeMounts ?? [],
        }));
        return { response: reply.response, items };
      });
    },
    async kill(id, request) {
      const reply = await api.DELETE("/sandboxes/{sandboxID}", { params: pathFor(id), signal: signalFor(request) });
      if (reply.response.status === 404) return false;
      check(reply);
      return true;
    },
    async setTimeout(id, ms, request) {
      check(await api.POST("/sandboxes/{sandboxID}/timeout", {
        params: pathFor(id), body: { timeout: ms / 1000 }, signal: signalFor(request),
      }));
    },
    async setPausedRetention(id, ms, request) {
      check(await api.PUT("/sandboxes/{sandboxID}/paused-retention", {
        params: pathFor(id), body: { pausedRetentionSeconds: ms === null ? null : ms / 1000 }, signal: signalFor(request),
      }));
    },
    async pause(id, request) {
      const reply = await api.POST("/sandboxes/{sandboxID}/pause", {
        params: pathFor(id), body: { memory: request?.mode === "full", requireHealthyGuest: request?.strict },
        signal: signalFor(request),
      });
      if (reply.response.status === 409) return false;
      // The pause endpoint documents that a 503 leaves the sandbox running.
      if (reply.response.status === 503) throw apiError(reply.response, reply.error, true);
      check(reply);
      return true;
    },
    connect: async (id, request) => {
      const reply = await api.POST("/v2/sandboxes/{sandboxID}/connect", {
        params: { path: { sandboxID: id } },
        body: { timeout: request.timeoutMs / 1000 },
        signal: config.getSignal(request.requestTimeoutMs, request.signal),
      });
      if (!reply.data) throw apiError(reply.response, reply.error);
      return allocation(reply.data);
    },
    async createSnapshot(id, request) {
      const reply = await api.POST("/sandboxes/{sandboxID}/snapshots", {
        params: pathFor(id), body: { name: request?.name, memory: request?.mode === "full" },
        signal: signalFor(request),
      });
      if (!reply.data) throw apiError(reply.response, reply.error);
      return { snapshotId: reply.data.snapshotID, names: reply.data.names ?? [] };
    },
    listSnapshots(request) {
      return paginate(request?.nextToken, async (nextToken) => {
        const reply = await api.GET("/snapshots", {
          params: { query: { name: request?.name, nextToken } },
          signal: signalFor(request),
        });
        if (!reply.data) throw apiError(reply.response, reply.error);
        const items = reply.data.map(item => ({ snapshotId: item.snapshotID, names: item.names ?? [] }));
        return { response: reply.response, items };
      });
    },
    async deleteSnapshot(id, request) {
      const reply = await api.DELETE("/templates/{templateID}", {
        params: { path: { templateID: id } }, signal: signalFor(request),
      });
      if (reply.response.status === 404) return false;
      check(reply);
      return true;
    },
  };
}
