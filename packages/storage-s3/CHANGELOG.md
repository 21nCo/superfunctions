# Changelog

## 0.2.2

- After a metadata lookup returns 404, the adapter makes one ranged GET. A `NoSuchKey` answer for the requested key adds that key to the error. If the GET answers with a 2xx or 416 status, the adapter retries the metadata lookup once.
- Uses `@superfunctions/storage` 0.3.0, the version FileFn 0.10.0 uses.
