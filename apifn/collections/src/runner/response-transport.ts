/** Most bytes one kind of script traffic may carry in total. */
export const MAX_TRANSPORT_BYTES = 10 * 1024 * 1024;
/** Most bytes one message between the runner and a script worker may carry. */
export const TRANSPORT_CHUNK_BYTES = 256 * 1024;

export interface Meter {
  readonly used: number;
  spend(bytes: number): void;
  /** Refuses up front when `bytes` more could not fit, without charging them. */
  reserve(bytes: number): void;
}

export function createMeter(what: string, limit = MAX_TRANSPORT_BYTES): Meter {
  let used = 0;
  const refuse = () => {
    throw new RangeError(`${what} exceeds the ${limit / 1024 / 1024} MiB script transport limit`);
  };
  return {
    get used() {
      return used;
    },
    spend(bytes) {
      used += bytes;
      if (used > limit) refuse();
    },
    reserve(bytes) {
      if (used + bytes > limit) refuse();
    },
  };
}
