import { isDatafnE2eeEnvelope } from "@datafn/core";
import type { DatafnE2eeProvider } from "./e2ee.js";

/** The revision is opaque to DataFn and identifies one committed envelope. */
export type PasswordWrappedKeyEnvelopeSnapshot = Readonly<{
  revision: string;
  envelope: string;
}>;

export type PasswordWrappedKeyEnvelopeStore = {
  read(namespace: string): Promise<PasswordWrappedKeyEnvelopeSnapshot | null>;
  /**
   * Atomically commit the complete envelope and return a fresh revision, or
   * return null on conflict. A null expectation matches only an absent entry.
   * Never reuse revisions within a namespace, including after deletion.
   * A conflict or rejection must leave storage untouched by this write.
   */
  compareAndSet(
    namespace: string,
    expectedRevision: string | null,
    envelope: string,
  ): Promise<string | null>;
};

/** Decodes only the application payload inside a validated version-0 envelope. */
export type PasswordWrappedKeyLegacyDecoder = (input: {
  namespace: string;
  password: string;
  payload: string;
}) => Promise<{
  keyRef: string;
  /** Transfer ownership of this 32-byte Uint8Array. DataFn clears it after use. */
  dataKey: Uint8Array;
}>;

export type PasswordWrappedKeyMetadata = Readonly<{
  version: 0 | 1;
  namespace: string;
  keyRef: string;
}>;

export type PasswordWrappedKeyProvider = DatafnE2eeProvider & {
  create(password: string): Promise<PasswordWrappedKeyMetadata>;
  unlock(password: string): Promise<PasswordWrappedKeyMetadata>;
  rewrap(newPassword: string): Promise<PasswordWrappedKeyMetadata>;
  getMetadata(): PasswordWrappedKeyMetadata | null;
  dispose(): void;
};

const errorMessages = {
  "already-unlocked": "The password-wrapped key provider is already unlocked.",
  busy: "A password-wrapped key operation is in progress.",
  conflict: "The stored key envelope changed. Open the current envelope before retrying.",
  disposed: "The password-wrapped key provider is disposed.",
  "invalid-envelope": "The stored key envelope is malformed or has an unsupported version.",
  "invalid-field-envelope": "The encrypted field does not match this namespace key.",
  "invalid-namespace": "A namespace must contain 1 to 256 UTF-16 code units.",
  "invalid-password": "A password must contain 1 to 1024 UTF-16 code units of valid Unicode.",
  "invalid-revision": "The key envelope store returned an invalid revision.",
  "legacy-unsupported": "Opening a legacy key envelope requires a decoder.",
  locked: "The password-wrapped key provider is locked.",
  "missing-envelope": "There is no stored key envelope for this namespace.",
  "namespace-mismatch": "The stored key envelope belongs to a different namespace.",
  "unlock-failed": "The password or stored key envelope could not be authenticated.",
  "webcrypto-unavailable": "The password-wrapped key provider requires Web Crypto.",
};

export class PasswordWrappedKeyError extends Error {
  constructor(readonly code: keyof typeof errorMessages) {
    super(errorMessages[code]);
    this.name = "PasswordWrappedKeyError";
  }
}

type ActiveKey = {
  key: CryptoKey;
  metadata: PasswordWrappedKeyMetadata;
  revision: string;
};

const encoder = new TextEncoder();
// The intrinsic tag reads the typed array's brand across realms.
const typedArrayTag = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag,
)?.get;
const dataKeyAlgorithm = { name: "AES-GCM", length: 256 };
const dataKeyUsages: KeyUsage[] = ["encrypt", "decrypt"];
const dataKeyBytes = 32;
const ivBytes = 12;
const saltBytes = 16;
const tagBytes = 16;
const maxEnvelopeLength = 16_384;
const maxNameLength = 256;
// Fixed in version 1, so stored input cannot select a weaker or unbounded work factor.
const iterations = 600_000;

function validName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxNameLength;
}

