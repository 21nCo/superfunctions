import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  KV_RESOURCE_NAME,
  isDatafnE2eeEnvelope,
  type DatafnSchema,
} from "@datafn/core";
import {
  assertRemoteQueryAllowedForE2ee,
  assertRemoteSearchAllowedForE2ee,
  decryptCloneResultForE2ee,
  encryptMutationPayloadForE2ee,
  prepareTransactPayloadForE2ee,
  type DatafnE2eeProvider,
} from "../src/e2ee.js";
import { createDatafnClient } from "../src/client.js";
import { DefaultHttpTransport } from "../src/transport/http.js";
import { createPasswordWrappedKeyProvider } from "../src/index.js";
import { MemoryKeyEnvelopeStore } from "./helpers/password-wrapped-key-store.js";

const schema: DatafnSchema = {
  capabilities: ["timestamps", "audit", "trash"],
  resources: [
    {
      name: "project",
      version: 1,
      fields: [{ name: "name", type: "string", required: true }],
    },
    {
      name: "task",
      version: 1,
      fields: [
        { name: "title", type: "string", required: true },
        { name: "notes", type: "string", required: false, nullable: true },
        { name: "projectId", type: "string", required: false, nullable: true },
        { name: "parentId", type: "string", required: false, nullable: true },
        { name: "parentPath", type: "string", required: false, nullable: true },
      ],
    },
  ],
  relations: [
    { from: "project", to: "task", type: "one-many" },
    { from: "task", to: "task", type: "htree" },
  ],
};

function createProvider(keyRef = "test-key"): DatafnE2eeProvider {
  return {
    keyRef,
    async encrypt({ plaintext, resource, id, field, aad }) {
      return {
        __datafnE2ee: 1,
        alg: "AES-GCM",
        keyRef,
        iv: `${resource}:${id}:${field}`,
        data: JSON.stringify({
          plaintext: [...plaintext],
          aad: [...aad],
        }),
      };
    },
    async decrypt({ envelope }) {
      const parsed = JSON.parse(envelope.data) as { plaintext: number[] };
      return new Uint8Array(parsed.plaintext);
    },
  };
}

