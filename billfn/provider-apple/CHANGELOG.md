# Changelog

## 0.11.3

- `@billfn/core` is now a peer dependency (`^0.10.2`) instead of a regular dependency. Apps must install `@billfn/core` 0.10.2 or later themselves; npm warns or fails when an app pins an older core. If your app uses the `billfn` package, upgrade it to 0.10.2 or later in the 0.10.x line.
- An older-charge refund no longer removes access granted by a newer renewal.
