type ProbeBody = Uint8Array | Blob | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;

// An S3 error has a few fields, including a key of up to 1,024 bytes before
// XML escaping. Do not buffer an arbitrary response from an endpoint or proxy.
const MAX_PROBE_ERROR_BYTES = 16 * 1024;

async function* readWebStream(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) return;
      yield result.value;
    }
  } finally {
    // A tee branch can wait for its sibling to be canceled too.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Collect a small S3 error document, closing the body if it exceeds the limit. */
export async function readS3ProbeBody(body: ProbeBody): Promise<Uint8Array | undefined> {
  if (body instanceof Uint8Array) {
    return body.byteLength <= MAX_PROBE_ERROR_BYTES ? body : undefined;
  }
  const stream = 'stream' in body ? body.stream() : body;
  const chunks = 'getReader' in stream ? readWebStream(stream) : stream;
  const bytes = new Uint8Array(MAX_PROBE_ERROR_BYTES);
  let size = 0;
  for await (const chunk of chunks) {
    if (chunk.byteLength > bytes.byteLength - size) return undefined;
    bytes.set(chunk, size);
    size += chunk.byteLength;
  }
  return bytes.subarray(0, size);
}
