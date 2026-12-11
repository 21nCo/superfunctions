import { describe, expect, it, vi } from "vitest";
import {
  createPasswordWrappedKeyProvider,
  type PasswordWrappedKeyEnvelopeSnapshot,
  type PasswordWrappedKeyLegacyDecoder,
  type PasswordWrappedKeyProvider,
} from "../src/index.js";
import { MemoryKeyEnvelopeStore } from "./helpers/password-wrapped-key-store.js";

const namespace = "example-workspace:alpha";
const otherNamespace = "example-workspace:beta";
const password = "test-password-🌿";
const nextPassword = "test-replacement-password";
const encoder = new TextEncoder();
const record = {
  resource: "task",
  id: "task:example",
  field: "notes",
  aad: encoder.encode("test-associated-data"),
  plaintext: encoder.encode("test record contents"),
};

function fixture() {
  const store = new MemoryKeyEnvelopeStore();
  const open = (options?: { namespace?: string; legacyDecoder?: PasswordWrappedKeyLegacyDecoder }) =>
    createPasswordWrappedKeyProvider({ namespace, store, ...options });

  async function provisioned(writer = open()) {
    const metadata = await writer.create(password);
    const snapshot = (await store.read(namespace))!;
    return { store, open, writer, metadata, snapshot };
  }

  return { store, open, provisioned };
}

async function expectRejectedWithoutMutation(
  provider: PasswordWrappedKeyProvider,
  store: MemoryKeyEnvelopeStore,
  namespace: string,
  snapshot: PasswordWrappedKeyEnvelopeSnapshot | null,
) {
  expect(provider.getMetadata()).toBeNull();
  expect(await store.read(namespace)).toEqual(snapshot);
}

async function expectRecoverable(
  open: () => PasswordWrappedKeyProvider,
  password: string,
  envelope: Awaited<ReturnType<PasswordWrappedKeyProvider["encrypt"]>>,
) {
  const reader = open();
  await reader.unlock(password);
  await expect(reader.decrypt({ ...record, envelope })).resolves.toEqual(record.plaintext);
}

async function crossRealmKey() {
  if (typeof document === "undefined") {
    const { runInNewContext } = await import("node:vm");
    return runInNewContext("new Uint8Array(32).fill(7)") as Uint8Array;
  }

  const frame = document.createElement("iframe");
  document.body.append(frame);
  try {
    const { Uint8Array: RealmUint8Array } = frame.contentWindow as Window & typeof globalThis;
    return new RealmUint8Array(32).fill(7);
  } finally {
    frame.remove();
  }
}

function alterBase64(value: string) {
  return (value[0] === "A" ? "B" : "A") + value.slice(1);
}

function legacyEnvelope(payload: string) {
  return JSON.stringify({ version: 0, namespace, payload });
}

