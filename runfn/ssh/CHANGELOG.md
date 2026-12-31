# Changelog

## 0.0.2

Fixed a healthy app being stopped when another user's program listened on the same port at a different IPv4 address, as can happen when E2B mirrors loopback ports. Devroll retries could make the app stop and start again about every two seconds. Update to `@runfn/ssh@0.0.2` and create a fresh allocation to replace the old supervisor. The adapter still uses `@runfn/core@0.0.1`.
