import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunFnError } from "../errors.js";
import { execute, quoteArgs, type ExecCommand, type ExecutionContext } from "../execution.js";
import { secretMatcher, type SecretCheck } from "../secrets.js";

function setup(exec: ExecutionContext["exec"] = async () => ({ exitCode: 0 })) {
  return {
    maxExecMs: 10_000,
    containsSecret: (_value: string) => false,
    exec: vi.fn(exec),
    stop: vi.fn<ExecutionContext["stop"]>().mockResolvedValue(undefined),
  };
}

function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const percentEscaped = (text: string) => [...Buffer.from(text)].map(byte => "%" + byte.toString(16)).join("");
const unicodeEscaped = (text: string) =>
  text.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join("");

const options = { timeoutMs: 1_000 };
const exhaustiveSplitTimeoutMs = 30_000;

/** Scan each distinct text once: the exhaustive split tests repeat the same texts at every cut. */
function rememberingMatcher(secrets: readonly string[]): SecretCheck {
  const matcher = secretMatcher(secrets);
  const remember = <T>(scan: (text: string) => T) => {
    const answers = new Map<string, T>();
    return (text: string) => {
      if (!answers.has(text)) answers.set(text, scan(text));
      return answers.get(text)!;
    };
  };
  const whole = remember(text => matcher(text));
  const streamed = remember(text => matcher(text, true));
  return Object.assign((text: string, streaming = false) => (streaming ? streamed : whole)(text), {
    replaceOutput: matcher.replaceOutput,
    pendingOutput: remember(text => matcher.pendingOutput!(text)),
  });
}

