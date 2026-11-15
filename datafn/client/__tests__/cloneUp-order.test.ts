/**
 * DATA-15 (0.1.0 backport): cloneUp pushes parents before children. The
 * remote here rejects a record whose reference points at a record it does not
 * hold yet, as a server with non-deferred foreign keys does.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatafnSchema } from "@datafn/core";
import { createDatafnClient } from "../src/client.js";
import { MemoryStorageAdapter } from "../src/adapters/memoryStorage.js";
import { DefaultHttpTransport } from "../src/transport/http.js";

const schema: DatafnSchema = {
  resources: [
    {
      name: "files",
      version: 1,
      fields: [
        { name: "title", type: "string", required: true },
        { name: "folderId", type: "string", required: false, nullable: true },
      ],
    },
    {
      name: "folders",
      version: 1,
      fields: [
        { name: "name", type: "string", required: true },
        { name: "parentId", type: "string", required: false, nullable: true },
        { name: "parentPath", type: "string", required: false, nullable: true },
      ],
    },
    {
      name: "links",
      version: 1,
      fields: [
        { name: "label", type: "string", required: true },
        { name: "peerId", type: "string", required: false, nullable: true },
      ],
    },
    {
      name: "alphas",
      version: 1,
      fields: [
        { name: "label", type: "string", required: true },
        { name: "betaId", type: "string", required: false, nullable: true },
      ],
    },
    {
      name: "betas",
      version: 1,
      fields: [
        { name: "label", type: "string", required: true },
        { name: "alphaId", type: "string", required: true, nullable: false },
      ],
    },
    {
      name: "nodes",
      version: 1,
      fields: [
        { name: "label", type: "string", required: true },
        { name: "peerId", type: "string", required: true, nullable: false },
      ],
    },
  ],
  relations: [
    { from: "folders", to: "folders", type: "htree", relation: "children", inverse: "parent", fkField: "parentId", pathField: "parentPath" },
    { from: "files", to: "folders", type: "many-one", relation: "folder", inverse: "files", fkField: "folderId" },
    { from: "links", to: "links", type: "many-one", relation: "peer", inverse: "peers", fkField: "peerId" },
    { from: "alphas", to: "betas", type: "many-one", relation: "beta", inverse: "alphas", fkField: "betaId" },
    { from: "betas", to: "alphas", type: "many-one", relation: "alpha", inverse: "betas", fkField: "alphaId" },
    { from: "nodes", to: "nodes", type: "many-one", relation: "peer", inverse: "peers", fkField: "peerId" },
  ],
};

const REFERENCES: Record<string, string> = {
  files: "folderId",
  folders: "parentId",
  links: "peerId",
  nodes: "peerId",
  alphas: "betaId",
  betas: "alphaId",
};

afterEach(() => {
  vi.restoreAllMocks();
});

function strictRemote() {
  const held = new Map<string, Record<string, unknown>>();
  const sent: Array<Record<string, any>> = [];
  vi.spyOn(DefaultHttpTransport.prototype, "push").mockImplementation((async (body: {
    mutations: Array<Record<string, any>>;
  }) => {
    for (const mutation of body.mutations) {
      sent.push(mutation);
      const field = REFERENCES[mutation.resource];
      const target = mutation.record?.[field];
      if (typeof target === "string" && target !== mutation.id && !held.has(target)) {
        return {
          ok: false,
          error: { code: "INTERNAL", message: "FOREIGN KEY constraint failed" },
        };
      }
      held.set(mutation.id, { ...(held.get(mutation.id) ?? {}), ...mutation.record });
    }
    return { ok: true, result: { ok: true, cursor: String(sent.length), errors: [] } };
  }) as any);
  return { held, sent };
}

function client(storage: MemoryStorageAdapter) {
  return createDatafnClient({
    clientId: "client:order",
    schema,
    storage,
    sync: { remote: "http://example.com" },
  });
}

describe("DATA-15: cloneUp ordering", () => {
  it("pushes a folder tree and files whose ids sort child-first", async () => {
    const storage = new MemoryStorageAdapter(["files", "folders", "links", "nodes", "alphas", "betas"]);
    await storage.upsertRecord("folders", { id: "folders:a", name: "Leaf", parentId: "folders:m", parentPath: "folders:z-folders:m" });
    await storage.upsertRecord("folders", { id: "folders:m", name: "Middle", parentId: "folders:z", parentPath: "folders:z" });
    await storage.upsertRecord("folders", { id: "folders:z", name: "Root", parentId: null, parentPath: "" });
    await storage.upsertRecord("files", { id: "files:1", title: "In leaf", folderId: "folders:a" });
    const { held, sent } = strictRemote();

    const result = await client(storage).sync.cloneUp({ pullAfter: false, batchSize: 2 });

    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(sent.map((m) => m.id)).toEqual(["folders:z", "folders:m", "folders:a", "files:1"]);
    expect(held.get("folders:a")).toMatchObject({ parentId: "folders:m", parentPath: "folders:z-folders:m" });
  });

  it("pushes a two-record reference cycle by setting one reference afterwards", async () => {
    const storage = new MemoryStorageAdapter(["files", "folders", "links", "nodes", "alphas", "betas"]);
    await storage.upsertRecord("links", { id: "links:a", label: "A", peerId: "links:b" });
    await storage.upsertRecord("links", { id: "links:b", label: "B", peerId: "links:a" });
    const { held, sent } = strictRemote();

    const result = await client(storage).sync.cloneUp({ pullAfter: false });

    expect(result.ok).toBe(true);
    expect(sent.map((m) => [m.id, m.record])).toEqual([
      ["links:b", { label: "B", peerId: null }],
      ["links:a", { label: "A", peerId: "links:b" }],
      ["links:b", { peerId: "links:a" }],
    ]);
    expect(held.get("links:b")).toMatchObject({ peerId: "links:a" });
  });

  it("reports a whole-batch rejection as a failure", async () => {
    const storage = new MemoryStorageAdapter(["files", "folders", "links", "nodes", "alphas", "betas"]);
    await storage.upsertRecord("files", { id: "files:x", title: "Orphan", folderId: "folders:missing" });
    strictRemote();
    const result = await client(storage).sync.cloneUp({ pullAfter: false });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatchObject({ message: "FOREIGN KEY constraint failed" });
  });

  it("pushes a record that references itself as it is", async () => {
    const storage = new MemoryStorageAdapter(["files", "folders", "links", "nodes", "alphas", "betas"]);
    await storage.upsertRecord("nodes", { id: "nodes:1", label: "One", peerId: "nodes:1" });
    const { sent } = strictRemote();
    const result = await client(storage).sync.cloneUp({ pullAfter: false });
    expect(result.ok).toBe(true);
    expect(sent.map((m) => [m.id, m.record])).toEqual([["nodes:1", { label: "One", peerId: "nodes:1" }]]);
  });

  it("never unsets a non-nullable reference in a cycle", async () => {
    const storage = new MemoryStorageAdapter(["files", "folders", "links", "nodes", "alphas", "betas"]);
    await storage.upsertRecord("nodes", { id: "nodes:a", label: "A", peerId: "nodes:b" });
    await storage.upsertRecord("nodes", { id: "nodes:b", label: "B", peerId: "nodes:a" });
    const { held, sent } = strictRemote();
    // Both records already exist on the server.
    held.set("nodes:a", { label: "A", peerId: "nodes:a" });
    held.set("nodes:b", { label: "B", peerId: "nodes:b" });

    const result = await client(storage).sync.cloneUp({ pullAfter: false });
    expect(result.ok).toBe(true);
    expect(sent.every((m) => typeof m.record.peerId === "string")).toBe(true);
    expect(held.get("nodes:a")).toMatchObject({ peerId: "nodes:b" });
  });

  it("reports a rejected new non-nullable cycle with the reference it could not break", async () => {
    const storage = new MemoryStorageAdapter(["files", "folders", "links", "nodes", "alphas", "betas"]);
    await storage.upsertRecord("nodes", { id: "nodes:a", label: "A", peerId: "nodes:b" });
    await storage.upsertRecord("nodes", { id: "nodes:b", label: "B", peerId: "nodes:a" });
    const { sent } = strictRemote();
    const result = await client(storage).sync.cloneUp({ pullAfter: false });
    expect(result.ok).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({ code: "REFERENCE_CYCLE", path: "record.peerId" }),
    );
    expect(sent.every((m) => m.record?.peerId !== null)).toBe(true);
  });

  it("breaks a cycle across resources at its nullable reference", async () => {
    const storage = new MemoryStorageAdapter(["files", "folders", "links", "nodes", "alphas", "betas"]);
    await storage.upsertRecord("alphas", { id: "alphas:1", label: "A", betaId: "betas:1" });
    await storage.upsertRecord("betas", { id: "betas:1", label: "B", alphaId: "alphas:1" });
    const { held, sent } = strictRemote();
    const result = await client(storage).sync.cloneUp({ pullAfter: false });
    expect(result.ok).toBe(true);
    expect(sent.map((m) => [m.id, m.record])).toEqual([
      ["alphas:1", { label: "A", betaId: null }],
      ["betas:1", { label: "B", alphaId: "alphas:1" }],
      ["alphas:1", { betaId: "betas:1" }],
    ]);
    expect(held.get("alphas:1")).toMatchObject({ betaId: "betas:1" });
  });
});
