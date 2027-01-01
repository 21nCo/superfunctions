# Changelog

## 0.3.2

- `statObject` reports one key for every spelling of a stored file: the name it has on disk. When the storage root exists, a miss includes the on-disk spelling in `key` and the requested spelling in `Key`. Without a key, the root itself may be unavailable.

## 0.3.1

- A missing file now names its key when the storage root exists. Without a key, the root itself may be unavailable.
- Uses `@superfunctions/storage` 0.3.0, the version FileFn 0.10.0 uses.
