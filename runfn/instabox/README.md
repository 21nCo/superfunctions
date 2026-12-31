# @runfn/instabox

RunFn adapter for Instabox on Node.js 20.19 or later.

Install with `npm install @runfn/core @runfn/instabox`. On Linux or macOS, prepare a file for your API key.

```sh
mkdir -p "$HOME/.config/runfn"
(umask 077; touch "$HOME/.config/runfn/instabox-api-key")
chmod 600 "$HOME/.config/runfn/instabox-api-key"
```

Open that file in a trusted editor and save the key as its only line. Alternatively, have your secret manager inject `INSTABOX_API_KEY` into the Node process environment. The program keeps the key in memory and prints the command output.

Save this as `hello-instabox.mjs` and run `node hello-instabox.mjs`.

<!-- example:hello-instabox.mjs -->
```js
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { runfn } from "@runfn/core";
import { instabox } from "@runfn/instabox";

const keyPath = join(homedir(), ".config", "runfn", "instabox-api-key");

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

const apiKey = process.env.INSTABOX_API_KEY?.trim() || await readKeyFile();
if (!apiKey) throw new Error(`The API key file ${keyPath} is empty.`);
const run = runfn({ providers: [instabox({ apiKey })] });
await run.machines.use(
  { provider: "instabox", maxLifeMs: 120_000, leaseMs: 120_000 },
  async (machine) => {
    const result = await machine.exec(["printf", "%s", "hello"], { timeoutMs: 10_000 });
    if (result.reason !== "exited" || result.exitCode !== 0) throw new Error("The command did not complete successfully.");
    console.log(result.stdout);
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

Exec streams output for up to 600,000 ms and requires a terminal exit event. Instabox ends the command if its caller disconnects after sending it. The machine is scheduled for deletion when its lease expires. An in-flight lifecycle operation can delay deletion. When cancellation leaves the exit unconfirmed, RunFn verifies the sandbox's deletion.
