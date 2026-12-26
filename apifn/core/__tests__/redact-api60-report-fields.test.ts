import { describe, expect, it, vi } from "vitest";
import {
  REDACTED, WITHHELD, contextOf, createCredentialRegistry, redactBody, redactHeaderMap, redactHeaders,
  redactJsonValue, redactText, walkJson, type CredentialRegistry,
} from "../src/redact.js";
import { TOO_LARGE } from "../src/redact-text.js";

const marker = "test-fixture-123";
const neighbor = "test-neighbor-value";
const form = "application/x-www-form-urlencoded";
const ambiguous = `${form}; profile="example, text/plain"`;
const collectors = ["collectRequest", "collectResponse"] as const;
type Exchange = Parameters<CredentialRegistry["collectRequest"]>[0];

function expectEcho(make: () => Exchange, echo: string, output: string, incomplete = false): void {
  for (const collect of collectors) {
    const registry = createCredentialRegistry();
    const run = () => registry[collect](make());
    if (incomplete) expect(run).toThrow("A source could not be read completely");
    else run();
    expect(registry.scrub(echo)).toBe(output);
  }
}

const bodyAt = (body: unknown, contentType = "text/plain"): Exchange => ({ body, headers: { "content-type": contentType } });

describe("walkjson-unbounded-container-expansion", () => {
  const failing = <T extends object>(value: T, key: string, read: () => void): T =>
    Object.defineProperty(value, key, { enumerable: true, get() { read(); throw new Error("test unreadable"); } });

  it.each([
    ["before", (read: () => void) => Object.assign(failing({}, "bad", read), { client_secret: marker })],
    ["after", (read: () => void) => failing({ client_secret: marker }, "bad", read)],
    ["beside a nested container", (read: () => void) => failing({ nested: { client_secret: marker } }, "bad", read)],
    ["past a sparse index", (read: () => void) => {
      const list: unknown[] = [{ client_secret: marker }];
      list.length = 3;
      return failing(list, "2", read);
    }],
  ] as const)("withholds a container with an unreadable slot %s and keeps its siblings", (_order, build) => {
    const read = vi.fn();
    const make = () => ({ item: build(read), outside: { password: neighbor }, note: "safe note" });
    expect(redactJsonValue(make())).toEqual({ item: WITHHELD, outside: { password: REDACTED }, note: "safe note" });
    expect(read).toHaveBeenCalledTimes(1);
    expectEcho(() => bodyAt(make(), "application/json"), `${marker} / ${neighbor}`, `${REDACTED} / ${REDACTED}`, true);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("reads a shared throwing getter and its neighbor once across credential owners", () => {
    const bad = vi.fn();
    const good = vi.fn(() => neighbor);
    const make = () => {
      const shared = Object.defineProperty(failing({}, "bad", bad), "plain", { enumerable: true, get: good });
      return { auth: shared, client_secret: shared, note: "safe note" };
    };
    expectEcho(() => bodyAt(make()), `echo ${neighbor}`, `echo ${REDACTED}`, true);
    expect(bad).toHaveBeenCalledTimes(2);
    expect(good).toHaveBeenCalledTimes(2);
    const found = vi.fn();
    const unparsed = vi.fn();
    expect(() => walkJson(make(), { ...contextOf(), capture: { found, unparsed } })).toThrow("test unreadable");
    expect(found).toHaveBeenCalledWith("client_secret", [neighbor], "nested");
    expect(unparsed).toHaveBeenCalled();
    expect(bad).toHaveBeenCalledTimes(3);
    expect(good).toHaveBeenCalledTimes(3);
  });

  it("withholds a container that grows after admission without reading its new slot", () => {
    const late = vi.fn();
    const child = Object.defineProperty({}, "first", { enumerable: true, get() {
      Object.defineProperty(child, "late", { enumerable: true, get: late });
      return "safe text";
    } });
    expect(redactJsonValue({ child, note: 1 })).toEqual({ child: TOO_LARGE, note: 1 });
    expect(late).not.toHaveBeenCalled();
  });

  it("measures an oversized shared array once and never reads its indices", () => {
    const length = vi.fn(() => 1_000_001);
    const descriptor = vi.fn(Reflect.getOwnPropertyDescriptor);
    const array = new Proxy([], { get: (_value, key) => key === "length" ? length() : undefined, getOwnPropertyDescriptor: descriptor });
    expect(redactJsonValue({ first: array, second: array, tail: ["safe"] })).toEqual({ first: TOO_LARGE, second: TOO_LARGE, tail: ["safe"] });
    expect(length).toHaveBeenCalledTimes(1);
    expect(descriptor).not.toHaveBeenCalled();
  });
});

describe("free-text-auth-scheme-case-sensitivity", () => {
  const basic = Buffer.from(`test-user:${marker}`).toString("base64");
  it.each([
    ["bEaReR", marker], ["BEARER", marker], ["bearer", marker],
    ["bAsIc", basic], ["BASIC", basic], ["basic", basic],
  ])("masks the token after %s and keeps the label", (label, token) => {
    const body = `sent ${label} ${token} upstream`;
    expect(redactText(body)).toBe(`sent ${label} ${REDACTED} upstream`);
    expectEcho(() => bodyAt(body), `echo ${token} / ordinary`, `echo ${REDACTED} / ordinary`);
  });

  it.each([
    [`Bearer Basic ${basic}`, `Bearer Basic ${REDACTED}`, basic],
    [`Basic bEaReR ${marker}`, `Basic bEaReR ${REDACTED}`, marker],
    ["basic instructions and bearer of ordinary news", "basic instructions and bearer of ordinary news", "ordinary"],
  ])("keeps adjacent labels and the token-shape filter", (body, output, candidate) => {
    expect(redactText(body)).toBe(output);
    expectEcho(() => bodyAt(body), `echo ${candidate}`, `echo ${body === output ? candidate : REDACTED}`);
  });
});

describe("header-join-rebuilds-registered-credential", () => {
  it("scrubs the joined value after the fields are read", () => {
    const headers = [["x-test", "left field"], ["x-test", "right field"], ["x-note", "safe note"]];
    const joined = "left field, right field";
    const registry = createCredentialRegistry();
    registry.add(joined);
    expect(redactHeaderMap(headers, contextOf({ registry }), undefined)).toEqual({ "x-test": REDACTED, "x-note": "safe note" });
    const scrub = vi.spyOn(registry, "scrub");
    for (const collect of collectors) {
      scrub.mockClear();
      registry[collect]({ headers });
      expect(scrub).toHaveBeenCalledWith(joined);
      expect(scrub).toHaveReturnedWith(REDACTED);
    }
  });

  it("scrubs a join after registered header names collapse to the same output key", () => {
    const registry = createCredentialRegistry();
    for (const value of ["test-first-header", "test-second-header", "left field, right field"]) registry.add(value);
    expect(redactHeaders({ "test-first-header": "left field", "test-second-header": "right field" }, { registry }))
      .toEqual({ [REDACTED]: REDACTED });
  });
});

describe("free-text-basic-decoded-password-not-registered", () => {
  it.each(["Basic", "bAsIc"])("keeps %s visible and registers its decoded password", (label) => {
    const encoded = Buffer.from(`test-user:${marker}`).toString("base64");
    const body = `sent ${label} ${encoded} upstream`;
    expect(redactBody(`${body}\necho ${marker}`, { contentType: "text/plain" })).toBe(`sent ${label} ${REDACTED} upstream\necho ${REDACTED}`);
    expectEcho(() => bodyAt(body), `echo ${marker} and ${encoded}`, `echo ${REDACTED} and ${REDACTED}`);
  });
});

describe("standalone-redact-body-derived-pieces-not-registered", () => {
  const piece = "test-fixture-12Ab3";
  const tagged = `<password>prefix ${piece} suffix</password>`;
  const taggedOutput = `<password>${REDACTED}</password>`;
  it.each([
    ["ambiguous form/text", `ok=1&note=${tagged}&echo=${piece}`, ambiguous, `ok=1&note=${taggedOutput}&echo=${REDACTED}`],
    ["plain text", `echo ${piece}\n${tagged}\nsafe note`, "text/plain", `echo ${REDACTED}\n${taggedOutput}\nsafe note`],
    ["JSON text leaf", JSON.stringify({ note: tagged, echo: piece, ok: 1 }), "application/json",
      JSON.stringify({ note: taggedOutput, echo: REDACTED, ok: 1 }, null, 2)],
    ["JSON credential member", JSON.stringify({ password: `prefix ${piece} suffix`, echo: piece, ok: 1 }), "application/json",
      JSON.stringify({ password: REDACTED, echo: REDACTED, ok: 1 }, null, 2)],
  ])("locally masks a derived echo in %s", (_path, body, contentType, output) => {
    expect(redactBody(body, { contentType })).toBe(output);
    expectEcho(() => bodyAt(body, contentType), `echo ${piece}`, `echo ${REDACTED}`);
  });

  it("derives a piece within standalone text without mutating the supplied registry", () => {
    const registry = createCredentialRegistry();
    expect(redactText(`${tagged}\necho ${piece}`, { registry })).toBe(`${taggedOutput}\necho ${REDACTED}`);
    expect(registry.scrub(piece)).toBe(piece);
  });

  it("still refuses an ambiguous body with a masked span the registry cannot hold", () => {
    expect(redactBody("note=<password>abc</password>&ok=1", { contentType: ambiguous })).toBe(REDACTED);
  });
});
