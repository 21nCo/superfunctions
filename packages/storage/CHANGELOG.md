# Changelog

## 0.3.0

- A `STORAGE_NOT_FOUND` error from `statObject` can carry the caller's `Key` when the storage service confirms that this exact object is missing. Without `Key`, the miss is not confirmed: the bucket or the access may be the cause.
- The shared S3 adapter answers a `statObject` 404 with one ranged GET of the first byte, without retries and with a time limit. A matching `NoSuchKey` names the key. A 2xx or 416 answer triggers one more HEAD for the metadata. A miss therefore costs one more request. Without permission to read the object, the error stays the same but has no `Key`.
- `@superfunctions/storage/internal/errors` adds `remapNotFoundKey`, for adapters that wrap another adapter under different keys. `createNotFoundError` takes an optional key.
- `runConformanceTests` takes an optional `missingObjectKey` and then checks that `statObject` names that key.
- `@superfunctions/observability` is now 0.0.4.
