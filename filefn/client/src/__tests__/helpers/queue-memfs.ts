import type { OfflineQueueDirectoryHandle } from '../../offline/queue-contract.js';
import { abortError } from '../../offline/queue-support.js';

// An in-memory OPFS: a file's content changes only when its writable closes.
// Every durable change passes `fault`, which may throw to interrupt it.
export class NotFound extends Error {
  override name = 'NotFoundError';
}

export class MemFs {
  log: string[] = [];
  fault: ((op: string) => void) | undefined;
  readonly root = new MemDir(this, '');
  mutate(op: string): void {
    this.fault?.(op);
    this.log.push(op);
  }
}

export class MemDir implements OfflineQueueDirectoryHandle {
  readonly files = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly dirs = new Map<string, MemDir>();
  constructor(
    private readonly fs: MemFs,
    readonly path: string,
  ) {}
  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<MemDir> {
    const found = this.dirs.get(name);
    if (found) return found;
    if (!options?.create) throw new NotFound(name);
    this.fs.mutate(`mkdir ${this.path}/${name}`);
    const dir = new MemDir(this.fs, `${this.path}/${name}`);
    this.dirs.set(name, dir);
    return dir;
  }
  async getFileHandle(name: string, options?: { create?: boolean }) {
    if (!this.files.has(name)) {
      if (!options?.create) throw new NotFound(name);
      this.fs.mutate(`create ${this.path}/${name}`);
      this.files.set(name, new Uint8Array());
    }
    return {
      getFile: async () => new Blob([this.files.get(name)!]),
      createWritable: async () => {
        let data: Uint8Array<ArrayBuffer> = new Uint8Array();
        return {
          write: async (chunk: ArrayBuffer | string) => {
            data = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk.slice(0));
          },
          close: async () => {
            this.fs.mutate(`write ${this.path}/${name}`);
            this.files.set(name, data);
          },
          abort: async () => {},
        };
      },
    };
  }
  async removeEntry(name: string, options?: { recursive?: boolean }): Promise<void> {
    if (this.files.has(name)) {
      this.fs.mutate(`rm ${this.path}/${name}`);
      this.files.delete(name);
      return;
    }
    const dir = this.dirs.get(name);
    if (!dir) throw new NotFound(name);
    if (!options?.recursive && (dir.files.size > 0 || dir.dirs.size > 0)) throw new Error('Directory is not empty');
    this.fs.mutate(`rmdir ${this.path}/${name}`);
    this.dirs.delete(name);
  }
  async *values(): AsyncIterable<{ kind: 'file' | 'directory'; name: string }> {
    for (const name of [...this.files.keys()]) yield { kind: 'file', name };
    for (const name of [...this.dirs.keys()]) yield { kind: 'directory', name };
  }
}

export function lockManager() {
  const held = new Map<string, Promise<void>>();
  return {
    async request<T>(
      name: string,
      options: { signal?: AbortSignal; ifAvailable?: boolean },
      callback: (lock: unknown) => Promise<T>,
    ): Promise<T> {
      if (options.ifAvailable && held.has(name)) return callback(null);
      while (held.has(name)) {
        const signal = options.signal;
        if (signal?.aborted) throw abortError();
        await new Promise<void>((resolve, reject) => {
          void held.get(name)!.then(resolve);
          signal?.addEventListener('abort', () => reject(abortError()), { once: true });
        });
      }
      if (options.signal?.aborted) throw abortError();
      let release!: () => void;
      held.set(name, new Promise<void>((resolve) => (release = resolve)));
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
        release();
      }
    },
  };
}
