import { PassThrough, Readable } from "node:stream";

import { runAction } from "../src/runner.js";
import { DEFAULT_MAX_STDIN_JSON_BYTES, InvalidJsonStdinError, readJsonStdin } from "../src/stdio.js";

const SECRET_MARKER = "test-secret-marker-not-a-real-value";

function listenerCount(stream: PassThrough): number {
  return ["data", "end", "error"].reduce((sum, name) => sum + stream.listenerCount(name), 0);
}

describe("readJsonStdin bounds", () => {
  it("defaults to 1 MiB", () => {
    expect(DEFAULT_MAX_STDIN_JSON_BYTES).toBe(1024 * 1024);
  });

  it("accepts a document of exactly the limit", async () => {
    const text = JSON.stringify({ value: "é".repeat(4) });
    const maxBytes = Buffer.byteLength(text);
    await expect(readJsonStdin(Readable.from([text]), { maxBytes })).resolves.toEqual({ value: "éééé" });
  });

  it("rejects one byte over the limit, counted in bytes not characters", async () => {
    const text = JSON.stringify({ value: "é".repeat(4) });
    const maxBytes = Buffer.byteLength(text) - 1;
    expect(text.length).toBeLessThanOrEqual(maxBytes);
    await expect(readJsonStdin(Readable.from([text]), { maxBytes })).rejects.toMatchObject({
      code: "CLIFN_INVALID_STDIN_JSON",
      message: `stdin is larger than the ${maxBytes}-byte limit for one JSON document`,
    });
  });

  it("stops reading at overflow across chunks and releases the stream", async () => {
    const input = new PassThrough();
    const pending = readJsonStdin(input, { maxBytes: 8 });
    input.write('{"a":');
    input.write(`"${SECRET_MARKER}"}`);
    const error = await pending.then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(InvalidJsonStdinError);
    expect((error as Error).message).not.toContain(SECRET_MARKER);
    expect(listenerCount(input)).toBe(0);
    expect(input.isPaused()).toBe(true);
    // The input was never ended: the reader settled at overflow, not at the end.
    expect(input.writableEnded).toBe(false);
  });

  it("gives a fixed parse error that does not repeat the input", async () => {
    const error = await readJsonStdin(Readable.from([`{"token":"${SECRET_MARKER}"`])).then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(InvalidJsonStdinError);
    expect(error).toMatchObject({
      code: "CLIFN_INVALID_STDIN_JSON",
      message: "stdin does not contain one valid JSON document",
    });
  });

  it("reports an already ended stream as empty instead of waiting", async () => {
    const input = Readable.from([]);
    await readJsonStdin(input).catch(() => undefined);
    await expect(readJsonStdin(input)).rejects.toMatchObject({ code: "CLIFN_INVALID_STDIN_JSON" });
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects maxBytes %s", async (maxBytes) => {
    await expect(readJsonStdin(Readable.from(["{}"]), { maxBytes })).rejects.toBeInstanceOf(RangeError);
  });

  it("removes its listeners after a successful read", async () => {
    const input = new PassThrough();
    const pending = readJsonStdin(input);
    input.end("{}");
    await expect(pending).resolves.toEqual({});
    expect(listenerCount(input)).toBe(0);
  });
});

describe("runner output for stdin JSON failures", () => {
  const inputs: Array<[string, () => Readable, number | undefined]> = [
    ["invalid JSON", () => Readable.from([`{"token":"${SECRET_MARKER}"`]), undefined],
    ["oversized JSON", () => Readable.from(['{"token":', `"${SECRET_MARKER}"}`]), 16],
  ];

  it.each(inputs)("keeps %s out of the JSON lines output", async (_name, make, maxBytes) => {
    let stdout = "";
    let stderr = "";
    const exitCode = await runAction(async () => await readJsonStdin(make(), { maxBytes }), undefined, {
      mode: "json",
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    expect(exitCode).toBe(1);
    expect(`${stdout}${stderr}`).not.toContain(SECRET_MARKER);
    expect(`${stdout}${stderr}`).toContain("stdin");
  });

  it.each(inputs)("keeps %s out of the result document and keeps its code", async (_name, make, maxBytes) => {
    let stdout = "";
    let stderr = "";
    const exitCode = await runAction(async () => await readJsonStdin(make(), { maxBytes }), undefined, {
      mode: "json",
      jsonStyle: "document",
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    expect(exitCode).toBe(1);
    expect(`${stdout}${stderr}`).not.toContain(SECRET_MARKER);
    expect(JSON.parse(stdout)).toMatchObject({ ok: false, error: { code: "CLIFN_INVALID_STDIN_JSON" } });
  });
});
