# Changelog

## Unreleased

- `deleteObject` with S3 credentials no longer repeats a delete whose result is unknown: after a network error, a timeout, or an HTTP 5xx without a throttling code it sends no second request, because the first may still arrive. It still repeats a delete that R2 refused with HTTP 429 or a throttling code. All other operations keep their retries.
- The errors of that `deleteObject` have a field `resultUnknown`: `true` when the delete may have happened or may still happen, `false` when R2 refused it. Treat an error without the field as unknown.
- `R2RequestError` reports the `Key` and `UploadId` an S3 error names, or `null` when that is not certain (it cannot be read, the response names another bucket, the response names something but its code cannot be read, or it names none and its code is not plain text), so an answer about another object or upload is not taken as an answer about yours.
- S3 error fields wrapped in CDATA are read, and an empty `Code`, `Message` or `RequestId` counts as missing.

## 0.5.0

- Resume multipart uploads across Worker requests with `proxyMultipart` and an R2 bucket binding. Save the returned part numbers, ETags and sizes to complete the upload.
- `capabilities.proxyMultipart` reports resumable binding uploads. The shared `multipart` flag and methods still require S3 signing credentials.
- Add `putObject` for single writes with an exact byte length, optional SHA-256 validation and an optional create-only condition when the adapter is created with `checkedWrites: true`. Read stored SHA-256 values with `statObject` or `getObject`.
- Add prefix and cursor pagination with `listObjects`. The adapter reports `storedChecksums`, `conditionalWrites` and `listObjects` capabilities.
- Return available upload metadata and the verified byte count from binding uploads. Wait for multipart cleanup when an upload fails.
- A binding miss or a confirmed S3 `NoSuchKey` adds `Key` to `statObject` errors, while a 2xx or 416 from the ranged GET triggers another HEAD for metadata.
