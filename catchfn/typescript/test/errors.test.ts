// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCollector } from "../src/collectors/errors.js";
import { redactStack } from "../src/utils/stack.js";
import { expectValidEvents } from "./schema-helper.js";

let collector: ErrorCollector;

/** An exception thrown by a page event listener, which the DOM reports to the window. */
function throwUncaught(value: unknown): void {
  const button = document.createElement("button");
  button.addEventListener("click", () => {
    throw value;
  });
  button.click();
}

function reject(reason: unknown): PromiseRejectionEvent {
  const promise = Promise.reject(reason);
  promise.catch(() => undefined); // Only the dispatched event reports it; keep Node quiet.
  const event = new PromiseRejectionEvent("unhandledrejection", { promise, reason, cancelable: true });
  window.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  // jsdom also prints a reported exception through the console.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  collector = new ErrorCollector(10);
});

afterEach(() => {
  const events = collector.collect();
  collector.stop();
  vi.restoreAllMocks();
  expectValidEvents(events);
});

describe("ErrorCollector", () => {
  it("records an uncaught error with its name, message, stack and script position", () => {
    collector.start();
    throwUncaught(new TypeError("boom"));
    const [event, ...rest] = collector.collect();
    expect(rest).toEqual([]);
    expect(event).toMatchObject({ schemaVersion: 1, kind: "error", source: "error", name: "TypeError" });
    expect(event!.message).toContain("boom");
    expect(event!.stack).toContain("boom");
    expect(event).not.toHaveProperty("value");
    expect(Object.isFrozen(event)).toBe(true);
  });

  it("records the ErrorEvent fields with the script URL redacted", () => {
    collector.start();
    const error = new Error("from script");
    window.dispatchEvent(
      new ErrorEvent("error", { error, message: "Uncaught Error: from script", filename: "https://cdn.example.com/app.js?token=script-secret", lineno: 12, colno: 7 })
    );
    const [event] = collector.collect();
    expect(event).toMatchObject({ source: "error", name: "Error", message: "Uncaught Error: from script", lineno: 12, colno: 7 });
    expect(event!.filename).toMatch(/^https:\/\/cdn\.example\.com\/app\.js\?token=/);
    expect(JSON.stringify(event)).not.toContain("script-secret");
  });

  it.each(["data:", "DATA:", "\n d\ta\nt\ra:", "\u00a0\uFEFFdata:"])("omits inline script source from a %s filename", (scheme) => {
    collector.start();
    const script = "text/javascript,throw new Error('boom')%3B%20%2F%2F%20test-inline-source";
    const error = new Error("boom");
    error.stack = "Error: boom\n    at data:" + script + ":1:7";
    window.dispatchEvent(new ErrorEvent("error", { error, filename: scheme + script, lineno: 1, colno: 7 }));
    const [event] = collector.collect();
    expect(event).toMatchObject({ source: "error", message: "boom", lineno: 1, colno: 7 });
    expect(event).not.toHaveProperty("filename");
    expect(JSON.stringify(event)).not.toContain("test-inline-source");
  });

  it("keeps a relative filename when URL parsing treats data: as part of the path", () => {
    collector.start();
    const filename = "\u0001\u00a0data:notes.js";
    window.dispatchEvent(new ErrorEvent("error", { message: "boom", filename, lineno: 1, colno: 7 }));
    expect(collector.collect()[0]).toMatchObject({ filename, lineno: 1, colno: 7 });
  });

  it("records a thrown non-Error value and a cross-origin error without one", () => {
    collector.start();
    throwUncaught({ code: 42 });
    window.dispatchEvent(new ErrorEvent("error", { message: "Script error." }));
    const [thrown, crossOrigin] = collector.collect();
    expect(thrown).toMatchObject({ source: "error", value: { code: 42 } });
    expect(thrown).not.toHaveProperty("name");
    expect(crossOrigin).toMatchObject({ source: "error", message: "Script error." });
    expect(crossOrigin).not.toHaveProperty("value");
  });

  it("ignores plain error and unhandledrejection events that the page dispatches itself", () => {
    collector.start();
    window.dispatchEvent(new Event("error"));
    window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: "forged" }));
    expect(collector.collect()).toEqual([]);
  });

  it("masks script URLs and their ambiguous suffixes in the stack", () => {
    collector.start();
    const error = new Error("from script");
    // Userinfo is built at runtime, so no credential-shaped URL is committed.
    const withUserinfo = new URL("https://cdn.example.com/app.js");
    withUserinfo.username = "test-user";
    withUserinfo.password = "stack-secret";
    error.stack = [
      "Error: from script",
      "    at load (https://cdn.example.com/app.js?token=stack-secret:12:7)",
      "    at https://cdn.example.com/app.js?token=stack-secret:3:1",
      "    at run (https://cdn.example.com/app(1).js?token=stack-secret:8:9)",
      // A sensitive value that itself ends in colon-separated digits.
      "    at deep (https://cdn.example.com/app.js?token=stack-secret:4321:8:9)",
      "    at spaced (https://cdn.example.com/app.js:11:22)  ",
      `load@${withUserinfo.href}:4:5`,
    ].join("\n");
    window.dispatchEvent(new ErrorEvent("error", { error, message: "Uncaught Error: from script", filename: "https://cdn.example.com/app.js?token=stack-secret" }));
    reject(error);
    for (const event of collector.collect()) {
      expect(JSON.stringify(event)).not.toContain("stack-secret");
      expect(event.stack).toContain("at load ([REDACTED_URL])");
      expect(event.stack).toContain("at [REDACTED_URL]\n");
      expect(event.stack).toContain("at run ([REDACTED_URL])");
      expect(event.stack).not.toContain("test-user");
      expect(event.stack).not.toContain("4321");
      expect(event.stack).toContain("at deep ([REDACTED_URL])");
      expect(event.stack).toContain("at spaced ([REDACTED_URL])  \n");
      expect(event.stack).toMatch(/load@\[REDACTED_URL\]$/);
    }
    expect(collector.size()).toBe(2);
  });

  it("records an unhandled rejection with an Error reason", () => {
    collector.start();
    reject(new RangeError("rejected"));
    const [event] = collector.collect();
    expect(event).toMatchObject({ kind: "error", source: "unhandledrejection", name: "RangeError", message: "rejected" });
    expect(event!.stack).toContain("rejected");
    expect(event).not.toHaveProperty("value");
  });

  it("preserves the marker when an error diagnostic throws", () => {
    collector.start();
    const error = new Error();
    Object.defineProperty(error, "message", { get() { throw new Error("test-getter-error"); } });
    reject(error);
    expect(collector.collect()[0]?.message).toBe("[Unserializable]");
  });

  it("unboxes genuine string diagnostics without calling custom conversions", () => {
    collector.start();
    const error = new Error();
    const message = new String("test-boxed-message");
    const conversion = vi.fn(() => "x".repeat(11_000));
    message.toString = conversion;
    Object.defineProperty(error, "message", { value: message });
    const read = vi.fn(() => "    at /test-local-path.js:11:22");
    Object.defineProperty(error, "stack", { get: read });
    reject(error);
    expect(collector.collect()[0]).toMatchObject({ message: "test-boxed-message" });
    expect(collector.collect()[0]).not.toHaveProperty("stack");
    expect(conversion).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();

    const boxedStack = new Error("test-message");
    Object.defineProperty(boxedStack, "stack", { value: new String("    at https://example.com/app.js:11:22") });
    reject(boxedStack);
    expect(collector.collect()[1]?.stack).toBe("    at [REDACTED_URL]");
  });

  it("redacts a URL even when its authority crosses the output limit", () => {
    collector.start();
    const error = new Error("test-truncated-frame");
    const url = new URL("https://example.com/script.js");
    url.username = "test-hidden-username";
    url.password = "test-password-" + "a".repeat(11_000);
    error.stack = "Error: test-truncated-frame\n    at run (" + url.href + ":12:34)";
    reject(error);
    const [event] = collector.collect();
    expect(event?.stack).toContain("at run ([REDACTED_URL]…[Truncated]");
    expect(JSON.stringify(event)).not.toContain("test-hidden-username");
    expect(JSON.stringify(event)).not.toContain("test-password");
  });

  it("masks trailing query digits in the stack heading as part of the value", () => {
    collector.start();
    const error = new Error("test-heading");
    error.stack = "Error: See https://example.com/?token=" + "a".repeat(11_000) + ":1111:2222";
    reject(error);
    expect(collector.collect()[0]?.stack).toBe("Error: See [REDACTED_URL]…[Truncated]");
  });

  it("masks query digits that could be mistaken for a frame's line or column", () => {
    collector.start();
    const error = new Error("test-frame");
    error.stack = "Error: test-frame\n    at fn (https://example.com/?token=" + "a".repeat(11_000) + ":1111:8)";
    reject(error);
    expect(collector.collect()[0]?.stack).toBe("Error: test-frame\n    at fn ([REDACTED_URL]…[Truncated]");
  });

  it("keeps nested URL credentials out of the retained prefix after removing a long query", () => {
    collector.start();
    const destination = new URL("https://redirect.example.com/");
    destination.username = "test-redirect-user";
    destination.password = "test-redirect-password";
    const script = new URL("https://example.com/app.js");
    script.searchParams.set("token", "a".repeat(11_000));
    script.searchParams.set("next", destination.href);
    script.hash = "test-fragment";
    const error = new Error("test-frame");
    error.stack = "Error: test-frame\n    at fn (" + script.href + ":11:22)";
    reject(error);
    const [event] = collector.collect();
    expect(event?.stack).toBe("Error: test-frame\n    at fn ([REDACTED_URL]…[Truncated]");
    expect(JSON.stringify(event)).not.toContain("test-redirect");
  });

  it("drops candidate coordinates when the frame URL is malformed", () => {
    const stack = "Error: test-frame\n    at fn (https://example.com:not-a-port:1111:8)";
    expect(redactStack(stack)).toBe("Error: test-frame\n    at fn ([REDACTED_URL])");
  });

  it("masks nested URLs in frame paths after a long authority", () => {
    const outer = new URL("https://example.com/");
    outer.username = "test-outer-user";
    outer.password = "a".repeat(11_000);
    const nested = new URL("https://redirect.example.com/");
    nested.username = "test-inner-user";
    nested.password = "test-inner-password";
    const stack = "Error: test-frame\n    at fn (" + outer.href + nested.href + ":11:22)";
    expect(redactStack(stack)).toBe("Error: test-frame\n    at fn ([REDACTED_URL])");
  });

  it("masks digits belonging to a long path before a line-only position", () => {
    const stack = "    at fn (https://example.com/" + "a".repeat(11_000) + "/report:123456789:42)";
    expect(redactStack(stack)).toBe("    at fn ([REDACTED_URL])");
  });

  it("retains only one frame delimiter even after a long run of parentheses", () => {
    const stack = "    at fn (https://example.com/app.js:1:2" + ")".repeat(1_000_000);
    const output = redactStack(stack, 128);
    expect(output).toBe("    at fn ([REDACTED_URL])");
  });

  it.each(["text/javascript", "text/javascript; charset=utf-8", 'text/javascript;note="two words"'])(
    "masks inline data URL frames with media header %s",
    (header) => {
      const stack = "    at load (data:" + header + ",export const marker = 'test-inline-source':1:2)\n    at next (/next.js:3:4)";
      expect(redactStack(stack)).toBe("    at load ([REDACTED_URL])\n    at next (/next.js:3:4)");
    },
  );

  it.each([
    ["    at data:text/javascript;note=\"two (words), one value\",test-inline-source:1:2", "    at [REDACTED_URL]"],
    ["    at data:text/javascript;note=\"unclosed,test-inline-source:1:2", "    at [REDACTED_URL]"],
    ["    at async data:text/javascript,await 0; test-inline-source:1:2", "    at async [REDACTED_URL]"],
    ["    at data: decode, parse (/test-local.js:1:100)", "    at [REDACTED_URL]"],
  ])("masks the remainder of a line from a data: token", (stack, expected) => {
    expect(redactStack(stack)).toBe(expected);
  });

  it("does not bring later stack text into the retained prefix when a URL shrinks", () => {
    collector.start();
    const error = new Error("test-boundary");
    error.stack = "    at load (https://example.com/" + "a".repeat(11_000)
      + ")\n    at data:text/javascript,test-inline-source\n    at test-later-frame";
    reject(error);
    expect(collector.collect()[0]?.stack).toBe("    at load ([REDACTED_URL]…[Truncated]");
  });

  it("leaves the stack unread when an omitted diagnostic has an unknown cost", () => {
    collector.start();
    const error = new Error("test-message");
    Object.defineProperty(error, "name", { value: { data: "x".repeat(11_000) } });
    const read = vi.fn(() => "    at /test-private-path.js:1:2");
    Object.defineProperty(error, "stack", { get: read });
    reject(error);
    expect(collector.collect()[0]).not.toHaveProperty("stack");
    expect(read).not.toHaveBeenCalled();
  });

  it("stops parsing before frames beyond the retained stack prefix", () => {
    collector.start();
    const error = new Error("test-tail");
    error.stack = "x".repeat(20_000) + "\n    at https://example.com/app.js:2:3".repeat(50_000);
    let schemeChecks = 0;
    const startsWith = String.prototype.startsWith;
    const check = vi.spyOn(String.prototype, "startsWith").mockImplementation(function (this: string, search, start) {
      if (search === "://") schemeChecks += 1;
      return startsWith.call(this, search, start);
    });
    try {
      reject(error);
    } finally {
      check.mockRestore();
    }
    expect(collector.collect()[0]?.stack).toMatch(/\[Truncated\]$/);
    expect(schemeChecks).toBe(0);
  });

  it.each([
    ["payload", "https://example.com/" + "x".repeat(2_000_000), "\\S"],
    ["scheme", "x".repeat(2_000_000) + "://example.com/", "[a-z0-9+.-]"],
  ])("does bounded work on an oversized URL %s crossing the cutoff", (_part, url, pattern) => {
    const stack = "    at load (" + url + ")";
    let urlChecks = 0;
    const test = RegExp.prototype.test;
    const check = vi.spyOn(RegExp.prototype, "test").mockImplementation(function (this: RegExp, value) {
      if (this.source === pattern) urlChecks += 1;
      return test.call(this, value);
    });
    let output: string;
    try {
      output = redactStack(stack, 128, 128);
    } finally {
      check.mockRestore();
    }
    expect(output).toBe("    at load ([REDACTED_URL]");
    expect(urlChecks).toBeLessThanOrEqual(128);
  });

  it.each(["https", "https:", "https:/", "https://"])(
    "masks a scheme or delimiter cut at %s independently of the discarded suffix",
    (fragment) => {
      const prefix = "    at load (" + fragment;
      const output = (suffix: string) => redactStack(prefix + suffix, 128, prefix.length);
      expect(output("://example.com/path:1:2)")).toBe("    at load ([REDACTED_URL]");
      expect(output(": plain discarded text)")).toBe("    at load ([REDACTED_URL]");
    },
  );

  it("retains a complete local frame when the cutoff follows its line number", () => {
    const prefix = "    at /app.js:1\n";
    expect(redactStack(prefix + "    at /next.js:4:5", 128, prefix.length)).toBe(prefix);
  });

  it("does not read the stack after the earlier diagnostics use the entry budget", () => {
    collector.start();
    const error = new Error("test-message");
    error.name = "x".repeat(11_000);
    const read = vi.fn(() => "test-stack");
    Object.defineProperty(error, "stack", { get: read });
    reject(error);
    expect(collector.collect()[0]).not.toHaveProperty("stack");
    expect(read).not.toHaveBeenCalled();
  });

  it("scans large stacks with work proportional to input length", () => {
    const makeStack = (size: number) => [
      "a".repeat(size),
      "    at fn (https://example.com/(asset)?" + "token=test-value&".repeat(size / 16) + "token=test-value:9:2" + ")".repeat(size),
      "    at https://example.com/asset:" + "9".repeat(size) + "x",
    ].join("\n");
    const stacks = [4_096, 8_192, 16_384, 32_768].map(makeStack);
    const output = redactStack(stacks[3]!);
    expect(output).not.toContain("test-value");
    expect(output).toContain("[REDACTED_URL])");
    for (let warmup = 0; warmup < 10; warmup += 1) {
      for (const stack of stacks) redactStack(stack);
    }

    // Measure CPU time so pauses while another process runs do not count.
    // Rotate the size order and take the fastest samples to limit GC noise.
    const fastest = stacks.map(() => Infinity);
    for (let sample = 0; sample < 12; sample += 1) {
      for (let offset = 0; offset < stacks.length; offset += 1) {
        const index = (sample + offset) % stacks.length;
        const start = process.cpuUsage();
        redactStack(stacks[index]!);
        const { user, system } = process.cpuUsage(start);
        fastest[index] = Math.min(fastest[index]!, user + system);
      }
    }

    // Fit log2(time) against the four log2 size offsets (0, 1, 2, 3). Their
    // mean is 1.5 and their squared deviations sum to 5. Linear work has a
    // slope of 1, while quadratic work has a slope of 2.
    const slope = fastest.reduce((sum, time, index) => sum + (index - 1.5) * Math.log2(time), 0) / 5;
    expect(slope, `Fastest CPU samples (µs): ${fastest.join(", ")}`).toBeLessThan(1.6);
  });

  it.each([
    ["a string", "plain reason", "plain reason", "plain reason"],
    ["an object", { status: 503 }, { status: 503 }, '{"status":503}'],
    ["undefined", undefined, "undefined", "undefined"],
  ])("records an unhandled rejection with %s as the reason", (_label, reason, value, message) => {
    collector.start();
    reject(reason);
    const [event] = collector.collect();
    expect(event).toMatchObject({ source: "unhandledrejection", value, message });
    expect(event).not.toHaveProperty("name");
    expect(event).not.toHaveProperty("stack");
  });

  it("never cancels the event, so the page's handlers and the default report still run", () => {
    const page = vi.fn();
    window.addEventListener("unhandledrejection", page);
    collector.start();
    try {
      const event = reject("still unhandled");
      expect(event.defaultPrevented).toBe(false);
      expect(page).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("unhandledrejection", page);
    }
  });

  it("keeps the newest maxSize events and supports maxSize 0", () => {
    const small = new ErrorCollector(2);
    const none = new ErrorCollector(0);
    small.start();
    none.start();
    for (const reason of ["one", "two", "three"]) reject(reason);
    small.stop();
    none.stop();
    expect(small.collect().map((event) => event.message)).toEqual(["two", "three"]);
    expect(none.size()).toBe(0);
  });

  it("removes its listeners on stop() and records nothing afterwards", () => {
    // The page's own handler: after stop() the error still reaches it, and only it.
    const page = vi.fn();
    window.addEventListener("error", page);
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    try {
      collector.start();
      collector.start(); // A second start() installs nothing more.
      reject("while running");
      collector.stop();
      reject("after stop");
      throwUncaught(new Error("after stop"));
      expect(collector.collect().map((event) => event.message)).toEqual(["while running"]);
      expect(page).toHaveBeenCalledTimes(1);
      // Whatever route installed the listeners, each one added is removed again.
      const ours = (calls: unknown[][]) => calls.filter(([type]) => type === "error" || type === "unhandledrejection").map(([type, listener]) => [type, listener]);
      expect(ours(add.mock.calls)).toHaveLength(2);
      expect(ours(remove.mock.calls)).toEqual(ours(add.mock.calls));
    } finally {
      vi.restoreAllMocks();
      window.removeEventListener("error", page);
    }
  });

  it("subscribes once when installing reenters start() or stop() of the same collector", () => {
    const original = window.addEventListener;
    const originalRemove = window.removeEventListener;
    const ours = (calls: unknown[][]) => calls.filter(([type]) => type === "error" || type === "unhandledrejection").map(([type, listener]) => [type, listener]);
    // Page code in a replaced addEventListener that restarts the collector while it installs.
    const add = vi.spyOn(window, "addEventListener").mockImplementationOnce(function (this: Window, ...args: Parameters<Window["addEventListener"]>) {
      collector.start();
      return original.apply(this, args);
    });
    const remove = vi.spyOn(window, "removeEventListener");
    collector.start();
    reject("once");
    collector.stop();
    reject("after stop");
    expect(collector.collect().map((event) => event.message)).toEqual(["once"]);
    expect(ours(add.mock.calls)).toHaveLength(2);
    expect(ours(remove.mock.calls)).toEqual(ours(add.mock.calls));
    // Stopped while installing: nothing stays installed, and a later start() records once.
    add.mockImplementationOnce(function (this: Window, ...args: Parameters<Window["addEventListener"]>) {
      collector.stop();
      return original.apply(this, args);
    });
    collector.start();
    reject("cancelled");
    expect(ours(remove.mock.calls)).toEqual(ours(add.mock.calls));
    collector.start();
    reject("restarted");
    collector.stop();
    expect(collector.collect().map((event) => event.message)).toEqual(["once", "restarted"]);
    expect(ours(remove.mock.calls)).toEqual(ours(add.mock.calls));
    // Restarted by page code in a replaced removeEventListener while stop() tears down: the new session is kept and its own stop() removes it.
    remove.mockImplementationOnce(function (this: Window, ...args: Parameters<Window["removeEventListener"]>) {
      collector.start();
      return originalRemove.apply(this, args);
    });
    collector.start();
    collector.stop();
    reject("restarted in teardown");
    collector.stop();
    reject("after the last stop");
    expect(collector.collect().map((event) => event.message).slice(2)).toEqual(["restarted in teardown"]);
    // Each listener added is removed by its exact type and listener, whatever the order.
    expect(ours(remove.mock.calls)).toHaveLength(ours(add.mock.calls).length);
    expect(ours(remove.mock.calls)).toEqual(expect.arrayContaining(ours(add.mock.calls)));
  });

  for (const failing of ["error", "unhandledrejection"] as const) {
    it(`removes a ${failing} listener whose addEventListener registered it and then threw, and a restart records once`, () => {
      const original = window.addEventListener;
      const ours = (calls: unknown[][]) => calls.filter(([type]) => type === "error" || type === "unhandledrejection").map(([type, listener]) => [type, listener]);
      let throwing = true;
      const add = vi.spyOn(window, "addEventListener").mockImplementation(function (this: Window, ...args: Parameters<Window["addEventListener"]>) {
        original.apply(this, args);
        if (throwing && args[0] === failing) throw new Error("registered, then threw");
      });
      const remove = vi.spyOn(window, "removeEventListener");
      const other = new ErrorCollector(10);
      try {
        collector.start();
        other.start(); // Joins the session that failed to install.
        reject("not recorded");
        expect(collector.collect()).toEqual([]);
        expect(other.collect()).toEqual([]);
        // Every listener added, the one whose registration threw included, is removed by its exact type and listener.
        expect(ours(add.mock.calls).map(([type]) => type)).toEqual(failing === "error" ? ["error"] : ["error", "unhandledrejection"]);
        expect(ours(remove.mock.calls)).toEqual(ours(add.mock.calls));
        collector.stop();
        other.stop();
        throwing = false;
        collector.start();
        other.start();
        reject("restarted");
        collector.stop();
        other.stop();
        reject("after the last stop");
        expect(collector.collect().map((event) => event.message)).toEqual(["restarted"]);
        expect(other.collect().map((event) => event.message)).toEqual(["restarted"]);
        expect(ours(remove.mock.calls)).toEqual(ours(add.mock.calls));
        expectValidEvents(other.collect());
      } finally {
        other.stop();
      }
    });
  }

  it("imports and starts with no clock to capture, recording nothing timestamped", async () => {
    const realNow = Object.getOwnPropertyDescriptor(Date, "now")!;
    const noClock = [
      () => Object.defineProperty(Date, "now", { configurable: true, get: () => { throw new Error("clock accessor"); } }),
      () => Reflect.deleteProperty(Date, "now"),
    ];
    for (const remove of noClock) {
      remove();
      vi.resetModules();
      let entry: typeof import("../src/index.js");
      try {
        entry = await import("../src/index.js");
      } finally {
        Object.defineProperty(Date, "now", realNow);
      }
      const timed = new entry.ErrorCollector(10);
      timed.start();
      try {
        const event = reject("no clock");
        throwUncaught(new Error("no clock"));
        expect(event.defaultPrevented).toBe(false);
        expect(timed.collect()).toEqual([]);
      } finally {
        timed.stop();
      }
    }
  });

  it("drops an error whose clock gives no valid v1 timestamp", async () => {
    const realNow = Date.now;
    let clock: () => unknown = realNow;
    Date.now = () => clock() as number;
    vi.resetModules();
    let fresh: typeof import("../src/collectors/errors.js");
    try {
      fresh = await import("../src/collectors/errors.js"); // Captures the clock above.
    } finally {
      Date.now = realNow;
    }
    const timed = new fresh.ErrorCollector(10);
    timed.start();
    try {
      const invalid: Array<() => unknown> = [() => Number.NaN, () => 1.5, () => -1, () => "1700000000000", () => Number.POSITIVE_INFINITY, () => 2 ** 53];
      for (const each of [...invalid, () => { throw new Error("clock"); }]) {
        clock = each;
        reject("dropped");
        throwUncaught(new Error("dropped"));
      }
      expect(timed.collect()).toEqual([]);
      clock = () => 1_700_000_000_000;
      reject("kept");
      throwUncaught(new Error("kept"));
      expect(timed.collect().map(({ source, timestamp }) => [source, timestamp])).toEqual([
        ["unhandledrejection", 1_700_000_000_000],
        ["error", 1_700_000_000_000],
      ]);
      expectValidEvents(timed.collect());
    } finally {
      timed.stop();
    }
  });

  it("lets overlapping collectors each see only what happened while they ran", () => {
    const other = new ErrorCollector(10);
    collector.start();
    reject("first");
    other.start();
    reject("both");
    collector.stop();
    reject("second");
    other.stop();
    expect(collector.collect().map((event) => event.message)).toEqual(["first", "both"]);
    expect(other.collect().map((event) => event.message)).toEqual(["both", "second"]);
    expectValidEvents(other.collect());
  });

  it("delivers an event only to collectors subscribed before reading it ran page code and still subscribed after", () => {
    const restarted = new ErrorCollector(10);
    const stopped = new ErrorCollector(10);
    collector.start();
    restarted.start();
    stopped.start();
    const reason = new Error("reentrant");
    Object.defineProperty(reason, "name", {
      get() {
        restarted.stop();
        restarted.start(); // A new subscription, after this rejection happened.
        stopped.stop();
        return "Error";
      },
    });
    reject(reason);
    reject("later");
    restarted.stop();
    stopped.stop();
    expect(collector.collect().map((event) => event.message)).toEqual(["reentrant", "later"]);
    expect(restarted.collect().map((event) => event.message)).toEqual(["later"]);
    expect(stopped.collect()).toEqual([]);
    expectValidEvents(restarted.collect());
  });

  it("bounds a huge message and stack to one 10 KB entry", () => {
    collector.start();
    reject(new Error("x".repeat(50_000)));
    const [event] = collector.collect();
    expect(new TextEncoder().encode(JSON.stringify([event!.name, event!.message, event!.stack])).byteLength).toBeLessThanOrEqual(10 * 1024 + 64);
    expect(event!.message).toContain("[Truncated]");
  });
});
