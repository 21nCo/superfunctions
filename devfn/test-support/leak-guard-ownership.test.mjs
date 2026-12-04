import assert from "node:assert/strict";
import test from "node:test";

import { attributeProcesses, parseLaunchRecords, RUN_MARKER } from "./leak-guard.mjs";

const run = "test-run";
const file = "test-file";
const snapshot = (pid, started, extra) => ({
  pid, ppid: 1, pgid: pid, started, command: "node /checkout/fixture.mjs",
  environment: "", cwd: "/checkout", ...extra,
});
const line = (record) => JSON.stringify({ run, file, ...record }) + "\n";

test("the current identity of an exact-environment orphan links it to its run", () => {
  const owned = snapshot(201, 1200, {
    separated: true, environment: "HOME=/external\0PATH=/bin\0NGROK_AUTHTOKEN=test-ngrok-token\0",
  });
  const descendant = snapshot(202, 1250, { ppid: owned.pid });
  const foreign = snapshot(203, 1200);
  const otherRun = snapshot(204, 1201, { environment: `${RUN_MARKER}=other-run`, cwd: "/run-a" });
  const otherLaunch = snapshot(208, 1202, { cwd: "/run-a" });
  const replacement = snapshot(205, 1300);
  const incomplete = snapshot(206, 1300);
  const unknown = snapshot(207, undefined);
  const records = line(owned) + line({ ...foreign, run: "other-run" }) +
    line({ ...replacement, started: 1299 }) + line(unknown) +
    "{malformed}\n" + line(incomplete).trimEnd();
  const processes = [owned, descendant, foreign, otherRun, otherLaunch, replacement, incomplete, unknown];

  const result = attributeProcesses(processes, {
    roots: ["/run-a"], run, launches: parseLaunchRecords(records, run),
    otherLaunches: () => parseLaunchRecords(line({ ...otherLaunch, run: "other-run" })),
  });
  assert.deepEqual(result.owned.map(({ pid }) => pid), [owned.pid, descendant.pid]);
  assert.equal(result.ambiguous.length, 0);
});

test("file attribution requires a matching file record and Darwin start", () => {
  const owned = snapshot(211, "darwin-utc:Fri Dec 4 10:00:00 2026");
  const otherFile = snapshot(212, owned.started);
  const replacement = snapshot(213, "darwin-utc:Fri Dec 4 10:00:01 2026");
  const records = line(owned) + line({ ...otherFile, file: "other-file" }) +
    line({ ...replacement, started: owned.started });

  assert.deepEqual(attributeProcesses([owned, otherFile, replacement], {
    roots: [], run, launches: parseLaunchRecords(records, run, file),
  }), { owned: [owned], ambiguous: [] });
});
