# Use the bare Superfunctions package as the CLI

Status: Accepted
Date: 2026-11-28

## Context

The command needs a short npm entry point. The monorepo's libraries already have their own import paths.

## Decision

Publish `superfunctions` as a CLI-only package. Both `superfunctions` and `sfs` invoke the version-matched `@superfunctions/cli`. [PR #502](https://github.com/21nCo/superfunctions/pull/502)

## Consequences

Ship the bare and scoped CLI packages at the same version. Library consumers import the package that owns the API.
