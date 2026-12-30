import { addAbortListener } from "node:events";
import { providerError, RunFnError } from "./errors.js";
import { checkedArgs, checkedEnvironment, checkedWorkdir } from "./execution.js";
import { prepareWorkspaceApply } from "./files.js";
import { isOperationId, readOptions } from "./input.js";
import { isPlainRecord, ownValue, type SecretCheck } from "./secrets.js";
import { MAX_SERVICE_LOG_LENGTH } from "./types.js";
import type { Machine, PortForward, RunFnAdapter, ServiceApplyOptions, ServiceLog, ServiceLogsOptions, ServiceStatus } from "./types.js";

const validPort = (port: unknown): port is number =>
  typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535;

// Headers that would change the request itself instead of granting access to it.
const requestHeaders = new Set(["connection", "content-length", "host", "transfer-encoding", "upgrade"]);

/** Check an adapter's access headers. Failures name no header and carry no value. */
function accessHeaders(value: unknown, containsSecret: (value: string) => boolean): Readonly<Record<string, string>> {
  if (!isPlainRecord(value)) throw new RunFnError("PROVIDER_UNAVAILABLE");
  const names = Reflect.ownKeys(value);
  const headers = names.map((name) => [name, ownValue(value, name)] as const);
  if (names.length > 16 || new Set(names.map((name) => String(name).toLowerCase())).size !== names.length ||
    headers.some(([name, content]) => typeof name !== "string" || !/^[!#$%&'*+.^_`|~\da-z-]{1,128}$/i.test(name) ||
      requestHeaders.has(name.toLowerCase()) || containsSecret(name) ||
      typeof content !== "string" || !/^[\x21-\x7e](?:[\x20-\x7e]{0,4094}[\x21-\x7e])?$/.test(content) || containsSecret(content))) {
    throw new RunFnError("PROVIDER_UNAVAILABLE");
  }
  return Object.freeze(Object.fromEntries(headers) as Record<string, string>);
}

interface PreviewContext {
  adapter: RunFnAdapter;
  id: string;
  invoke<T>(call: () => Promise<T>, before?: SecretCheck): Promise<T>;
  cleanup<T>(call: () => Promise<T>, before: SecretCheck): Promise<T>;
  rememberForward(handle: PortForward): void;
  currentSecrets(logLines?: boolean): SecretCheck;
  refreshedSecrets(before: SecretCheck, logLines?: boolean): SecretCheck;
}

export function previewHandles(context: PreviewContext) {
  const { adapter, id, invoke, cleanup, rememberForward, currentSecrets, refreshedSecrets } = context;
  const checkedReply = async <T>(call: () => Promise<T>, before = currentSecrets()) => {
    const value = await invoke(call, before);
    return { value, containsSecret: refreshedSecrets(before) };
  };
  const result: Pick<Machine, "workspace" | "service"> = {};
  const capabilities = adapter.capabilities;
  if (capabilities.workspaceApply && adapter.applyWorkspace && adapter.workspaceStatus) {
    const status = async (action: () => Promise<unknown>, before?: SecretCheck) => {
      const { value, containsSecret } = await checkedReply(action, before);
      const digest = ownValue(value, "digest");
      const pendingOperationId = ownValue(value, "pendingOperationId");
      if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) || containsSecret(digest)) {
        throw new RunFnError("TRANSFER_FAILED");
      }
      return {
        digest,
        bootId: safeIdentity(ownValue(value, "bootId"), containsSecret),
        ...(pendingOperationId !== undefined && { pendingOperationId: safeIdentity(pendingOperationId, containsSecret) }),
      };
    };
    Object.assign(result, { workspace: {
      async apply(options: Parameters<NonNullable<Machine["workspace"]>["apply"]>[0]) {
        const containsSecret = currentSecrets();
        const request = prepareWorkspaceApply(options);
        if (containsSecret(request.operationId) || request.updates.some(({ path }) => containsSecret(path)) ||
          request.deletes.some(path => containsSecret(path))) throw new RunFnError("INVALID_INPUT");
        return status(() => adapter.applyWorkspace!(id, request), containsSecret);
      },
      status: () => status(() => adapter.workspaceStatus!(id)),
    } satisfies NonNullable<Machine["workspace"]> });
  }
  if (capabilities.supervisedService && adapter.applyService && adapter.serviceStatus && adapter.serviceLogs) {
    const status = async (action: () => Promise<unknown>, before?: SecretCheck): Promise<ServiceStatus> => {
      const { value, containsSecret } = await checkedReply(action, before);
      const state = ownValue(value, "state");
      const generation = ownValue(value, "generation");
      const launchId = ownValue(value, "launchId");
      const port = ownValue(value, "port");
      if ((state !== "idle" && state !== "starting" && state !== "running" && state !== "failed") ||
        (generation !== undefined && (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1)) ||
        (port !== undefined && !validPort(port))) throw new RunFnError("PROVIDER_UNAVAILABLE");
      return {
        state,
        bootId: safeIdentity(ownValue(value, "bootId"), containsSecret),
        generation,
        launchId: launchId === undefined ? undefined : safeIdentity(launchId, containsSecret),
        port,
      };
    };
    async function* readLogs(options: ServiceLogsOptions, signal: AbortSignal, start: SecretCheck): AsyncGenerator<ServiceLog, void> {
      if (signal.aborted) return;
      const opening = refreshedSecrets(start, true);
      if (options.cursor !== undefined) safeIdentity(options.cursor, opening, "INVALID_INPUT");
      const logs = await invoke(async () => adapter.serviceLogs!(id, options)[Symbol.asyncIterator](), opening);
      const initial = refreshedSecrets(opening, true);
      let failed = false;
      try {
        while (!signal.aborted) {
          const before = refreshedSecrets(initial, true);
          const read = invoke(() => Promise.resolve(logs.next()), before);
          const next = await untilLogAbort(read, signal);
          if (!next || next.done || signal.aborted) return;
          const text = ownValue(next.value, "text");
          const cursor = ownValue(next.value, "cursor");
          const timestamp = ownValue(next.value, "timestamp");
          const stream = ownValue(next.value, "stream");
          const truncated = ownValue(next.value, "truncated");
          if (typeof text !== "string" || text.length > MAX_SERVICE_LOG_LENGTH || typeof timestamp !== "number" ||
            !Number.isSafeInteger(timestamp) || (stream !== "stdout" && stream !== "stderr")) {
            throw new RunFnError("PROVIDER_UNAVAILABLE");
          }
          const containsSecret = refreshedSecrets(before, true);
          yield { cursor: safeIdentity(cursor, containsSecret), timestamp, stream,
            text: containsSecret(text) ? "[redacted]" : text, truncated: truncated === true };
        }
      } catch (error) {
        if (signal.aborted) return;
        failed = true;
        throw error;
      } finally {
        await cleanup(async () => logs.return?.(), initial).catch((error: unknown) => {
          if (!failed) throw error;
        });
      }
    }
    Object.assign(result, { service: {
      async apply(options: ServiceApplyOptions) {
        const { argv, operationId, generation, port, cwd, env } =
          readOptions(options, ["argv", "operationId", "generation", "port", "cwd", "env"]);
        const containsSecret = currentSecrets();
        if (!validPort(port) || !Number.isSafeInteger(generation) || generation < 1 ||
          !isOperationId(operationId) || containsSecret(operationId)) {
          throw new RunFnError("INVALID_INPUT");
        }
        const command = checkedArgs(argv, containsSecret) as [string, ...string[]];
        const workdir = checkedWorkdir(cwd, containsSecret);
        const environment = checkedEnvironment(env, containsSecret);
        return status(() => adapter.applyService!(id, {
          operationId, generation, port, cwd: workdir, argv: command, ...(environment && { env: environment }),
        }), containsSecret);
      },
      status: () => status(() => adapter.serviceStatus!(id)),
      logs(options = {}) {
        const stop = new AbortController();
        const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
        const reader = readLogs({ ...options, signal }, signal, currentSecrets(true));
        const finish = reader.return.bind(reader);
        reader.return = (value) => {
          stop.abort();
          return finish(value);
        };
        return reader;
      },
    } satisfies NonNullable<Machine["service"]> });
  }
  const ports: Machine["ports"] = {
    async forward(options) {
      if (!capabilities.privateForward || !adapter.forward) throw new RunFnError("UNSUPPORTED");
      const { port, signal } = readOptions(options, ["port", "signal"]);
      if (!validPort(port) || (signal !== undefined && !(signal instanceof AbortSignal))) {
        throw new RunFnError("INVALID_INPUT");
      }
      if (signal?.aborted) throw new RunFnError("ABORTED");
      const before = currentSecrets();
      const handle = await invoke(() => adapter.forward!(id, { port, signal }), before);
      const closed = handle?.closed;
      if (closed instanceof Promise) void closed.catch(() => {});
      const close = () => cleanup(() => handle.close(), before);
      const localPort = handle?.port;
      if (handle?.host !== "127.0.0.1" || !validPort(localPort) || !(closed instanceof Promise) ||
        typeof handle.close !== "function") {
        if (typeof handle?.close === "function") await close();
        throw new RunFnError("PROVIDER_UNAVAILABLE");
      }
      let closing: Promise<void> | undefined;
      const forward = Object.freeze<PortForward>({
        host: "127.0.0.1", port: localPort,
        closed: closed.catch((error: unknown) => { throw providerError(error, refreshedSecrets(before)); }),
        close: () => closing ??= close().catch((error: unknown) => {
          closing = undefined;
          throw error;
        }),
      });
      rememberForward(forward);
      return forward;
    },
    async url(port, options = {}) {
      if (!capabilities.portUrl || !adapter.portUrl) throw new RunFnError("UNSUPPORTED");
      const access = ownValue(options, "public");
      if (!validPort(port) || !isPlainRecord(options) ||
        Reflect.ownKeys(options).some((field) => field !== "public" || typeof access !== "boolean")) {
        throw new RunFnError("INVALID_INPUT");
      }
      const { value: reply, containsSecret } = await checkedReply(() => adapter.portUrl!(id, port, { public: access === true }));
      const value = ownValue(reply, "url");
      const open = ownValue(reply, "public");
      const required = ownValue(reply, "headers");
      if (typeof value !== "string" || typeof open !== "boolean" || (open && access !== true)) {
        throw new RunFnError("PROVIDER_UNAVAILABLE");
      }
      const headers = required === undefined ? undefined : accessHeaders(required, containsSecret);
      try {
        const url = new URL(value);
        // Access headers never travel in the clear.
        if ((url.protocol !== "https:" && (url.protocol !== "http:" || headers !== undefined)) || url.username || url.password ||
          [value, url.href].some((address) => containsSecret(address) || containsSecret(decodeURIComponent(address)))) {
          throw new Error("unsafe URL");
        }
      } catch {
        throw new RunFnError("PROVIDER_UNAVAILABLE");
      }
      const address = { url: value, public: open };
      return Object.freeze(headers === undefined ? address : Object.defineProperty(address, "headers", { value: headers }));
    },
  };
  return { ...result, ports: Object.freeze(ports) };
}

function safeIdentity(value: unknown, containsSecret: (value: string) => boolean,
  code: "PROVIDER_UNAVAILABLE" | "INVALID_INPUT" = "PROVIDER_UNAVAILABLE"): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(value) || containsSecret(value)) {
    throw new RunFnError(code);
  }
  return value;
}

async function untilLogAbort<T>(read: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  let subscription!: ReturnType<typeof addAbortListener>;
  const end = new Promise<undefined>((resolve) => {
    subscription = addAbortListener(signal, () => resolve(undefined));
  });
  try {
    return await Promise.race([read, end]);
  } finally {
    subscription[Symbol.dispose]();
  }
}
