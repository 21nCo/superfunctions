# mailfn

MailFn is a reusable programmable mailbox function for products, agents, and automated tests. It accepts real email, stores the original MIME as evidence, parses normalized messages and attachments, and exposes inbox operations through a provider-neutral core, a Cloudflare runtime, a typed client, a CLI, and an MCP server.

## Install

```bash
npm install mailfn
```

`import ... from "mailfn"` gives the typed MailFn client (`@mailfn/client`) and the public core types
(`@mailfn/core`).

## Quick start

```ts
import { MailFnClient } from 'mailfn';

const mail = new MailFnClient({
  baseUrl: process.env.MAILFN_URL!,
  token: process.env.MAILFN_TOKEN!,
});

const { inbox, credential } = await mail.createInbox({
  kind: 'expiring',
  expirySeconds: 60 * 60,
  idempotencyKey: `signup:${crypto.randomUUID()}`,
});

// Use the returned scoped credential for subsequent inbox access; the token is shown only once.
const scoped = new MailFnClient({ baseUrl: process.env.MAILFN_URL!, token: credential.token });

// Note the time, then give inbox.address to the system under test.
const startedAt = new Date().toISOString();
// ...your own step here, for example signing up with inbox.address...

const result = await scoped.waitForMessages(inbox.id, {
  senderDomain: 'example.com',
  subject: 'Verify',
  after: startedAt,
  timeoutMs: 30_000,
});

if (result.status === 'matched') {
  const verification = await scoped.extractVerification(inbox.id, result.messages[0].id, 'otp');
  console.log(verification.value, verification.sourceMessageId);
}
```

Waiting returns a normal `{ status: "timeout", retryable: true }` result. Cancellation uses `AbortSignal`. Filters should include sender, subject, time, and expected count when tests may receive concurrent mail.

## Command line

The MailFn command line is `@mailfn/cli`; its command is `mailfn`. The example below calls `mailfn` directly, so
install it globally first (`npm install -g @mailfn/cli`); in a project, run it as `npx mailfn ...` after
`npm install --save-dev @mailfn/cli`, or once with `npx -p @mailfn/cli mailfn inbox list`.

The following shell example requires `jq`; it captures the explicitly revealed credential without printing it and uses the inbox-scoped token for subsequent calls.

```sh
set -eu
export MAILFN_URL=https://mail.example.com
# MAILFN_PROJECT_TOKEN must already contain a project token allowed to create inboxes.
# Use one idempotency key per logical run; reuse it only when retrying that same run.
run_id="run-$(date +%s)-$$"
started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
created=$(MAILFN_TOKEN="$MAILFN_PROJECT_TOKEN" mailfn inbox create --expires 3600 --idempotency-key "$run_id" --json --show-secrets)
MAILFN_TOKEN=$(printf '%s' "$created" | jq -er '.credential.token')
export MAILFN_TOKEN
inbox_id=$(printf '%s' "$created" | jq -er '.inbox.id')
address=$(printf '%s' "$created" | jq -er '.inbox.address')
unset created
# Give "$address" to the system under test now (for example, sign up with it); started_at was noted before this.
waited=$(mailfn message wait "$inbox_id" --sender-domain example.com --subject Verify --after "$started_at" --timeout 30000 --json)
message_id=$(printf '%s' "$waited" | jq -er 'select(.status == "matched") | .messages[0].id')
mailfn message extract "$inbox_id" "$message_id"
```

Commands cover inbox create/list/get/delete, message list/read/attachments/wait/extract, token revoke, domain create/verify, and operations. Text and `--json` output pass through the same command-aware sanitizer. Message bodies, raw data, credentials, webhook secrets, and verification values are redacted by default. `message extract` is an explicit content action; `--show-content` explicitly opts into message content and `--show-secrets` explicitly reveals one-time credentials. Pass `--link` to `message extract` for a verification link instead of an OTP. `token revoke` requires a credential with `token:manage`, which inbox-scoped credentials do not have; revoke with the project credential.

## Self-hosting

The Cloudflare adapter implements this acceptance path:

1. Email Routing calls the Email Worker.
2. The Worker validates the recipient and limits, writes raw MIME to R2, inserts a D1 message row, and enqueues a versioned parse job.
3. Separate Queue bindings process MIME parsing and durable webhook delivery. The parse consumer writes attachment bytes to R2, normalizes content into D1, and resolves the thread; inbound acceptance persists events and pending deliveries before enqueueing webhook work, so endpoint latency never blocks MIME parsing.
4. The HTTP Worker serves scoped inbox, message, attachment, wait, extraction, thread, draft, webhook, domain, audit, operations, usage, abuse, support, and compliance APIs.
5. The scheduled handler expires inboxes and independently enforces raw, attachment, message, and audit retention.

See [SPEC.md](https://github.com/21nCo/superfunctions/blob/dev/mailfn/SPEC.md), [THREAT_MODEL.md](https://github.com/21nCo/superfunctions/blob/dev/mailfn/THREAT_MODEL.md), and [OPERATIONS.md](https://github.com/21nCo/superfunctions/blob/dev/mailfn/OPERATIONS.md) before deploying.

## Packages

`mailfn` is the front door for the client; the scoped packages are the rest of MailFn.

| Package | What it is |
| --- | --- |
| `mailfn` | The typed client and public core types |
| `@mailfn/core` | Domain service, contracts, memory adapters, extraction, retention, auth, threading, drafts and operational controls |
| `@mailfn/client` | Typed remote client with cancellation, bounded retries, binary downloads and typed errors |
| `@mailfn/cloudflare` | Email Worker, HTTP Worker, D1, R2, Queue, MIME, webhook and custom-domain adapters |
| `@mailfn/testing` | Expiring fixtures, lifecycle hooks, OTP and link waits, and deterministic assertions |
| `@mailfn/cli` | Least-privilege command line |
| `@mailfn/mcp` | Narrow, redacted-by-default MCP tools for agents |
| `@mailfn/sendfn` | Outbound adapter that composes with SendFn |
| `@mailfn/admin` | Super Console administration capability for MailFn |

## Documentation

[SPEC.md](https://github.com/21nCo/superfunctions/blob/dev/mailfn/SPEC.md), [THREAT_MODEL.md](https://github.com/21nCo/superfunctions/blob/dev/mailfn/THREAT_MODEL.md) and [OPERATIONS.md](https://github.com/21nCo/superfunctions/blob/dev/mailfn/OPERATIONS.md) cover the product
contract, the threat model and operations.
