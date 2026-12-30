---
package: "@superfunctions/storage-azure"
description: Back the shared storage contract with an Azure Blob Storage container.
---

Choose this adapter when your application stores objects in Azure Blob Storage. It supports server-side upload and download streams. With a shared key, the adapter can also generate SAS URLs for clients to transfer bytes directly.

<!-- package-facts -->

## Install

```sh
npm install @superfunctions/storage-azure
```

## Connect to a container

Set `AZURE_STORAGE_CONNECTION_STRING` on the server and use the name of an existing container.

```ts
import { createAzureStorageAdapter } from "@superfunctions/storage-azure";

const connectionString = process.env.AZURE_STORAGE_CONNECTION_STRING;
if (!connectionString) throw new Error("Set AZURE_STORAGE_CONNECTION_STRING");

const storage = createAzureStorageAdapter({
  containerName: "uploads",
  connectionString,
});

console.log(await storage.statObject({ key: "hello.txt" }));
```

Use an existing object for the stat call. A connection string containing an account key, or an explicit `accountName` and `accountKey`, enables adapter-generated signed URLs and multipart upload. An existing `sasToken` with an account name is another way to authorize the adapter's own Azure requests. Its permissions come from that token.

## Main exports

- `createAzureStorageAdapter(config)` returns a `StorageAdapter`.
- `AzureStorageConfig` describes the container and credential options, including an optional service endpoint.

See the [Azure adapter README](https://github.com/21nCo/superfunctions/tree/dev/packages/storage-azure#readme) for block blob multipart behavior and the [storage reference](/docs/packages/data-files/storage) for capability checks.
