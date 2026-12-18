import readline from "node:readline";
import { StringDecoder } from "node:string_decoder";

/**
 * How the default asker's input failed to give an answer. `eof`: the input ended (or closed) before a line arrived.
 * `error`: the input stream emitted an error. `interrupted`: the terminal sent SIGINT (Ctrl+C) while asking.
 * Internal: not exported from the package.
 */
export type PromptInputFailure = "eof" | "error" | "interrupted";

export class PromptInputEnded extends Error {
  readonly failure: PromptInputFailure;

  constructor(failure: PromptInputFailure) {
    super(`prompt input ${failure}`);
    this.name = "PromptInputEnded";
    this.failure = failure;
  }
}

interface PipedInputState {
  decoder: StringDecoder;
  /** Text after the last newline, not yet a complete line. */
  partial: string;
  /** Complete lines read ahead of the question that will take them. */
  lines: string[];
  ended: boolean;
  failed: boolean;
}

/** One reader state per input stream, so answers piped ahead of later questions are kept for them. */
const pipedStates = new WeakMap<NodeJS.ReadableStream, PipedInputState>();

function pipedState(input: NodeJS.ReadableStream): PipedInputState {
  let state = pipedStates.get(input);
  if (state === undefined) {
    state = { decoder: new StringDecoder("utf8"), partial: "", lines: [], ended: false, failed: false };
    pipedStates.set(input, state);
  }
  return state;
}

function pushText(state: PipedInputState, text: string): void {
  const parts = (state.partial + text).split("\n");
  state.partial = parts.pop() ?? "";
  for (const line of parts) {
    state.lines.push(line.endsWith("\r") ? line.slice(0, -1) : line);
  }
}

function finishInput(state: PipedInputState): void {
  if (state.ended) {
    return;
  }
  state.ended = true;
  pushText(state, state.decoder.end());
  // A final answer without a trailing newline is still an answer.
  if (state.partial.length > 0) {
    state.lines.push(state.partial.endsWith("\r") ? state.partial.slice(0, -1) : state.partial);
    state.partial = "";
  }
}

function streamHasEnded(input: NodeJS.ReadableStream): boolean {
  const readable = input as Partial<{ readableEnded: boolean; destroyed: boolean }>;
  return readable.readableEnded === true || readable.destroyed === true;
}

/** Settles with the next answer already read, or the input's end or failure, without reading more. */
function takeBuffered(state: PipedInputState): { answer: string } | PromptInputEnded | undefined {
  if (state.lines.length > 0) {
    return { answer: state.lines.shift() as string };
  }
  if (state.failed) {
    return new PromptInputEnded("error");
  }
  if (state.ended) {
    return new PromptInputEnded("eof");
  }
  return undefined;
}

/**
 * Reads one line from a non-terminal input (a pipe or file) for a question already written. Lines that arrive with it
 * are kept for the next question on the same input, and a final line without a newline counts as an answer. The input
 * is paused between questions and every listener is removed when the question settles, so it never keeps the process
 * alive or leaks listeners. Rejects with `PromptInputEnded` on end, close or error.
 */
export function readPipedLine(input: NodeJS.ReadableStream): Promise<string> {
  const state = pipedState(input);
  let buffered = takeBuffered(state);
  if (buffered === undefined && streamHasEnded(input)) {
    // The stream ended before this reader saw its end (another reader drained it): nothing is left to read.
    finishInput(state);
    buffered = takeBuffered(state);
  }
  if (buffered instanceof PromptInputEnded) {
    return Promise.reject(buffered);
  }
  if (buffered !== undefined) {
    return Promise.resolve(buffered.answer);
  }

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.removeListener("close", onEnd);
      input.removeListener("error", onError);
      input.pause();
    };
    const settleFromState = () => {
      const next = takeBuffered(state);
      if (next === undefined || settled) {
        return;
      }
      settled = true;
      cleanup();
      if (next instanceof PromptInputEnded) {
        reject(next);
      } else {
        resolve(next.answer);
      }
    };
    const onData = (chunk: unknown) => {
      pushText(state, typeof chunk === "string" ? chunk : state.decoder.write(chunk as Buffer));
      settleFromState();
    };
    const onEnd = () => {
      finishInput(state);
      settleFromState();
    };
    const onError = () => {
      state.failed = true;
      settleFromState();
    };

    input.on("data", onData);
    input.on("end", onEnd);
    input.on("close", onEnd);
    input.on("error", onError);
    input.resume();
  });
}

/**
 * Asks one question on a terminal with readline. Settles on the answer, on close (Ctrl+D or the end of input, with a
 * last line that has no newline still counted as the answer), on an input error, or on SIGINT, and always removes its
 * listeners and closes the interface, which restores the terminal. Rejects with `PromptInputEnded`.
 */
export function askTerminal(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, label: string): Promise<string> {
  const rl = readline.createInterface({ input, output });
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const settle = (complete: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      rl.removeListener("line", onAnswer);
      rl.removeListener("close", onClose);
      rl.removeListener("error", onError);
      rl.removeListener("SIGINT", onInterrupt);
      rl.close();
      complete();
    };
    // readline passes a last line that ends without a newline to `line` listeners, not to the question callback.
    const onAnswer = (answer: string) => settle(() => resolve(answer));
    const onClose = () => settle(() => reject(new PromptInputEnded("eof")));
    const onError = () => settle(() => reject(new PromptInputEnded("error")));
    const onInterrupt = () => settle(() => reject(new PromptInputEnded("interrupted")));

    rl.on("line", onAnswer);
    rl.on("close", onClose);
    rl.on("error", onError);
    rl.on("SIGINT", onInterrupt);
    try {
      rl.question(label, onAnswer);
    } catch {
      // A closed input makes readline throw; that is the end of the input.
      onClose();
    }
  });
}
