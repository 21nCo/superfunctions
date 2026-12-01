# Changelog

## 0.0.4 - 2026-11-30

- Depends on `@uifn/registry` 0.0.4. It bundles `@uifn/registry` 0.0.4, whose `uifn` command adds `--version` and refuses to run when the `uifn` front door expects another version, and regenerated the story inventory and workbench stories for its new catalog hash. No other changes.

## 0.0.3

- Depends on `@uifn/registry` 0.0.3, and regenerated the story inventory and workbench stories for its new catalog hash. No other changes.

## 0.0.2

- Bundles `@uifn/registry` 0.0.2, so the compatibility panel verifies the registry catalog with the schema-v2 signature envelope against the AWS KMS trust root (key id `a72cc93c0e85e7af79cf582c`). Schema-v1 signatures are no longer accepted.
