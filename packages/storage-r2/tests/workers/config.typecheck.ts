/// <reference types="@cloudflare/workers-types" />

import {
  createR2StorageAdapter,
  type R2BindingStorageConfig,
  type R2BucketBinding,
  type R2StorageConfig,
} from '@superfunctions/storage-r2';

interface AppConfig extends R2StorageConfig {
  label: string;
}

declare const credentials: AppConfig;
declare const bucket: R2Bucket;

credentials.accountId satisfies string;
credentials.bucket satisfies string;
credentials.accessKeyId satisfies string;
credentials.secretAccessKey satisfies string;

const binding: R2BucketBinding = bucket;
const bindingOnly: R2BindingStorageConfig = { binding };

createR2StorageAdapter(credentials);
createR2StorageAdapter(bindingOnly);
createR2StorageAdapter({ binding: bucket });
createR2StorageAdapter({ ...credentials, binding: bucket });
// @ts-expect-error A binding does not make a partial credential set valid.
createR2StorageAdapter({ binding, accountId: 'test-account' });
