# Changelog

## 0.11.3

- `@billfn/core` is now a peer dependency (`^0.10.2`) instead of a regular dependency. Apps must install `@billfn/core` 0.10.2 or later themselves; npm warns or fails when an app pins an older core. This keeps one core in the app, so the retry on concurrent access loss that refunds rely on is always the one that runs.
- An older-charge refund no longer removes access granted by a newer renewal.
