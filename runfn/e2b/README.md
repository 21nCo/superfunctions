# @runfn/e2b

RunFn adapter for E2B sandboxes on Node.js 22.19 or later.

Install with `npm install @runfn/core @runfn/e2b`. On Linux or macOS, prepare a file for your API key.

```sh
mkdir -p "$HOME/.config/runfn"
(umask 077; touch "$HOME/.config/runfn/e2b-api-key")
chmod 600 "$HOME/.config/runfn/e2b-api-key"
```

Open that file in a trusted editor and save the key as its only line. Alternatively, have your secret manager inject `E2B_API_KEY` into the Node process environment. The program keeps the key in memory and prints the command output.

Save this as `hello-e2b.mjs` and run `node hello-e2b.mjs`.

<!-- example:hello-e2b.mjs -->
```js
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { runfn } from "@runfn/core";
import { e2b } from "@runfn/e2b";

const keyPath = join(homedir(), ".config", "runfn", "e2b-api-key");

async function readKeyFile() {
  const file = await open(keyPath, "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
      throw new Error(`Use a regular API key file owned by you with permissions 600 at ${keyPath}.`);
    }
    return (await file.readFile("utf8")).trim();
  } finally {
    await file.close();
  }
}

const apiKey = process.env.E2B_API_KEY?.trim() || await readKeyFile();
if (!apiKey) throw new Error(`The API key file ${keyPath} is empty.`);
const run = runfn({ providers: [e2b({ apiKey })] });
await run.machines.use(
  { provider: "e2b", template: "base", maxLifeMs: 10 * 60_000 },
  async (machine) => {
    const result = await machine.exec(["printf", "%s", "hello"], { timeoutMs: 10_000 });
    if (result.reason !== "exited" || result.exitCode !== 0) throw new Error("The command did not complete successfully.");
    console.log(result.stdout);
  },
);
```

## Options

- `apiKey` is required. The adapter never reads it from the environment and sends it only to the E2B API, never to a sandbox.
- `domain` selects another E2B domain. The default is `e2b.app`. The adapter refuses to start while `E2B_SANDBOX_URL` is set, because the SDK would send sandbox tokens to that address.
- `plan` is `"pro"` (24 hours, the default) or `"hobby"` (1 hour). It sets `limits.maxLifeMs`.

## Size

The template sets the CPU, memory and disk of a sandbox. RunFn has no size option. Without a template the adapter uses E2B's `base`.

## Lifetime

Every sandbox starts with the lease as its E2B timeout, the action "kill" and auto-resume off. E2B takes a duration, not a time, so the adapter rounds down and keeps a small reserve for the request itself. A sandbox can therefore end a few seconds before `maxLifeMs`.

RunFn reads the lease end back from E2B after renewal and stops the sandbox if the observed timer exceeds the life limit or an extension cannot be confirmed after a lost renewal response. When E2B acknowledges renewal but both read attempts fail, RunFn reports `RESULT_UNKNOWN` and keeps the last confirmed lease. Two programs that renew the same machine overwrite each other's lease, and the last one counts.

A create whose answer is lost is looked up by its metadata. If E2B lists no matching sandbox, the result remains unknown. Retry with the same operation ID on the same adapter instance to check again without allocating. To clean up a late allocation, call `adapter.stopByOperation(error.operationId)` when the create error includes an operation ID. An empty lookup there also reports `RESULT_UNKNOWN` so you can check again later. A refusal such as a rate limit or a spending limit reports `PROVIDER_BUSY`, with E2B's code or status in `providerCode` and its retry delay when available. Every retry uses the same provider key and request. After a definite refusal, RunFn looks for a matching sandbox before retrying. If the request no longer fits the original deadline and no sandbox is visible, RunFn returns the last refusal with `mayHaveRun: true`. Check the original operation before starting a new one.

A new machine can be missing from `list` for a moment, and a stopped machine can stay in it for a few seconds. Use the machine's ID to act on it.

## Commands and files

Commands run in a login Bash shell. Relative paths belong to the home directory of the template's user. When the output stream breaks, the result is `RESULT_UNKNOWN`: E2B can reconnect to a process but does not say which output was missed. The adapter then asks E2B to kill the process and never runs the command again. E2B's kill covers the process it started. Children that detach can run until the machine ends.

