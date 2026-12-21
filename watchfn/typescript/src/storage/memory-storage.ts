import { serialize } from "node:v8";
import type { StorageAdapter } from "./types";

export class MemoryStorage implements StorageAdapter {
  private events: { event: any; bytes: number }[] = [];
  private retainedBytes = 0;

  constructor(private readonly limit = 1000, private readonly maxBytes = 16 * 1024 * 1024) {
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError("memory storage: limits must be positive integers");
    }
  }

  add(event: any) {
    const bytes = serialize(event).byteLength;
    if (bytes > this.maxBytes) throw new RangeError("memory storage: event exceeds the byte budget");

    this.events.push({ event, bytes });
    this.retainedBytes += bytes;
    while (this.events.length > this.limit || this.retainedBytes > this.maxBytes) {
      this.retainedBytes -= this.events.shift()!.bytes;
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
    return this.events.map(({ event }) => event);
  }
}
