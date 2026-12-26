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

/**
 * Pass a response on and call `finished` when its body has arrived in full,
 * has failed or was cancelled. The body is read as it arrives, like a browser
 * does, so an answer the app never reads still finishes. An answer that is not
 * a standard Response with a web stream stays as it is and finishes at once.
 */
export function onResponseEnd(response: Response, finished: () => void): Response {
  // A test environment may lack the global Response or ReadableStream, or have a Response without web streams.
  const body = typeof Response === "function" && response instanceof Response ? response.body : null;
  if (typeof ReadableStream !== "function" || typeof body?.getReader !== "function" ||
      body.locked || response.bodyUsed) {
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
