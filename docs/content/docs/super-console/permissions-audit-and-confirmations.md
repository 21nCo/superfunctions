---
title: Permissions, audit and confirmations
description: Configure operator scope, mutation authorization, audit and confirmation services.
---

**Super Console is alpha and built from source.** The console dispatches from the same administration contracts in the shell, REST, TypeScript and MCP. Your deployment supplies the identity, authority and durable services behind those contracts.

## Authorize the operator and the action

Authenticate the request with the configured operator provider. Resolve the operator's requested scope through `authorizeScope` and return only a scope they can access. The hierarchy is installation → workspace → project → environment. Supply the complete parent chain through the operation's minimum scope. Namespace and region are execution attributes within that scope.

`shellPolicy` controls access to shell surfaces such as Overview, Audit and MCP discovery. Each operation declares its own permission and input schema. Use the injected `policy` and the function-owned service to validate inputs and object ownership in the active scope. If `policy.authorize` needs operation input, implement `policy.discover` to decide visibility using the operator, scope and operation. Without that hook, discovery calls `authorize` with `input: undefined` and hides operations it cannot authorize. Dispatch checks the actual input and repeats authorization, including for operations the caller already discovered.

If enabled operations can write, the operator provider must also implement `authorizeMutation`. For cookie-backed operators, enforce the provider's mutation and CSRF requirements.

## Audit and retries

Every mutation declares required audit. Supply a durable append-only `audit` sink that treats repeated writes of the same event ID as first-write-wins. Provide `auditQuery` separately to show stored records in the shell, with a permission and scope checks for the query.

For required-audit mutations, the dispatcher appends a sanitized `attempted` event before calling the domain handler, then writes a terminal result. A failed attempt write prevents the mutation. Audit and domain state live in separate systems, so monitor and reconcile attempts that have no terminal result. When defining an operation, list sensitive fields missed by the built-in name rules under `redaction.inputFields` for audit input and `redaction.outputFields` for responses.

For idempotent writes, supply an atomic, durable `idempotency` store. Retry the same operation and input in the same actor and scope with the same `Idempotency-Key`. Using the key with different input is rejected. The store fences uncertain results and lets the dispatcher replay a completed result and reconcile its terminal audit without calling the domain handler again. In-memory implementations are for development and tests.

## Confirm destructive operations

A destructive operation requires a confirmation token bound to the operator, scope, operation and input. A UI confirmation prompts for the action. The deployment's confirmation service enforces the assurance declared by the operation, such as explicit confirmation, recent authentication, MFA or approval.

For scripts, call `POST /api/admin/v1/confirmations` with `operationId` and `input`. With cookie authentication, send the provider's CSRF header on the confirmation request and on the mutation. Send the returned token as `X-Admin-Confirmation` for the same action and input before it expires. The confirmation and invocation each have their own authorization and audit. MCP exposes mutation controls in the tool's `_admin` object.

Supply a confirmation service that stages tokens in an unusable state, records the audit binding and activates only after the success audit has been written. A rejected activation must leave the token unusable. Reconciliation revokes or expires staged records without a completed activation. See the [server composition contract](https://github.com/21nCo/superfunctions/tree/dev/superconsole#installation-module) for the provider lifecycle.

[REST, TypeScript and MCP](/docs/super-console/rest-typescript-and-mcp) · [Admin contract reference](https://github.com/21nCo/superfunctions/tree/dev/packages/admin#safety-invariants)
