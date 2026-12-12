import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";

import { processGroupStatus } from "../src/process-identity.ts";

const groupId = 101;
const visibleMount = "22 1 0:5 / /proc rw - proc proc rw,hidepid=0";
const hiddenMount = visibleMount.replace("hidepid=0", "hidepid=invisible");

const cases = [
  { name: "ESRCH with no remaining members", code: "ESRCH", expected: "exited" },
  { name: "ENOENT with no remaining members", code: "ENOENT", expected: "exited" },
  { name: "ESRCH with a zombie member", code: "ESRCH", member: "Z", expected: "exited" },
  { name: "ENOENT with a zombie member", code: "ENOENT", member: "Z", expected: "exited" },
  { name: "ESRCH before a live member", code: "ESRCH", member: "S", expected: "unverified" },
  { name: "ENOENT before a live member", code: "ENOENT", member: "S", expected: "unverified" },
  { name: "an unreadable entry", code: "EACCES", expected: "unverified" },
  { name: "a malformed stat", expected: "unverified" },
  { name: "a hidden process table", mount: hiddenMount, expected: "unverified" },
];

for (const { name, code, member, mount = visibleMount, expected } of cases) {
  test(name, async (t) => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "linux" });
    t.after(() => {
      Object.defineProperty(process, "platform", platform);
      t.mock.reset();
      syncBuiltinESMExports();
    });

    const signal = t.mock.method(process, "kill", (pid, sig) => {
      if (pid === -groupId && sig === 0) return true;
      throw Object.assign(new Error("leader reaped"), { code: "ESRCH" });
    });
    const list = t.mock.method(fs, "readdir", async () => ["self", "201", ...(member ? ["202"] : [])]);
    const read = t.mock.method(fs, "readFile", async (path) => {
      if (path === "/proc/self/mountinfo") return mount;
      if (path === "/proc/202/stat") return `202 (test group member) ${member} 1 ${groupId}`;
      if (code) throw Object.assign(new Error("stat unavailable"), { code });
      return "malformed";
    });
    syncBuiltinESMExports();

    assert.equal(await processGroupStatus(groupId), expected);
    assert.deepEqual(signal.mock.calls.map(({ arguments: args }) => args), [[groupId, 0], [-groupId, 0]]);
    assert.deepEqual(list.mock.calls.map(({ arguments: args }) => args), mount === hiddenMount ? [] : [["/proc"]]);
    assert.deepEqual(read.mock.calls.map(({ arguments: [path] }) => path), [
      "/proc/self/mountinfo",
      ...(mount === hiddenMount ? [] : ["/proc/201/stat"]),
      ...(member ? ["/proc/202/stat"] : []),
    ]);
  });
}
