# Changelog

## 0.1.6

- SendFn errors keep their admin error code, message, details and `retryable` flag when your client comes from another copy of `sendfn`. Before, they were reported as `internal`.
- The package depends on `sendfn` 0.1.1.

## 0.1.5

- Delivery event rows and filters include `failover`. Email transaction results expose attempt summaries with the provider, outcome and optional error code.
- The package depends on `sendfn` 0.1.0.
