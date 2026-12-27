import { afterEach, describe, expect, it, vi } from "vitest";
import { IndexedDbStorageAdapter } from "../src/index.js";

// Node has no IndexedDB. In a browser run the real one is used.
if (typeof indexedDB === "undefined") await import("fake-indexeddb/auto");

const BASE = "storage-presence";
const NAMESPACE = "org-1:user-1";
const DB_NAME = "storage-presence_org-1_user-1";

const schema = {
  resources: [
    {
      name: "tasks",
      version: 1,
      fields: [{ name: "title", type: "string" as const, required: false }],
    },
  ],
  relations: [],
};

async function findDatabase(): Promise<IDBDatabaseInfo | undefined> {
  return (await indexedDB.databases()).find(({ name }) => name === DB_NAME);
}

const legacyRow = { resource: "tasks", id: "task:0", title: "Old store task" };

/** A version 1 database: a row in the old shared store and one in a per-resource store. */
async function createLegacyDatabase(): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result
        .createObjectStore("records", { keyPath: ["resource", "id"] })
        .put(legacyRow);
      request.result
        .createObjectStore("tasks", { keyPath: "id" })
        .put({ id: "task:1", title: "Legacy task" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.close();
}

/** Reads the old shared store directly: the adapter does not use it. */
async function readLegacyRows(): Promise<unknown[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction("records").objectStore("records").getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
});

describe("IndexedDbStorageAdapter.probeNamespace", () => {
  it("reports an absent namespace and leaves no database behind", async () => {
    const open = vi.spyOn(indexedDB, "open");
    try {
      await expect(IndexedDbStorageAdapter.probeNamespace(BASE, NAMESPACE)).resolves.toBe("absent");
      expect(open).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
    await expect(findDatabase()).resolves.toBeUndefined();
  });

  it("finds the database that createForNamespace makes", async () => {
    const storage = IndexedDbStorageAdapter.createForNamespace(BASE, NAMESPACE, undefined, schema);
    try {
      await storage.upsertRecord("tasks", { id: "task:1", title: "New task" });
      expect(storage.dbName).toBe(DB_NAME);
      await expect(IndexedDbStorageAdapter.probeNamespace(BASE, NAMESPACE)).resolves.toBe("present");
      await expect(IndexedDbStorageAdapter.probeNamespace(BASE, "org-1:user-2")).resolves.toBe("absent");
    } finally {
      await storage.close();
    }
  });

  it("reports a legacy database without upgrading it and keeps it readable", async () => {
    await createLegacyDatabase();

    await expect(IndexedDbStorageAdapter.probeNamespace(BASE, NAMESPACE)).resolves.toBe("present");
    expect((await findDatabase())?.version).toBe(1);
    await expect(readLegacyRows()).resolves.toEqual([legacyRow]);

    const storage = IndexedDbStorageAdapter.createForNamespace(BASE, NAMESPACE, undefined, schema);
    try {
      await expect(storage.getRecord("tasks", "task:1")).resolves.toMatchObject({ title: "Legacy task" });
    } finally {
      await storage.close();
    }
  });

  it("reports unsupported when the host cannot list databases", async () => {
    const open = vi.fn();
    vi.stubGlobal("indexedDB", { open });
    await expect(IndexedDbStorageAdapter.probeNamespace(BASE, NAMESPACE)).resolves.toBe("unsupported");
    expect(open).not.toHaveBeenCalled();

    vi.stubGlobal("indexedDB", undefined);
    await expect(IndexedDbStorageAdapter.probeNamespace(BASE, NAMESPACE)).resolves.toBe("unsupported");
  });

  it("rejects instead of reporting absent when listing fails", async () => {
    vi.stubGlobal("indexedDB", { databases: () => Promise.reject(new Error("test listing failure")) });
    await expect(IndexedDbStorageAdapter.probeNamespace(BASE, NAMESPACE)).rejects.toThrow(
      "test listing failure",
    );
  });
});
