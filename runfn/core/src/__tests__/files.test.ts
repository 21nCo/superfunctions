import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { RunFnError } from "../errors.js";
import { guardTransferStream } from "../transfer.js";
import {
  describeWorkspaceFile,
  manifestDigest,
  prepareWorkspaceApply,
  validateWorkspacePath,
  type WorkspaceApplyOptions,
  type WorkspaceFile,
} from "../files.js";

function workspaceFile(path: string, bytes: Uint8Array = Uint8Array.of(0, 255), executable = false): WorkspaceFile {
  return { path, bytes, executable };
}

function applyOptions(overrides: Partial<WorkspaceApplyOptions> = {}): WorkspaceApplyOptions {
  const digest = manifestDigest([]);
  return { operationId: "test-operation", baseDigest: digest, digest, updates: [], deletes: [], ...overrides };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("workspace paths", () => {
  it.each(["app.ts", "src/café noir.ts", "emoji/😀.txt", ".config/settings", "dir/file..txt"])(
    "preserves the spelling of %s",
    (path) => {
      expect(validateWorkspacePath(path)).toBe(path);
    },
  );

  it.each([
    null, 5, "", "/file", "dir//file", "dir/", "dir/../file", "..", ".", "dir/./file",
    "dir\\file", "C:relative", "C:/absolute", "dir/file\0", "dir/file\u0001",
    "file:stream", "dir/aux.txt", "dir/NUL .txt", "dir/COM¹.txt", "dir/CONOUT$",
    "dir/name.", "dir/name ", "cafe\u0301", "dir/\uD800", "é".repeat(128), "a/".repeat(64) + "file",
    Array.from({ length: 17 }, () => "a".repeat(250)).join("/"),
  ])("rejects the unsafe path %j", (path) => {
    expect(() => validateWorkspacePath(path)).toThrow(expect.objectContaining({ code: "PATH_OUTSIDE" }));
  });
});

describe("workspace manifests", () => {
  it("describes exactly the bytes in a binary view and preserves the execute bit", () => {
    const bytes = Buffer.from([1, 0, 255, 2]).subarray(1, 3);
    expect(describeWorkspaceFile(workspaceFile("bin/tool", bytes, true))).toEqual({
      path: "bin/tool",
      size: 2,
      executable: true,
      digest: sha256(Uint8Array.of(0, 255)),
    });
  });

  it("hashes the entry count and length-delimited records in UTF-8 byte order", () => {
    const lowPath = "\uE000";
    const highPath = "😀";
    const low = describeWorkspaceFile(workspaceFile(lowPath, Uint8Array.of(7), true));
    const high = describeWorkspaceFile(workspaceFile(highPath, new Uint8Array(0)));

    const encoded = Buffer.concat([
      Buffer.from([0, 0, 0, 2]),
      Buffer.from([0, 0, 0, 3]),
      Buffer.from(lowPath),
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 1, 1]),
      Buffer.from(low.digest, "hex"),
      Buffer.from([0, 0, 0, 4]),
      Buffer.from(highPath),
      Buffer.alloc(9),
      Buffer.from(high.digest, "hex"),
    ]);
    expect(manifestDigest([high, low])).toBe(sha256(encoded));
    expect(manifestDigest([low, high])).toBe(sha256(encoded));
    expect(manifestDigest([])).toBe(sha256(Buffer.alloc(4)));
  });

  const entry = describeWorkspaceFile(workspaceFile("source/file"));
  it.each([
    { path: "source/renamed" },
    { size: 0x1_0000_0002 },
    { executable: true },
    { digest: sha256(Uint8Array.of(1)) },
  ])("includes %j in the manifest digest", (change) => {
    expect(manifestDigest([{ ...entry, ...change }])).not.toBe(manifestDigest([entry]));
  });

  it.each([{ size: -1 }, { size: 0.5 }, { size: Number.MAX_SAFE_INTEGER + 1 }, { digest: "test-digest" }])(
    "rejects malformed manifest fields %j",
    (change) => {
      expect(() => manifestDigest([{ ...entry, ...change }]))
        .toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    },
  );

  it.each(["source/file", "Source/other", "source/file/child"])("rejects manifest alias or collision %s", (path) => {
    expect(() => manifestDigest([entry, { ...entry, path }]))
      .toThrow(expect.objectContaining({ code: "PATH_OUTSIDE" }));
  });
});

