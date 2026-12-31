# Changelog

## 0.1.6

- SendFn errors from a client of another copy of `sendfn` get the same admin error as those of the package's own copy. Before, they were all reported as `internal`.
- Of the codes that end in `_PROVIDER_ERROR`, only SendFn's own for email, push, SMS and WhatsApp are reported as `dependency_unavailable`. Others are `internal`, with the code in `details.domainCode`.
- The package depends on `sendfn` 0.1.1. The types of the admin adapter also accept a client of `sendfn` 0.1.0.

## 0.1.5

- Delivery event rows and filters include `failover`. Email transaction results expose attempt summaries with the provider, outcome and optional error code.
- The package depends on `sendfn` 0.1.0.
