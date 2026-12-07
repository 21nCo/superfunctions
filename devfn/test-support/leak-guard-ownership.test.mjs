import assert from "node:assert/strict";
import test from "node:test";

import { attributeProcesses, classifyProcessSnapshot, parseLaunchRecords, unresolvedLaunchNotes, FILE_MARKER, RUN_MARKER } from "./leak-guard.mjs";

const run = "test-run";
const file = "test-file";
const snapshot = (pid, started, extra) => ({
  pid: 9_000_000 + pid, ppid: 1, pgid: 9_000_000 + pid, started, command: "node /checkout/fixture.mjs",
  environment: "", cwd: "/checkout", ...extra,
});
const line = (record) => "\n" + JSON.stringify({ run, file, ...record }) + "\n";

test("the current identity of an exact-environment orphan links it to its run", () => {
  const owned = snapshot(201, 1200, {
    separated: true, environment: "HOME=/external\0PATH=/bin\0NGROK_AUTHTOKEN=test-ngrok-token\0",
  });
  const descendant = snapshot(202, 1250, { ppid: owned.pid });
  const foreign = snapshot(203, 1200);
  const otherRun = snapshot(204, 1201, { environment: `${RUN_MARKER}=other-run`, cwd: "/run-a" });
  const otherLaunch = snapshot(208, 1202, { cwd: "/run-a" });
  const replacement = snapshot(205, 1300);
  const records = line(owned) + line({ ...foreign, run: "other-run" }) +
    line({ ...replacement, started: 1299 });
  const processes = [owned, descendant, foreign, otherRun, otherLaunch, replacement];

  const result = attributeProcesses(processes, {
    roots: ["/run-a"], run, launches: parseLaunchRecords(records, run).records,
    activePeer: (marker) => marker === `${RUN_MARKER}=other-run`,
    otherLaunches: () => parseLaunchRecords(line({ ...otherLaunch, run: "other-run" })).records,
  });
  assert.deepEqual(result.owned.map(({ pid }) => pid), [owned.pid, descendant.pid]);
  assert.equal(result.ambiguous.length, 0);
});

test("a peer marker alone cannot hide a process naming the run root", () => {
  const marker = `${RUN_MARKER}=other-run`;
  const peer = snapshot(209, 1201, {
    environment: `${marker} ${FILE_MARKER}=peer-file`, cwd: "/run-a",
  });
  const scope = { roots: ["/run-a"], run, file };
  assert.deepEqual(attributeProcesses([peer], scope), { owned: [], ambiguous: [peer] });
  assert.deepEqual(attributeProcesses([peer], {
    ...scope, activePeer: (candidate) => candidate === marker,
  }), { owned: [], ambiguous: [] });
});

test("file attribution requires a matching file record and Darwin start", () => {
  const owned = snapshot(211, "darwin-utc:Fri Dec 4 10:00:00 2026");
  const otherFile = snapshot(212, owned.started);
  const replacement = snapshot(213, "darwin-utc:Fri Dec 4 10:00:01 2026");
  const olderChild = snapshot(214, "darwin-utc:Fri Dec 4 09:59:59 2026", { ppid: owned.pid });
  const records = line(owned) + line({ ...otherFile, file: "other-file" }) +
    line({ ...replacement, started: owned.started });

  assert.deepEqual(attributeProcesses([owned, otherFile, replacement, olderChild], {
    roots: [], run, launches: parseLaunchRecords(records, run, file).records,
  }), { owned: [owned], ambiguous: [] });

  const invalid = parseLaunchRecords(line({ ...owned, started: "darwin-utc:unknown" }), run, file);
  assert.equal(invalid.records.size, 0);
  assert.equal(invalid.notes.size, 1);
});

