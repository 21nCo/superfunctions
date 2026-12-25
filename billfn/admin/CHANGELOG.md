# Changelog

## 0.10.2

- `@billfn/core` is now a peer dependency (`^0.9.0 || ^0.10.0`) instead of a regular dependency, so this package uses the app's own core. The accepted versions are unchanged. Apps must install `@billfn/core` themselves; npm warns or fails when an app pins an older core.