describe("password-wrapped DataFn E2EE key provider", () => {
  it("can be opened by a new client with the password and authenticates record context", async () => {
    const { store, open, provisioned } = fixture();
    const creator = open();
    await expect(creator.encrypt(record)).rejects.toMatchObject({ code: "locked" });
    await expect(creator.unlock(password)).rejects.toMatchObject({ code: "missing-envelope" });
    const { metadata, snapshot } = await provisioned(creator);
    const cipher = await creator.encrypt(record);
    expect(await creator.encrypt(record)).not.toEqual(cipher);
    creator.dispose();

    const reader = open();
    await expect(reader.unlock("test-wrong-password")).rejects.toMatchObject({ code: "unlock-failed" });
    await expectRejectedWithoutMutation(reader, store, namespace, snapshot);
    await expect(reader.unlock(password)).resolves.toEqual(metadata);
    expect(reader.keyRef).toBe(cipher.keyRef);
    const input = { ...record, envelope: cipher };
    await expect(reader.decrypt(input)).resolves.toEqual(record.plaintext);
    await expect(reader.decrypt({ ...input, id: "task:other" })).rejects.toThrow();
    await expect(reader.decrypt({ ...input, aad: encoder.encode("different data") })).rejects.toThrow();
  });

  it.each([
    ["ciphertext tampering", "unlock-failed", (value: Record<string, string>) =>
      JSON.stringify({ ...value, data: alterBase64(value.data) })],
    ["key reference tampering", "unlock-failed", (value: Record<string, string>) =>
      JSON.stringify({ ...value, keyRef: "different-key-ref" })],
    ["invalid salt length", "invalid-envelope", (value: Record<string, string>) =>
      JSON.stringify({ ...value, salt: "short" })],
    ["unknown version", "invalid-envelope", (value: Record<string, string>) =>
      JSON.stringify({ ...value, version: 2 })],
    ["false legacy header", "invalid-envelope", (value: Record<string, string>) =>
      JSON.stringify({ ...value, version: 0, payload: "test-payload" })],
    ["oversized legacy payload", "invalid-envelope", () => legacyEnvelope("x".repeat(16_384))],
    ["malformed JSON", "invalid-envelope", () => "{"],
  ] as const)("rejects %s without writing or dispatching to the legacy decoder", async (_, code, alter) => {
    const { store, open, snapshot: original } = await fixture().provisioned();
    store.seed(namespace, alter(JSON.parse(original.envelope)));
    const snapshot = await store.read(namespace);
    const legacyDecoder = vi.fn<PasswordWrappedKeyLegacyDecoder>();
    const reader = open({ legacyDecoder });

    await expect(reader.unlock(password)).rejects.toMatchObject({ code });
    expect(legacyDecoder).not.toHaveBeenCalled();
    await expectRejectedWithoutMutation(reader, store, namespace, snapshot);
  });

  it("rejects an envelope copied across namespaces, including when its header is rewritten", async () => {
    const { store, open, snapshot: original } = await fixture().provisioned();
    store.seed(otherNamespace, original.envelope);
    const other = open({ namespace: otherNamespace });
    const copied = await store.read(otherNamespace);
    await expect(other.unlock(password)).rejects.toMatchObject({ code: "namespace-mismatch" });
    await expectRejectedWithoutMutation(other, store, otherNamespace, copied);

    store.seed(otherNamespace, JSON.stringify({ ...JSON.parse(original.envelope), namespace: otherNamespace }));
    const snapshot = await store.read(otherNamespace);
    await expect(other.unlock(password)).rejects.toMatchObject({ code: "unlock-failed" });
    await expectRejectedWithoutMutation(other, store, otherNamespace, snapshot);
    expect(await store.read(namespace)).toEqual(original);
  });

  it("atomically provisions only one key when two clients create concurrently", async () => {
    const { open } = fixture();
    const first = open();
    const second = open();
    const results = await Promise.allSettled([first.create(password), second.create(nextPassword)]);
    const winner = results.findIndex((result) => result.status === "fulfilled");
    expect(winner).toBeGreaterThanOrEqual(0);
    expect(results[1 - winner]).toMatchObject({ status: "rejected", reason: { code: "conflict" } });
    const [accepted, passwordUsed] = winner === 0 ? [first, password] : [second, nextPassword];
    await expect(open().unlock(passwordUsed)).resolves.toEqual(accepted.getMetadata());
  });

  it.each(["", "x".repeat(1025), "\ud800"])("rejects an invalid password without provisioning a key", async (invalid) => {
    const { store, open } = fixture();
    const provider = open();
    await expect(provider.create(invalid)).rejects.toMatchObject({ code: "invalid-password" });
    await expectRejectedWithoutMutation(provider, store, namespace, null);
  });

  it("preserves the committed envelope when a client rewraps a stale revision", async () => {
    const { store, open, writer } = await fixture().provisioned();
    const stale = open();
    const metadata = await stale.unlock(password);
    const updated = await writer.rewrap(nextPassword);
    const committed = await store.read(namespace);

    await expect(stale.rewrap("test-stale-password")).rejects.toMatchObject({ code: "conflict" });
    expect(stale.getMetadata()).toEqual(metadata);
    expect(await store.read(namespace)).toEqual(committed);
    await expect(open().unlock(nextPassword)).resolves.toEqual(updated);
  });

  it("keeps the prior password and key usable after a storage failure and supports retry", async () => {
    const { store, open, writer, metadata, snapshot } = await fixture().provisioned();
    const envelope = await writer.encrypt(record);
    store.writeFailure = new Error("test write interrupted before commit");

    await expect(writer.rewrap(nextPassword)).rejects.toBe(store.writeFailure);
    expect(await store.read(namespace)).toEqual(snapshot);
    expect(writer.getMetadata()).toEqual(metadata);
    await expectRecoverable(open, password, envelope);

    store.writeFailure = undefined;
    await expect(writer.rewrap(nextPassword)).resolves.toEqual(metadata);
    expect(await store.read(namespace)).not.toEqual(snapshot);
  });

  it("reports a committed rewrap without restoring a key after disposal", async () => {
    const { store, open, writer, metadata } = await fixture().provisioned();
    let finishWrite!: () => void;
    const entered = new Promise<void>((resolve) => {
      store.beforeWrite = () => new Promise<void>((finish) => {
        finishWrite = finish;
        resolve();
      });
    });
    const rewrapping = writer.rewrap(nextPassword);
    await Promise.race([entered, rewrapping]);
    writer.dispose();
    finishWrite();
    await expect(rewrapping).resolves.toEqual(metadata);
    expect(writer.getMetadata()).toBeNull();
    await expect(writer.encrypt(record)).rejects.toMatchObject({ code: "disposed" });
    await expect(open().unlock(nextPassword)).resolves.toEqual(metadata);
  });

  it("leaves the previous envelope intact when disposed before submitting a rewrap", async () => {
    const { store, writer, snapshot } = await fixture().provisioned();

    const rewrapping = writer.rewrap(nextPassword);
    writer.dispose();
    await expect(rewrapping).rejects.toMatchObject({ code: "disposed" });
    expect(await store.read(namespace)).toEqual(snapshot);
  });

  it("rejects a parallel lifecycle operation and never releases plaintext after disposal", async () => {
    const { open } = fixture();
    const writer = open();
    const creating = writer.create(password);
    await expect(writer.unlock(password)).rejects.toMatchObject({ code: "busy" });
    await creating;
    const envelope = await writer.encrypt(record);
    const decrypting = writer.decrypt({ ...record, envelope });
    writer.dispose();
    await expect(decrypting).rejects.toMatchObject({ code: "disposed" });
    expect(() => writer.keyRef).toThrowError("disposed");
  });

  it("validates version-0 decoder output before upgrading the same key to version 1", async () => {
    const { store, open } = fixture();
    const payload = "test-legacy-envelope";
    store.seed(namespace, legacyEnvelope(payload));
    await expect(open().unlock(password)).rejects.toMatchObject({ code: "legacy-unsupported" });
    const bytes = await crossRealmKey();
    expect(bytes).not.toBeInstanceOf(Uint8Array);
    const shortKey = new Uint8Array(31).fill(7);
    const wrongType = new Uint8ClampedArray(32).fill(7);
    const legacyDecoder = vi.fn<PasswordWrappedKeyLegacyDecoder>()
      .mockResolvedValueOnce({ keyRef: "test-legacy-ref", dataKey: shortKey })
      .mockResolvedValueOnce({ keyRef: "test-legacy-ref", dataKey: wrongType as unknown as Uint8Array })
      .mockResolvedValueOnce({ keyRef: "test-legacy-ref", dataKey: bytes });
    const provider = open({ legacyDecoder });
    const legacy = await store.read(namespace);

    for (const invalidKey of [shortKey, wrongType]) {
      await expect(provider.unlock(password)).rejects.toMatchObject({ code: "unlock-failed" });
      await expectRejectedWithoutMutation(provider, store, namespace, legacy);
      expect([...invalidKey]).toEqual(Array<number>(invalidKey.length).fill(0));
    }
    await expect(provider.unlock(password)).resolves.toMatchObject({ version: 0 });
    expect(legacyDecoder).toHaveBeenLastCalledWith({ namespace, password, payload });
    expect([...bytes]).toEqual(Array<number>(32).fill(0));
    expect(await store.read(namespace)).toEqual(legacy);
    const envelope = await provider.encrypt(record);
    await expect(provider.rewrap(nextPassword)).resolves.toMatchObject({ version: 1, keyRef: envelope.keyRef });

    await expectRecoverable(open, nextPassword, envelope);
  });
});
