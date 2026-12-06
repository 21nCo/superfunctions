# Keep transport with the host of generated OpenAPI commands

Status: Accepted
Date: 2026-12-04

## Context

A CLI can expose selected operations from an OpenAPI document while still using the application's transport and process conventions.

## Decision

Generate Commander commands from selected OpenAPI 3.1 operations through `@clifn/core/openapi`. The host supplies transport. Generated commands handle input, emit structured result and problem documents, and set the documented exit codes for handled outcomes. [PR #588](https://github.com/21nCo/superfunctions/pull/588)

## Consequences

Hosts wire their own transport and decide how to exit for thrown errors such as a busy refusal from `parse()` or `parseAsync()`. The generator owns operation-to-command mapping and the shape of its output.
