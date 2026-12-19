import { afterEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ ps: vi.fn(), birth: vi.fn(), exists: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return { ...actual, execFile: Object.assign(vi.fn(), { [promisify.custom]: fixture.ps }) };
});

vi.mock("../src/identity.js", () => ({
  processBirthSignature: fixture.birth, processExists: fixture.exists, classifyLegacyDarwinIdentity: vi.fn(),
  processIdentityStatus: vi.fn(), processGroupStatus: vi.fn(),
}));

import { describeOrphanedGroup } from "../src/group.js";

afterEach(() => vi.resetAllMocks());

const darwin = process.platform === "darwin";
const supported = darwin || process.platform === "linux";
const start = "Sat Dec 19 21:00:00 2026";
const later = "Sat Dec 19 21:01:00 2026";
const owner = { pid: 120, birthSignature: darwin ? `darwin-utc:${start}` : "linux:1020" };

it.skipIf(!supported).each([false, true])("checks the identity of a visible zombie leader (PID reused: %s)", async (reused) => {
  fixture.exists.mockReturnValue(false);
  fixture.birth.mockResolvedValue(reused ? "linux:1030" : owner.birthSignature);
  fixture.ps.mockResolvedValue({ stdout: `121 120 S ${darwin ? `${later} ` : ""}test-member\n120 120 Z ${darwin ? `${reused ? later : start} ` : ""}<defunct>\n` });
  const result = await describeOrphanedGroup(owner);
  if (reused) expect(result).toBeUndefined();
  else expect(result).toEqual({ processGroup: owner.pid, members: [{ pid: 121 }], truncated: false });
});

it.skipIf(!supported)("shows only recorded program names and omits positional arguments", async () => {
  fixture.exists.mockReturnValue(false);
  const member = (pid: number, details: string) => `${pid} 120 S ${darwin ? `${later} ` : ""}${details}${darwin ? "            " : ""}\n`;
  fixture.ps.mockResolvedValue({ stdout: member(121, "node") + member(122, "node test-positional-value") + member(123, "test-other-program") });
  await expect(describeOrphanedGroup(owner, "/test/bin/node")).resolves.toEqual({
    processGroup: owner.pid, members: [{ pid: 121, program: "node" }, { pid: 122 }, { pid: 123 }], truncated: false,
  });
  expect(fixture.ps.mock.calls[0][1]).toEqual(["-Aww", "-o", darwin ? "pid=,pgid=,stat=,lstart=,ucomm=" : "pid=,pgid=,stat=,comm="]);
});

it.skipIf(process.platform !== "linux")("reports the candidate group without members when the zombie is reaped during inspection", async () => {
  fixture.exists.mockReturnValue(false);
  fixture.ps.mockResolvedValue({ stdout: "121 120 S node\n120 120 Z node\n" });
  fixture.birth.mockResolvedValue(undefined);
  await expect(describeOrphanedGroup(owner, "node")).resolves.toEqual({
    processGroup: owner.pid, members: [], truncated: false, listingError: "DEVFN_PROCESS_GROUP_LIST_FAILED",
  });
  expect(fixture.birth).toHaveBeenCalledWith(owner.pid);
});

it.skipIf(!supported)("returns an opaque listing error when ps fails", async () => {
  fixture.exists.mockReturnValue(false);
  fixture.ps.mockRejectedValue(new Error("test-unprinted-ps-output"));
  await expect(describeOrphanedGroup(owner)).resolves.toEqual({
    processGroup: owner.pid, members: [], truncated: false, listingError: "DEVFN_PROCESS_GROUP_LIST_FAILED",
  });
});

it.skipIf(!darwin)("shares a time budget between checking a possible zombie and listing its group", async () => {
  fixture.exists.mockReturnValue(true);
  fixture.ps.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { stdout: "Z\n" };
  });
  fixture.ps.mockResolvedValueOnce({ stdout: `121 120 S ${later} test-member\n120 120 Z ${start} <defunct>\n` });
  await expect(describeOrphanedGroup(owner)).resolves.toMatchObject({ members: [{ pid: 121 }] });
  const first = fixture.ps.mock.calls[0][2];
  const second = fixture.ps.mock.calls[1][2];
  expect(first.timeout).toBeLessThanOrEqual(2_000);
  expect(second.timeout).toBeLessThan(first.timeout);
});

it.skipIf(!darwin)("reports the candidate group without members when the zombie probe times out", async () => {
  fixture.exists.mockReturnValue(true);
  fixture.ps.mockRejectedValueOnce(Object.assign(new Error("fixture probe timed out"), { killed: true, signal: "SIGKILL" }));
  await expect(describeOrphanedGroup(owner)).resolves.toEqual({
    processGroup: owner.pid, members: [], truncated: false, listingError: "DEVFN_PROCESS_GROUP_LIST_FAILED",
  });
  expect(fixture.ps).toHaveBeenCalledTimes(1);
});
