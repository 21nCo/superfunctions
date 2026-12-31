# RunFn core

RunFn manages the lifecycle of machines through adapters. Applications use the same interface for commands, file transfers and cleanup across adapters.

## Install

```sh
npm install @runfn/core
```

## Quick start

<!-- region:usage -->
Install the [SSH adapter](../ssh/README.md) with `npm install @runfn/ssh`. Use Node.js 20.19 or later and a reachable Linux host with a dedicated SSH login.

Set `RUNFN_SSH_HOST` to the hostname or IP address, `RUNFN_SSH_PORT` to the port if it differs from 22, `RUNFN_SSH_USER` to your login, and `RUNFN_SSH_IDENTITY` to the absolute path of the local SSH private key. Keep that file private. Set `RUNFN_SSH_HOST_FINGERPRINT` to the independently verified `SHA256:…` fingerprint. On the server's trusted console, run `ssh-keygen -l -E sha256 -f /etc/ssh/ssh_host_ed25519_key.pub` for its Ed25519 host key, or ask the server administrator for the fingerprint of the host key it uses.

Save this as `ssh-config.mjs` and reuse it in each example.

<!-- example:ssh-config.mjs -->
```js
/** @param {string} name */
function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name}.`);
  return value;
}

export function sshConfig() {
  const port = Number(process.env.RUNFN_SSH_PORT?.trim() || "22");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Set RUNFN_SSH_PORT to a port from 1 to 65535.");
  }
  const hostKey = required("RUNFN_SSH_HOST_FINGERPRINT");
  if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(hostKey)) {
    throw new Error("Set RUNFN_SSH_HOST_FINGERPRINT to a verified SHA-256 fingerprint.");
  }
  return {
    host: required("RUNFN_SSH_HOST"),
    port,
    user: required("RUNFN_SSH_USER"),
    hostKey,
    identity: { file: required("RUNFN_SSH_IDENTITY") },
  };
}
```

Save this as `quick-start.mjs` next to `ssh-config.mjs` and run `node quick-start.mjs`.

<!-- example:quick-start.mjs -->
```js
import { runfn } from "@runfn/core";
import { ssh } from "@runfn/ssh";
import { sshConfig } from "./ssh-config.mjs";

const adapter = await ssh({ ...sshConfig(), mode: "folder", isolation: "none" });
try {
  const run = runfn({ providers: [adapter] });
  const output = await run.machines.use({
    provider: "ssh",
    maxLifeMs: 120_000,
    leaseMs: 60_000,
  }, async (machine) => {
    const result = await machine.exec(["printf", "%s", "Hello from RunFn"], { timeoutMs: 5_000 });
    if (result.reason !== "exited" || result.exitCode !== 0) throw new Error("The command did not complete successfully.");
    return result.stdout;
  });
  console.log(output);
} finally {
  await adapter.close();
}
```

`machines.use` asks the provider to stop the machine after the callback returns or throws. Adapters are installed and configured separately.
<!-- endregion:usage -->

## Machine lifetimes

<!-- region:lifetime -->
`maxLifeMs` is the hard limit for the allocation, including time spent paused. `leaseMs` is a shorter renewable deadline, renewed while the caller holds a live handle. Use both so a caller crash still leaves the provider with a deadline. How exactly a provider keeps the hard limit is up to its timers; the adapter's README names any gap. A supported persistent allocation keeps running to its hard deadline without the caller. Charges can continue while the machine exists, according to the provider's plan.

Label machines at creation and use `machines.list({ provider, metadata })` to find those from a run. Use `machines.attach({ provider, id })` to resume managing an existing machine, and `machines.stop({ provider, id })` to confirm cleanup.
A create reply arriving after you stop its allocation by ID can still return a handle whose operations fail at the provider.
<!-- endregion:lifetime -->

## Errors and files

<!-- region:operations -->
Pass an argument array to run a command directly. The adapter may support a string for a shell command. Each call has a timeout and can receive an abort signal. `RunFnError.code` is stable across adapters. `RESULT_UNKNOWN` means the command may have run. `STOP_FAILED` means the provider did not confirm cleanup. Inspect the machine and its deadline before issuing anything again.

`machine.files.write` and `machine.files.read` transfer bytes using workspace-relative paths. `copyIn` and `copyOut` transfer an entire directory on adapters that support archives. Paths must stay in the workspace and archives must contain ordinary files and directories. `copyOut` refuses a local target that already exists. If another program creates an empty folder at the target at the last moment, the copy can replace that folder on Unix. On Windows, the copy fails and leaves the folder in place. It never replaces a file or a folder with content.

After `HOST_KEY_MISMATCH`, verify the current host fingerprint on the server's trusted console or with its administrator before changing the pin. After `AUTH_FAILED`, check `RUNFN_SSH_USER` and confirm that the server authorizes the public key for `RUNFN_SSH_IDENTITY`.

Save this as `files.mjs` next to `ssh-config.mjs` and run `node files.mjs`. It creates a fresh local directory and prints where the downloaded copies landed.

<!-- example:files.mjs -->
```js
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { runfn } from "@runfn/core";
import { ssh } from "@runfn/ssh";
import { sshConfig } from "./ssh-config.mjs";

