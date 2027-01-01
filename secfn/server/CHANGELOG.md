# Changelog

## 0.0.7

- `secfn()` returns a declaration with the versioned schema and a
  `createServer({ database, ... })` method. `createSecFnServer` keeps working,
  is deprecated, and also accepts the adapter as `database`.
- The server uses `@superfunctions/middleware` 0.4.2. Its rate limits work as
  before.

## 0.0.6

- The `@superfunctions/db` peer also accepts `^0.5.0` and `^0.6.0`. The server
  uses `@secfn/core` 0.0.6 and `@superfunctions/middleware` 0.4.1. A rate-limit
  store must return the documented result types.
- A request without a customer gets only records that belong to no customer.
  A workspace-scoped audit log shows only that workspace's events. A token for
  a customer's workspace must name the customer.
- The audit log records canonical workspace and environment information for
  new events. After upgrading all servers, PostgreSQL hosts can optionally run
  `migrations/0005_audit_event_environment.sql` to add environment IDs to
  earlier events for secret sets that still exist.
- Hosts can set IP policies for API keys and APIs, evaluate calls against key
  status, scopes and IP policy, and forward decision events to LogFn.

## 0.0.5

We recommend this update to every server that holds secrets of more than one tenant.

- Each request reads its own tenant's rows. A request without a tenant reads only
  rows stored without a tenant. A request with a token that belongs to a tenant
  must name that tenant, also when it uses IDs.
- A token created for the name of a tenant's namespace must name that tenant.
  A namespace without a tenant whose label has no letters (a-z), digits or underscores
  cannot be named by that label when a token is created; its ID works.
- Upgrade: if a request without a tenant no longer finds a secret or set, reveal it
  by its ID as an operator of all tenants and save it again without a tenant.
- An audit query of a caller bound to a namespace reads that namespace's own
  events, also after a rename. Events stored without a namespace ID are listed
  for callers of the whole tenant only.