Output is text. E2B replaces bytes that are not valid UTF-8.

Single-file transfers need `/bin/sh` and GNU `stat`, `mv` and `cp`. Uploads also need `awk` and Linux `/proc/self/fdinfo`. They stage a file privately and move it into place on the same mount. A lost publication acknowledgement reports `RESULT_UNKNOWN`. Downloads stage a copy of the regular file inside the workspace before streaming it, so they need free guest disk space. Both refuse symlinks along the requested path. Processes running as the sandbox user can still change the workspace and staging files during a transfer.

The upload target's parent folder must be readable.

`copyIn` and `copyOut` need `/bin/sh`, GNU `realpath`, `mv` and `tar` in the template. `copyIn` uses `awk` and Linux `/proc/self/fdinfo` to publish on the same mount. Its target must not exist. `copyOut` also needs GNU `find` and an `awk` that handles NUL-separated records.

## Snapshots

Snapshots hold files and memory. They outlive the machine and cost storage until you delete them. A name must not contain `/` or `:`. Creating a snapshot with an existing name replaces what that name points to, so use a new name each time.

## Pause and resume

E2B keeps a paused sandbox for at least one hour, and applies the same retention after a resumed run ends. To stay within the original deadline:

- pausing or resuming needs at least 67 minutes before the deadline, otherwise it is `UNSUPPORTED`;
- a paused machine is deleted about six minutes before the deadline;
- after a resume, renewals stop 65 minutes before the deadline.

The `"hobby"` plan has no pause, because its whole life is one hour.

## Ports

Sandboxes are created without public traffic. A port address needs the sandbox's own traffic token in the `e2b-traffic-access-token` header. E2B returns that token only when a sandbox is created or resumed, so an adapter that attached to a running machine cannot give a port address. A request for a public address is `UNSUPPORTED`.

## Live test

`src/__tests__/live.test.ts` is skipped unless `RUNFN_E2B_LIVE=1` is set. Set `RUNFN_E2B_KEY_FILE` to a file containing the dedicated test key. The test creates at most two sandboxes at a time, each with a five-minute limit.

## Manual live checks (RUN-14)

From the repository root, install from the lockfile and build the manual entry point:

```sh
npm ci --ignore-scripts --workspace @runfn/core --workspace @runfn/e2b --include-workspace-root=false
npm run build --workspace @runfn/core
npm exec --no -- tsc -p runfn/e2b/tsconfig.live.json
export RUNFN_E2B_KEY_FILE=/path/to/dedicated-e2b-key-file
node runfn/e2b/build/live/scripts/live.js
```

The default command runs the checks below in order, with a clear skip for pause on the Hobby setting. Repeat `--only POINT` to select several checks. For all five on an existing Pro or Enterprise account, pass `--plan pro`.

| Point | Arguments | Expected run |
| --- | --- | --- |
| Kill the caller during a command | `--only killed-caller` | One sandbox, about 30 seconds |
| Renew up to the hard deadline | `--only renewals` | One sandbox, about two minutes |
| Round-trip a 50 MiB folder | `--only transfer` | One sandbox, up to 75 seconds of transfer time |
| Check for the key in output, errors and the guest environment | `--only key` | One sandbox, usually a few seconds |
| Pause and resume | `--only pause --plan pro` | One sandbox, five-minute lease, 70-minute hard end. Stopped after verification. |

Expect five starts on Pro or four on Hobby, with one sandbox at a time and roughly 3–6 minutes of wall time. The script refuses more than eight starts, stops on provider failure, and checks each run label for zero machines and zero snapshots before continuing. At 15 minutes it interrupts the active point and runs cleanup. A refused pause or resume fails the run after cleanup. Ctrl-C and SIGTERM run the same cleanup. The account must already have the necessary plan and a spending-limited key.

At the published base template rate of $0.00003025 per second, typical compute is around one cent. Reserving the entire hard lifetime of all five sandboxes gives a conservative estimate of under $0.15, excluding the existing plan subscription. The script reports elapsed time and its estimate for the points actually started. [E2B pricing](https://e2b.dev/pricing)

RUN-16 (Instabox) can reuse the sequential point runner pattern, caller/parent handshake, deadline polling, and captured-output checks. Its provider listing and ownership rules, credential and Vault probes, and process-stop check will use Instabox-specific operations.
