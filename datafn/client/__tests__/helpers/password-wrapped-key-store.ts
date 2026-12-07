import type {
  PasswordWrappedKeyEnvelopeSnapshot,
  PasswordWrappedKeyEnvelopeStore,
} from "../../src/index.js";

export class MemoryKeyEnvelopeStore implements PasswordWrappedKeyEnvelopeStore {
  private entries = new Map<string, PasswordWrappedKeyEnvelopeSnapshot>();
  private nextRevision = 1;
  writeFailure?: Error;
  beforeWrite?: () => Promise<void>;

  async read(namespace: string) {
    return this.entries.get(namespace) ?? null;
  }

  async compareAndSet(namespace: string, expected: string | null, envelope: string) {
    await this.beforeWrite?.();
    if (this.writeFailure) throw this.writeFailure;
    if ((this.entries.get(namespace)?.revision ?? null) !== expected) return null;
    return this.seed(namespace, envelope);
  }

  seed(namespace: string, envelope: string) {
    const revision = `test-revision-${this.nextRevision++}`;
    this.entries.set(namespace, Object.freeze({ envelope, revision }));
    return revision;
  }
}
