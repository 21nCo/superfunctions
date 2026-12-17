# Changelog

## @plugfn/providers 0.0.5

- `@plugfn/providers` depends on `@plugfn/core` 0.3.2 instead of `plugfn` 0.3.0, the same core version `plugfn` 0.3.2 uses, so installing `plugfn` with `@plugfn/providers` gives one copy of the core.
- Adds the GitHub App installation-token minter (`@plugfn/providers/github-app`) and the Cloudflare child-API-token minter (`@plugfn/providers/cloudflare-tokens`) described under 0.3.2.

## 0.3.2

- Credential minters (SFNS-111): the `CredentialMinter` interface (`mint({ installation, scope, ttl })` returning `{ secret, expiresAt, revokeHandle }`, and an idempotent `revoke(handle)`) with a scope grammar and the typed `CredentialMinterError` and `ScopeNotGrantable` errors. The credentials and scopes modules are also the `@plugfn/core/credentials` and `@plugfn/core/scopes` subpaths, so Workers code can load them without the rest of PlugFn; the `plugfn` front door re-exports only the root, so import the subpaths from `@plugfn/core` at the same version. See [Credential minters](./core/README.md#credential-minters). The GitHub App installation-token minter (`@plugfn/providers/github-app`) ships in `@plugfn/providers` 0.0.5; 0.0.4 does not have it.
- The Cloudflare child-API-token minter (`@plugfn/providers/cloudflare-tokens`, SFNS-112) mints account-owned child tokens whose policies are a subset of the parent token's, with a required `expires_on`, and revokes and lists them by name prefix. It does not hold `idempotencyKey`s yet and refuses a mint with one (`invalid_request`). The parent API token must be at least 20 characters. It ships in `@plugfn/providers` 0.0.5; live Cloudflare verification is deferred to OMR-56 and has not passed. See [Credential minters](./core/README.md#credential-minters).
- `@plugfn/cli` 0.3.2 depends on `@clifn/core` 0.10.0. Its README lists every command (`doctor`, `providers`, `connections`, `sync backfill` and `webhooks replay` were missing) and gives `test --connection-id` its real name.
- The `plugfn` package's README, its npm page, is PlugFn's full README: install, quick start, route mounting, the command line, readiness and docs, drawn from the product, core and CLI READMEs.

## 0.3.1

- The core is published as `@plugfn/core`. The unscoped `plugfn` package is now PlugFn's front door: `import … from "plugfn"` re-exports `@plugfn/core` at the same version (every named export of `plugfn@0.3.0`, plus the scope additions below), and it keeps the core's `superfunctions` schema-discovery metadata. `npx plugfn` runs `@plugfn/cli` at the same version. Depend on `@plugfn/core` for the scoped package; `plugfn` keeps working as before.
- Credential scope grammars (SFNS-334): `defineScopeGrammar` accepts `riskOf` and `normalize` callbacks (async callbacks are rejected) and adds `classifyRisk` and `classifyScope`; new exports `ScopeError` and `SCOPE_RISK_LEVELS`. See [Credential scope envelopes](./core/README.md#credential-scope-envelopes).
- `@plugfn/admin`, `@plugfn/client` and `@plugfn/providers` import `@plugfn/core` instead of `plugfn` (their next releases depend on it).
- `@plugfn/cli` moves to 0.3.1, aligned with the core. It refuses to run when the `plugfn` front door expects another CLI version (`BARE_EXPECTED_CLI`).

## 0.3.0

- Webhook-triggered workflows bind each verified delivery to the signing authority, tenant, connection, and workflow event. HTTP and SDK ingress verify the original bytes, and GitHub derives the installation and event from the signed body. PlugFn rechecks the binding before dispatch and during execution. Providers configured in `workflowBindings` require original webhook bytes and enabled signature verification for SDK delivery, including standalone listeners for those providers.
- Schema version 9 gives workflow deliveries a distinct receipt key and stores their scope. The provider and scoped receipt identity are immutable. From the host app with the upgraded PlugFn dependency and migration config, run `npm install --save-dev @superfunctions/cli@0.2.2 typescript` and `npx superfunctions generate-migration plugfn`. The default config is `superfunctions.config.js`. Pass `--config <path>` for another JavaScript or JSON config, and compile TypeScript configs to JavaScript first. Apply the generated migration with your adapter's migration runner before deploying upgraded HTTP or SDK ingress and retry workers, even if bindings are disabled. Upgrade every retry worker before enabling bindings. Verify and backfill the workflow row's `tenantId` and the stored trigger's `connectionId`, rehydrate workflow triggers, and configure the GitHub App webhook subscriptions and installation resolver. See the [core upgrade guide](./core/README.md#webhook-workflow-bindings) and [GitHub App setup](./docs/content/docs/getting-started.md).
- Standalone retries and legacy redelivery deduplication keep their existing behavior. The standalone worker skips scoped attempts, which must be resubmitted through verified ingress. For GitHub Apps, request redelivery manually or through the GitHub API. For SDK resubmission, provide the original verification inputs. An in-flight delivery can invoke its listener twice when bindings are enabled. Use [durable, scoped idempotency keys](./README.md#upgrading-webhook-workflows) for listener effects. [PLUG-8](https://linear.app/21n/issue/PLUG-8) tracks the retry and deduplication redesign, including historical trigger aliases and replay-context storage.
- Adds authorized consumer-scoped API-key, JWT, and basic connections. OAuth callbacks can verify the expected owner before exchanging the code, action cache keys bind to the credential and granted scopes, and HTTP requests configured with `redirect: 'error'` reject redirects.
- Adds the data-only `defineScopeGrammar` API for normalizing credential scopes and checking whether a request fits an allowed envelope. See [Credential scope envelopes](./core/README.md#credential-scope-envelopes).
- Uses `@superfunctions/oauth-flow@0.1.2` with the same patched `@superfunctions/oauth-storage@0.1.2` token vault in registry installs.
- Upgrade to `@plugfn/providers@0.0.4` for the GitHub webhook verification changes and its exact `plugfn@0.3.0` dependency. `@plugfn/client@0.0.3` pins the same core version. `@plugfn/cli@0.0.5` updates its `@clifn/core` dependency to 0.7.0.
- Schema version 8 widens `plugfn_sync_jobs.claim_token` from 64 to 768 characters. The migration command above upgrades databases at version 7; on MySQL it widens the column with one `MODIFY COLUMN` that keeps existing rows and the unique `idx_plugfn_sync_jobs_claim_token` index. The version 9 migration skips the widening when the column is already 768 characters and applies any missing version 9 webhook schema changes. MySQL prerequisite: `plugfn_sync_jobs` must be an InnoDB table with the `DYNAMIC` row format, the default since MySQL 5.7.9, on MySQL 8.0 or later (or MariaDB 10.3 or later) with the default 16 KiB (or larger) `innodb_page_size`, because the full 768-character unique key needs 3,072 bytes: `COMPACT` and `REDUNDANT` limit an index key part to 767 bytes, a `COMPRESSED` table's `KEY_BLOCK_SIZE` limits its index records, older servers may run with `innodb_large_prefix` off, and smaller pages lower the key limit. The CLI refuses the migration before any DDL when the key would not fit or when it cannot determine the table's key limit: on a `COMPACT`, `REDUNDANT` or `COMPRESSED` table (or another engine), run `ALTER TABLE plugfn_sync_jobs ENGINE=InnoDB ROW_FORMAT=DYNAMIC` first; on an older server, upgrade it first; with 8 KiB (1,536-byte key limit) or 4 KiB (768-byte) pages no row format fits the utf8mb4 key, and `innodb_page_size` cannot change on an existing instance.

## 0.2.x

- Added Conduct v0.3 provider contract docs for Linear, GitHub, and ClickUp.
- Documented the new ClickUp provider guide with public actions and verified webhook triggers.
- Provider builds, type checks, and unit tests now resolve the installed `plugfn` public entry point instead of building or aliasing a sibling checkout. Provider lifecycle tests also use the public entry point and declare their schema-converter test dependency.
- Restricted CLI publication to compiled artifacts, README, and license.
- Registry reconciliation: the development cutover intentionally removes the placeholder CLI `generate-types` command, forwarding/managed-mail providers, outbound mail actions, and core managed-mailbox backup/security APIs. These are not backward-compatible packaging-only changes; see the release gates for publication constraints.
- Approved the breaking `plugfn@0.2.0` ownership cutover; managed-mailbox backup, policy, and security exports are removed rather than retained as compatibility shims.
- Moved real provider-backed raw-body webhook and OAuth/webhook end-to-end coverage into the providers package, using installed public core imports; standalone core tests no longer need sibling providers.
- Completed the previously announced 0.2.0 OAuth legacy-path removal: deleted `OAuthFlowHandler`, its compatibility delegate and shim-only tests. Production connections already use the canonical shared flow service. Core builds now clean obsolete compiled modules before packaging.

## 0.1.x

- OAuth orchestration now delegates to `@superfunctions/oauth-flow`.
- Deprecated path: `plugfn/auth/oauth-flow`.
- Replacement: `@superfunctions/oauth-flow` (+ `@superfunctions/oauth-http`, `@superfunctions/oauth-storage`).
- Removal target: `plugfn@0.2.0`.