test("the scope's links beat peer evidence, and a peer launch tree beats path hints", () => {
  const parent = snapshot(221, 1200);
  const peerMarker = `${RUN_MARKER}=other-run`;
  const directChild = snapshot(222, 1201, { ppid: parent.pid, environment: peerMarker, cwd: "/run-a" });
  const ownLaunch = snapshot(223, 1202, { environment: peerMarker });
  const launchChild = snapshot(224, 1203, { ppid: ownLaunch.pid, environment: peerMarker });
  const marker = `${FILE_MARKER}=${file}`;
  const marked = snapshot(225, 1204, { environment: `${peerMarker} ${marker}` });
  const peerLaunch = snapshot(226, 1205);
  const peerChild = snapshot(227, 1206, { ppid: peerLaunch.pid, cwd: "/run-a" });
  const peerMarked = snapshot(228, 1207, { environment: peerMarker });
  const peerMarkedChild = snapshot(229, 1208, { ppid: peerMarked.pid, cwd: "/run-a" });
  const olderChild = snapshot(230, 1199, { ppid: ownLaunch.pid });
  const signals = [directChild, ownLaunch, launchChild, marked];
  const processes = [parent, ...signals, peerLaunch, peerChild, peerMarked, peerMarkedChild, olderChild];
  const scope = {
    roots: ["/run-a"], run, marker, parent: parent.pid, launches: parseLaunchRecords(line(ownLaunch), run).records,
    activePeer: (candidate) => candidate === peerMarker,
    otherLaunches: () => parseLaunchRecords(line({ ...peerLaunch, run: "other-run" })).records,
  };

  assert.deepEqual(attributeProcesses(processes, scope), { owned: signals, ambiguous: [] });
  assert.deepEqual(attributeProcesses(processes, { ...scope, onlyNamedPaths: true }), { owned: [directChild], ambiguous: [] });
  assert.deepEqual(attributeProcesses(processes, {
    ...scope,
    readAncestry: () => new Map(processes.map((entry) => [
      entry.pid, entry === peerLaunch ? { ...entry, started: peerChild.started + 1 } : entry,
    ])),
  }), { owned: signals, ambiguous: [peerChild] });
});

test("unverified and torn launches fail attribution without hiding a subsequent verified launch", () => {
  const unverified = snapshot(241, 1200, { cwd: "/run-a" });
  const torn = snapshot(242, 1201);
  const verified = snapshot(243, 1202);
  const text = line({ ...unverified, unverified: true }) + line(torn).slice(0, -3) + line(verified);
  const { records, notes } = parseLaunchRecords(text, run);

  assert.equal(records.size, 1);
  assert.match([...notes].join("\n"), new RegExp(`Could not verify the start of launched process ${unverified.pid}`));
  assert.match([...notes].join("\n"), /incomplete or malformed launch record/);
  assert.deepEqual(attributeProcesses([unverified, torn, verified], {
    roots: ["/run-a"], run, launches: records,
  }), { owned: [verified], ambiguous: [unverified] });
});

test("only the owning file and the run see a file's bad records", () => {
  const otherFile = "other-file";
  const broken = snapshot(251, 1200);
  const text = line({ ...broken, file: otherFile, unverified: true }) +
    line(broken).slice(0, -3) + line({ ...broken, file: otherFile, started: "invalid" });

  assert.equal(parseLaunchRecords(text, run, file).notes.size, 0);
  assert.equal(parseLaunchRecords(text, run, otherFile).notes.size, 2);
  assert.equal(parseLaunchRecords(text, run).notes.size, 2);
});

test("a working directory inside the run is report-only without its own evidence", () => {
  const peer = snapshot(261, 1200, { cwd: "/run-a" });
  const unknown = snapshot(262, 1201, { cwd: "/run-a" });
  const own = snapshot(263, 1202);
  const peerRecords = parseLaunchRecords(line(peer));

  assert.deepEqual(attributeProcesses([peer, unknown, own], {
    roots: ["/run-a"], run, launches: parseLaunchRecords(line(own), run).records,
    otherLaunches: () => peerRecords.records,
  }), { owned: [own], ambiguous: [unknown] });
});

test("directory cleanup accepts a run marker and honors a different file's marker", () => {
  const marker = `${RUN_MARKER}=${run}`;
  const pathNamed = { cwd: undefined, command: "node /run-a/server.mjs" };
  const marked = snapshot(265, "darwin-utc:Fri Dec 4 10:00:00 2026", { ...pathNamed, environment: marker });
  const otherFile = snapshot(266, marked.started, { ...pathNamed, environment: `${marker} ${FILE_MARKER}=other-file` });
  const unknown = snapshot(267, marked.started, pathNamed);

  assert.deepEqual(attributeProcesses([marked, otherFile, unknown], {
    roots: ["/run-a"], marker, run, file, onlyNamedPaths: true,
  }), { owned: [marked], ambiguous: [unknown] });
});

