import { afterEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ ps: vi.fn(), birth: vi.fn(), identity: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return { ...actual, execFile: Object.assign(vi.fn(), { [promisify.custom]: fixture.ps }) };
});

vi.mock("../src/identity.js", () => ({
  processBirthSignature: fixture.birth, processIdentityStatus: fixture.identity, classifyLegacyDarwinIdentity: vi.fn(),
  processExists: vi.fn(), processGroupStatus: vi.fn(),
}));

import { describeOrphanedGroup } from "../src/group.js";

afterEach(() => vi.resetAllMocks());

const darwin = process.platform === "darwin";
const supported = darwin || process.platform === "linux";
const start = "Sat Dec 19 21:00:00 2026";
const later = "Sat Dec 19 21:01:00 2026";
const owner = { pid: 120, birthSignature: darwin ? `darwin-utc:${start}` : "linux:1020" };

it.skipIf(!supported).each([false, true])("checks the identity of a visible zombie leader (PID reused: %s)", async (reused) => {
  fixture.identity.mockResolvedValue("exited");
  fixture.birth.mockResolvedValue(reused ? "linux:1030" : owner.birthSignature);
  fixture.ps.mockResolvedValue({ stdout: `121 120 S ${darwin ? `${later} ` : ""}test-member\n120 120 Z ${darwin ? `${reused ? later : start} ` : ""}<defunct>\n` });
  const result = await describeOrphanedGroup(owner, (command) => command);
  if (reused) expect(result).toBeUndefined();
  else expect(result).toEqual({ processGroup: owner.pid, members: [{ pid: 121, command: "test-member" }], truncated: false });
});

it.skipIf(!supported)("returns an opaque listing error when ps fails", async () => {
  fixture.identity.mockResolvedValue("exited");
  fixture.ps.mockRejectedValue(new Error("test-unprinted-ps-output"));
  await expect(describeOrphanedGroup(owner, (command) => command)).resolves.toEqual({
    processGroup: owner.pid, members: [], truncated: false, listingError: "DEVFN_PROCESS_GROUP_LIST_FAILED",
  });
});
