# Use single-statement SQL for atomic key-value writes

Status: Accepted
Date: 2026-12-03

## Context

Independent writers need to increment and conditionally update shared values without a read-then-write race.

## Decision

Put conditional writes and increments in the shared DB package's driver-injected SQL key-value store. Each mutation uses one SQL statement, and expired keys behave as absent. [PR #565](https://github.com/21nCo/superfunctions/pull/565)

## Consequences

The store depends on the database for concurrency guarantees. Keep real PostgreSQL and SQLite coverage for competing writers, and preserve the stored value and expiry when a counter is invalid or overflows.