const local = await mkdtemp(join(tmpdir(), "runfn-files-"));
const source = join(local, "source");
await mkdir(source);
await writeFile(join(source, "note.txt"), "Hello from RunFn\n");

const adapter = await ssh({ ...sshConfig(), mode: "folder", isolation: "none" });
try {
  const run = runfn({ providers: [adapter] });
  await run.machines.use({ provider: "ssh", maxLifeMs: 120_000, leaseMs: 60_000 }, async (machine) => {
    await machine.files.write("note.txt", await readFile(join(source, "note.txt")));
    const bytes = await machine.files.read("note.txt");
    await pipeline(bytes, createWriteStream(join(local, "note-back.txt")));

    await machine.files.copyIn(source, "remote-folder"); // local source, remote target
    await machine.files.copyOut("remote-folder", join(local, "folder-back")); // remote source, new local target
  });
  console.log(local);
} finally {
  await adapter.close();
}
```

To stop a command while it is running, pass an `AbortController` signal to `exec` and call `abort()`. On the server, check that RunFn's command PATH includes Node.js with `env PATH=/usr/local/bin:/usr/bin:/bin node --version`. Save this as `stop-command.mjs` next to `ssh-config.mjs` and run `node stop-command.mjs`. The program waits for the command to produce output before aborting it and prints `aborted`.

<!-- example:stop-command.mjs -->
```js
import { runfn } from "@runfn/core";
import { ssh } from "@runfn/ssh";
import { sshConfig } from "./ssh-config.mjs";

const adapter = await ssh({ ...sshConfig(), mode: "folder", isolation: "none" });
try {
  const run = runfn({ providers: [adapter] });
  await run.machines.use({ provider: "ssh", maxLifeMs: 120_000, leaseMs: 60_000 }, async (machine) => {
    const controller = new AbortController();
    const result = await machine.exec(
      ["node", "-e", "console.log('started'); setTimeout(() => {}, 60_000)"],
      { timeoutMs: 15_000, signal: controller.signal, onStdout: () => controller.abort() },
    );
    console.log(result.reason);
  });
} finally {
  await adapter.close();
}
```
<!-- endregion:operations -->

## Adapter capabilities

<!-- region:capabilities -->
Use `run.capabilities(provider)` to check which features an adapter supports. Calling an unavailable capability yields `UNSUPPORTED`.

- `machine.snapshots.create({ name })` captures the filesystem and, where supported, memory. A snapshot stays until you delete it. It may contain application data. Use `run.snapshots.list({ provider, prefix })`, pass the snapshot to `machines.create`, and clean it up with `run.snapshots.delete(snapshot)`.
- `machine.pause()` suspends lease renewal. `machine.resume()` starts renewal again within the existing hard limit. For persistent machines, both preserve a later deadline already confirmed by the provider.
- `machine.extend({ operationId, maxLifeMs })` can only move a persistent machine’s hard deadline later. Reusing an operation ID with the same input applies no change and returns the deadline currently in force. One client can run one pause, resume or extension at a time for a machine. A concurrent change returns `PROVIDER_BUSY`.
- `machine.ports.url(port)` requests a private port address. When it has `headers`, send them with each request; they are credentials, and logging the address leaves them out. Pass `{ public: true }` explicitly to request an open address. Where supported, `machine.ports.forward({ port })` opens a local loopback listener.
- `machine.service.logs()` returns records containing whole lines from one stream, including their newlines. A final line can omit its newline at stream end. If a line exceeds 1,048,576 UTF-16 code units, the adapter cuts it, marks the record `truncated` and discards the rest of that line.
<!-- endregion:capabilities -->

## Write an adapter

Implement `RunFnAdapter` and declare only the capabilities the provider can enforce. A provider must establish a machine's expiry when it creates it, make repeated create requests safe, and confirm a stop or report that it could not. Keep provider credentials in authenticated control requests and expose them through the adapter's internal redaction contract.
Report `persistent: true` on persistent allocations so an attached handle can extend their deadline.

Use `protectAdapterText(secrets)` when an adapter handles provider text before it reaches RunFn. Use `contains` for whole text and `error` for mapped provider errors. Create one `output()` filter per stream and flush with an empty chunk and `true` at the end. The filter withholds possible credential fragments across chunks and rejects unsafe output. `output({ replaceKnown: true })` allows recognized credential spellings to be replaced before delivery.

Use `runAdapterSuite` from `@runfn/core/testing` with a fake provider. It verifies metadata, idempotency and cleanup, as well as supported optional operations. Pass a `serviceLogFixture` with known stdout and stderr to check service log line boundaries and truncation. The same contract can be exercised on a real account through a separately authorized smoke test.
