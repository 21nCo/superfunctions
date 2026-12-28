import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * What a processing trigger that goes through a host's service may run for.
 * The public methods neither return nor take marks, and a wrapper may rebuild
 * what it passes on, so the marks travel with the call instead.
 */
export interface Handoff<Upload = unknown> {
  /** The mark of each file FileFn handed out or authorized during the call. */
  files: Map<string, string | null>;
  /** The version a completed upload published, which is authorized without a read. */
  upload?: { fileId: string; versionId: string; binding: Upload };
}

const handoffs = new AsyncLocalStorage<Handoff | undefined>();

/** Hand-offs by the input the process route passes on, for a wrapper that runs it from its own worker. */
const carried = new WeakMap<object, Handoff>();

/** Ties the hand-off under way to `input` too, and returns it. */
export function carryHandoff<T extends object>(input: T): T {
  const handoff = handoffs.getStore();
  if (handoff) carried.set(input, handoff);
  return input;
}

export function currentHandoff(input?: object): Handoff | undefined {
  return handoffs.getStore() ?? (input && carried.get(input));
}

/** Runs `call` as part of `handoff`, or as part of none. */
export function withHandoff<T>(handoff: Handoff | undefined, call: () => T): T {
  return handoffs.run(handoff, call);
}

/**
 * Notes a file, as stored, that FileFn hands out or authorizes. Returns the
 * same file. The first mark stays: marks are never reused, so a later one
 * means the file was replaced during the call.
 */
export function noteFile<T extends { fileId: string; generationId?: string | null }>(file: T): T {
  const files = handoffs.getStore()?.files;
  if (files && !files.has(file.fileId)) files.set(file.fileId, file.generationId ?? null);
  return file;
}
