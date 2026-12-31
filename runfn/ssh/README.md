# RunFn SSH

`@runfn/ssh` places a RunFn machine in a private workspace under a dedicated Linux login. It uses OpenSSH and a lingering systemd user manager. The folder mode runs trusted programs under that login. It has no sandbox boundary between programs under the same account.

```ts
import { runfn } from "@runfn/core";
import { ssh } from "@runfn/ssh";

const adapter = await ssh({
  host: "preview.example.test",
  user: "preview",
  hostKey: approvedHostFingerprint,
  identity: { file: approvedLocalIdentityFile },
  mode: "folder",
  isolation: "none",
});
const run = runfn({ providers: [adapter] });
const machine = await run.machines.create({
  provider: "ssh",
  operationId: "example-preview-start",
  lifetime: "persistent",
  maxLifeMs: 30 * 60_000,
});

// The host reserves a loopback port for the application.
const port = Number(machine.metadata?.runfnPort);
await machine.files.copyIn("./app", "app");
await machine.service?.apply({
  operationId: "example-preview-launch",
  generation: 1,
  argv: ["node", "server.mjs"],
  cwd: "app",
  env: { PORT: String(port) },
  port,
});
```

The example copies a local `app` directory containing `server.mjs`. The application should listen on `127.0.0.1` and use the reserved port. After the service reports it is running, `machine.ports?.forward({ port })` creates a private local listener. Close the listener when finished. Call `machine.stop()` to stop and remove the allocation. Closing the adapter releases its local SSH configuration.

Supply the verified SHA-256 fingerprint or explicitly trusted `known_hosts` lines and either a local identity file or an explicit agent socket. The host requires Node 20.19 or later, cgroup v2, a lingering user manager and `flock`. The client requires OpenSSH 8.5 or later.

By default `ssh` and `ssh-keyscan` are looked up by name in the `PATH` of your process. Set `sshPath` and `sshKeyscanPath` to absolute paths to name the local programs, and `searchPath` to a `PATH` value made only of absolute folders to choose what both programs and their helpers get. Each setting works on its own, and RunFn does not check who owns the files or can change them.

The expiry guard retries when it cannot read the supervisor journal. A leased or fixed-end allocation is still stopped at its recorded hard deadline. For a persistent allocation, the journal may hold a later applied extension, so the guard keeps retrying until it can verify the deadline. If the journal stays unreadable, confirm cleanup with `adapter.stopByOperation(operationId)`.

A machine whose stop is unconfirmed stays listed until teardown completes, and you can stop it again or let the host finish it.

Workspace apply checks each tracked file immediately before replacing or deleting it, so pause host-side edits during apply to avoid a save landing between the check and the filesystem change.

Workspace apply, archive rollback and stop refuse changed or unverifiable directory identities and leave the affected files in place.
