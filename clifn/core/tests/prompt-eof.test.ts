import { EventEmitter } from "node:events";
import { PassThrough, Readable } from "node:stream";

import { askTerminal, PromptInputEnded, readPipedLine } from "../src/prompt-input.js";
import { createPrompt, PromptInputError } from "../src/prompt.js";

function listenerCounts(stream: EventEmitter): number {
  return ["data", "end", "close", "error"].reduce((sum, name) => sum + stream.listenerCount(name), 0);
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => error
  );
}

/** Runs `run` with `input` as process.stdin (not a terminal) and the questions written to a captured stream. */
async function withPipedStdin<T>(
  input: NodeJS.ReadableStream,
  run: (output: PassThrough) => Promise<T>
): Promise<{ result: T; written: string }> {
  const spy = vi.spyOn(process, "stdin", "get").mockReturnValue(input as typeof process.stdin);
  const output = new PassThrough();
  let written = "";
  output.on("data", (chunk: Buffer) => {
    written += chunk.toString("utf8");
  });
  try {
    const result = await run(output);
    return { result, written };
  } finally {
    spy.mockRestore();
  }
}

describe("piped prompt input", () => {
  it("takes a final answer that ends without a newline", async () => {
    const input = Readable.from(["y"]);
    const { result, written } = await withPipedStdin(input, (output) => createPrompt({ output }).confirm("Go"));
    expect(result).toBe(true);
    expect(written).toBe("Go [y/n]: ");
    expect(listenerCounts(input)).toBe(0);
  });

  it("keeps answers piped ahead for later questions, across chunks", async () => {
    const input = Readable.from([Buffer.from("2\r\nAd"), Buffer.from("a\n"), Buffer.from("no")]);
    const { result } = await withPipedStdin(input, async (output) => {
      const api = createPrompt({ output });
      return [await api.select("Pick", ["a", "b"]), await api.text("Name"), await api.confirm("Go")];
    });
    expect(result).toEqual(["b", "Ada", false]);
  });

  it("decodes a multi-byte character split across chunks", async () => {
    const euro = Buffer.from("€\n");
    const input = Readable.from([euro.subarray(0, 1), euro.subarray(1)]);
    await expect(readPipedLine(input)).resolves.toBe("€");
  });

  it("returns false from confirm at EOF and throws PromptInputError from the other prompts", async () => {
    const { result } = await withPipedStdin(Readable.from([]), async (output) => {
      const api = createPrompt({ output });
      const confirmed = await api.confirm("Go");
      const errors = await Promise.all([
        rejection(api.text("Name")),
        rejection(api.select("Pick", ["a"])),
        rejection(api.multiSelect("Pick", ["a"])),
      ]);
      return { confirmed, errors };
    });
    expect(result.confirmed).toBe(false);
    for (const error of result.errors) {
      expect(error).toBeInstanceOf(PromptInputError);
      expect(error).toMatchObject({ code: "CLIFN_PROMPT_INPUT_ERROR" });
      expect((error as Error).message).toContain("input ended before an answer");
    }
  });

  it("settles at EOF after earlier answers used up the input", async () => {
    const input = Readable.from(["only\n"]);
    const { result } = await withPipedStdin(input, async (output) => {
      const api = createPrompt({ output });
      return [await api.text("First"), await rejection(api.text("Second")), await api.confirm("Third")];
    });
    expect(result[0]).toBe("only");
    expect(result[1]).toBeInstanceOf(PromptInputError);
    expect(result[2]).toBe(false);
  });

  it("settles on an input that closes without ending", async () => {
    const input = new PassThrough();
    const pending = readPipedLine(input);
    input.destroy();
    await expect(pending).rejects.toMatchObject({ failure: "eof" });
    expect(listenerCounts(input)).toBe(0);
  });

  it("settles on an input error, which confirm does not read as no", async () => {
    const input = new PassThrough();
    const { result } = await withPipedStdin(input, async (output) => {
      const pending = rejection(createPrompt({ output }).confirm("Go"));
      input.destroy(new Error("test-read-failure"));
      return await pending;
    });
    expect(result).toBeInstanceOf(PromptInputError);
    expect((result as Error).message).toContain("input could not be read");
    expect(listenerCounts(input)).toBe(0);
  });

  it("pauses the input and removes its listeners between questions", async () => {
    const input = new PassThrough();
    const pending = readPipedLine(input);
    input.write("a\nb\n");
    await expect(pending).resolves.toBe("a");
    expect(input.isPaused()).toBe(true);
    expect(listenerCounts(input)).toBe(0);
    await expect(readPipedLine(input)).resolves.toBe("b");
  });

  it("splits lines on CR and CRLF, including a CRLF split across chunks", async () => {
    const input = Readable.from(["alpha\rbeta\r", "\ngamma\r\ndelta"]);
    const lines: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      lines.push(await readPipedLine(input));
    }
    expect(lines).toEqual(["alpha", "beta", "gamma", "delta"]);
    await expect(readPipedLine(input)).rejects.toMatchObject({ failure: "eof" });
  });

  it("gives overlapping questions one line each", async () => {
    const input = new PassThrough();
    const pending = [readPipedLine(input), readPipedLine(input), readPipedLine(input)];
    input.end("alpha\nbeta\n");
    const results = await Promise.allSettled(pending);
    expect(results.map((result) => (result.status === "fulfilled" ? result.value : "eof"))).toEqual([
      "alpha",
      "beta",
      "eof",
    ]);
  });

  it("reports a stream destroyed with an error before the question as an input error", async () => {
    const input = new PassThrough();
    input.on("error", () => undefined);
    input.destroy(new Error("test-read-failure"));
    await new Promise((resolve) => setImmediate(resolve));
    const { result } = await withPipedStdin(input, (output) => rejection(createPrompt({ output }).confirm("Go")));
    expect(result).toBeInstanceOf(PromptInputError);
    expect((result as Error).message).toContain("input could not be read");
  });

  it.each([
    ["confirm", (api: ReturnType<typeof createPrompt>) => api.confirm("Go")],
    ["select", (api: ReturnType<typeof createPrompt>) => api.select("Pick", ["a"])],
  ])("keeps a piped invalid %s answer out of the error", async (_name, call) => {
    const { result } = await withPipedStdin(Readable.from(["test-answer-marker"]), (output) =>
      rejection(call(createPrompt({ output })))
    );
    expect(result).toBeInstanceOf(PromptInputError);
    expect((result as Error).message).not.toContain("test-answer-marker");
  });

  it("passes on an end-of-input error that an injected ask got from a default prompt", async () => {
    const { result } = await withPipedStdin(Readable.from([]), async (output) => {
      const inner = createPrompt({ output });
      const outer = createPrompt({ ask: async (label) => await inner.text(label) });
      return await rejection(outer.confirm("Go"));
    });
    expect(result).toBeInstanceOf(PromptInputError);
  });

  it("takes a chunk holding very many lines", async () => {
    const input = Readable.from(["\n".repeat(250_000)]);
    await expect(readPipedLine(input)).resolves.toBe("");
  });

  it("references the input again while a question waits", async () => {
    const input = Object.assign(new PassThrough(), { ref: vi.fn() });
    const pending = readPipedLine(input);
    expect(input.ref).toHaveBeenCalledTimes(1);
    input.end("y\n");
    await expect(pending).resolves.toBe("y");
  });

  it("keeps the injected ask path unchanged", async () => {
    const ask = vi.fn(async () => "yes");
    await expect(createPrompt({ ask }).confirm("Go")).resolves.toBe(true);
    const failing = createPrompt({
      ask: async () => {
        throw new PromptInputError("test-injected-failure");
      },
    });
    // Only the default asker's end of input declines; an injected ask's error is passed on.
    await expect(failing.confirm("Go")).rejects.toThrow("test-injected-failure");
  });
});

