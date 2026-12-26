type Started = () => () => void;

/** Forward a body as it arrives and call `finished` when it ends, fails or is cancelled. */
function forwardBody(body: ReadableStream<Uint8Array>, finished: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const forward = async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            controller.enqueue(value);
          }
          controller.close();
        } catch (error) {
          controller.error(error);
        } finally {
          finished();
        }
      };
      void forward();
    },
    cancel(reason) {
      finished();
      return reader.cancel(reason);
    },
  });
}

const bodyReaders = new Set<PropertyKey>(["arrayBuffer", "blob", "bytes", "formData", "json", "text"]);

interface NodeBody {
  once(event: "end" | "close", listener: () => void): unknown;
}

/**
 * A test double or a fetch polyfill has no web stream to follow. Each read the
 * app makes of it counts as activity instead, until the read has settled.
 */
function followReads(response: Response, started: Started): Response {
  let body: unknown;
  const followBody = (source: unknown): unknown => {
    if (source === null || typeof source !== "object") return source;
    if (source instanceof ReadableStream) return source.locked ? source : forwardBody(source, started());
    if (typeof (source as Partial<NodeBody>).once === "function") {
      const finished = started();
      // No "error" listener: it would hide a failure the app does not handle.
      for (const event of ["end", "close"] as const) (source as NodeBody).once(event, finished);
    }
    return source;
  };

  return new Proxy(response, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (key === "body") return body ??= followBody(value);
      if (typeof value !== "function" || key === "constructor") return value;
      if (key === "clone") return () => followReads(value.call(target), started);
      if (!bodyReaders.has(key)) return value.bind(target);
      return async () => {
        const finished = started();
        try {
          return await value.call(target);
        } finally {
          finished();
        }
      };
    },
  });
}

/**
 * Pass a response on and call `finished` when its body has arrived in full,
 * has failed or was cancelled. The body is read as it arrives, like a browser
 * does, so an answer the app never reads still finishes.
 */
export function onResponseEnd(response: Response, finished: () => void, started: Started): Response {
  if (response === null || typeof response !== "object" || !(response instanceof Response)) {
    finished();
    return response !== null && typeof response === "object" ? followReads(response, started) : response;
  }
  const body = response.body;
  if (!body || body.locked || response.bodyUsed) {
    finished();
    return response;
  }

  // A constructed response has no address of its own; keep the original's.
  const { status, statusText, headers, url, redirected, type } = response;
  const describe = (copy: Response): Response => Object.defineProperties(copy, {
    url: { value: url },
    redirected: { value: redirected },
    type: { value: type },
    clone: { value: () => describe(Response.prototype.clone.call(copy)) },
  });
  return describe(new Response(forwardBody(body, finished), { status, statusText, headers }));
}
