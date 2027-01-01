import { Buffer } from "node:buffer";
import fs from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { pack, type Header } from "tar-stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { packFolder, unpackFolder, type CopyOptions } from "../archive.js";
import { runfn, RunFnError } from "../index.js";
import { createInMemoryAdapter } from "../testing.js";

const binary = Buffer.from([0, 255, 10, 128, 1]);

function download(bytes: Uint8Array, chunkSize = bytes.byteLength): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset === bytes.byteLength) {
        controller.close();
      } else {
        const chunk = bytes.subarray(offset, offset + chunkSize);
        offset += chunk.byteLength;
        controller.enqueue(chunk);
      }
    },
  });
}

async function collect(source: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(source).arrayBuffer());
}

type FixtureEntry = Partial<Header> & Pick<Header, "name"> & { body?: Buffer };

async function fixtureArchive(entries: readonly FixtureEntry[]): Promise<Buffer> {
  const archive = pack();
  for (const { body = Buffer.alloc(0), ...header } of entries) archive.entry(header, body);
  archive.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of archive) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Expected a tar buffer");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

describe("folder archives", () => {
  let scratch: string;
  let source: string;
  let target: string;

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), "runfn-test-archive-"));
    source = join(scratch, "source");
    target = join(scratch, "target");
    await mkdir(source);
  });

  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  it.each(["malformed", "aborted"] as const)("leaves staging in place when rollback cannot confirm its identity (%s)", async (reason) => {
    const abort = reason === "aborted" ? new AbortController() : undefined;
    const lstat = fs.lstatSync;
    let checked = false;
    const hook = vi.spyOn(fs, "lstatSync").mockImplementation(((path: string, options?: fs.StatOptions) => {
      const result = lstat(path, options);
      if (result && typeof path === "string" && basename(path).startsWith(".runfn-archive-")) {
        if (checked && (!abort || abort.signal.aborted)) result.ino = Number(result.ino) + 1;
        checked = true;
      }
      return result;
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
    try {
      const input = abort
        ? new ReadableStream<Uint8Array>({ pull() { abort.abort(); } }, { highWaterMark: 0 })
        : download(Buffer.from("not an archive"));
      const unpack = unpackFolder(input, target, { signal: abort?.signal });
      await expect(unpack).rejects.toThrow(/left in place/i);
      await expect(unpack).rejects.toMatchObject({ code: abort ? "ABORTED" : "TRANSFER_FAILED" });
      expect((await readdir(scratch)).some(name => name.startsWith(".runfn-archive-"))).toBe(true);
    } finally {
      hook.mockRestore();
      syncBuiltinESMExports();
    }
  });

  async function expectNoTarget(): Promise<void> {
    expect(await readdir(scratch)).toEqual(["source"]);
  }

  it("reports refused staging cleanup without exposing the unsafe entry name", async () => {
    const unsafe = "../test-private-entry";
    const bytes = await fixtureArchive([{ name: unsafe, body: binary }]);
    const memory = createInMemoryAdapter();
    const run = runfn({ providers: [{
      ...memory, capabilities: { ...memory.capabilities, archiveDownload: true },
      async archiveDownload() { return download(bytes); },
    }] });
    const machine = await run.machines.create({ provider: "memory", maxLifeMs: 20_000, leaseMs: 6_000 });
    const lstat = fs.lstatSync;
    let observations = 0;
    const hook = vi.spyOn(fs, "lstatSync").mockImplementation(((path: string, options?: fs.StatOptions) => {
      const stat = lstat(path, options);
      if (stat && typeof path === "string" && basename(path).startsWith(".runfn-archive-") && ++observations > 2) {
        stat.ino = Number(stat.ino) + 1;
      }
      return stat;
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
    try {
      const result = machine.files.copyOut("source", target);
      await expect(result).rejects.toMatchObject({ code: "PATH_OUTSIDE" });
      await expect(result).rejects.toThrow(/archive staging files were left in place/i);
      await expect(result).rejects.not.toThrow(/test-private-entry/);
      expect((await readdir(scratch)).some(name => name.startsWith(".runfn-archive-"))).toBe(true);
    } finally {
      hook.mockRestore();
      syncBuiltinESMExports();
      await machine.stop();
    }
  });

  it.skipIf(process.platform !== "darwin")("removes staging from a sticky shared directory after an abort", async () => {
    await chmod(scratch, 0o1777);
    const abort = new AbortController();
    const waiting = new ReadableStream<Uint8Array>({ pull() { abort.abort(); } }, { highWaterMark: 0 });
    await expect(unpackFolder(waiting, target, { signal: abort.signal })).rejects.toMatchObject({ code: "ABORTED" });
    await expectNoTarget();
  });

  it.skipIf(process.platform !== "darwin")("refuses a writable ancestor before staging archive files", async () => {
    const shared = join(scratch, "shared");
    const parent = join(shared, "private");
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await chmod(shared, 0o770);
    const bytes = await fixtureArchive([{ name: "test-file", body: binary }]);
    await expect(unpackFolder(download(bytes), join(parent, "target"))).rejects.toThrow(/unsafe archive destination ancestor.*shared/i);
    expect(await readdir(parent)).toEqual([]);
  });

  it.skipIf(process.platform !== "darwin")("extracts when the caller platform has no POSIX user ID", async () => {
    const bytes = await fixtureArchive([{ name: "test-file", body: binary }]);
    const caller = process as { getuid: () => number | undefined };
    const uid = vi.spyOn(caller, "getuid").mockReturnValue(undefined);
    try {
      await unpackFolder(download(bytes), target);
      expect(await readFile(join(target, "test-file"))).toEqual(binary);
    } finally { uid.mockRestore(); }
  });

  it.skipIf(process.platform !== "darwin").each(["home", "sticky"] as const)(
    "extracts an archive under a %s directory", async (location) => {
      const parent = location === "home" ? await mkdtemp(join(homedir(), ".runfn-test-archive-")) : scratch;
      if (location === "sticky") await chmod(parent, 0o1777);
      try {
        const bytes = await fixtureArchive([{ name: "test-file", body: binary }]);
        const destination = join(parent, "unpacked");
        await unpackFolder(download(bytes), destination);
        expect(await readFile(join(destination, "test-file"))).toEqual(binary);
      } finally {
        if (location === "home") await rm(parent, { recursive: true, force: true });
      }
    },
  );

  it("round-trips bytes, portable names, an empty directory, and the execute bit", async () => {
    await mkdir(join(source, "nested", "empty"), { recursive: true });
    await mkdir(join(source, "ignored"));
    const name = join("nested", `café noir ${"x".repeat(105)}.bin`);
    await writeFile(join(source, name), binary);
    await chmod(join(source, name), 0o4700);
    await chmod(join(source, "nested"), 0o1755);
    await writeFile(join(source, "ignored", "fixture.txt"), "test ignored");

    const archive = await packFolder(source, { filter: path => path !== "ignored" });
    await unpackFolder(archive, target);

    expect(await readdir(target)).toEqual(["nested"]);
    expect(await readdir(join(target, "nested", "empty"))).toEqual([]);
    expect(await readFile(join(target, name))).toEqual(binary);
    expect((await stat(join(target, name))).mode & 0o7777).toBe(0o700);
    expect((await stat(join(target, "nested"))).mode & 0o7777).toBe(0o700);
  });

  it("copies an empty folder with zero file bytes and zero entries", async () => {
    const limits = { maxBytes: 0, maxEntries: 0, maxDepth: 0 };
    await unpackFolder(await packFolder(source, limits), target, limits);
    expect(await readdir(target)).toEqual([]);
  });

  const boundedOptions: [string, CopyOptions][] = [
    ["total bytes", { maxBytes: binary.length * 2 - 1 }],
    ["per-file bytes", { maxFileBytes: binary.length - 1 }],
    ["entries", { maxEntries: 1 }],
    ["depth", { maxDepth: 1 }],
  ];

  it.each(boundedOptions)("refuses a folder over the %s limit in both directions", async (_bound, options) => {
    await mkdir(join(source, "nested"));
    await writeFile(join(source, "nested", "fixture.bin"), binary);
    await writeFile(join(source, "other.bin"), binary);
    await expect(packFolder(source, options)).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
    await expect(unpackFolder(await packFolder(source), target, options))
      .rejects.toMatchObject({ code: "TRANSFER_FAILED" });
    await expectNoTarget();
  });

  it.each([
    ["connection loss during file", 514, true],
    ["connection loss after footer", undefined, true],
    ["truncated file", 514, false],
    ["incomplete footer", -512, false],
  ] as const)("cleans up after %s", async (_failure, end, disconnect) => {
    await writeFile(join(source, "fixture.bin"), binary);
    const complete = await collect(await packFolder(source));
    const partial = complete.subarray(0, end);
    let sent = false;
    const interrupted = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          controller.enqueue(partial);
          sent = true;
        } else if (disconnect) {
          controller.error(new Error("test connection lost"));
        } else {
          controller.close();
        }
      },
    }, { highWaterMark: 0 });

    await expect(unpackFolder(interrupted, target)).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
    await expectNoTarget();
  });

  it("cancels a waiting download and removes staging on abort", async () => {
    const abort = new AbortController();
    let cancelled = false;
    const waiting = new ReadableStream<Uint8Array>({
      pull() {
        abort.abort();
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 });

    await expect(unpackFolder(waiting, target, { signal: abort.signal }))
      .rejects.toMatchObject({ code: "ABORTED" });
    expect(cancelled).toBe(true);
    await expectNoTarget();
  });

  it("keeps a retryable error from the copy-out stream and removes staging", async () => {
    const memory = createInMemoryAdapter();
    const run = runfn({ providers: [{
      ...memory, capabilities: { ...memory.capabilities, archiveDownload: true },
      async archiveDownload() {
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new RunFnError("PROVIDER_BUSY", { requestId: "test-private-request" }));
          },
        });
      },
    }] });
    const machine = await run.machines.create({ provider: "memory", maxLifeMs: 20_000, leaseMs: 6_000 });
    try {
      const error = await machine.files.copyOut("source", target).catch((reason: unknown) => reason);
      expect(error).toMatchObject({ code: "PROVIDER_BUSY" });
      expect(error).not.toHaveProperty("requestId");
      await expectNoTarget();
    } finally {
      await machine.stop();
    }
  });

  it("uses the fixed copy-out path error while standalone unpacking names the entry", async () => {
    const credential = "test-copy-out-credential";
    const bytes = await fixtureArchive([{ name: credential + ":file" }]);
    const memory = createInMemoryAdapter({ secrets: [credential] });
    const { machines } = runfn({ providers: [{
      ...memory, capabilities: { ...memory.capabilities, archiveDownload: true },
      archiveDownload: async () => download(bytes),
    }] });
    const machine = await machines.create({ provider: "memory", maxLifeMs: 20_000 });
    try {
      await expect(machine.files.copyOut("source", target)).rejects.toMatchObject({
        code: "PATH_OUTSIDE", message: "The RunFn path is outside the allowed directory.",
      });
      await expectNoTarget();
      await expect(unpackFolder(download(bytes), target)).rejects.toMatchObject({
        code: "PATH_OUTSIDE", message: expect.stringContaining(credential),
      });
      await expectNoTarget();
    } finally {
      await machine.stop();
    }
  });

  it("refuses linked files in a source folder", async () => {
    await writeFile(join(source, "fixture.bin"), binary);
    await symlink("fixture.bin", join(source, "fixture-link"));
    await expect(packFolder(source)).rejects.toMatchObject({
      code: "PATH_OUTSIDE", message: expect.stringContaining('"fixture-link"'),
    });
    await rm(join(source, "fixture-link"));
    const shared = join(scratch, "shared.bin");
    await writeFile(shared, binary);
    await link(shared, join(source, "fixture-link"));
    await expect(packFolder(source)).rejects.toMatchObject({ code: "PATH_OUTSIDE" });
    await unpackFolder(await packFolder(source, { filter: path => path !== "fixture-link" }), target);
    expect(await readdir(target)).toEqual(["fixture.bin"]);
  });

  it("uses the fixed copy-in path error for a rejected source entry", async () => {
    const credential = "test-copy-in-credential";
    await symlink("missing", join(source, credential));
    const memory = createInMemoryAdapter({ secrets: [credential] });
    const archiveUpload = vi.fn(async () => {});
    const { machines } = runfn({ providers: [{
      ...memory, capabilities: { ...memory.capabilities, archiveUpload: true }, archiveUpload,
    }] });
    const machine = await machines.create({ provider: "memory", maxLifeMs: 20_000 });
    try {
      await expect(machine.files.copyIn(source, "target")).rejects.toMatchObject({
        code: "PATH_OUTSIDE", message: "The RunFn path is outside the allowed directory.",
      });
      expect(archiveUpload).not.toHaveBeenCalled();
    } finally {
      await machine.stop();
    }
  });

  it.each(["symlink", "link", "block-device", "character-device", "fifo", "contiguous-file"] as const)(
    "names a refused %s entry and removes staging", async type => {
      const bytes = await fixtureArchive([
        { name: "valid-file", body: binary },
        { name: "refused-entry", type, ...(type === "symlink" || type === "link" ? { linkname: "valid-file" } : {}) },
      ]);
      await expect(unpackFolder(download(bytes, 37), target)).rejects.toMatchObject({
        code: "PATH_OUTSIDE", message: expect.stringContaining('"refused-entry"'),
      });
      await expectNoTarget();
    },
  );

  it.each(["", "/absolute", "../parent", "folder/../parent", "a//b", "a\\b", "C:drive", "a\0b"])(
    "refuses an invalid archive name %j", async name => {
      const bytes = await fixtureArchive([{ name, body: binary }]);
      await expect(unpackFolder(download(bytes), target)).rejects.toMatchObject({ code: "PATH_OUTSIDE" });
      await expectNoTarget();
    },
  );

  it.each([
    ["duplicate", { name: "same" }, { name: "same" }],
    ["case alias", { name: "Folder/a" }, { name: "folder/b" }],
    ["file parent", { name: "parent" }, { name: "parent/child" }],
    ["file over implicit directory", { name: "parent/child" }, { name: "parent" }],
    ["directory over file", { name: "parent" }, { name: "parent", type: "directory" }],
  ] satisfies [string, FixtureEntry, FixtureEntry][])("refuses a %s", async (_label, first, second) => {
    const bytes = await fixtureArchive([first, second]);
    await expect(unpackFolder(download(bytes), target)).rejects.toMatchObject({ code: "PATH_OUTSIDE" });
    await expectNoTarget();
  });

  it("accepts an explicit directory after its implicit creation", async () => {
    const bytes = await fixtureArchive([
      { name: "./", type: "directory" },
      { name: "./nested/file.bin", body: binary, mode: 0o6666 },
      { name: "./nested/", type: "directory", mode: 0o1777 },
    ]);
    await unpackFolder(download(bytes, 37), target, { maxEntries: 2, maxFileBytes: binary.length });
    expect(await readFile(join(target, "nested", "file.bin"))).toEqual(binary);
    expect((await stat(join(target, "nested", "file.bin"))).mode & 0o7777).toBe(0o600);
    expect((await stat(join(target, "nested"))).mode & 0o7777).toBe(0o700);
  });

  it("refuses trailing data after a complete archive", async () => {
    const bytes = await fixtureArchive([{ name: "file.bin", body: binary }]);
    await expect(unpackFolder(download(Buffer.concat([bytes, bytes])), target))
      .rejects.toMatchObject({ code: "TRANSFER_FAILED" });
    await expectNoTarget();
  });

  it("keeps reading file contents as the outgoing stream is consumed", async () => {
    const file = join(source, "large.bin");
    await writeFile(file, binary);
    await truncate(file, 2 * 1024 * 1024);
    const archive = await packFolder(source);
    const reader = archive.getReader();
    try {
      expect((await reader.read()).done).toBe(false);
      await truncate(file, 0);
      const drain = async () => {
        while (!(await reader.read()).done) { /* Read the rest of the existing stream. */ }
      };
      await expect(drain()).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
    } finally {
      reader.releaseLock();
      await archive.cancel().catch(() => {});
    }
  });

  it("refuses an existing target without replacing it", async () => {
    await mkdir(target);
    await writeFile(join(target, "original.txt"), "test original");
    await expect(unpackFolder(await packFolder(source), target)).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
    expect(await readdir(target)).toEqual(["original.txt"]);
    expect(await readFile(join(target, "original.txt"), "utf8")).toBe("test original");
  });

  it.each(["empty", "filled"] as const)("handles an %s folder created after the last target check", async (kind) => {
    const replacesEmptyTarget = kind === "empty" && process.platform !== "win32";
    await writeFile(join(source, "copied.txt"), "test copy");
    const archive = await packFolder(source);
    const lstat = fs.lstatSync;
    let checks = 0;
    const hook = vi.spyOn(fs, "lstatSync").mockImplementation(((path: string, options?: fs.StatOptions) => {
      const result = lstat(path, options);
      if (basename(String(path)) === "target" && ++checks === 2) {
        fs.mkdirSync(target);
        if (kind === "filled") fs.writeFileSync(join(target, "original.txt"), "test original");
      }
      return result;
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
    try {
      const unpack = unpackFolder(archive, target);
      if (replacesEmptyTarget) await unpack;
      else await expect(unpack).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
    } finally {
      hook.mockRestore();
      syncBuiltinESMExports();
    }
    expect(checks).toBe(2);
    expect(await readdir(target)).toEqual(replacesEmptyTarget ? ["copied.txt"] : kind === "filled" ? ["original.txt"] : []);
    expect((await readdir(scratch)).sort()).toEqual(["source", "target"]);
  });
});
