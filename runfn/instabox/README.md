# @runfn/instabox

RunFn adapter for Instabox on Node.js 20.19 or later.

```ts
import { runfn } from "@runfn/core";
import { instabox } from "@runfn/instabox";

const apiKey = process.env.INSTABOX_API_KEY;
if (!apiKey) throw new Error("Set INSTABOX_API_KEY.");
const run = runfn({ providers: [instabox({ apiKey })] });
await run.machines.use(
  { provider: "instabox", maxLifeMs: 120_000, leaseMs: 120_000 },
  async (machine) => {
    await machine.exec(["printf", "%s", "hello"], { timeoutMs: 10_000 });
  },
);
```

Use an API key with `machines:read`, `machines:write`, and `machines:delete`. The adapter sends it to `https://api.instabox.sh` by default. `apiOrigin` accepts an alternate HTTPS origin and `fetch` can supply a fixture transport. Every create disables the legacy Vault.

`size: { vcpus, memMiB }` picks one of the sizes your plan offers. Without it a machine gets the account's default size. `maxLifeMs` lowers the longest life this adapter accepts, for example to one hour.

Instabox accepts a delete timer of 60 to 86,400 seconds, so a lease is at least one minute and a life at most 24 hours. The lease is the timer. RunFn renews it by moving the timer, which needs the `machines:delete` right. The life limit counts from the machine's creation time on the server and is kept in two labels, `runfn.maxLifeMs` and `runfn.leaseMs`, which leaves 30 labels for you.

**The life limit is not exact with renewals.** Instabox counts each new timer from the moment it handles the request. The adapter keeps ten seconds in reserve and reads the machine back after each renewal request. It deletes the machine if the observed timer exceeds the life limit or the adapter cannot verify an extension after a lost renewal response. If Instabox acknowledged the renewal and both read attempts fail, RunFn reports `RESULT_UNKNOWN` and keeps the last confirmed lease. A request handled after the adapter has given up and another request has already moved the timer can still push the end past the limit. The reserve can also end a machine about ten seconds early. Set `leaseMs` equal to `maxLifeMs` for one fixed timer without renewals. Instabox starts deletion within about a second of the timer, once no other operation is running on the machine. Two programs that renew the same machine overwrite each other's lease, and the last one counts.

Instabox suspends a machine after 30 idle minutes and wakes it for the next command or file request. The free plan also limits how long a machine runs at a stretch.

A create refused for capacity, quota, rate or spending gives `PROVIDER_BUSY`. `providerCode` names the reason, such as `spend_limit_reached`, and `retryAfterMs` is set only when Instabox names a wait. The adapter does not repeat a refused create.

Commands use the sandbox's default working directory unless the caller sets `cwd`. Relative working directories and file paths resolve under `/data/home`. File downloads check the resolved path before returning bytes. Uploads use `/bin/sh`, GNU `stat`, `mv` and `readlink`, `awk` and Linux `/proc/self/fdinfo` to publish a privately staged file on the same mount. The publish command refuses symlinks along the destination path. Processes running as the sandbox user can still change the workspace and staging files during a transfer.

The upload target's parent folder must be readable.

Exec streams output for up to 600,000 ms and requires a terminal exit event. When cancellation leaves the exit unconfirmed, RunFn verifies the sandbox's deletion.


## Manual live checks (RUN-16)

Use a dedicated key file and an otherwise idle free-plan slot. The ordinary live suite uses the account’s default size when `RUNFN_INSTABOX_DEFAULT_SIZE=1`. Use `agent-browser`, the documented standard Linux template. The manual script also omits explicit sizing. [InstaBox templates](https://instabox.sh/docs/machines/templates)

Run the live suite first. Start the manual script only after it passes.

```sh
npm run build --workspace @runfn/core
npm exec --no -- tsc -p runfn/instabox/tsconfig.live.json
RUNFN_INSTABOX_LIVE=1 RUNFN_INSTABOX_DEFAULT_SIZE=1 RUNFN_INSTABOX_TEMPLATE=agent-browser \
  RUNFN_INSTABOX_KEY_FILE='<key file>' npm test --workspace @runfn/instabox -- src/__tests__/live.test.ts
RUNFN_INSTABOX_KEY_FILE='<key file>' node runfn/instabox/build/live/scripts/live.js \
  --vault-name '<vault entry name>' --vault-value '<vault entry value>' \
  --secret-name '<Secret name>' --secret-value '<Secret value>'
```

Repeat `--only POINT` to select any of `killed-caller`, `credentials`, and `stopped-command`. The credentials point uses two distinct synthetic names starting with `RUNFN_` and harmless values starting with `test-`. Prepare an existing legacy Vault entry delivered as an environment variable, and an Org Secret saved with direct environment delivery. The comparison machine selects only that direct Secret and enables the legacy Vault. The credential check reads the named login environment variable, any home-relative file with that name, and the Org Secrets env delivery file. It reports presence and a verdict without printing contents or placeholder values. A comparison that lacks the expected value leaves that entry unproven. [Legacy Vault SDK documentation](https://www.npmjs.com/package/@insforge/instabox-sdk) · [Org Secrets](https://instabox.sh/docs/security/secrets#vault-and-opting-out) · [Direct Secrets](https://instabox.sh/docs/security/direct-secrets#how-it-works)

RunFn creates with `vault: false` and omits Secret selection fields, so a newly created machine is excluded from both stores under the documented defaults. Explicit selection is independent of the legacy Vault flag. [Org Secrets HTTP API](https://instabox.sh/docs/security/secrets#select-secrets-over-the-http-api) · [API key security](https://instabox.sh/docs/security/api-keys)

The script makes at most four allocations, keeps one machine at a time, and begins cleanup at its ten-minute run limit or on SIGINT or SIGTERM. Each allocation has a 60-second provider delete timer and the script sends no renewals. The killed caller also has a three-minute RunFn hard deadline. The stopped-command point sends a signal to the marked guest process via a second RunFn exec call and confirms its exit and absence. Provider deletion can wait behind an in-flight lifecycle operation. [Storage and retention](https://instabox.sh/docs/machines/storage)
