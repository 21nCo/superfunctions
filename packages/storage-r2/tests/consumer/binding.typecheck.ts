import type { R2Bucket } from '@cloudflare/workers-types';
import { createR2StorageAdapter, type ProxyMultipart, type R2BucketBinding, type R2StorageConfig } from '@superfunctions/storage-r2';

declare const bucket: R2Bucket;
declare const credentials: R2StorageConfig;
declare const minimal: R2BucketBinding;

const storage = createR2StorageAdapter({ binding: bucket });
createR2StorageAdapter({ ...credentials, binding: bucket });
createR2StorageAdapter({ binding: bucket, checkedWrites: true });
// @ts-expect-error A minimal binding only promises metadata writes of byte arrays.
createR2StorageAdapter({ binding: minimal, checkedWrites: true });
declare const byteOnlyUpload: Awaited<ReturnType<R2BucketBinding['createMultipartUpload']>>;
// @ts-expect-error A resumed upload must accept streaming parts.
createR2StorageAdapter({ binding: { ...minimal, resumeMultipartUpload: () => byteOnlyUpload } });

storage.openDownloadStream!({ key: 'test-object' }) satisfies Promise<ReadableStream>;

declare const body: ReadableStream<Uint8Array>;
const proxy: ProxyMultipart = storage.proxyMultipart!;
proxy.putPart('test-object', 'test-upload', 1, body, 10) satisfies Promise<{
  partNumber: number; size: number; etag: string;
}>;
// @ts-expect-error A streaming part requires its exact byte length.
proxy.putPart('test-object', 'test-upload', 1, body);
storage.getObject!({ key: 'test-object' }) satisfies Promise<{ body: ReadableStream<Uint8Array>; sha256?: string }>;
