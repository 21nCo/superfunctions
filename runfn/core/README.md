# RunFn core

RunFn manages the lifecycle of machines through adapters. Applications use the same interface for commands, file transfers and cleanup across adapters.

## Install

```sh
npm install @runfn/core
```

## Quick start

<!-- region:usage -->
Install the [SSH adapter](../ssh/README.md) with `npm install @runfn/ssh`. You need a reachable Linux host, a dedicated SSH login and its matching local SSH identity, and an independently verified host fingerprint.

```js
import { runfn } from "@runfn/core";
import { ssh } from "@runfn/ssh";

const adapter = await ssh({
  host: process.env.RUNFN_SSH_HOST,
  user: process.env.RUNFN_SSH_USER,
  hostKey: process.env.RUNFN_SSH_HOST_FINGERPRINT,
  identity: { file: process.env.RUNFN_SSH_IDENTITY },
  mode: "folder",
  isolation: "none",
});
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
