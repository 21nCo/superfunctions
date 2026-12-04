# DevFn test support

Test-only helpers shared by the DevFn packages' Vitest suites. Nothing here ships: no
package lists this folder in `files`, and the modules use Node built-ins only, so a
package installed and tested on its own still loads them from the repository checkout.

## Leak guard

`leak-guard.mjs` keeps a test run from leaving processes or temp directories behind.
A DevFn wrapper detaches into its own session, so stopping the test runner's process
group does not stop it. The guard uses run-specific markers, launch records and process listings.

Each package's `vitest.config.ts` loads it as `globalSetup`, and `test/leak-guard.setup.ts`
calls `guardTestFile` as a setup file.

- The run gets its own temp root (`devfn-tests-*` in the original temp folder), and each
  test file a folder inside it. `TMPDIR`, `TMP` and `TEMP` point there, so DevFn and the
  processes it starts create their temp files there too. The names are short because a
  Unix socket path in `TMPDIR` has room for about 103 bytes on macOS.
- A process belongs to a file or run when its command, working directory or environment
  names that folder or a directory registered with `guardDirectory`, when it inherited the
  file's or run's marker variable, or when it descends from the file's worker process or the
  run's own process. A cooperating Node launcher also records the PID and process start
  of a child launched without the scope's marker. This allows cleanup after reparenting
  even when the child has a different working directory and no run temp variables.
  Both the recorded PID and start must match the process listing. The scope's own
  markers, records and ancestry establish ownership, including for a nested run's
  descendants. Only then does it rule out a peer's marker or launch record and
  descendants of either before using a path as evidence. Before accepting descent as
  ownership, the guard checks the starts and parent links again. Equal start ticks
  alone cannot verify descent.
- The launch record is private to the run's temp root and is removed with it on teardown
  or interruption. Vitest and Node subprocesses that inherit the guard preload record
  their launches without changing the child environment. An unreadable process start
  leaves a diagnostic record without a signalable identity. The guard fails the check
  for its own unreadable or incomplete records and reports path-only matches without
  signalling them. Records after a torn append can still establish ownership.
  The guard retries reads of its own launch records before reporting an error and
  checks again during teardown before deleting a store it could not read. A file
  reports records for its token. The run reports malformed lines with no file token.
  Peer runs with the same temp parent can share exact-path exclusions through their
  records. Unreadable or incomplete stores for peers of the same user leave path-only
  matches reportable but unsafe to signal. Roots owned by a different user and
  concurrently removed roots supply no evidence. A peer that uses a different temp
  parent and leaves an unmarked child has no discoverable record. If that child
  names this run's private temp root or a registered directory by an exact path, the
  guard can still attribute it by that path. Independent runs should use disjoint
  registered directories.
  The recorder retries a failed append once and then reports the failure to stderr
  and to teardown in the same process. If a separate launcher cannot write the
  record, stderr is its only diagnostic and the main guard still needs independent
  evidence to identify the child.
  A shared checkout path alone supplies no evidence. An uninstrumented launcher,
  such as a shell or a Node process
  started with a clean environment, can leave a detached descendant with no run marker,
  recorded identity, remaining ancestry or run-specific path. The guard leaves that
  descendant alone. DEV-80 tracks ownership for that case.
- After a test fails or times out, the guard stops the processes that test started, with
  the detached process group each leads, and removes the temp entries it created: the
  test's own `finally` may still be waiting on the call that stalled.
- After a test file's own hooks, the guard fails the file when one of its processes is
  still running or a temp entry remains, lists them, and then stops and removes them.
  A temp folder a test left unreadable gets its owner's permissions back and is listed
  again. One that still cannot be listed fails the file or run as a leftover; it never
  reads as empty.
- When the run ends it does the same for the whole run (and, with
  `DEVFN_REAL_COMPOSE=1`, for Compose containers whose project directory is in the run's
  temp root), and fails the run.