describe("workspace apply preflight", () => {
  it("copies the exact byte view, records and arrays, and passes through the signal", () => {
    const bytes = Buffer.from([1, 0, 255, 2]);
    const file = workspaceFile("bin/tool", bytes.subarray(1, 3), true);
    const updates = [file];
    const deletes = ["bin/old"];
    const signal = new AbortController().signal;
    const input = applyOptions({ updates, deletes, signal, digest: manifestDigest([describeWorkspaceFile(file)]) });
    const prepared = prepareWorkspaceApply(input);

    expect(prepared.operationId).toBe(input.operationId);
    expect(prepared.baseDigest).toBe(input.baseDigest);
    expect(prepared.digest).toBe(input.digest);
    expect(prepared.signal).toBe(signal);
    bytes.fill(3);
    file.path = "changed";
    file.executable = false;
    updates.length = 0;
    deletes[0] = "changed";
    expect(prepared.updates).toEqual([workspaceFile("bin/tool", Uint8Array.of(0, 255), true)]);
    expect(prepared.deletes).toEqual(["bin/old"]);
  });

  it.each([
    { updates: ["a", "a"], deletes: [] },
    { updates: [], deletes: ["a", "a"] },
    { updates: ["a"], deletes: ["a"] },
    { updates: ["a"], deletes: ["A"] },
    { updates: ["Dir/file"], deletes: ["dir/old"] },
    { updates: ["Straße/file"], deletes: ["STRASSE/old"] },
    { updates: ["a", "a-before", "a/b"], deletes: [] },
    { updates: ["a/b"], deletes: ["A"] },
    { updates: [], deletes: ["a/b", "a"] },
  ])("rejects duplicate, alias and prefix collisions in %j", ({ updates, deletes }) => {
    const input = applyOptions({ updates: updates.map((path) => workspaceFile(path)), deletes });
    expect(() => prepareWorkspaceApply(input)).toThrow(expect.objectContaining({ code: "PATH_OUTSIDE" }));
  });

  it.each([
    { operationId: "" },
    { baseDigest: "test-digest" },
    { digest: "A".repeat(64) },
    { digest: "a".repeat(64) + "\n" },
    { deletes: Array.from({ length: 10_000 }, (_, index) => `file-${index}`), updates: [workspaceFile("new")] },
  ])("rejects invalid metadata or an oversized entry count", (overrides) => {
    expect(() => prepareWorkspaceApply(applyOptions(overrides)))
      .toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("rejects a batch over the aggregate byte limit", () => {
    const bytes = new Uint8Array(32 * 1024 * 1024 + 1);
    const updates = [workspaceFile("a", bytes), workspaceFile("b", bytes)];
    expect(() => prepareWorkspaceApply(applyOptions({ updates })))
      .toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("rejects detached or shared backing buffers", () => {
    const detached = new Uint8Array(1);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    for (const bytes of [detached, new Uint8Array(new SharedArrayBuffer(1))]) {
      const file = workspaceFile("test-file", bytes);
      expect(() => describeWorkspaceFile(file)).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
      expect(() => prepareWorkspaceApply(applyOptions({ updates: [file] })))
        .toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    }
  });

  it("refuses a pre-aborted apply with a stable error", () => {
    const signal = AbortSignal.abort(new Error("test abort reason"));
    expect(() => prepareWorkspaceApply(applyOptions({ signal })))
      .toThrow(expect.objectContaining({ code: "ABORTED", mayHaveRun: false }));
  });
});

describe("guarded uploads", () => {
  it("only exposes backing storage for the bytes released by the transfer guard", async () => {
    const credential = Buffer.from("test-value");
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from("safe test-"));
        controller.enqueue(Buffer.from("value"));
        controller.close();
      },
    });
    const reader = guardTransferStream(source, credential).getReader();
    const { value } = await reader.read();
    expect(value?.byteOffset).toBe(0);
    expect(value?.buffer.byteLength).toBe(value?.byteLength);
    await expect(reader.read()).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
  });

  it("releases a stalled source and reports cancellation while its next read is pending", async () => {
    const abort = new AbortController();
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const cleanup = vi.fn(async () => {});
    let notifyPull!: () => void;
    const pulling = new Promise<void>((resolve) => { notifyPull = resolve; });
    const source = new ReadableStream<Uint8Array>({
      pull: notifyPull,
      cancel,
    }, { highWaterMark: 0 });
    const translate = vi.fn(() => new RunFnError("ABORTED"));
    const reader = guardTransferStream(source, Buffer.from("test-value"), cleanup, abort.signal, translate).getReader();
    const pending = reader.read();
    const rejected = expect(pending).rejects.toMatchObject({ code: "ABORTED" });
    await pulling;
    abort.abort();

    expect(source.locked).toBe(false);
    await rejected;
    expect(translate).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();
  });
});
