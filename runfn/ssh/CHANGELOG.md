# Changelog

## 0.0.2

RunFn SSH could stop and restart a healthy app about every two seconds if another user's program listened on the same port at a different IPv4 address. This can happen on E2B machines that mirror loopback ports to another address. Update to `@runfn/ssh@0.0.2`. It still uses `@runfn/core@0.0.1`.