test("equal starts need a fresh PPID and matching identities to verify descent", () => {
  const launcher = snapshot(271, "darwin-utc:Fri Dec 4 10:00:00 2026");
  const tied = snapshot(272, launcher.started, { ppid: launcher.pid });
  const intermediate = snapshot(273, "darwin-utc:Fri Dec 4 10:00:01 2026", { ppid: launcher.pid });
  const child = snapshot(274, "darwin-utc:Fri Dec 4 10:00:02 2026", { ppid: intermediate.pid, cwd: "/run-a" });
  const processes = [launcher, tied, intermediate, child];
  const scope = { roots: ["/run-a"], run, launches: parseLaunchRecords(line(launcher), run).records };
  const states = new Map(processes.map((entry) => [entry.pid, entry]));

  assert.deepEqual(attributeProcesses(processes, scope), { owned: [launcher, intermediate, child], ambiguous: [tied] });
  assert.deepEqual(attributeProcesses(processes, { ...scope, readAncestry: () => states }), {
    owned: processes, ambiguous: [],
  });
  const readAncestry = () => new Map(states)
    .set(tied.pid, { ...tied, ppid: 1 })
    .set(intermediate.pid, { ...intermediate, started: child.started });
  assert.deepEqual(attributeProcesses(processes, { ...scope, readAncestry }), {
    owned: [launcher], ambiguous: [tied, intermediate, child],
  });
});

test("a marked launcher vouches for descendants only through verified parent links", () => {
  const marker = `${RUN_MARKER}=${run}`;
  const launcher = snapshot(281, 1200, { environment: marker });
  const child = snapshot(282, 1201, { ppid: launcher.pid });
  const tied = snapshot(283, launcher.started, { ppid: launcher.pid });
  const reparented = snapshot(284, 1202, { ppid: launcher.pid });
  const processes = [launcher, child, tied, reparented];
  const scope = {
    roots: ["/run-a"], run, marker,
    readAncestry: () => new Map(processes.map((entry) => [
      entry.pid, entry === reparented ? { ...entry, ppid: 1 } : entry,
    ])),
  };

  assert.deepEqual(attributeProcesses(processes, scope), {
    owned: [launcher, child, tied], ambiguous: [reparented],
  });
  const otherFile = { ...launcher, environment: `${marker} ${FILE_MARKER}=other-file` };
  const directoryChild = { ...child, cwd: "/run-a" };
  assert.deepEqual(attributeProcesses([otherFile, directoryChild], {
    ...scope, file, onlyNamedPaths: true,
  }), { owned: [], ambiguous: [directoryChild] });
});

test("a launch published while a snapshot is taken counts in that classification", () => {
  const child = snapshot(291, 1200);
  let text = "";
  const snapshotWithLaunch = () => {
    text = line(child);
    return [child];
  };
  const scope = () => ({ roots: ["/run-a"], run, launches: parseLaunchRecords(text, run).records });

  assert.deepEqual(classifyProcessSnapshot(snapshotWithLaunch, scope), { owned: [child], ambiguous: [] });
});

test("records missing from the listing need a current matching identity", () => {
  const live = snapshot(292, 1200);
  const exited = snapshot(293, 1200);
  const replaced = snapshot(294, 1200);
  const unreadable = snapshot(297, 1200);
  const launches = parseLaunchRecords([live, exited, replaced, unreadable].map(line).join(""), run).records;
  const states = new Map([[live.pid, live], [exited.pid, null], [replaced.pid, { ...replaced, started: 1201 }]]);
  const scope = { roots: ["/run-a"], run, launches, readAncestry: (pids) => new Map(pids.map((pid) => [pid, states.get(pid)])) };

  const classify = (list, extra) => classifyProcessSnapshot(list, () => ({ ...scope, ...extra }));
  const { owned, ambiguous } = classify(() => []);
  assert.deepEqual(owned.map(({ pid, started }) => [pid, started]), [[live.pid, live.started]]);
  assert.deepEqual(ambiguous.map(({ pid }) => pid), [unreadable.pid]);
  assert.match(ambiguous[0].command, /current identity/);

  const directoryMatch = { ...live, cwd: "/run-a" };
  let listed = false;
  const withRefresh = classify(() => {
    if (listed) return [directoryMatch];
    listed = true;
    return [{ ...live, started: live.started - 1 }];
  }, { onlyNamedPaths: true });
  assert.deepEqual(withRefresh.owned, [directoryMatch]);
  assert.equal(classify(() => [], { onlyNamedPaths: true }).owned.length, 0);
});