function assertPassword(password: string) {
  if (typeof password !== "string" || password.length === 0 || password.length > 1024 ||
      /[\uD800-\uDFFF]/u.test(password)) {
    throw new PasswordWrappedKeyError("invalid-password");
  }
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(value: unknown, size?: number) {
  if (typeof value !== "string" ||
      (size !== undefined && value.length !== Math.ceil(size * 4 / 3)) ||
      !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error("Invalid base64url encoding.");
  }
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  if (encodeBase64Url(bytes) !== value) {
    throw new Error("Invalid base64url encoding.");
  }
  return bytes;
}

function parseEnvelope(serialized: string, namespace: string) {
  if (typeof serialized !== "string" || serialized.length > maxEnvelopeLength) {
    throw new PasswordWrappedKeyError("invalid-envelope");
  }
  let record: unknown;
  try {
    record = JSON.parse(serialized);
  } catch {
    throw new PasswordWrappedKeyError("invalid-envelope");
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new PasswordWrappedKeyError("invalid-envelope");
  }
  const fields = record as Record<string, unknown>;
  if (!validName(fields.namespace)) throw new PasswordWrappedKeyError("invalid-envelope");
  if (fields.namespace !== namespace) throw new PasswordWrappedKeyError("namespace-mismatch");

  const fieldCount = Object.keys(fields).length;
  if (fields.version === 0 && fieldCount === 3 && typeof fields.payload === "string") {
    return { version: 0 as const, payload: fields.payload };
  }
  if (fields.version !== 1 || fieldCount !== 6 || !validName(fields.keyRef)) {
    throw new PasswordWrappedKeyError("invalid-envelope");
  }
  try {
    return {
      version: 1 as const,
      keyRef: fields.keyRef,
      salt: decodeBase64Url(fields.salt, saltBytes),
      iv: decodeBase64Url(fields.iv, ivBytes),
      data: decodeBase64Url(fields.data, dataKeyBytes + tagBytes),
    };
  } catch {
    throw new PasswordWrappedKeyError("invalid-envelope");
  }
}

async function deriveWrappingKey(
  subtle: SubtleCrypto,
  password: string,
  salt: BufferSource,
  usage: "wrapKey" | "unwrapKey",
) {
  const bytes = encoder.encode(password);
  try {
    const material = await subtle.importKey("raw", bytes, "PBKDF2", false, ["deriveKey"]);
    return subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations },
      material,
      dataKeyAlgorithm,
      false,
      [usage],
    );
  } finally {
    bytes.fill(0);
  }
}

function wrappingAad(namespace: string, keyRef: string) {
  return encoder.encode(JSON.stringify(["datafn-password-wrapped-key", 1, namespace, keyRef]));
}

function fieldParameters(
  iv: BufferSource,
  { namespace, keyRef }: PasswordWrappedKeyMetadata,
  { resource, id, field, aad }: Omit<Parameters<DatafnE2eeProvider["encrypt"]>[0], "plaintext">,
): AesGcmParams {
  const header = encoder.encode(JSON.stringify([
    "datafn-password-wrapped-field", 1, namespace, keyRef, resource, id, field,
  ]));
  const additionalData = new Uint8Array(header.length + aad.length);
  additionalData.set(header);
  additionalData.set(aad, header.length);
  return { name: "AES-GCM", iv, additionalData };
}

