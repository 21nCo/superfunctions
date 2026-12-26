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

/**
 * A test stub or a fetch polyfill may have no web stream to follow. Each read
 * the app makes of it counts as activity instead, until the read has settled.
 */
function followReads(response: Response, started: Started): Response {
  // The target has no properties of its own, so a frozen response works too.
  return new Proxy<Response>(Object.create(response), {
    get(_target, key) {
      const value: unknown = Reflect.get(response, key, response);
      if (typeof value !== "function" || key === "constructor") return value;
      if (key === "clone") return () => followReads(value.call(response), started);
      if (!bodyReaders.has(key)) return value.bind(response);
      return async () => {
        const finished = started();
        try {
          return await value.call(response);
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
  const body = response?.body;
  // Go by the body: a polyfill has its own Response class, a test environment may have none.
  const streams = typeof body?.getReader === "function" &&
    typeof Response !== "undefined" && typeof ReadableStream !== "undefined";
  if (!streams || body.locked || response.bodyUsed) {
    finished();
    return streams || !response ? response : followReads(response, started);
  }

  // A constructed response has no address of its own; keep the original's.
  const { ok, status, statusText, headers, url, redirected, type } = response;
  const describe = (copy: Response): Response => Object.defineProperties(copy, {
    ok: { value: ok },
    url: { value: url },
    redirected: { value: redirected },
    type: { value: type },
    clone: { value: () => describe(Response.prototype.clone.call(copy)) },
  });
  return describe(new Response(forwardBody(body, finished), { status, statusText, headers }));
}