for (const [format, olderStart, recordedStart, newerStart] of [
  ["Linux ticks", 1199, 1200, 1201],
  ["Darwin timestamps", "darwin-utc:Sun Dec 6 23:59:59 2026", "darwin-utc:Mon Dec 7 00:00:00 2026", "darwin-utc:Mon Dec 7 00:00:01 2026"],
]) {
  test(`only a newer listed start rules out an unreadable launch (${format})`, () => {
    const replaced = snapshot(298, recordedStart);
    const absent = snapshot(299, recordedStart);
    const afterListing = snapshot(300, recordedStart);
    const launches = parseLaunchRecords([replaced, absent, afterListing].map(line).join(""), run).records;
    const listing = [{ ...replaced, started: newerStart }, { ...afterListing, started: olderStart }];
    const result = classifyProcessSnapshot(() => listing, () => ({
      roots: ["/run-a"], run, launches, readAncestry: () => new Map(),
    }));
    assert.deepEqual(result.owned, []);
    assert.deepEqual(result.ambiguous.map(({ pid }) => pid), [absent.pid, afterListing.pid]);
  });
}

test("an unfinished intent fails the check without attributing a child and a completion closes it", () => {
  const launchId = "0".repeat(16);
  const launcher = snapshot(295, 1199);
  const orphan = snapshot(296, 1200);
  const intents = new Map([[launchId, line(launcher)]]);
  const scope = { roots: ["/run-a"], run };
  const pending = parseLaunchRecords("", run);

  const notes = unresolvedLaunchNotes(intents, pending.completed, run, file);
  assert.equal(notes.length, 1);
  assert.match(notes[0], new RegExp(`Unresolved launch from process ${launcher.pid}`));
  assert.deepEqual(unresolvedLaunchNotes(intents, pending.completed, run, "other-file"), []);
  assert.deepEqual(attributeProcesses([orphan], { ...scope, launches: pending.records }), { owned: [], ambiguous: [] });

  const finished = parseLaunchRecords(line({ ...orphan, launchId }), run);
  assert.deepEqual(unresolvedLaunchNotes(intents, finished.completed, run), []);
  assert.deepEqual(attributeProcesses([orphan], { ...scope, launches: finished.records }), { owned: [orphan], ambiguous: [] });
});

test("fallback evidence completes an intent and authorizes only the verified child identity", () => {
  const launchId = "0".repeat(16);
  const launcher = snapshot(298, 1199);
  const verified = snapshot(299, 1200);
  const unverified = snapshot(300, 1200);
  const replaced = snapshot(301, 1201);
  const foreign = snapshot(302, 1200);
  const intents = new Map([[launchId, line(launcher)]]);
  const failures = [
    { pid: verified.pid, started: verified.started, launchId },
    { pid: unverified.pid, unverified: true },
    { pid: replaced.pid, started: 1200 },
    { pid: foreign.pid, started: foreign.started, run: "other-run" },
  ].map((entry) => line({ errorCode: "EIO", ...entry })).join("");
  const { records, notes, completed } = parseLaunchRecords(failures, run, file, true);
  const result = attributeProcesses([verified, unverified, replaced, foreign], { roots: [], run, launches: records });

  assert.deepEqual(result, { owned: [verified], ambiguous: [] });
  assert.equal(notes.size, 3);
  assert.match([...notes].join("\n"), /Writing a launch record failed \(EIO\)/);
  assert.deepEqual(unresolvedLaunchNotes(intents, completed, run, file), []);
});
