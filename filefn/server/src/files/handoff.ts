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
  /** Started through `deferProcessing`: a file that has moved on is refused, not skipped. */
  deferred?: true;
  /**
   * Set once the call is over, for a worker the host started during it, which
   * keeps it as its context. Holds the marks of files FileFn authorized again since.
   */
  since?: Map<string, string | null>;
}

const handoffs = new AsyncLocalStorage<Handoff | undefined>();
/** Hand-offs by the input FileFn passes on, for a wrapper that runs it from its own worker. */
const carried = new WeakMap<object, Handoff>();

/** Ties the hand-off under way to `input` too, and returns it. */
export function carryHandoff<T extends object>(input: T): T {
  const handoff = handoffs.getStore();
  if (handoff) carried.set(input, handoff);
  return input;
}

/**
 * The hand-off `input` was passed on in, else the one under way. `ended` when
 * it is only the leftover context of a call that is over: it still says which
 * file that call was for, and covers nothing else.
 */
export function currentHandoff(input?: object): { handoff: Handoff; ended: boolean } | undefined {
  const tied = input && carried.get(input);
  if (tied) return { handoff: tied, ended: false };
  const handoff = handoffs.getStore();
  return handoff && { handoff, ended: handoff.since !== undefined };
}

/** Runs `call` as part of `handoff`, which ends when the call settles. */
export async function withHandoff<T>(handoff: Handoff, call: () => Promise<T>): Promise<T> {
  try {
    return await handoffs.run(handoff, call);
  } finally {
    handoff.since = new Map();
  }
}

export function withoutHandoff<T>(call: () => T): T {
  return handoffs.run(undefined, call);
}

/**
 * Notes a file, as stored, that FileFn hands out or authorizes. Returns the
 * same file. The first mark stays: marks are never reused, so a later one
 * means the file was replaced during the call.
 */
export function noteFile<T extends { fileId: string; generationId?: string | null }>(file: T): T {
  const handoff = handoffs.getStore();
  if (!handoff) return file;
  const { fileId } = file;
  const mark = file.generationId ?? null;
  if (!handoff.since) {
    if (!handoff.files.has(fileId)) handoff.files.set(fileId, mark);
  } else if (handoff.files.has(fileId) || handoff.upload?.fileId === fileId) {
    handoff.since.set(fileId, mark);
  }
  return file;
}
