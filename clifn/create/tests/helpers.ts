import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "vitest";

/** Gives each test of the calling file a new temporary folder, passed to `assign`, and removes it after the test. */
export function temporaryFolderPerTest(prefix: string, assign: (folder: string) => void): void {
  let folder: string;

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), prefix));
    assign(folder);
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });
}
