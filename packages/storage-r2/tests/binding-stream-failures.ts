import { createR2StorageAdapter, type R2CheckedWriteBinding } from '../src/index.js';

export async function checkBindingStreamFailures(nativeBinding?: R2CheckedWriteBinding) {
  const sendError = new Error('test send failed before reading');
  const sourceError = new Error('test source failed mid-stream');
  const put = (body: ReadableStream<Uint8Array>, accept: R2CheckedWriteBinding['put']) =>
    createR2StorageAdapter({
      checkedWrites: true,
      binding: {
        head: async () => null,
        get: async () => null,
        delete: async () => {},
        createMultipartUpload: async () => { throw new Error('unexpected multipart upload'); },
        put: accept,
      },
    }).putObject!({ key: 'test-object', body, bytes: 5 });

  let cancelledWith: unknown;
  const earlyBody = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(2)); },
    cancel(reason) { cancelledWith = reason; },
  });
  const earlyError = await put(earlyBody, async () => { throw sendError; }).catch((error: unknown) => error);

  let reading!: () => void;
  const firstRead = new Promise<void>((resolve) => { reading = resolve; });
  const failingBody = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(2)); },
    async pull(controller) {
      // Give the native binding time to start reading its length-bearing stream.
      if (nativeBinding) await new Promise((resolve) => setTimeout(resolve, 25));
      else await firstRead;
      controller.error(sourceError);
    },
  });
  let downstreamRejected = false;
  const midError = await put(failingBody, async (key, body, options) => {
    if (nativeBinding) {
      await nativeBinding.put(key, body, options).catch(() => { downstreamRejected = true; });
      throw new Error('test send failed after the source error');
    }
    if (body instanceof Uint8Array) throw new Error('expected streaming write');
    const reader = body.getReader();
    try {
      const { value } = await reader.read();
      reading();
      await reader.read().catch(() => { downstreamRejected = value?.byteLength === 2; });
      throw new Error('test send failed after the source error');
    } finally {
      reader.releaseLock();
    }
  }).catch((error: unknown) => error);

  await new Promise((resolve) => setTimeout(resolve, 0));
  return {
    earlyOriginal: earlyError === sendError,
    sourceCancelled: cancelledWith === sendError && !earlyBody.locked,
    sourceOriginal: midError === sourceError && !failingBody.locked,
    downstreamRejected,
  };
}
