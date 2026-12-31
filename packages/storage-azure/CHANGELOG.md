# Changelog

## 0.2.2

- A metadata lookup now names the requested blob when Azure answers 404 with `BlobNotFound`. Keys with a `.` or `..` path segment stay unnamed.
- Uses `@superfunctions/storage` 0.3.0, the version FileFn 0.10.0 uses.
