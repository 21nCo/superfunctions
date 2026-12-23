import { deserialize, serialize } from "node:v8";
import type { StorageAdapter } from "./types";

export class MemoryStorage implements StorageAdapter {
  private events: Buffer[] = [];
  private retainedBytes = 0;

  constructor(private readonly limit = 1000, private readonly maxBytes = 16 * 1024 * 1024) {
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError("memory storage: limits must be positive integers");
    }
  }

  add(event: any) {
    const snapshot = serialize(event);
    if (snapshot.byteLength > this.maxBytes) throw new RangeError("memory storage: event exceeds the byte budget");

    // Keep only the encoded bytes so the backing allocation follows the budget.
    this.events.push(Buffer.from(snapshot));
    this.retainedBytes += snapshot.byteLength;
    while (this.events.length > this.limit || this.retainedBytes > this.maxBytes) {
      this.retainedBytes -= this.events.shift()!.byteLength;
    }
  }

  query(filter: (event: any) => boolean) {
    return this.getAll().filter(filter);
  }

  clear() {
    this.events = [];
    this.retainedBytes = 0;
  }

  getAll() {
    return this.events.map((snapshot) => {
      // The deserializer may return binary views backed by its input.
      const copy = Buffer.alloc(snapshot.byteLength);
      snapshot.copy(copy);
      return deserialize(copy);
    });
  }
}
