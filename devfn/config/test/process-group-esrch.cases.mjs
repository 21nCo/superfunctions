import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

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

// Register the same simulated Linux scans with either Node's test runner or Vitest.
export function registerProcessGroupCases(test, processGroupStatus) {
  for (const { name, code, member, mount = visibleMount, expected } of cases) {
    test(name, async () => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform");
      const kill = process.kill;
      const { readFile, readdir } = fs;
      const signals = [];
      const lists = [];
      const reads = [];
      try {
        Object.defineProperty(process, "platform", { value: "linux" });
        process.kill = (pid, sig) => {
          signals.push([pid, sig]);
          if (pid === -groupId && sig === 0) return true;
          throw Object.assign(new Error("leader reaped"), { code: "ESRCH" });
        };
        fs.readdir = async (path) => {
          lists.push(path);
          return ["self", "201", ...(member ? ["202"] : [])];
        };
        fs.readFile = async (path) => {
          reads.push(path);
          if (path === "/proc/self/mountinfo") return mount;
          if (path === "/proc/202/stat") return `202 (test group member) ${member} 1 ${groupId}`;
          if (code) throw Object.assign(new Error("stat unavailable"), { code });
          return "malformed";
        };
        syncBuiltinESMExports();

        assert.equal(await processGroupStatus(groupId), expected);
        assert.deepEqual(signals, [[groupId, 0], [-groupId, 0]]);
        assert.deepEqual(lists, mount === hiddenMount ? [] : ["/proc"]);
        assert.deepEqual(reads, [
          "/proc/self/mountinfo",
          ...(mount === hiddenMount ? [] : ["/proc/201/stat"]),
          ...(member ? ["/proc/202/stat"] : []),
        ]);
      } finally {
        Object.defineProperty(process, "platform", platform);
        process.kill = kill;
        fs.readdir = readdir;
        fs.readFile = readFile;
        syncBuiltinESMExports();
      }
    });
  }
}
