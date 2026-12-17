import type { R2Bucket } from '@cloudflare/workers-types';
import { createR2StorageAdapter, type R2StorageConfig } from '@superfunctions/storage-r2';

declare const bucket: R2Bucket;
declare const credentials: R2StorageConfig;

const storage = createR2StorageAdapter({ binding: bucket });
createR2StorageAdapter({ ...credentials, binding: bucket });

storage.openDownloadStream!({ key: 'test-object' }) satisfies Promise<ReadableStream>;
