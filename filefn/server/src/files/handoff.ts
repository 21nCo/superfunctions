import { AsyncLocalStorage } from 'node:async_hooks';

/** What a call is authorized for on one file. */
export interface AuthorizedFile<Binding = unknown> {
  /** The file's mark as FileFn read it, left out when nothing was stored. */
  mark?: string | null;
  /** The one version an upload, a run or a backfill is for, with what it is bound to. */
  version?: { versionId: string; binding: Binding };
}

/**
 * What a processing trigger that goes through a host's service may run for.
 * The public methods neither return nor take marks, and a wrapper may rebuild
 * what it passes on, so the marks travel with the call instead. They come only
 * from the authorization of that call: once `fixed`, no read adds or changes one.
 */
export interface Handoff<Binding = unknown> {
  readonly files: Map<string, AuthorizedFile<Binding>>;
  /** For one version, not a request that asks FileFn for files: the host's triggers for unlisted files are its own calls. */
  readonly single?: true;
  /** Started through `deferProcessing`: a file that has moved on is refused, not skipped. */
  readonly deferred?: true;
  /** The authorization is over, so later reads, also those of another job in the same context, are not noted. */
  fixed?: true;
  /** The call is over. A worker the host started during it keeps the hand-off as its context. */
  ended?: true;
  /** FileFn's `runProcessing` dropped the run, which its public result does not tell. */
  dropped?: true;
}

const handoffs = new AsyncLocalStorage<Handoff | undefined>();
/** Hand-offs by the input FileFn passes on, for a wrapper that runs it from its own worker. */
const carried = new WeakMap<object, Handoff>();

/**
 * The hand-off `input` was passed on in, else the one under way. `ended` when
 * it is only the leftover context of a call that is over: it still says which
 * file that call was for, and covers nothing else.
 */
export function currentHandoff(input?: object): { handoff: Handoff; ended: boolean } | undefined {
  const tied = input && carried.get(input);
  if (tied) return { handoff: tied, ended: false };
  const handoff = handoffs.getStore();
  return handoff && { handoff, ended: handoff.ended === true };
}

/** Runs the authorization of `handoff`, which lists the files FileFn reads for it. */
export async function withHandoff<T>(handoff: Handoff, authorize: () => Promise<T>): Promise<T> {
  try {
    return await handoffs.run(handoff, authorize);
  } catch (error) {
    handoff.ended = true;
    throw error;
  } finally {
    handoff.fixed = true;
  }
}

/**
 * Passes `input` on to a host's method as part of `handoff`, which ends when
 * the call settles. The one place that binds a passed-on call: both its context
 * and the input it gets carry the hand-off.
 */
export async function passOn<Input extends object, T>(handoff: Handoff, input: Input, call: (input: Input) => Promise<T>): Promise<T> {
  const passed = { ...input };
  carried.set(passed, handoff);
  handoff.fixed = true;
  try {
    return await handoffs.run(handoff, async () => call(passed));
  } finally {
    handoff.ended = true;
  }
}

export function withoutHandoff<T>(call: () => T): T {
  return handoffs.run(undefined, call);
}

/**
 * Notes a file, as stored, that FileFn hands out or authorizes. Returns the
 * same file. The first mark stays: marks are never reused, so a later one
 * means the file was replaced during the authorization.
 */
export function noteFile<T extends { fileId: string; generationId?: string | null }>(file: T): T {
  const handoff = handoffs.getStore();
  if (handoff && !handoff.fixed && !handoff.files.has(file.fileId)) handoff.files.set(file.fileId, { mark: file.generationId ?? null });
  return file;
}