/** A readline-free stand-in for a terminal input that never closes on its own. */
function terminalInput(): PassThrough & { isTTY: boolean } {
  return Object.assign(new PassThrough(), { isTTY: true });
}

describe("terminal prompt input", () => {
  it("answers with a typed line", async () => {
    const input = new PassThrough();
    const pending = askTerminal(input, new PassThrough(), "Name: ");
    input.write("Ada\n");
    await expect(pending).resolves.toBe("Ada");
    expect(listenerCounts(input)).toBe(0);
  });

  it("answers with a last line that ends without a newline", async () => {
    const input = new PassThrough();
    const pending = askTerminal(input, new PassThrough(), "Name: ");
    input.end("Ada");
    await expect(pending).resolves.toBe("Ada");
  });

  it("settles at EOF and removes its listeners", async () => {
    const input = new PassThrough();
    const pending = askTerminal(input, new PassThrough(), "Name: ");
    input.end();
    const error = await rejection(pending);
    expect(error).toBeInstanceOf(PromptInputEnded);
    expect(error).toMatchObject({ failure: "eof" });
    expect(listenerCounts(input)).toBe(0);
  });

  it("settles at once when the input already ended", async () => {
    const input = new PassThrough();
    input.end();
    input.resume();
    await new Promise((resolve) => setImmediate(resolve));
    await expect(askTerminal(input, new PassThrough(), "Name: ")).rejects.toMatchObject({ failure: "eof" });
    expect(listenerCounts(input)).toBe(0);
  });

  it("passes on an output error instead of reading it as the end of input", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    output.write = () => {
      throw new Error("test-output-failure");
    };
    await expect(askTerminal(input, output, "Name: ")).rejects.toThrow("test-output-failure");
    expect(listenerCounts(input)).toBe(0);
  });

  it("settles on an input error", async () => {
    const input = new PassThrough();
    const pending = askTerminal(input, new PassThrough(), "Name: ");
    input.destroy(new Error("test-read-failure"));
    await expect(pending).rejects.toMatchObject({ failure: "error" });
  });

  it("settles when interrupted with Ctrl+C", async () => {
    const input = terminalInput();
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
    (input as unknown as { setRawMode: (mode: boolean) => void }).setRawMode = () => undefined;
    const interrupt = async () => {
      const pending = askTerminal(input, output, "Name: ");
      input.write("\u0003");
      await expect(pending).rejects.toMatchObject({ failure: "interrupted" });
      return listenerCounts(input);
    };
    // readline's keypress decoder stays on a terminal input for good; a settled question leaves nothing more.
    const afterFirst = await interrupt();
    expect(await interrupt()).toBe(afterFirst);
  });
});