- One function, `classifyValue`, decides whether a
  value names a path under a root, for every check: a command, environment or working
  directory names a path under a root only through a complete path value equal to the root
  or starting with `root/`. A `file:` URL is read as Node reads it, percent-decoding included,
  so `file://<root>/%2e%2e/x` is not under the root; one Node cannot decode is reported but
  never signalled. A `..` is read both as the system resolves it (through a symbolic link it
  goes up from the link's target) and as written (as Node resolves a script): the value is
  under the root when both readings are, so `<root>/../x` is not, and when only one is, as
  with `<root>/link/../x` for a link out of the root or `<root>/missing/../x`, it is reported
  but never signalled on its own. On Linux,
  `/proc` keeps each argument and variable whole, NUL-separated, so a value is a whole
  argument (after a `KEY=` or `--option=` prefix) or a whole variable's
  value; only a variable known to hold a list (`PATH`, `NODE_PATH`, `LD_LIBRARY_PATH`...) is split at
  `:`. An argument `<root>:x` or `<root> x` is never under the root there. On macOS, the
  `ps` listing joins arguments with spaces and cannot show where one with a space, quote or
  `:` in it starts or ends (`node /x <root>/y` may be one argument `/x <root>/y`), whether or
  not such a path exists. So there a process whose only link to the run is a path in its
  command or environment fails the run and is listed, but is never signalled: the guard
  signals it only with independent evidence such as a matching launch record, marker,
  working directory or descent from a verified parent. Shell punctuation such as `;`,
  `,`, `(`, `&`, `|` or `<`, like `-`, `.`, `[` or a non-ASCII letter, can be part of a
  file name, so `/x/repo;other` is not under `/x/repo`. A process a shell started that way
  is still attributed by its marker, working directory or parent. The same rule decides
  which processes the guard owns and may signal.
- When the run is interrupted (Ctrl-C, or turbo cancelling the task after a sibling
  failed), it stops what the run started, including processes running from directories
  registered with `guardDirectory`, and removes those directories and the temp root as the
  process exits. It lists everything the run's check would, including processes it can
  only report, from the same classification of one process listing, and
  fails the run even when it exits with success. This stays armed until the run's teardown
  has finished, so a run interrupted while the teardown waits for leftovers still cleans up
  and reports them.
- Before failing a file or the run, the guard gives every process it found, those it can
  only report as well as those it would stop, the same short while to exit by itself, and
  reports what it cannot stop from one listing taken once stopping is done. A process of
  its own that appears in that listing is stopped and listed too. When listing processes
  fails after a listing has found some, the guard keeps what that listing found (less those
  that have since exited), stops what it owns, lists the rest and fails the file or run: a
  failed listing never reads as the processes having exited.
- The run lists a folder the guard made for a test file (recorded in the run's root) by its
  contents; any other entry in the root, whatever its name, is listed itself.
- A temp root or file folder the guard cannot remove fails the run, or the file, and is
  named, like any other leftover.
- Stopping sends SIGTERM, then SIGKILL to each process and to the process group it leads.
  Immediately before every signal, on every path (a file's or run's stop, the stop after a
  failed or timed-out test, a test's temp-directory cleanup and the exit cleanup), the guard
  reads that process's own start (`/proc/<pid>/stat` on Linux, `ps -o lstart` on macOS) and
  signals it only when it still runs, is not a zombie and started exactly when the listing
  read: a different start means the ID names a later process, which is never signalled, nor
  is its group. One whose start cannot be read is not signalled; it is listed and fails the
  file or run. Before sending SIGTERM to a group, the guard records which processes are in
  it, and signals it only if its leader is still itself after that; SIGKILL goes to the group
  of a leader still itself at once, ending all of it together. Once the leader has exited,
  a read of its group is taken only while a read of the leader right after it still shows
  it exited (a read of the leader that fails is made again, up to three times in all), and
  its group is signalled only while it holds a process the guard recorded in it so, and a
  read of that process's own, just before the signal, shows it is still that process and
  still in the group. Nothing else, such as when a process started, links it to the leader:
  a process the leader started after the guard last read its group, such as one its SIGTERM
  handler starts, is listed and fails the file or run, but is never signalled. So are the
  other processes in the group, and whatever the stop after a failed test leaves running.
  A group that cannot be read in full (a process's `/proc` stat fails for any reason but
  that it has exited, or a stat or `ps` line is not well formed; a `ps` state of `?`, for a
  process caught as it starts or exits, is well formed) is not taken for all of it:
  its leader is read first, and while that leader has exited the group is read again before
  the guard gives up on it, and only a complete read that shows no process left in it clears
  it; once the leader's ID names another process, the group may be another one, so only what
  earlier reads found stays listed. One invariant holds every process the guard has found
  (listed, read in a group, recorded in it or left by a stop), keyed by its ID and start, in
  the scope's registry until a complete, well-formed read shows it has exited or that its ID
  names another process: a read that fails, is partial or is not well formed only keeps or
  adds. That holds from one round to the next, from the stop after a failed test to the
  file's check, and into the exit cleanup of a run interrupted during its teardown, and it
  holds whether or not a signal to its group was sent or took effect: a process that
  survives one is listed and fails the file or run. A start that cannot be read is read again, up to three
  rounds in a row, before the guard gives up on it. The guard then lists the scope's processes again
  and kills what is left, until nothing is, 10 seconds have passed, or three rounds in a row
  signal nothing and the same processes remain; anything still running fails the run or the file.

A directory a test creates outside the temp folder, such as one under the package's
`node_modules/.cache`, is added to the file's guard with `guardDirectory(directory)` before
the test starts anything there. The registration is also recorded in the run's root, so
the run's own check and its interrupt cleanup cover it.

## Machine-wide locks

Fixtures in different files, packages and runs that share a fixed resource, such as
Caddy's admin port `127.0.0.1:2019`, lock it with `caddyAdminLockPath()` or
`machineLockPath(name)` from `shared-locks.mjs`. These name a lock in the temp folder the
outermost run started with, not the per-file `TMPDIR`, so every file contends on the same
lock. Call them in the process that takes the lock, before taking it.

Naming a lock also records it in the run's root, since the lock lives outside it. When the
run is interrupted, or ends, after stopping its own processes the guard removes each such
lock (and any `<lock>.released.*` copy withFileLock left) whose `owner.json` names a process
that named that lock in this run, took it after doing so and is now gone, and lists it as a
leftover. Otherwise a killed holder's lock would block every later run until it is old
enough to recover. A lock held by another run's process, or by a process still running, is
never touched.

withFileLock (`@devfn/ports`) lets any waiter take over a dead holder's lock once it is
`staleMs` old, replacing its `owner.json` in place, and keeps other takers out only through
its takeover markers (`owner.takeover.<record hash>.<generation>`, see `recoverLock` in
`devfn/ports/src/lock.ts`). The guard follows the same protocol: it links the record's next
marker itself, passing a generation only when its taker is dead, and while holding it moves
the lock aside only if `owner.json` still shows the dead holder's record. A waiter can then
neither take the lock over nor be moved away mid-takeover, whatever the lock's age. A lock
another live process holds a marker for is left in place and listed, so the run fails. The
guard's marker carries its birth signature, as withFileLock's records do, so a guard killed
while holding it never blocks a waiter, even once its process ID is reused.

The guard lists processes with `/proc` on Linux and `ps` and `lsof` on macOS. On other
platforms it checks only temp entries, and says so.

## Temp directories

`temporaryDirectories(afterEach)` returns a function that creates a temp directory and
removes it after each test, first stopping any process still running from it. Use it for
a directory a test creates, so a failing or timed-out test cleans up as well.

```ts
import { afterEach } from "vitest";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";

const tempDir = temporaryDirectories(afterEach);

it("starts a runtime", async () => {
  const root = tempDir("devfn-example-");
  // …
});
```

`devfn/testing/test/leak-guard.test.ts` runs small guarded projects that leak on purpose
and checks that they fail and clean up their own leaks. It also checks that unmarked
orphans that only name the checkout stay running until the fixture cleans them up.

Each guarded package's `turbo.json` adds this folder to its `test` inputs, so a change here
reruns the packages' tests instead of replaying cached results.