describe("DataFn E2EE client transforms", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("decrypts a record written before password rewrap on a fresh client", async () => {
    const options = { namespace: "example-records", store: new MemoryKeyEnvelopeStore() };
    const writer = createPasswordWrappedKeyProvider(options);
    const firstPassword = "test-original-password";
    const newPassword = "test-rotated-password";
    const metadata = await writer.create(firstPassword);
    const id = "task:before-rewrap";
    const record = { id, notes: "Keep this record after the device retires" };
    const encrypted = await encryptMutationPayloadForE2ee(
      schema,
      { enabled: true, provider: writer },
      { operation: "insert", resource: "task", id, record },
    ) as { record: Record<string, unknown> };
    expect(isDatafnE2eeEnvelope(encrypted.record.notes)).toBe(true);

    await expect(writer.rewrap(newPassword)).resolves.toEqual(metadata);
    writer.dispose();
    const reader = createPasswordWrappedKeyProvider(options);
    await expect(reader.unlock(firstPassword)).rejects.toMatchObject({ code: "unlock-failed" });
    await reader.unlock(newPassword);
    const result = await decryptCloneResultForE2ee(
      schema,
      { enabled: true, provider: reader },
      { ok: true, data: { task: [JSON.parse(JSON.stringify(encrypted.record))] }, cursors: {}, next: {} },
    );
    expect(result.data.task?.[0]).toEqual(record);
  });

  it("encrypts data fields while leaving capability and relationship fields plain", async () => {
    const record = {
      id: "task:1",
      title: "Ship E2EE",
      notes: "Local clone stays searchable",
      projectId: "project:1",
      parentId: "task:0",
      parentPath: "task:0",
      createdAt: 1710000000000,
      createdBy: "user:1",
      updatedAt: 1710000000001,
      updatedBy: "user:1",
      trashedAt: null,
      trashedBy: null,
    };

    const encrypted = (await encryptMutationPayloadForE2ee(
      schema,
      { enabled: true, provider: createProvider() },
      {
        operation: "insert",
        resource: "task",
        id: "task:1",
        record,
      },
    )) as { record: Record<string, unknown> };

    expect(isDatafnE2eeEnvelope(encrypted.record.title)).toBe(true);
    expect(isDatafnE2eeEnvelope(encrypted.record.notes)).toBe(true);
    expect(encrypted.record.id).toBe("task:1");
    expect(encrypted.record.projectId).toBe("project:1");
    expect(encrypted.record.parentId).toBe("task:0");
    expect(encrypted.record.parentPath).toBe("task:0");
    expect(encrypted.record.createdAt).toBe(1710000000000);
    expect(encrypted.record.createdBy).toBe("user:1");
    expect(encrypted.record.updatedAt).toBe(1710000000001);
    expect(encrypted.record.updatedBy).toBe("user:1");
    expect(encrypted.record.trashedAt).toBeNull();
    expect(encrypted.record.trashedBy).toBeNull();

    const decrypted = await decryptCloneResultForE2ee(
      schema,
      { enabled: true, provider: createProvider() },
      {
        ok: true,
        data: {
          task: [encrypted.record],
        },
        cursors: {},
        next: {},
      },
    );

    expect(decrypted.data.task?.[0]).toEqual(record);
  });

  it("encrypts user data that merely resembles an E2EE envelope", async () => {
    const collidingValue = {
      __datafnE2ee: 1 as const,
      alg: "AES-GCM",
      keyRef: "user-controlled",
      iv: "not-provider-output",
      data: "not-ciphertext",
    };

    const encrypted = (await encryptMutationPayloadForE2ee(
      schema,
      { enabled: true, provider: createProvider() },
      {
        operation: "insert",
        resource: "task",
        id: "task:collision",
        record: { id: "task:collision", notes: collidingValue },
      },
    )) as { record: Record<string, unknown> };

    expect(encrypted.record.notes).not.toBe(collidingValue);
    expect(isDatafnE2eeEnvelope(encrypted.record.notes)).toBe(true);
    const decrypted = await decryptCloneResultForE2ee(
      schema,
      { enabled: true, provider: createProvider() },
      { ok: true, data: { task: [encrypted.record] }, cursors: {}, next: {} },
    );
    expect(decrypted.data.task?.[0]?.notes).toEqual(collidingValue);
  });

  it("does not reuse an envelope across provider key contexts", async () => {
    const firstProvider = createProvider();
    const decrypt = vi.spyOn(firstProvider, "decrypt");
    const first = (await encryptMutationPayloadForE2ee(
      schema,
      { enabled: true, provider: firstProvider },
      {
        operation: "insert",
        resource: "task",
        id: "task:rekey",
        record: { id: "task:rekey", notes: "secret" },
      },
    )) as { record: Record<string, unknown> };
    const nextProvider = createProvider("next-key");
    const encrypt = vi.spyOn(nextProvider, "encrypt");

    const reencrypted = (await encryptMutationPayloadForE2ee(
      schema,
      { enabled: true, provider: nextProvider },
      {
        operation: "merge",
        resource: "task",
        id: "task:rekey",
        record: { id: "task:rekey", notes: first.record.notes },
      },
    )) as { record: Record<string, unknown> };

    expect(encrypt).toHaveBeenCalledOnce();
    expect(decrypt).toHaveBeenCalledOnce();
    expect(reencrypted.record.notes).not.toBe(first.record.notes);
    expect((reencrypted.record.notes as { keyRef: string }).keyRef).toBe("next-key");

    const decrypted = await decryptCloneResultForE2ee(
      schema,
      { enabled: true, provider: nextProvider },
      { ok: true, data: { task: [reencrypted.record] }, cursors: {}, next: {} },
    );
    expect(decrypted.data.task?.[0]?.notes).toBe("secret");
  });

  it("blocks direct remote query and search while allowing plaintext KV query", () => {
    const e2ee = { enabled: true, provider: createProvider() };

    expect(() =>
      assertRemoteQueryAllowedForE2ee(e2ee, { resource: "task" }),
    ).toThrow("Direct server query is unavailable");
    expect(() => assertRemoteSearchAllowedForE2ee(e2ee)).toThrow(
      "Direct server search is unavailable",
    );
    expect(() =>
      assertRemoteQueryAllowedForE2ee(e2ee, { resource: KV_RESOURCE_NAME }),
    ).not.toThrow();
  });

  it("encrypts transaction mutation steps before remote transport", async () => {
    const prepared = await prepareTransactPayloadForE2ee(
      schema,
      { enabled: true, provider: createProvider() },
      {
        transactionId: "tx:e2ee",
        atomic: true,
        steps: [
          {
            mutation: {
              operation: "insert",
              resource: "task",
              id: "task:1",
              record: {
                id: "task:1",
                title: "Encrypted in transit",
                projectId: "project:1",
              },
            },
          },
        ],
      },
    ) as { steps: Array<{ mutation: { record: Record<string, unknown> } }> };

    expect(isDatafnE2eeEnvelope(prepared.steps[0]!.mutation.record.title)).toBe(true);
    expect(prepared.steps[0]!.mutation.record.projectId).toBe("project:1");
  });

  it("rejects transaction queries against encrypted resources", async () => {
    await expect(prepareTransactPayloadForE2ee(
      schema,
      { enabled: true, provider: createProvider() },
      {
        steps: [{ query: { resource: "task", select: ["id", "title"] } }],
      },
    )).rejects.toMatchObject({
      code: "DFQL_UNSUPPORTED",
      details: { path: "query" },
    });
  });

  it("joins encrypted direct edits and emits the combined plaintext record", async () => {
    const send = vi.spyOn(DefaultHttpTransport.prototype, "mutation")
      .mockResolvedValue({ ok: true, result: { ok: true, mutationId: "test-save" } });
    const client = createDatafnClient({
      schema,
      sync: { remote: "https://test.invalid/datafn" },
      e2ee: { enabled: true, provider: createProvider() },
    });
    const applied = vi.fn();
    client.subscribe(applied, { type: ["mutation_applied"] });
    const edit = { operation: "merge", resource: "task", version: 1, id: "task:encrypted", debounceKey: "typing" };

    try {
      const title = client.mutate({ ...edit, record: { title: "Draft" } });
      const notes = client.mutate({ ...edit, record: { notes: "Saved together" } });
      await setImmediate();
      await client.flush();
      await Promise.all([title, notes]);
      expect(send).toHaveBeenCalledTimes(1);
      const { record } = send.mock.calls[0][0] as { record: Record<string, unknown> };
      expect(isDatafnE2eeEnvelope(record.title)).toBe(true);
      expect(isDatafnE2eeEnvelope(record.notes)).toBe(true);
      expect(applied).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        record: { title: "Draft", notes: "Saved together" },
      }));
    } finally {
      await client.destroy();
    }
  });

  it.each([true, false])("releases a ready encrypted edit while a later one prepares (page close=%s)", async (closing) => {
    const window = new EventTarget();
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", new EventTarget());
    vi.useFakeTimers();
    let resumeEncryption!: () => void;
    const preparing = new Promise<void>((resolve) => { resumeEncryption = resolve; });
    const provider = createProvider();
    const encrypt = provider.encrypt;
    vi.spyOn(provider, "encrypt").mockImplementation(async (input) => {
      if (input.field === "notes") await preparing;
      return encrypt(input);
    });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({
      ok: true, result: { ok: true, mutationId: "test-save" },
    }));
    const client = createDatafnClient({
      schema,
      sync: { remote: "https://test.invalid/datafn", http: { fetch } },
      e2ee: { enabled: true, provider },
    });
    const edit = { operation: "merge", resource: "task", version: 1, id: "task:encrypted", debounceKey: "typing" };
    try {
      const ready = client.mutate({ ...edit, record: { title: "Send now" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).not.toHaveBeenCalled();
      const later = client.mutate({ ...edit, record: { notes: "Preparing" } });
      await vi.advanceTimersByTimeAsync(0);
      if (closing) window.dispatchEvent(new Event("pagehide"));
      const drain = closing ? undefined : client.flush();
      await vi.advanceTimersByTimeAsync(0);
      const sent = fetch.mock.calls.length;
      resumeEncryption();
      await Promise.all([ready, later, drain]);
      expect(sent).toBe(1);
      expect(fetch.mock.calls[0][1]?.keepalive === true).toBe(closing);
    } finally {
      resumeEncryption();
      await client.destroy();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("encrypts bare transaction mutations before transport", async () => {
    const transact = vi.spyOn(DefaultHttpTransport.prototype, "transact")
      .mockResolvedValue({ ok: true, result: { ok: true, results: [] } });
    const client = createDatafnClient({
      schema,
      sync: { remote: "http://example.com" },
      clientId: "e2ee-transact-client",
      e2ee: { enabled: true, provider: createProvider() },
    });

    await client.transact({
      steps: [{
        operation: "insert",
        resource: "task",
        id: "task:bare",
        record: { id: "task:bare", title: "Bare secret" },
      }],
    });

    const transported = transact.mock.calls[0]?.[0] as {
      steps: Array<{ record: Record<string, unknown> }>;
    };
    expect(isDatafnE2eeEnvelope(transported.steps[0]!.record.title)).toBe(true);
  });

  it("rejects bare encrypted-resource transaction queries before transport", async () => {
    const transact = vi.spyOn(DefaultHttpTransport.prototype, "transact")
      .mockResolvedValue({ ok: true, result: { ok: true, results: [] } });
    const client = createDatafnClient({
      schema,
      sync: { remote: "http://example.com" },
      clientId: "e2ee-query-client",
      e2ee: { enabled: true, provider: createProvider() },
    });

    await expect(client.transact({
      steps: [{ resource: "task", select: ["id", "title"] }],
    })).rejects.toMatchObject({
      code: "DFQL_UNSUPPORTED",
      details: { path: "query" },
    });
    expect(transact).not.toHaveBeenCalled();
  });
});
