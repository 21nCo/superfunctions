/**
 * Pass a response on and call `finished` when its body has arrived in full,
 * has failed or was cancelled. The body is read as it arrives, like a browser
 * does, so an answer the app never reads still finishes.
 */
export function onResponseEnd(response: Response, finished: () => void): Response {
  const body = response.body;
  if (!(body instanceof ReadableStream) || body.locked || response.bodyUsed) {
    finished();
    return response;
  }

  const reader = body.getReader();
  const forwarded = new ReadableStream<Uint8Array>({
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

  // A constructed response has no address of its own; keep the original's.
  const { status, statusText, headers, url, redirected, type } = response;
  const describe = (copy: Response): Response => Object.defineProperties(copy, {
    url: { value: url },
    redirected: { value: redirected },
    type: { value: type },
    clone: { value: () => describe(Response.prototype.clone.call(copy)) },
  });
  return describe(new Response(forwarded, { status, statusText, headers }));
}
