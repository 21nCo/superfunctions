# RunFn SSH

`@runfn/ssh` places a RunFn machine in a private workspace under a dedicated Linux login. It uses OpenSSH and a lingering systemd user manager. The folder mode runs trusted programs under that login. It has no sandbox boundary between programs under the same account.

RunFn SSH 0.0.1 can stop a healthy app if another user's program listens on the same port at a different IPv4 address. This can happen on E2B machines that mirror loopback ports to another address. When Devroll retried the failed launch, the app stopped and started again about every two seconds.

Update to `@runfn/ssh@0.0.2`, then create a fresh allocation to use the fix. Existing allocations keep the supervisor from their original version. Save any files you need before stopping an old allocation. The SSH adapter still uses `@runfn/core@0.0.1`.

## Connect

Use Node.js 20.19 or later and OpenSSH 8.5 or later on your computer. Install the SDK and the SSH adapter with `npm install @runfn/core @runfn/ssh`.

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

The adapter also accepts explicitly trusted `known_hosts` lines and can use an explicit agent socket. After `HOST_KEY_MISMATCH`, verify the current host fingerprint on the server's trusted console or with its administrator before changing the pin. After `AUTH_FAILED`, check `RUNFN_SSH_USER` and confirm that the server authorizes the public key for `RUNFN_SSH_IDENTITY`.

If SSH refused the connection or did not answer in time, check the host and port in `runfn-ssh.env` (or their terminal overrides) and verify that SSH is running there.

## Check the server

Run these commands on the Linux server as the dedicated SSH login. RunFn names the prerequisite it could not verify with the `UNSUPPORTED` code.

| Requirement | Check |
| --- | --- |
| Node.js 20.19 or later on the SSH login's PATH | `node --version` |
| cgroup v2 | `if test -r /sys/fs/cgroup/cgroup.controllers; then echo "cgroup v2 available"; else echo "no cgroup v2"; false; fi` |
| Lingering enabled for the login | In a signed-in session, `loginctl show-user "$(id -u)" -p Linger --value` should print `yes`. |
| systemd user manager available | `systemctl --user show default.target --property=LoadState --value` should print `loaded`. |
| `flock` available | `flock --version` |

If `systemctl --user show default.target --property=LoadState --value` fails to print `loaded` as the dedicated login, ask the administrator to run `sudo systemctl start "user@$(id -u runner).service"` on the server, replacing `runner` with your SSH login. Rerun the check as the dedicated login and look for `loaded`.

RunFn requires lingering, which keeps the user manager available after a restart. In a signed-in session as the dedicated login, run `loginctl show-user "$(id -u)" -p Linger --value`. If it prints `no`, ask the administrator to run `sudo loginctl enable-linger runner` on the server for your SSH login, then rerun the check and look for `yes`.

Commands and services start with `PATH=/usr/local/bin:/usr/bin:/bin`. Run `env PATH=/usr/local/bin:/usr/bin:/bin node --version` on the server to check that the examples can find Node.js there.

## Run one command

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

`machines.use` asks the provider to stop the machine after the callback returns or throws.

## Start a lasting service

Create an `app` directory next to `ssh-config.mjs` and save this as `app/server.mjs`.

<!-- example:app/server.mjs -->
```js
import { createServer } from "node:http";

createServer((_request, response) => {
  response.end("job is running\n");
}).listen(Number(process.env.PORT), "127.0.0.1");
```

Save this as `service.mjs` next to `ssh-config.mjs` and run `node --env-file=runfn-ssh.env service.mjs`. It copies the app, waits for the service to listen, and fetches it through a private forward.

<!-- example:service.mjs -->
```js
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runfn } from "@runfn/core";
import { ssh } from "@runfn/ssh";
import { sshConfig } from "./ssh-config.mjs";

const adapter = await ssh({ ...sshConfig(), mode: "folder", isolation: "none" });
try {
  const run = runfn({ providers: [adapter] });
  const machine = await run.machines.create({
    provider: "ssh",
    lifetime: "persistent",
    maxLifeMs: 30 * 60_000,
    metadata: { demo: "runfn-service" },
  });
  try {
    const { service, ports } = machine;
    if (!service || !ports?.forward) throw new Error("This adapter needs service and forward support.");
    const port = Number(machine.metadata?.runfnPort);
    const generation = 1;
    await machine.files.copyIn(fileURLToPath(new URL("./app", import.meta.url)), "app");
    await service.apply({
      operationId: "example-preview-launch",
      generation,
      argv: ["node", "server.mjs"],
      cwd: "app",
      env: { PORT: String(port) },
      port,
    });

    const readiness = new AbortController();
    try {
      await Promise.race([
        (async () => {
          for (;;) {
            readiness.signal.throwIfAborted();
            const status = await service.status();
            if (status.generation === generation && status.state === "running") return;
            if (status.generation === generation && status.state === "failed") {
              throw new Error("Service failed to start.");
            }
            await delay(250, undefined, { signal: readiness.signal });
          }
        })(),
        delay(30_000, undefined, { signal: readiness.signal }).then(() => {
          throw new Error("Service was not ready after 30 seconds.");
        }),
      ]);
    } finally {
      readiness.abort();
    }

    const forward = await ports.forward({ port });
    try {
      const response = await fetch(`http://${forward.host}:${forward.port}`, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) throw new Error(`The service returned HTTP ${response.status}.`);
      console.log(await response.text());
      console.log(`Machine ID: ${machine.id}`);
    } finally {
      await forward.close();
    }
  } catch (error) {
    try {
      for await (const line of machine.service?.logs({ signal: AbortSignal.timeout(5_000) }) ?? []) {
        process.stderr.write(line.text);
      }
    } catch {
      console.error("Could not read service logs.");
    }
    try {
      await machine.stop();
    } catch (stopError) {
      throw new AggregateError([error, stopError], `Could not confirm cleanup for machine ${machine.id}.`);
    }
    throw error;
  }
} finally {
  await adapter.close();
}
```

`idle` and `starting` can appear before `running`. On failure or a readiness timeout, the example looks for service logs and attempts to stop the allocation. If cleanup is unconfirmed, use the reported machine ID to retry the stop. Check that the app starts and listens on `127.0.0.1` at the assigned `PORT` before running the script again.

After a successful run, the allocation stays up to its hard deadline. From another process, use the same connection settings and `run.machines.attach({ provider: "ssh", id })` to reconnect, or find it with `run.machines.list({ provider: "ssh", metadata: { demo: "runfn-service" } })`. When finished, call `run.machines.stop({ provider: "ssh", id })` with the printed ID.

By default `ssh` and `ssh-keyscan` are looked up by name in the `PATH` of your process. Set `sshPath` and `sshKeyscanPath` to absolute paths to name the local programs, and `searchPath` to a `PATH` value made only of absolute folders to choose what both programs and their helpers get. Each setting works on its own, and RunFn does not check who owns the files or can change them.

The expiry guard retries when it cannot read the supervisor journal. A leased or fixed-end allocation is still stopped at its recorded hard deadline. For a persistent allocation, the journal may hold a later applied extension, so the guard keeps retrying until it can verify the deadline. If the journal stays unreadable, confirm cleanup with `adapter.stopByOperation(operationId)`.

A machine whose stop is unconfirmed stays listed until teardown completes, and you can stop it again or let the host finish it.

Workspace apply checks each tracked file immediately before replacing or deleting it, so pause host-side edits during apply to avoid a save landing between the check and the filesystem change.

Workspace apply, archive rollback and stop refuse changed or unverifiable directory identities and leave the affected files in place.
