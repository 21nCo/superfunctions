# RunFn

RunFn gives you one interface to start a machine, run commands, copy files and confirm that it has stopped.

RunFn manages the lifecycle of machines through adapters. Applications use the same interface for commands, file transfers and cleanup across adapters.

## Install

```sh
npm install @runfn/core
```

## Quick start

Install the [SSH adapter](https://www.npmjs.com/package/@runfn/ssh) with `npm install @runfn/ssh` or `pnpm add @runfn/ssh`. Use Node.js 20.19 or later and a reachable Linux host with a dedicated SSH login.

On the server's trusted console, run `sudo sshd -T | grep '^hostkey '` to list the configured host key files. If the listing reports `Missing privilege separation directory: /run/sshd`, start SSH on the trusted console with `sudo systemctl start ssh.service` on Debian or Ubuntu (or `sudo systemctl start sshd.service` on distributions such as Fedora and RHEL), then run the listing again. If the running SSH server uses a custom configuration, pass its `-f` and `-o` options to `sshd -T`. Run `ssh-keygen -l -E sha256 -f /path/to/active_host_key.pub` on the `.pub` file beside a key the server uses, or ask the administrator for the fingerprint. Use that independently verified `SHA256:…` value for `RUNFN_SSH_HOST_FINGERPRINT`.

If the configured host key file is already public, fingerprint it directly. If a private host key has no matching `.pub` file, derive and fingerprint its public key on the trusted console with `sudo ssh-keygen -y -f /path/to/active_host_key | ssh-keygen -l -E sha256 -f -`.

Save your connection settings in `runfn-ssh.env` next to the example scripts, replacing the sample values. The port defaults to 22 if omitted.

```dotenv
RUNFN_SSH_HOST=server.example.com
RUNFN_SSH_PORT=2222
RUNFN_SSH_USER=runner
RUNFN_SSH_IDENTITY="/home/alex/.ssh/runfn_ed25519"
RUNFN_SSH_HOST_FINGERPRINT=SHA256:replace-with-verified-fingerprint
```

Use the full path to your local private key. Keep the quotes around the path because Node treats an unquoted `#` as a comment. Node does not expand `~` or `$HOME` in this file. Keep the private key in its own file. Values already set in the terminal win over the file. Keep `runfn-ssh.env` out of version control because it names your server and login.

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

Save this as `quick-start.mjs` next to `ssh-config.mjs` and run `node --env-file=runfn-ssh.env quick-start.mjs`.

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
    if (result.reason !== "exited" || result.exitCode !== 0)
      throw new Error(`Command ${result.reason} (exit code ${result.exitCode ?? "unavailable"}). stderr: ${result.stderr || "(empty)"}`);
    return result.stdout;
  });
  console.log(output);
} finally {
  await adapter.close();
}
```

`machines.use` asks the provider to stop the machine after the callback returns or throws. Adapters are installed and configured separately.

## Machine lifetimes

`maxLifeMs` is the hard limit for the allocation, including time spent paused. `leaseMs` is a shorter renewable deadline, renewed while the caller holds a live handle. Use both so a caller crash still leaves the provider with a deadline. How exactly a provider keeps the hard limit is up to its timers; the adapter's README names any gap. A supported persistent allocation keeps running to its hard deadline without the caller. Charges can continue while the machine exists, according to the provider's plan.

Label machines at creation and use `machines.list({ provider, metadata })` to find those from a run. Use `machines.attach({ provider, id })` to resume managing an existing machine, and `machines.stop({ provider, id })` to confirm cleanup.
A create reply arriving after you stop its allocation by ID can still return a handle whose operations fail at the provider.

## Errors and files

Pass an argument array to run a command directly. The adapter may support a string for a shell command. Each call has a timeout and can receive an abort signal. `RunFnError.code` is stable across adapters. `RESULT_UNKNOWN` means the command may have run. `STOP_FAILED` means the provider did not confirm cleanup. Inspect the machine and its deadline before issuing anything again.

`machine.files.write` and `machine.files.read` transfer bytes using workspace-relative paths. `copyIn` and `copyOut` transfer an entire directory on adapters that support archives. Paths must stay in the workspace and archives must contain ordinary files and directories. `copyOut` refuses a local target that already exists. If another program creates an empty folder at the target at the last moment, the copy can replace that folder on Unix. On Windows, the copy fails and leaves the folder in place. It never replaces a file or a folder with content.

After `HOST_KEY_MISMATCH`, verify the current host fingerprint on the server's trusted console or with its administrator before changing the pin. After `AUTH_FAILED`, check `RUNFN_SSH_USER` and confirm that the server authorizes the public key for `RUNFN_SSH_IDENTITY`.

If SSH refused the connection or did not answer in time, check the host and port in `runfn-ssh.env` (or their terminal overrides) and verify that SSH is running there.

If `systemctl --user show default.target --property=LoadState --value` fails to print `loaded` as the dedicated login, ask the administrator to run `sudo systemctl start "user@$(id -u runner).service"` on the server, replacing `runner` with your SSH login. Rerun the check as the dedicated login and look for `loaded`.

RunFn requires lingering, which keeps the user manager available after a restart. In a signed-in session as the dedicated login, run `loginctl show-user "$(id -u)" -p Linger --value`. If it prints `no`, ask the administrator to run `sudo loginctl enable-linger runner` on the server for your SSH login, then rerun the check and look for `yes`.

Save this as `files.mjs` next to `ssh-config.mjs` and run `node --env-file=runfn-ssh.env files.mjs`. It creates a fresh local directory and prints where the downloaded copies landed.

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

To stop a command while it is running, pass an `AbortController` signal to `exec` and call `abort()`. On the server, check that RunFn's command PATH includes Node.js with `env PATH=/usr/local/bin:/usr/bin:/bin node --version`. Save this as `stop-command.mjs` next to `ssh-config.mjs` and run `node --env-file=runfn-ssh.env stop-command.mjs`. The program waits for the command to produce output before aborting it and prints `aborted`.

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

## Adapter capabilities

Use `run.capabilities(provider)` to check which features an adapter supports. Calling an unavailable capability yields `UNSUPPORTED`.

- `machine.snapshots.create({ name })` captures the filesystem and, where supported, memory. A snapshot stays until you delete it. It may contain application data. Use `run.snapshots.list({ provider, prefix })`, pass the snapshot to `machines.create`, and clean it up with `run.snapshots.delete(snapshot)`.
- `machine.pause()` suspends lease renewal. `machine.resume()` starts renewal again within the existing hard limit. For persistent machines, both preserve a later deadline already confirmed by the provider.
- `machine.extend({ operationId, maxLifeMs })` can only move a persistent machine’s hard deadline later. Reusing an operation ID with the same input applies no change and returns the deadline currently in force. One client can run one pause, resume or extension at a time for a machine. A concurrent change returns `PROVIDER_BUSY`.
- `machine.ports.url(port)` requests a private port address. When it has `headers`, send them with each request; they are credentials, and logging the address leaves them out. Pass `{ public: true }` explicitly to request an open address. Where supported, `machine.ports.forward({ port })` opens a local loopback listener.
- `machine.service.logs()` returns records containing whole lines from one stream, including their newlines. A final line can omit its newline at stream end. If a line exceeds 1,048,576 UTF-16 code units, the adapter cuts it, marks the record `truncated` and discards the rest of that line.

## Write an adapter

Implement `RunFnAdapter` and declare only the capabilities the provider can enforce. A provider must establish a machine's expiry when it creates it, make repeated create requests safe, and confirm a stop or report that it could not. Keep provider credentials in authenticated control requests and expose them through the adapter's internal redaction contract.
Report `persistent: true` on persistent allocations so an attached handle can extend their deadline.

Use `protectAdapterText(secrets)` when an adapter handles provider text before it reaches RunFn. Use `contains` for whole text and `error` for mapped provider errors. Create one `output()` filter per stream and flush with an empty chunk and `true` at the end. The filter withholds possible credential fragments across chunks and rejects unsafe output. `output({ replaceKnown: true })` allows recognized credential spellings to be replaced before delivery.

Use `runAdapterSuite` from `@runfn/core/testing` with a fake provider. It verifies metadata, idempotency and cleanup, as well as supported optional operations. Pass a `serviceLogFixture` with known stdout and stderr to check service log line boundaries and truncation. The same contract can be exercised on a real account through a separately authorized smoke test.

## Packages

| Package | What it provides |
| --- | --- |
| [`@runfn/core`](https://www.npmjs.com/package/@runfn/core) | The RunFn SDK, archive helpers and adapter contract tests |
| [`@runfn/ssh`](https://www.npmjs.com/package/@runfn/ssh) | The SSH adapter for a trusted Linux host |
| [`@runfn/e2b`](https://www.npmjs.com/package/@runfn/e2b) | The E2B sandbox adapter |
| [`@runfn/instabox`](https://www.npmjs.com/package/@runfn/instabox) | The Instabox sandbox adapter |