describe("execute", () => {
  it("streams complete UTF-8 characters before exit and caps each captured stream", async () => {
    const finished = pending<{ exitCode: number }>();
    const argv = ["test-command", "path with spaces", "-option", ""] as const;
    const stdout = Buffer.from("A💡BC");
    const stderr = Buffer.from("éÇZ");
    const context = setup((adapter) => {
      adapter.onStart?.();
      adapter.onStart?.();
      adapter.onStdout?.(stdout.subarray(0, 3));
      adapter.onStderr?.(stderr.subarray(0, 1));
      return finished.promise;
    });
    const onStart = vi.fn();
    const onStdout = vi.fn();
    const onStderr = vi.fn();
    const result = execute(context, argv, { ...options, maxBufferBytes: 4, onStart, onStdout, onStderr });
    const [adapter] = context.exec.mock.calls[0];
    expect(adapter.command).toEqual(argv);
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStdout.mock.calls).toEqual([["A"]]);
    expect(onStderr).not.toHaveBeenCalled();

    adapter.onStdout?.(stdout.subarray(3, 6));
    adapter.onStdout?.(stdout.subarray(6));
    adapter.onStderr?.(stderr.subarray(1));
    expect(onStdout.mock.calls).toEqual([["A"], ["💡B"], ["C"]]);
    expect(onStderr.mock.calls).toEqual([["éÇZ"]]);
    finished.resolve({ exitCode: 3 });
    await expect(result).resolves.toEqual({
      reason: "exited", exitCode: 3, stdout: "A", stderr: "éÇ", truncated: true, durationMs: expect.any(Number),
    });
    expect(context.stop).not.toHaveBeenCalled();
    adapter.onStdout?.(Buffer.from("late"));
    expect(onStdout).toHaveBeenCalledTimes(3);
  });

  it("flushes an incomplete final byte sequence and caps decoded output at one MiB by default", async () => {
    const limit = 1_048_576;
    const onStderr = vi.fn();
    const context = setup(async (adapter) => {
      adapter.onStdout?.(Buffer.alloc(limit + 1, "a"));
      adapter.onStderr?.(Uint8Array.of(0xf0, 0x9f));
      return { exitCode: 0 };
    });
    const result = await execute(context, "test-command", { ...options, onStderr });
    expect(result.stdout).toHaveLength(limit);
    expect(result).toMatchObject({ stderr: "�", truncated: true });
    expect(onStderr.mock.calls).toEqual([["�"]]);
  });

  it("passes raw shell text and only the named environment, with values intact", async () => {
    const context = setup();
    const command = "printf '%s' \"$FROM_OPTIONS\"";
    const env = { FROM_OPTIONS: "spaces, 'quotes', \"quotes\"\n$test", EMPTY: "" };
    vi.stubEnv("RUNFN_TEST_ENV_CANARY", "test-process-only");
    try {
      await execute(context, command, { ...options, cwd: "nested/my project", env });
      const [adapter] = context.exec.mock.calls[0];
      expect(adapter).toMatchObject({ command, cwd: "nested/my project", timeoutMs: options.timeoutMs });
      expect(adapter.env).toEqual(env);
      expect(adapter.env).not.toBe(env);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses credentials in command, cwd and environment using the current matcher", async () => {
    const context = setup();
    const key = "test-provider-key";
    const match = secretMatcher([key]);
    await execute(context, ["echo", key], options);
    context.containsSecret = match;
    const requests = [
      execute(context, "echo " + key, options),
      execute(context, ["echo", Buffer.from(key).toString("base64")], options),
      execute(context, "echo", { ...options, cwd: "nested/" + key }),
      execute(context, "echo", { ...options, env: { TEST_VALUE: key } }),
    ];
    await Promise.all(requests.map((request) => expect(request).rejects.toMatchObject({ code: "INVALID_INPUT" })));
    expect(context.exec).toHaveBeenCalledTimes(1);
  });

  it("passes the explicit workspace root to the adapter after screening credentials", async () => {
    const context = setup();
    await execute(context, "echo", { ...options, cwd: "." });
    expect(context.exec.mock.lastCall?.[0].cwd).toBe(".");
    context.containsSecret = (value) => value === ".";
    await expect(execute(context, "echo", { ...options, cwd: "." })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(context.exec).toHaveBeenCalledOnce();
  });

  it.each(["./", "./app", "app/.", "..", "/absolute", "../escape", "nested/../escape", "nested/./here", "a//b", "a\\b", "C:drive", "x\0y"])(
    "rejects unsafe cwd %j before adapter I/O",
    async (cwd) => {
      const context = setup();
      await expect(execute(context, "echo", { ...options, cwd })).rejects.toMatchObject({ code: "PATH_OUTSIDE" });
      expect(context.exec).not.toHaveBeenCalled();
    },
  );

  it.each(["", "1NAME", "BAD-NAME", "BAD=NAME", "NAME\n"])("rejects invalid env name %j", async (name) => {
    const context = setup();
    await expect(execute(context, "echo", { ...options, env: { [name]: "test-value" } }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(context.exec).not.toHaveBeenCalled();
  });

  const invalidCommands: ExecCommand[] = ["", "bad\0command", [], [""], ["echo", "bad\0arg"]];
  it.each(invalidCommands.map((command) => ({ command })))(
    "rejects invalid command %j",
    async ({ command }) => {
      const context = setup();
      await expect(execute(context, command, options)).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(context.exec).not.toHaveBeenCalled();
    },
  );

  it.each([0, -1, 1.5, Infinity])("refuses invalid timeout %s", async (timeoutMs) => {
    const context = setup();
    await expect(execute(context, "echo", { timeoutMs })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(context.exec).not.toHaveBeenCalled();
  });

  it("refuses a timeout above the provider limit", async () => {
    const context = setup();
    await expect(execute(context, "echo", { timeoutMs: context.maxExecMs + 1 }))
      .rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(context.exec).not.toHaveBeenCalled();
  });

  it.each([
    [false, false, "PROVIDER_UNAVAILABLE"],
    [false, true, "RESULT_UNKNOWN"],
    [true, false, "RESULT_UNKNOWN"],
  ] as const)("maps a dropped connection with start %s and uncertain dispatch %s", async (started, mayHaveRun, code) => {
    const context = setup(async (adapter) => {
      if (started) adapter.onStart?.();
      throw Object.assign(new Error("test provider detail"), { mayHaveRun });
    });
    const error = await execute(context, "test-command", options).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ code, mayHaveRun: started || mayHaveRun });
    expect(String(error)).not.toContain("test provider detail");
    expect(context.exec).toHaveBeenCalledTimes(1);
  });

  it("reports timeout after a late confirmed exit without stopping the machine", async () => {
    const now = vi.spyOn(performance, "now");
    now.mockReturnValue(0);
    const context = setup(async () => {
      now.mockReturnValue(30);
      return { exitCode: 0 };
    });
    try {
      await expect(execute(context, "test-command", { timeoutMs: 5 }))
        .resolves.toMatchObject({ reason: "timeout", exitCode: null });
      expect(context.stop).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it("refuses a malformed exit result even without a start notification", async () => {
    const context = setup(async () => ({ exitCode: NaN }));
    await expect(execute(context, "test-command", options))
      .rejects.toMatchObject({ code: "RESULT_UNKNOWN", mayHaveRun: true });
  });

  it("treats output as evidence that the command ran before a connection failure", async () => {
    const context = setup(async (adapter) => {
      adapter.onStdout?.(Buffer.from("test output"));
      throw new Error("test connection lost");
    });
    await expect(execute(context, "test-command", options))
      .rejects.toMatchObject({ code: "RESULT_UNKNOWN", mayHaveRun: true });
  });

  it("preserves the lifecycle's machine-lost error", async () => {
    const context = setup(async (adapter) => {
      adapter.onStart?.();
      throw new RunFnError("MACHINE_LOST");
    });
    await expect(execute(context, "test-command", options))
      .rejects.toMatchObject({ code: "MACHINE_LOST", mayHaveRun: true });
  });
});

describe("execution cancellation", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns aborted without dispatch on a pre-aborted signal", async () => {
    const context = setup();
    await expect(execute(context, "test-command", { ...options, signal: AbortSignal.abort() }))
      .resolves.toMatchObject({ reason: "aborted", exitCode: null });
    expect(context.exec).not.toHaveBeenCalled();
    expect(context.stop).not.toHaveBeenCalled();
  });

  it.each(["timeout", "aborted"] as const)("returns %s when the adapter confirms cleanup", async (reason) => {
    const abort = new AbortController();
    const finished = pending<{ exitCode: number }>();
    const context = setup((adapter) => {
      adapter.signal.addEventListener("abort", () => finished.resolve({ exitCode: 143 }), { once: true });
      return finished.promise;
    });
    const result = execute(context, "test-command", { ...options, signal: abort.signal });
    if (reason === "aborted") abort.abort("test abort detail");
    else await vi.advanceTimersByTimeAsync(options.timeoutMs);
    await expect(result).resolves.toMatchObject({ reason, exitCode: null });
    expect(context.exec.mock.calls[0][0].signal.aborted).toBe(true);
    expect(context.stop).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds post-abort waiting and waits for the allocation stop before reporting timeout", async () => {
    const finished = pending<{ exitCode: number }>();
    const stopped = pending<void>();
    const context = setup(() => finished.promise);
    context.stop.mockReturnValue(stopped.promise);
    const settled = vi.fn();
    const result = execute(context, "test-command", options).then(settled);
    await vi.advanceTimersByTimeAsync(options.timeoutMs);
    expect(context.exec.mock.calls[0][0].signal.aborted).toBe(true);
    expect(context.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(context.stop).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();
    stopped.resolve(undefined);
    await result;
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ reason: "timeout", exitCode: null }));
    finished.reject(new Error("test late failure"));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the allocation when command shutdown is confirmed after a slow round trip", async () => {
    const abort = new AbortController();
    const finished = pending<{ exitCode: number }>();
    const context = setup(({ signal }) => {
      signal.addEventListener("abort", () => {
        setTimeout(() => finished.resolve({ exitCode: 143 }), 1_350);
      }, { once: true });
      return finished.promise;
    });
    const result = execute(context, "test-command", { timeoutMs: 10_000, signal: abort.signal });
    abort.abort();
    await vi.advanceTimersByTimeAsync(1_350);
    await expect(result).resolves.toMatchObject({ reason: "aborted", exitCode: null });
    expect(context.stop).not.toHaveBeenCalled();
  });

  it("reports an unknown outcome when the adapter rejects after abort and stop also fails", async () => {
    const abort = new AbortController();
    const finished = pending<{ exitCode: number }>();
    const context = setup((adapter) => {
      adapter.signal.addEventListener("abort", () => finished.reject(new RunFnError("ABORTED")), { once: true });
      return finished.promise;
    });
    context.stop.mockRejectedValue(new Error("test stop detail"));
    const result = execute(context, "test-command", { ...options, signal: abort.signal });
    abort.abort();
    await expect(result).rejects.toMatchObject({ code: "RESULT_UNKNOWN", mayHaveRun: true });
    expect(context.stop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["onStart", "onStdout", "onStderr"] as const)("stops the command when %s throws", async (callback) => {
    const context = setup(async (adapter) => {
      adapter.onStart?.();
      adapter.onStdout?.(Buffer.from("test stdout"));
      adapter.onStderr?.(Buffer.from("test stderr"));
      return { exitCode: 143 };
    });
    const fail = vi.fn(() => { throw new Error("test callback detail"); });
    await expect(execute(context, "test-command", { ...options, [callback]: fail }))
      .rejects.toThrow("RunFn execution callback failed.");
    expect(fail).toHaveBeenCalledTimes(1);
    expect(context.exec.mock.calls[0][0].signal.aborted).toBe(true);
    expect(context.stop).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["onStart", "onStdout", "onStderr", "final output"] as const)("handles a rejected %s callback", async (callback) => {
    const final = callback === "final output";
    const context = setup(async (adapter) => {
      adapter.onStart?.();
      adapter.onStdout?.(Buffer.from(final ? "test-fixture-" : "ordinary output"));
      adapter.onStderr?.(Buffer.from("ordinary error"));
      return { exitCode: 0 };
    });
    if (final) context.containsSecret = secretMatcher(["test-fixture-key"]);
    const fail = vi.fn(async () => { throw new Error("test callback detail"); });
    await expect(execute(context, "test-command", { ...options, [final ? "onStdout" : callback]: fail }))
      .rejects.toThrow("RunFn execution callback failed.");
    expect(fail).toHaveBeenCalledOnce();
  });

  it("withholds a detected provider credential before calling a stream callback", async () => {
    const key = "test-provider-key";
    const onStdout = vi.fn();
    const context = setup(async (adapter) => {
      adapter.onStdout?.(Buffer.from(key));
      return { exitCode: 143 };
    });
    context.containsSecret = secretMatcher([key]);
    await expect(execute(context, "test-command", { ...options, onStdout }))
      .rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(onStdout).not.toHaveBeenCalled();
    expect(context.exec.mock.calls[0][0].signal.aborted).toBe(true);
  });

  it.each(["literal", "escaped", "embedded base64"])("withholds a split %s credential even without capture", async (form) => {
    const key = ["test-provider", "-sample/credential"].join("");
    const credential = form === "literal" ? key : form === "escaped"
      ? Buffer.from(key).toString("hex").match(/../g)!.map((byte) => "%" + byte).join("")
      : Buffer.from("x" + key + "y").toString("base64");
    const midpoint = Math.floor(credential.length / 2);
    for (const stream of ["onStdout", "onStderr"] as const) {
      const onOutput = vi.fn();
      const context = setup(async (adapter) => {
        const prefix = (form === "embedded base64" ? "A" : ".").repeat(512);
        adapter[stream]?.(Buffer.from(prefix + credential.slice(0, midpoint)));
        adapter[stream]?.(Buffer.from(credential.slice(midpoint)));
        return { exitCode: 143 };
      });
      context.containsSecret = secretMatcher([key]);
      await expect(execute(context, "test-command", { ...options, maxBufferBytes: 0, [stream]: onOutput }))
        .rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
      expect(onOutput).toHaveBeenCalledOnce();
      expect(onOutput.mock.calls[0][0]).toMatch(/^(?:\.+|A+)$/);
    }
  });

  it("withholds a JSON-escaped credential when an escape spans chunks", async () => {
    const registered = 'test-"json-credential"';
    const spelling = JSON.stringify(registered).slice(1, -1);
    const boundary = spelling.indexOf("\\") + 1;
    const context = setup(async (adapter) => {
      adapter.onStdout?.(Buffer.from("safe text\n" + spelling.slice(0, boundary)));
      adapter.onStdout?.(Buffer.from(spelling.slice(boundary)));
      return { exitCode: 0 };
    });
    const onStdout = vi.fn();
    await expect(execute({ ...context, containsSecret: secretMatcher([registered]) }, "test-command", { ...options, onStdout }))
      .rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(onStdout.mock.calls).toEqual([["safe text\n"]]);
  });

  it.each(["literal", "percent", "base64", "JSON lower", "JSON upper", "JSON mixed", "JSON quotes", "JSON DEL", "JSON ASCII", "encoded JSON",
    "JSON twice lower", "JSON twice upper", "JSON twice quotes", "JSON twice ASCII", "JSON twice raw", "JSON twice outer Unicode",
    "JSON twice surrogate", "encoded JSON twice", "JSON twice full", "percent JSON twice full"] as const)(
    "withholds the %s credential split at every position on either stream", async (form) => {
      const key = form === "JSON DEL" ? "test-\x7f-fixture" :
        form.includes("JSON twice") && form !== "JSON twice ASCII" ? 'test-"café\\🙂"' :
        form.startsWith("JSON") && !form.endsWith("ASCII") ? 'test-"café-🙂"' : "test-provider-key";
      const matcher = rememberingMatcher([key]);
      const escaped = percentEscaped(key);
      const spelling = {
        literal: key, percent: escaped, base64: Buffer.from(key).toString("base64"),
        "JSON lower": 'test-\\"caf\\u00e9-\\ud83d\\ude42\\"',
        "JSON upper": 'test-\\"caf\\u00E9-\\uD83D\\uDE42\\"',
        "JSON mixed": 'test-\\"caf\\u00E9-\\uD83d\\udE42\\"',
        "JSON quotes": "test-\\u0022caf\\u00E9-\\uD83D\\uDE42\\u0022",
        "JSON DEL": "test-\\u007F-fixture",
        "JSON ASCII": "\\u0074est-provid\\u0065r-ke\\u0079",
        "encoded JSON": encodeURIComponent("\\u0074est-provid\\u0065r-ke\\u0079"),
        "JSON twice lower": String.raw`test-\\\"caf\\u00e9\\\\\\ud83d\\ude42\\\"`,
        "JSON twice upper": String.raw`test-\\\"caf\\u00E9\\\\\\uD83D\\uDE42\\\"`,
        "JSON twice quotes": String.raw`test-\\u0022caf\\u00E9\\u005C\\uD83D\\uDE42\\u0022`,
        "JSON twice ASCII": String.raw`\\u0074est-provid\\u0065r-ke\\u0079`,
        "JSON twice raw": JSON.stringify(JSON.stringify(key).slice(1, -1)).slice(1, -1),
        "JSON twice outer Unicode": String.raw`test-\u005C\u0022caf\u005cu00e9\u005c\u005C\u005cud83d\u005CuDE42\u005c"`,
        "JSON twice surrogate": String.raw`test-\\u0022caf\u00e9\\\\\ud83d\ude42\\u0022`,
        "JSON twice full": unicodeEscaped(unicodeEscaped(key)),
        "percent JSON twice full": percentEscaped(unicodeEscaped(unicodeEscaped(key))),
        "encoded JSON twice": encodeURIComponent(String.raw`test-\\\"caf\\u00E9\\\\\\uD83D\\uDE42\\\"`),
      };
      const encoded = Buffer.from(spelling[form]);
      for (const stream of ["onStdout", "onStderr"] as const) {
        for (let cut = 0; cut < encoded.length; cut++) {
          const onOutput = vi.fn();
          const context = setup(async (adapter) => {
            adapter[stream]?.(encoded.subarray(0, cut));
            adapter[stream]?.(encoded.subarray(cut));
            return { exitCode: 0 };
          });
          context.containsSecret = matcher;
          await expect(execute(context, "test-command", { ...options, [stream]: onOutput }))
            .rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
          expect(onOutput).not.toHaveBeenCalled();
        }
      }
    },
    exhaustiveSplitTimeoutMs,
  );

  it.each([
    ["🙂test&key", String.raw`\"C:\\\\\ud83d\ude42test\\u0026key\"`],
    ["test-key", encodeURIComponent(String.raw`C:\u005c\u005c\u005cu0074est-key`)],
  ])("never emits all of %s after an escaped backslash when output arrives character by character", async (key, output) => {
    const matcher = secretMatcher([key]);
    expect(matcher(output)).toBe(true);
    const onStdout = vi.fn();
    const context = setup(async (adapter) => {
      for (const character of output) adapter.onStdout?.(Buffer.from(character));
      return { exitCode: 0 };
    });
    context.containsSecret = matcher;
    await expect(execute(context, "test-command", { ...options, onStdout })).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(matcher(onStdout.mock.calls.map(([text]) => text).join(""))).toBe(false);
  });

  it.each([
    ["test%40fixture&value", String.raw`{\"k\":\"test%40fixture\\u0026value\"}`],
    ["test-%20-long-key", String.raw`test-%20-\u005cu006cong-key`],
    ["test-key", "%5c".repeat(4) + percentEscaped(unicodeEscaped(unicodeEscaped("test-key")))],
  ])("never emits all of %s at any cut or character by character", async (key, output) => {
    const matcher = rememberingMatcher([key]);
    expect(matcher(output)).toBe(true);
    const splits = [[...output], ...Array.from(output, (_, cut) => [output.slice(0, cut), output.slice(cut)])];
    for (const chunks of splits) {
      const onStdout = vi.fn();
      const context = setup(async (adapter) => {
        for (const chunk of chunks) adapter.onStdout?.(Buffer.from(chunk));
        return { exitCode: 0 };
      });
      context.containsSecret = matcher;
      await expect(execute(context, "test-command", { ...options, onStdout })).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
      expect(matcher(onStdout.mock.calls.map(([text]) => text).join(""))).toBe(false);
    }
  }, exhaustiveSplitTimeoutMs);

  it("refuses output when escape boundaries disagree beyond the hold limit", async () => {
    const onStdout = vi.fn();
    const context = setup(async adapter => {
      adapter.onStdout?.(Buffer.from("%5c" + "\\".repeat(16_384)));
      return { exitCode: 0 };
    });
    context.containsSecret = secretMatcher([["test-secret", "output-boundary"].join("-")]);
    await expect(execute(context, "test-command", { ...options, onStdout }))
      .rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(onStdout).not.toHaveBeenCalled();
  });

  it("streams ordinary output when the prefix scan starts inside misaligned escapes", async () => {
    const output = "%5c" + "\\".repeat(512) + ".".repeat(1000);
    const onStdout = vi.fn();
    const context = setup(async adapter => {
      adapter.onStdout?.(Buffer.from(output));
      return { exitCode: 0 };
    });
    context.containsSecret = secretMatcher(["test-secret"]);
    await execute(context, "test-command", { ...options, onStdout });
    expect(onStdout.mock.calls).toEqual([[output]]);
  });

  it("streams ordinary nested JSON beside a credential of another value", async () => {
    const matcher = secretMatcher(['test-"café\\🙂"']);
    const ordinary = String.raw`{"log":"{\"name\":\"caf\\u00e9 \\\"sample\\\"\"}"}` + "\n";
    expect(matcher(ordinary)).toBe(false);
    for (let cut = 0; cut < ordinary.length; cut++) {
      const onStdout = vi.fn();
      const context = setup(async (adapter) => {
        adapter.onStdout?.(Buffer.from(ordinary.slice(0, cut)));
        adapter.onStdout?.(Buffer.from(ordinary.slice(cut)));
        return { exitCode: 0 };
      });
      context.containsSecret = matcher;
      await expect(execute(context, "test-command", { ...options, onStdout })).resolves.toMatchObject({ stdout: ordinary });
      expect(onStdout.mock.calls.map(([text]) => text).join("")).toBe(ordinary);
    }
  });

  it("streams an ordinary short line and checks the pending suffix on abort", async () => {
    const abort = new AbortController();
    const onStdout = vi.fn();
    const context = setup(async (adapter) => {
      adapter.onStdout?.(Buffer.from("short line.\n"));
      expect(onStdout).toHaveBeenCalledWith("short line.\n");
      adapter.onStdout?.(Buffer.from("test-provider"));
      expect(onStdout).toHaveBeenCalledTimes(1);
      abort.abort();
      return { exitCode: 143 };
    });
    context.containsSecret = secretMatcher(["test-provider-key"]);
    await expect(execute(context, "test-command", { ...options, onStdout, signal: abort.signal }))
      .resolves.toMatchObject({ reason: "aborted", stdout: "short line.\ntest-provider" });
    expect(onStdout).toHaveBeenLastCalledWith("test-provider");
  });

  it("streams safe output and holds a split 4 KiB registered value", async () => {
    const registered = "test-credential-".padEnd(4096, "x");
    const onStdout = vi.fn();
    const context = setup(async (adapter) => {
      adapter.onStdout?.(Buffer.from("ready.\n" + registered.slice(0, 2048)));
      expect(onStdout.mock.calls).toEqual([["ready.\n"]]);
      adapter.onStdout?.(Buffer.from(registered.slice(2048)));
      return { exitCode: 0 };
    });
    context.containsSecret = secretMatcher([registered]);
    await expect(execute(context, "test-command", { ...options, onStdout }))
      .rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(onStdout.mock.calls).toEqual([["ready.\n"]]);
  });

  it("protects a split replacement character and flushes safe output at exit", async () => {
    const matcher = secretMatcher(["test-credential-\uFFFD", "test-provider-key"]);
    for (const parts of [["test-credential-%", "ff"], ["test-provider-", "key"], ["short", " line."]]) {
      const onStdout = vi.fn();
      const context = setup(async (adapter) => {
        for (const part of parts) adapter.onStdout?.(Buffer.from(part));
        expect(onStdout).not.toHaveBeenCalled();
        return { exitCode: 0 };
      });
      context.containsSecret = matcher;
      const result = execute(context, "test-command", { ...options, onStdout });
      if (parts[0] === "short") {
        await expect(result).resolves.toMatchObject({ stdout: "short line." });
        expect(onStdout).toHaveBeenCalledWith("short line.");
      } else {
        await expect(result).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
        expect(onStdout).not.toHaveBeenCalled();
      }
    }
  });
});

describe("quoteArgs", () => {
  it("preserves POSIX arguments as literal bytes through the shell", () => {
    const args = ["a b", "it's \"quoted\"", "$(echo test)", "`echo test`", "one\ntwo", "-test", ""] as const;
    const result = spawnSync("sh", ["-c", quoteArgs(["printf", "%s\\000", ...args])], {
      encoding: "utf8",
      timeout: 1_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(args.join("\0") + "\0");
  });
});
