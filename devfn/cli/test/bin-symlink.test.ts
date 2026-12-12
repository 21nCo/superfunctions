import { execFile } from "node:child_process";
import { access, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const builtEntry = fileURLToPath(new URL("../dist/index.js", import.meta.url));

// The test script builds first (turbo `test` depends on `build`), so dist exists.
describe.skipIf(process.platform === "win32")("devfn bin entry point", () => {
  it("runs when started through a symlinked bin, as npm links it", async () => {
    await access(builtEntry);
    const binDir = await mkdtemp(path.join(tmpdir(), "devfn-bin-"));
    try {
      const link = path.join(binDir, "devfn");
      await symlink(builtEntry, link);
      const { stdout } = await run(process.execPath, [link, "--help"], { timeout: 30_000 });
      expect(stdout).toContain("Usage: devfn <command> [options]");
    } finally {
      await rm(binDir, { recursive: true, force: true });
    }
  }, 60_000);
});