export function createPasswordWrappedKeyProvider({ namespace, store, legacyDecoder }: {
  namespace: string;
  store: PasswordWrappedKeyEnvelopeStore;
  legacyDecoder?: PasswordWrappedKeyLegacyDecoder;
}): PasswordWrappedKeyProvider {
  if (!validName(namespace)) throw new PasswordWrappedKeyError("invalid-namespace");
  const crypto = globalThis.crypto;
  if (!crypto?.subtle) throw new PasswordWrappedKeyError("webcrypto-unavailable");
  const { subtle } = crypto;

  let active: ActiveKey | undefined;
  let disposed = false;
  let busy = false;

  function assertLive() {
    if (disposed) throw new PasswordWrappedKeyError("disposed");
  }

  function requireActive() {
    assertLive();
    if (!active) throw new PasswordWrappedKeyError("locked");
    return active;
  }

  async function transition(
    operation: () => Promise<PasswordWrappedKeyMetadata>,
    expected: "locked" | "unlocked" = "locked",
  ) {
    assertLive();
    if (busy) throw new PasswordWrappedKeyError("busy");
    if (expected === "locked" && active) throw new PasswordWrappedKeyError("already-unlocked");
    busy = true;
    try {
      return await operation();
    } finally {
      busy = false;
    }
  }

  function openedKey(key: CryptoKey, version: 0 | 1, keyRef: string, revision: string): ActiveKey {
    if (typeof revision !== "string") throw new PasswordWrappedKeyError("invalid-revision");
    const metadata = Object.freeze({ version, namespace, keyRef });
    return { key, metadata, revision };
  }

  function activate(opened: ActiveKey) {
    assertLive();
    active = opened;
    return opened.metadata;
  }

  async function write(
    key: CryptoKey,
    keyRef: string,
    password: string,
    expectedRevision: string | null,
  ) {
    const salt = crypto.getRandomValues(new Uint8Array(saltBytes));
    const iv = crypto.getRandomValues(new Uint8Array(ivBytes));
    const wrappingKey = await deriveWrappingKey(subtle, password, salt, "wrapKey");
    const params = { name: "AES-GCM", iv, additionalData: wrappingAad(namespace, keyRef) };
    const wrapped = await subtle.wrapKey("raw", key, wrappingKey, params);
    const envelope = JSON.stringify({
      version: 1,
      namespace,
      keyRef,
      salt: encodeBase64Url(salt),
      iv: encodeBase64Url(iv),
      data: encodeBase64Url(new Uint8Array(wrapped)),
    });
    assertLive();
    const revision = await store.compareAndSet(namespace, expectedRevision, envelope);
    if (revision === null) throw new PasswordWrappedKeyError("conflict");
    const written = openedKey(key, 1, keyRef, revision);
    // Once the store commits, report that outcome even if the session has retired.
    if (!disposed) active = written;
    return written.metadata;
  }

  async function openLegacy(password: string, payload: string) {
    if (!legacyDecoder) throw new PasswordWrappedKeyError("legacy-unsupported");
    try {
      const { dataKey, keyRef } = await legacyDecoder({ namespace, password, payload });
      if (!ArrayBuffer.isView(dataKey)) throw new PasswordWrappedKeyError("unlock-failed");
      const view = new Uint8Array(dataKey.buffer, dataKey.byteOffset, dataKey.byteLength);
      try {
        if (typedArrayTag?.call(dataKey) !== "Uint8Array" || view.length !== dataKeyBytes || !validName(keyRef)) {
          throw new PasswordWrappedKeyError("unlock-failed");
        }
        assertLive();
        const bytes = new Uint8Array(view);
        try {
          const key = await subtle.importKey("raw", bytes, dataKeyAlgorithm, true, dataKeyUsages);
          return { key, keyRef };
        } finally {
          bytes.fill(0);
        }
      } finally {
        view.fill(0);
      }
    } catch {
      assertLive();
      throw new PasswordWrappedKeyError("unlock-failed");
    }
  }

  return {
    get keyRef() {
      return requireActive().metadata.keyRef;
    },
    create(password) {
      return transition(async () => {
        assertPassword(password);
        // Extractability is needed for wrapKey. The handle stays inside the provider.
        const key = await subtle.generateKey(dataKeyAlgorithm, true, dataKeyUsages);
        const keyRef = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
        return write(key, keyRef, password, null);
      });
    },
    unlock(password) {
      return transition(async () => {
        assertPassword(password);
        const snapshot = await store.read(namespace);
        assertLive();
        if (!snapshot) throw new PasswordWrappedKeyError("missing-envelope");
        const { revision, envelope } = snapshot;
        const parsed = parseEnvelope(envelope, namespace);
        if (parsed.version === 0) {
          const { key, keyRef } = await openLegacy(password, parsed.payload);
          return activate(openedKey(key, 0, keyRef, revision));
        }

        const { keyRef, salt, iv, data } = parsed;
        const wrappingKey = await deriveWrappingKey(subtle, password, salt, "unwrapKey");
        const params = { name: "AES-GCM", iv, additionalData: wrappingAad(namespace, keyRef) };
        let key: CryptoKey;
        try {
          key = await subtle.unwrapKey("raw", data, wrappingKey, params, dataKeyAlgorithm, true, dataKeyUsages);
        } catch {
          throw new PasswordWrappedKeyError("unlock-failed");
        }
        return activate(openedKey(key, 1, keyRef, revision));
      });
    },
    rewrap(newPassword) {
      return transition(() => {
        const { key, metadata, revision } = requireActive();
        assertPassword(newPassword);
        return write(key, metadata.keyRef, newPassword, revision);
      }, "unlocked");
    },
    getMetadata: () => active?.metadata ?? null,
    dispose() {
      disposed = true;
      active = undefined;
    },
    async encrypt(input) {
      const { key, metadata } = requireActive();
      const iv = crypto.getRandomValues(new Uint8Array(ivBytes));
      const params = fieldParameters(iv, metadata, input);
      const data = await subtle.encrypt(params, key, new Uint8Array(input.plaintext));
      assertLive();
      return {
        __datafnE2ee: 1,
        alg: "AES-GCM",
        keyRef: metadata.keyRef,
        iv: encodeBase64Url(iv),
        data: encodeBase64Url(new Uint8Array(data)),
      };
    },
    async decrypt(input) {
      const { key, metadata } = requireActive();
      const { envelope } = input;
      if (!isDatafnE2eeEnvelope(envelope) || envelope.keyRef !== metadata.keyRef) {
        throw new PasswordWrappedKeyError("invalid-field-envelope");
      }
      const iv = decodeBase64Url(envelope.iv, ivBytes);
      const data = decodeBase64Url(envelope.data);
      const plaintext = await subtle.decrypt(fieldParameters(iv, metadata, input), key, data);
      assertLive();
      return new Uint8Array(plaintext);
    },
  };
}
