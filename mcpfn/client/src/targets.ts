import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import {
  StreamableHTTPClientTransport,
  type StreamableHTTPClientTransportOptions,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import { customTarget } from "./custom-target.js";
import { loadStdioTarget } from "./load-stdio-target.mjs";
import {
  stdioTargetDescriptor,
  type McpFnStdioTargetOptions as StdioTargetOptions,
} from "./stdio-options.js";
import type { McpFnTarget, McpFnTargetDescriptor } from "./types.js";

export { customTarget } from "./custom-target.js";
/** @deprecated Import `McpFnStdioTargetOptions` from `@mcpfn/client/stdio`; removed in 0.2.0. */
export type McpFnStdioTargetOptions = StdioTargetOptions;

export interface McpFnStreamableHttpTargetOptions
  extends Omit<StreamableHTTPClientTransportOptions, "authProvider"> {
  authProvider?: OAuthClientProvider;
}

interface StateValidatingOAuthProvider extends OAuthClientProvider {
  validateAuthorizationState?(state: string | undefined): void | Promise<void>;
  invalidatePendingAuthorization?(state?: string): void | Promise<void>;
  /** Coordinates token requests sent through the returned fetch, such as concurrent refreshes. */
  coordinateFetch?(fetch?: FetchLike): FetchLike;
  /** The provider a validated callback of `state` exchanges its code through, if it has its own. */
  authorizationProvider?(state?: string): OAuthClientProvider | undefined;
}

export function transportTarget(
  transport: Transport,
  descriptor?: McpFnTargetDescriptor,
): McpFnTarget {
  const targetDescriptor = descriptor ?? { kind: "custom" };
  let opened = false;
  return customTarget({
    kind: targetDescriptor.kind,
    descriptor: targetDescriptor,
    open: () => {
      if (opened) throw new Error("A one-shot McpFn transport target cannot be reopened");
      opened = true;
      return { transport, close: () => transport.close() };
    },
  });
}

/**
 * @deprecated Import `stdioTarget` from `@mcpfn/client/stdio`. This main-entry
 * compatibility export is removed in `@mcpfn/client` 0.2.0. It loads the stdio
 * transport only when the target opens, and only where the `node` condition
 * resolves `#stdio-target`; elsewhere (Cloudflare Workers, browsers) opening it
 * fails with `MCPFN_TARGET_OPEN_FAILED` instead of bundling `child_process`.
 */
export function stdioTarget(options: StdioTargetOptions): McpFnTarget {
  return customTarget({
    kind: "stdio",
    descriptor: stdioTargetDescriptor(options),
    open: async (context) => {
      // An already-cancelled open never starts the import. Otherwise settle as
      // soon as the connect is aborted (for example by close()), so a pending
      // import never holds the client in the closing state.
      if (context.signal?.aborted) throw abortReason(context.signal);
      const stdio = await untilAborted(loadStdioTarget(), context.signal);
      // The import can resolve just before an abort that lands ahead of this
      // continuation: a cancelled open still never spawns the server.
      if (context.signal?.aborted) throw abortReason(context.signal);
      return stdio.stdioTarget(options).open(context);
    },
  });
}

// The promise's own outcome stays observed after an abort wins the race, so a
// late rejection is never reported as unhandled. An already-aborted signal
// rejects at once.
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Callbacks in progress per OAuth provider. A provider exchanges the code of
 * the authorization its last validated callback took, so callbacks sharing a
 * provider run one at a time, across every target opened with it. Closing a
 * target ends its callback's requests (see `streamableHttpTarget()`), so a
 * stalled token exchange holds the others only until its target closes.
 */
const providerCallbacks = new WeakMap<object, Promise<unknown>>();

function serialiseCallback<T>(provider: object | undefined, run: () => Promise<T>, local: { tail: Promise<unknown> }): Promise<T> {
  const tail = provider ? providerCallbacks.get(provider) ?? Promise.resolve() : local.tail;
  const result = tail.then(run);
  const next = result.catch(() => undefined);
  if (provider) providerCallbacks.set(provider, next);
  else local.tail = next;
  return result;
}

/**
 * `response` with a body that errors with `signal`'s reason once it aborts
 * (already aborted included), cancelling the original body; reads after that
 * never see its data. A cancel of the body waits for the original body's
 * cancel only until `signal` aborts. `release` runs once the body ends,
 * fails, is cancelled or `signal` aborts.
 */
function bodyUntilAborted(response: Response, signal: AbortSignal, release: () => void): Response {
  if (!response.body) {
    release();
    return response;
  }
  const reader = response.body.getReader();
  let cancelled = false;
  let released = false;
  const ended = () => {
    if (released) return;
    released = true;
    signal.removeEventListener("abort", onAbort);
    release();
  };
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const onAbort = () => {
    ended();
    controller.error(abortReason(signal));
    reader.cancel(abortReason(signal)).catch(() => undefined);
  };
  const body = new ReadableStream<Uint8Array>({
    start(started) {
      controller = started;
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    },
    async pull() {
      try {
        const { done, value } = await reader.read();
        // A cancel ends the read in progress: the cancel itself releases.
        if (signal.aborted || cancelled) return;
        if (done) {
          ended();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        if (signal.aborted || cancelled) return;
        ended();
        controller.error(error);
      }
    },
    cancel(reason) {
      // The request stays abortable until the original cancel settles: a
      // source whose cancel waits for the abort still ends on close.
      cancelled = true;
      return untilAborted(reader.cancel(reason).finally(ended), signal);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function targetClosedError(): Error {
  return Object.assign(new Error("The McpFn target closed before its OAuth callback completed"), {
    code: "MCPFN_TARGET_CLOSED",
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("McpFn stdio target open was aborted");
}

export function streamableHttpTarget(
  url: string | URL,
  options: McpFnStreamableHttpTargetOptions = {},
): McpFnTarget {
  const targetUrl = new URL(url.toString());
  const descriptorUrl = new URL(targetUrl.toString());
  descriptorUrl.search = "";
  descriptorUrl.hash = "";
  descriptorUrl.username = "";
  descriptorUrl.password = "";
  return customTarget({
    kind: "streamable-http",
    descriptor: { url: descriptorUrl.toString() },
    open: () => {
      const provider = options.authProvider as StateValidatingOAuthProvider | undefined;
      const closing = new AbortController();
      let callbacksRunning = 0;
      const send: FetchLike = provider?.coordinateFetch
        ? provider.coordinateFetch(options.fetch)
        : options.fetch ?? ((input, init) => fetch(input, init));
      // While a callback runs, each request ends when the target closes or
      // its caller aborts: the abort reaches the fetch (and the provider's
      // coordinator, which stops reading its token response), and the
      // headers, the body and a body cancel are waited for only until then,
      // so an answer that arrives later is never applied. A closed target's
      // callback sends nothing more.
      const fetchUntilClosed: FetchLike = async (input, init) => {
        if (callbacksRunning === 0) return send(input, init);
        if (closing.signal.aborted) throw targetClosedError();
        const request = new AbortController();
        const caller = init?.signal;
        const onCallerAbort = () => request.abort(caller!.reason);
        const onClose = () => request.abort(closing.signal.reason);
        const release = () => {
          caller?.removeEventListener("abort", onCallerAbort);
          closing.signal.removeEventListener("abort", onClose);
        };
        if (caller?.aborted) request.abort(caller.reason);
        caller?.addEventListener("abort", onCallerAbort, { once: true });
        closing.signal.addEventListener("abort", onClose, { once: true });
        try {
          // A fetch can close its own target while it is dispatched: the
          // already-aborted request rejects at once.
          const response = await untilAborted(send(input, { ...init, signal: request.signal }), request.signal);
          return bodyUntilAborted(response, request.signal, release);
        } catch (error) {
          release();
          throw error;
        }
      };
      // While this target's callback runs, its code exchange goes through the
      // flow's own provider (its registration); other targets sharing the
      // provider, and this one otherwise, use the provider itself.
      // The delegate has no own properties, so it holds for any provider,
      // frozen ones included; one without such a view is used as it is.
      let callbackProvider: OAuthClientProvider | undefined;
      const source = () => (callbackProvider ?? provider) as OAuthClientProvider;
      const authProvider = typeof provider?.authorizationProvider === "function"
        ? new Proxy({} as OAuthClientProvider, {
          get: (_target, property) => {
            const value: unknown = Reflect.get(source(), property);
            return typeof value === "function" ? value.bind(source()) : value;
          },
          has: (_target, property) => Reflect.has(source(), property),
        })
        : provider;
      const transport = new StreamableHTTPClientTransport(targetUrl, {
        ...options,
        ...(authProvider ? { authProvider } : {}),
        fetch: fetchUntilClosed,
      });
      const callbacks = { tail: Promise.resolve() as Promise<unknown> };
      const finish = async (authorizationCode: string, state: string | undefined) => {
        // A callback queued behind another never takes its state once its target closed.
        if (closing.signal.aborted) throw targetClosedError();
        let taken = false;
        callbacksRunning += 1;
        try {
          await provider?.validateAuthorizationState?.(state);
          taken = true;
          callbackProvider = provider?.authorizationProvider?.(state);
          await transport.finishAuth(authorizationCode);
        } catch (error) {
          // A callback that did not take the authorization (for example a
          // retried one) leaves the callback that did take it alone.
          if (taken) await provider?.invalidatePendingAuthorization?.(state);
          throw error;
        } finally {
          callbackProvider = undefined;
          callbacksRunning -= 1;
        }
      };
      return {
        transport,
        // Closing the target ends every request, body and body cancel its
        // running callback waits for, so the callback fails at once (it
        // reports the close only when no tokens were saved) and frees the
        // provider for the next one.
        finishAuthorization: (authorizationCode, state) =>
          serialiseCallback(provider, () => finish(authorizationCode, state), callbacks),
        terminateSession: () => transport.terminateSession(),
        close: () => {
          closing.abort(targetClosedError());
          return transport.close();
        },
      };
    },
  });
}
