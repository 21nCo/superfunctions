import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { processBirthSignature } from "@devfn/processes";

// Record which takeover markers a waiter reads; optionally fail the next
// link of a record aside.
const markerReads = vi.hoisted(() => [] as string[]);
const hooks = vi.hoisted(() => ({
  snapshotLink: undefined as NodeJS.ErrnoException | undefined,
  onMarkerRead: undefined as ((name: string) => void) | undefined,
  beforeOwnerRead: undefined as (() => Promise<void> | void) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    link: async (...args: Parameters<typeof actual.link>) => {
      const failure = hooks.snapshotLink;
      if (failure && String(args[1]).includes(".snapshot.")) { hooks.snapshotLink = undefined; throw failure; }
      return await actual.link(...args);
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (path.basename(String(args[0])) === "owner.json") await hooks.beforeOwnerRead?.();
      if (String(args[0]).includes(".takeover.")) {
        const name = path.basename(String(args[0]));
        markerReads.push(name);
        hooks.onMarkerRead?.(name);
      }
      return await actual.readFile(...args);
    },
  };
});

const { withFileLock } = await import("../src/index.js");

let dir: string;
let lockPath: string;
beforeEach(async () => {
  markerReads.length = 0;
  hooks.snapshotLink = undefined;
  dir = await mkdtemp(path.join(tmpdir(), "devfn-lock-takeover-"));
  lockPath = path.join(dir, "routing.lock");
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const anHourAgo = () => new Date(Date.now() - 3_600_000).toISOString();
/** A PID whose process has exited and been reaped. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;

/** A lock recording a holder that has since died; returns the record's takeover marker prefix. */
async function deadHolderLock(): Promise<string> {
  await mkdir(lockPath);
  const record = JSON.stringify({ token: "dead", pid: deadPid(), createdAt: anHourAgo() });
  await writeFile(path.join(lockPath, "owner.json"), record);
  return `owner.takeover.${createHash("sha256").update(record).digest("hex").slice(0, 32)}.`;
}

/** Each generation has its own token. Their simulated takers all have a reaped PID. */
async function killedTakers(prefix: string, count: number): Promise<void> {
  if (count === 0) return;
  const pid = deadPid();
  for (let generation = 0; generation < count; generation += 1) {
    await writeFile(path.join(lockPath, `${prefix}${generation}`), JSON.stringify({ token: `killed-${generation}`, pid, createdAt: anHourAgo() }));
  }
}

const ownerRecord = async () => await readFile(path.join(lockPath, "owner.json"), "utf8");

async function expectTakeoverTimeout(markerName: string, holderPid: number | null, holderState: "live" | "unverified"): Promise<void> {
  await expectLockTimeout(holderPid, holderState, (expire) => {
    hooks.onMarkerRead = (name) => { if (name === markerName) expire(); };
  });
}

async function expectLockTimeout(holderPid: number | null, holderState: "live" | "unverified", arrangeDeadline: (expire: () => void) => void): Promise<void> {
  // Expire at a filesystem observation instead of relying on host scheduling.
  const timeoutMs = 10_000;
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    arrangeDeadline(() => { clock.mockReturnValue(start + timeoutMs); });
    await expect(withFileLock(lockPath, async () => "taken", { staleMs: 1, timeoutMs })).rejects.toMatchObject({
      code: "DEVFN_REGISTRY_LOCK_TIMEOUT",
      details: { lock: path.basename(lockPath), holderPid, holderState },
    });
  } finally {
    hooks.beforeOwnerRead = undefined;
    hooks.onMarkerRead = undefined;
    clock.mockRestore();
  }
}

it.each([15, 16, 17, 40])("recovers a dead holder's lock after %i takers of it were killed midway, and removes their markers", async (killed) => {
  const prefix = await deadHolderLock();
  await killedTakers(prefix, killed);
  await expect(withFileLock(lockPath, async () => await readdir(lockPath), { staleMs: 1, timeoutMs: 10_000 })).resolves.toEqual(["owner.json"]);
  expect(await readdir(dir)).toEqual([]);
}, 20_000);

it.each([
  ["before identifying a blocker", false, false],
  ["after observing a blocker for the same owner record", true, false],
  ["after the owner record changed", true, true],
] as const)("reports the holder when the marker walk reaches the deadline %s", async (_, observedBlocker, changedOwner) => {
  const prefix = await deadHolderLock();
  await killedTakers(prefix, 1);
  const live = JSON.stringify({ token: "live", pid: process.pid, birthSignature: await processBirthSignature(process.pid), createdAt: new Date().toISOString() });
  await writeFile(path.join(lockPath, `${prefix}1`), live);
  const successor = JSON.stringify({ token: "successor", pid: deadPid(), createdAt: anHourAgo() });
  const reportBlocker = observedBlocker && !changedOwner;
  await expectLockTimeout(reportBlocker ? process.pid : null, reportBlocker ? "live" : "unverified", (expire) => {
    if (observedBlocker) {
      let polls = 0;
      hooks.beforeOwnerRead = async () => {
        if (++polls !== 2) return;
        if (changedOwner) await writeFile(path.join(lockPath, "owner.json"), successor);
        expire();
      };
    } else {
      hooks.onMarkerRead = (name) => { if (name === `${prefix}0`) expire(); };
    }
  });
  expect(markerReads).toEqual(observedBlocker ? [`${prefix}0`, `${prefix}1`] : [`${prefix}0`]);
}, 20_000);

it.each([0, 20])("never takes a dead holder's lock over while a live taker holds its marker at generation %i", async (generation) => {
  const prefix = await deadHolderLock();
  await killedTakers(prefix, generation);
  const live = JSON.stringify({ token: "live", pid: process.pid, birthSignature: await processBirthSignature(process.pid), createdAt: new Date().toISOString() });
  await writeFile(path.join(lockPath, `${prefix}${generation}`), live);
  const before = await ownerRecord();
  await expectTakeoverTimeout(`${prefix}${generation}`, process.pid, "live");
  // The waiter got as far as the live taker, and changed nothing.
  expect(markerReads).toContain(`${prefix}${generation}`);
  expect(await ownerRecord()).toBe(before);
  expect(await readFile(path.join(lockPath, `${prefix}${generation}`), "utf8")).toBe(live);
  expect((await readdir(lockPath)).sort()).toEqual(["owner.json", ...Array.from({ length: generation + 1 }, (_, index) => `${prefix}${index}`)].sort());
}, 20_000);

// Records that are not a well-formed owner record. Each would name a dead
// process if its missing or ill-typed fields were taken at face value.
const invalidRecords: [string, () => string][] = [
  ["malformed JSON", () => "{"],
  ["an empty object", () => "{}"],
  ["an array", () => "[]"],
  ["a number", () => "0"],
  ["null", () => "null"],
  ["a string", () => JSON.stringify("x")],
  ["a record without a PID", () => JSON.stringify({ token: "x", createdAt: anHourAgo() })],
  ...([0, -1, 1.5, 2_147_483_648, "123"] as const).map((pid): [string, () => string] => [`PID ${JSON.stringify(pid)}`, () => JSON.stringify({ token: "x", pid, createdAt: anHourAgo() })]),
  ["an empty token", () => JSON.stringify({ token: "", pid: deadPid(), createdAt: anHourAgo() })],
  ["a numeric token", () => JSON.stringify({ token: 1, pid: deadPid(), createdAt: anHourAgo() })],
  ["a record without a time", () => JSON.stringify({ token: "x", pid: deadPid() })],
  ["an unparseable time", () => JSON.stringify({ token: "x", pid: deadPid(), createdAt: "yesterday" })],
  ["a non-string birth signature", () => JSON.stringify({ token: "x", pid: deadPid(), birthSignature: 5, createdAt: anHourAgo() })],
];

it.each(invalidRecords.flatMap(([kind, record]) => [0, 20].map((generation) => [kind, generation, record] as const)))("treats a takeover marker holding %s at generation %i as a possibly live taker", async (_, generation, record) => {
  const prefix = await deadHolderLock();
  await killedTakers(prefix, generation);
  const marker = record();
  await writeFile(path.join(lockPath, `${prefix}${generation}`), marker);
  const before = await ownerRecord();
  await expectTakeoverTimeout(`${prefix}${generation}`, null, "unverified");
  // The waiter read the marker, went no further and changed nothing.
  expect(markerReads).toContain(`${prefix}${generation}`);
  expect(await ownerRecord()).toBe(before);
  expect(await readFile(path.join(lockPath, `${prefix}${generation}`), "utf8")).toBe(marker);
  expect((await readdir(lockPath)).sort()).toEqual(["owner.json", ...Array.from({ length: generation + 1 }, (_, index) => `${prefix}${index}`)].sort());
}, 15_000);

it.skipIf(process.getuid?.() === 0)("treats an unreadable takeover marker as a possibly live taker", async () => {
  const prefix = await deadHolderLock();
  // Readable, this marker would name a dead taker.
  await killedTakers(prefix, 1);
  await chmod(path.join(lockPath, `${prefix}0`), 0);
  const before = await ownerRecord();
  await expectTakeoverTimeout(`${prefix}0`, null, "unverified");
  expect(await ownerRecord()).toBe(before);
  expect((await readdir(lockPath)).sort()).toEqual(["owner.json", `${prefix}0`].sort());
}, 15_000);

it.each(invalidRecords)("never recovers a lock whose owner record holds %s", async (_, record) => {
  await mkdir(lockPath);
  const owner = record();
  await writeFile(path.join(lockPath, "owner.json"), owner);
  await expect(withFileLock(lockPath, async () => "taken", { staleMs: 1, timeoutMs: 300 })).rejects.toMatchObject({ code: "DEVFN_REGISTRY_LOCK_TIMEOUT" });
  expect(await ownerRecord()).toBe(owner);
  expect(await readdir(lockPath)).toEqual(["owner.json"]);
});

it.each([
  ["before linking its marker", false, false],
  ["after linking its marker", true, false],
  ["after linking the record aside", true, true],
] as const)("recovers a dead holder's lock whose taker was killed %s", async (_, marked, snapshotted) => {
  const prefix = await deadHolderLock();
  const taker = JSON.stringify({ token: "killed", pid: deadPid(), createdAt: anHourAgo() });
  await writeFile(path.join(lockPath, "owner.killed.tmp"), taker);
  if (marked) await writeFile(path.join(lockPath, `${prefix}0`), taker);
  if (snapshotted) await writeFile(path.join(lockPath, "owner.snapshot.killed"), await ownerRecord());
  const entered = await withFileLock(lockPath, async () => JSON.parse(await ownerRecord()) as { token: string }, { staleMs: 1, timeoutMs: 5_000 });
  expect(entered.token).not.toMatch(/^(dead|killed)$/);
  expect(await readdir(dir)).toEqual([]);
});

it("recovers a lock whose taker was killed after replacing the dead record but before removing its markers", async () => {
  const prefix = await deadHolderLock();
  await killedTakers(prefix, 1);
  await writeFile(path.join(lockPath, "owner.snapshot.killed"), await ownerRecord());
  // The killed taker's own record replaced the dead one.
  await writeFile(path.join(lockPath, "owner.json"), JSON.stringify({ token: "killed", pid: deadPid(), createdAt: anHourAgo() }));
  const entered = await withFileLock(lockPath, async () => JSON.parse(await ownerRecord()) as { token: string }, { staleMs: 1, timeoutMs: 5_000 });
  expect(entered.token).not.toMatch(/^(dead|killed)$/);
  expect(await readdir(dir)).toEqual([]);
});

it("removes only its own marker when its takeover fails while the dead record is still current", async () => {
  const prefix = await deadHolderLock();
  await killedTakers(prefix, 3);
  hooks.snapshotLink = Object.assign(new Error("injected I/O failure"), { code: "EIO" });
  await expect(withFileLock(lockPath, async () => "taken", { staleMs: 1, timeoutMs: 1_000 })).rejects.toMatchObject({ code: "EIO" });
  // The dead takers' markers stay a gapless run behind the dead record.
  expect((await readdir(lockPath)).sort()).toEqual(["owner.json", `${prefix}0`, `${prefix}1`, `${prefix}2`].sort());
  await expect(withFileLock(lockPath, async () => await readdir(lockPath), { staleMs: 1, timeoutMs: 5_000 })).resolves.toEqual(["owner.json"]);
  expect(await readdir(dir)).toEqual([]);
});

it("removes a lock a holder released but was killed before deleting", async () => {
  const released = path.join(dir, "routing.lock.released.killed");
  await mkdir(released);
  await writeFile(path.join(released, "owner.json"), JSON.stringify({ token: "killed", pid: deadPid(), createdAt: anHourAgo() }));
  await writeFile(path.join(dir, "other.lock.released.unrelated"), "");
  await expect(withFileLock(lockPath, async () => "held")).resolves.toBe("held");
  expect(await readdir(dir)).toEqual(["other.lock.released.unrelated"]);
});
