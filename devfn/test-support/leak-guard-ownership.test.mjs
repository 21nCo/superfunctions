import assert from "node:assert/strict";
import test from "node:test";

import { attributeProcesses, parseLaunchRecords, FILE_MARKER, RUN_MARKER } from "./leak-guard.mjs";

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
    otherLaunches: () => parseLaunchRecords(line({ ...otherLaunch, run: "other-run" })).records,
  });
  assert.deepEqual(result.owned.map(({ pid }) => pid), [owned.pid, descendant.pid]);
  assert.equal(result.ambiguous.length, 0);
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
    otherLaunches: () => parseLaunchRecords(line({ ...peerLaunch, run: "other-run" })).records,
  };

  assert.deepEqual(attributeProcesses(processes, scope), { owned: signals, ambiguous: [] });
  assert.deepEqual(attributeProcesses(processes, { ...scope, onlyNamedPaths: true }), { owned: [directChild], ambiguous: [] });
});

test("unverified and torn launches fail attribution without hiding a subsequent verified launch", () => {
  const unverified = snapshot(241, 1200, { cwd: "/run-a" });
  const torn = snapshot(242, 1201);
  const verified = snapshot(243, 1202);
  const text = line({ ...unverified, unverified: true }) + line(torn).slice(0, -3) + line(verified);
  const { records, notes } = parseLaunchRecords(text, run, file);

  assert.equal(records.size, 1);
  assert.match([...notes].join("\n"), new RegExp(`Could not verify the start of launched process ${unverified.pid}`));
  assert.match([...notes].join("\n"), /incomplete or malformed launch record/);
  assert.deepEqual(attributeProcesses([unverified, torn, verified], {
    roots: ["/run-a"], run, launches: records, launchesIncomplete: notes.size > 0,
  }), { owned: [verified], ambiguous: [unverified] });
});
