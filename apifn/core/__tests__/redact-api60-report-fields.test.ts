import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  REDACTED, WITHHELD, contextOf, createCredentialRegistry, redactBody, redactHeaderMap, redactHeaders,
  redactJsonValue, redactText, walkJson, type CredentialRegistry,
} from "../src/redact.js";
import { readHeaderMap } from "../src/header-map.js";
import { TOO_LARGE } from "../src/redact-text.js";
import { finalUrl } from "../src/redact.js";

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

  it.each([
    ["with new members", 1, true],
    ["with new members", 2, true],
    ["with hidden members", 1, false],
    ["with hidden members", 2, false],
  ] as const)("reads no more slots when a container grows %s after %i key reads", (_kind, stable, enumerable) => {
    const added = Object.fromEntries(Array.from({ length: 1_000 }, (_, i) => [`late${i}`, { value: neighbor, enumerable, configurable: true }]));
    const target = Object.defineProperties({ first: "safe text" }, added);
    let reads = 0;
    const slots = vi.fn(Reflect.getOwnPropertyDescriptor);
    const child = new Proxy(target, {
      ownKeys: () => ((reads += 1) > stable ? Reflect.ownKeys(target) : ["first"]),
      getOwnPropertyDescriptor: slots,
    });
    expect(redactJsonValue({ child, note: 1 })).toEqual({ child: TOO_LARGE, note: 1 });
    expect(reads).toBe(stable + 1);
    expect(slots).toHaveBeenCalledTimes(stable);
  });

  it("stops at the first new name when a header map grows while it is read", () => {
    const target = Object.fromEntries([["x-note", "safe note"], ...Array.from({ length: 1_000 }, (_, i) => [`x-late-${i}`, neighbor])]);
    let reads = 0;
    const slots = vi.fn(Reflect.getOwnPropertyDescriptor);
    const headers = new Proxy(target, {
      ownKeys: () => ((reads += 1) > 1 ? Reflect.ownKeys(target) : ["x-note"]),
      getOwnPropertyDescriptor: slots,
    });
    expect(readHeaderMap(headers)).toEqual({ headers: [["x-note", "safe note"]], complete: false });
    expect(slots).toHaveBeenCalledTimes(3);
  });

  // A collection reads a container again under each credential name. What it held only before that is not known under the name.
  it.each<[string, () => object, (shared: any) => void, string, boolean]>([
    ["a record's value", () => ({ note: neighbor }), (shared) => { shared.note = marker; }, neighbor, false],
    ["a record's new member", () => ({ note: neighbor }), (shared) => { shared.late = marker; }, REDACTED, true],
    ["an array's value", () => [neighbor], (shared) => { shared[0] = marker; }, neighbor, false],
    ["an array's hole", () => Object.assign(new Array(2), [neighbor]), (shared) => { shared[1] = marker; }, REDACTED, false],
    ["the value of a pair", () => ["client_secret", neighbor], (shared) => { shared[1] = marker; }, REDACTED, false],
    ["a list that becomes a pair", () => ["display", neighbor], (shared) => { shared[0] = "client_secret"; shared[1] = marker; }, neighbor, false],
    ["a large array it shortens", () => new Array(600_000).fill(1), (shared) => { shared.length = 1; shared[0] = marker; }, neighbor, true],
  ])("captures what a sibling writes between two names into %s", (_kind, make, write, first, incomplete) => {
    const body = () => {
      const shared = make();
      return { plain: shared, trigger: new Proxy({}, { ownKeys: () => (write(shared), []) }), password: shared };
    };
    expectEcho(() => bodyAt(body(), "application/json"), `echo ${marker} / ${neighbor}`, `echo ${REDACTED} / ${first}`, incomplete);
    expect(JSON.stringify(redactJsonValue(body()))).not.toContain(marker);
  });

  /** A Proxy that runs write at the given descriptor read of one key. */
  const writingAt = (target: object, key: string, nth: number, write: () => void) => {
    let reads = 0;
    return new Proxy(target, { getOwnPropertyDescriptor: (from, name) => {
      if (name === key && (reads += 1) === nth) write();
      return Reflect.getOwnPropertyDescriptor(from, name);
    } });
  };
  const hops = () => [{ url: "https://example.test/a", location: "/b" }];
  it.each<[string, () => object, string, number, (held: object, record: object) => object]>([
    ["a list after the record", () => ["a", "b"], "0", 2, (held, record) => ({ body: { record, x: held, y: held } })],
    ["a list before the record", () => ["a", "b"], "0", 2, (held, record) => ({ body: { x: held, y: held, record } })],
    ["a record after the record", () => ({ a: "a", b: "b" }), "a", 4, (held, record) => ({ body: { record, x: held, y: held } })],
    ["a record before the record", () => ({ a: "a", b: "b" }), "a", 4, (held, record) => ({ body: { x: held, y: held, record } })],
    ["a redirect list after the record", hops, "0", 1, (held, record) => ({ body: { record }, redirects: held })],
    ["a redirect list before the record", hops, "0", 1, (held, record) => ({ redirects: held, body: { record } })],
  ])("reads a Proxy no more often than its values need: %s", (_kind, target, key, nth, place) => {
    const record = { password: neighbor };
    const write = vi.fn(() => { record.password = marker; });
    const registry = createCredentialRegistry();
    registry.collectResponse({ url: "https://example.test/a", ...place(writingAt(target(), key, nth, write), record) });
    expect(write).not.toHaveBeenCalled();
    expect(registry.scrub(`echo ${neighbor}`)).toBe(`echo ${REDACTED}`);
  });

  it("captures a value written in the middle of the reading under a credential name", () => {
    const body = () => {
      let listed = 0;
      const shared = new Proxy({ note: neighbor }, { ownKeys: (target) => ((listed += 1) === 3 && (target.note = marker), Reflect.ownKeys(target)) });
      return { plain: shared, password: shared };
    };
    expectEcho(() => bodyAt(body(), "application/json"), `echo ${marker}`, `echo ${REDACTED}`);
  });

  it.each([
    ["getter", WITHHELD, (part: object) => failing(part, "bad", () => undefined)],
    ["descriptor", TOO_LARGE, (part: object) => new Proxy({ ...part, bad: 1 }, { getOwnPropertyDescriptor: (target, key) => {
      if (key === "bad") throw new Error("test unreadable");
      return Reflect.getOwnPropertyDescriptor(target, key);
    } })],
  ])("never numbers a masked name with a value the caller's registry knows beside an unreadable %s", (_kind, nested, unreadable) => {
    const names = Array.from({ length: 1_240 }, (_, index) => `test-name-${index + 5_000}-end`);
    const registry = createCredentialRegistry();
    registry.add("1234");
    const report = { ...Object.fromEntries(names.map((name) => [name, true])), nested: unreadable({ password: Object.fromEntries(names.entries()) }), note: "pin 1234" };
    const output = redactJsonValue(report, { registry }) as Record<string, unknown>;
    expect(Object.keys(output)).toHaveLength(names.length + 2);
    expect(output).toMatchObject({ nested, note: `pin ${REDACTED}`, [`${REDACTED} (1233)`]: true, [`${REDACTED} (1235)`]: true });
    expect(JSON.stringify(output)).not.toMatch(/1234|test-name/);
  });

  it.each(["q7", "q", 42])("masks a copy of a short password beside an unreadable slot (%s)", (password) => {
    const report = { item: failing({ password }, "bad", () => undefined), note: `seen ${password} again / test${password}test` };
    expect(redactJsonValue(report)).toEqual({ item: WITHHELD, note: `seen ${REDACTED} again / test${password}test` });
  });

  it("never converts a function held as a password beside an unreadable slot", () => {
    const convert = vi.fn(() => { throw new Error("test conversion"); });
    const password = Object.assign(() => undefined, { toString: convert });
    expect(redactJsonValue({ item: failing({ password }, "bad", () => undefined), note: "safe note" })).toEqual({ item: WITHHELD, note: "safe note" });
    expect(convert).not.toHaveBeenCalled();
  });

  it("measures an oversized shared array once and never reads its indices", () => {
    const length = vi.fn(() => 1_000_001);
    const descriptor = vi.fn(Reflect.getOwnPropertyDescriptor);
    const array = new Proxy([], { get: (_value, key) => key === "length" ? length() : undefined, getOwnPropertyDescriptor: descriptor });
    expect(redactJsonValue({ first: array, second: array, tail: ["safe"] })).toEqual({ first: TOO_LARGE, second: TOO_LARGE, tail: ["safe"] });
    expect(length).toHaveBeenCalledTimes(1);
    expect(descriptor).not.toHaveBeenCalled();
  });

  it("scrubs echoes of readable credentials beside a throwing getter", () => {
    const read = vi.fn();
    const item = failing({ nested: { password: marker } }, "bad", read);
    expect(redactJsonValue({ before: marker, item, after: marker, note: "safe note" }))
      .toEqual({ before: REDACTED, item: WITHHELD, after: REDACTED, note: "safe note" });
    expect(read).toHaveBeenCalledOnce();
  });

  it("scrubs echoes from readable slots when the container width cannot be checked", () => {
    const read = vi.fn(() => marker);
    const make = () => {
      const item = new Proxy({
        unavailable: undefined,
        get password() { return read(); },
      }, {
        getOwnPropertyDescriptor(target, key) {
          if (key === "unavailable") throw new Error("test unreadable descriptor");
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      });
      return { before: marker, item, after: marker, note: "safe note" };
    };
    expect(redactJsonValue(make()))
      .toEqual({ before: REDACTED, item: TOO_LARGE, after: REDACTED, note: "safe note" });
    expect(read).toHaveBeenCalledOnce();
    expectEcho(() => bodyAt(make(), "application/json"), marker, REDACTED, true);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("withholds a report when there is no slot budget left to check its output", () => {
    const read = vi.fn();
    const item = failing({ password: marker }, "bad", read);
    const rows = [neighbor];
    rows.length = 500_001;
    expect(redactJsonValue({ item, rows })).toBe(WITHHELD);
    expect(read).toHaveBeenCalledOnce();
  });

  it("charges the full width of a shared array under each credential owner", () => {
    const shared = [marker];
    shared.length = 500_001;
    const found = vi.fn();
    const unparsed = vi.fn();
    walkJson({ password: shared, auth: shared }, { ...contextOf(), capture: { found, unparsed } });
    expect(unparsed).toHaveBeenCalledOnce();
    expect(found).toHaveBeenCalledWith("password", [marker], "nested");
    expect(found).not.toHaveBeenCalledWith("auth", [marker], "nested");
  });

  it("reads the same getter independently on each receiver", () => {
    const bad = {};
    const good = {};
    const read = vi.fn(function (this: object) {
      if (this === bad) throw new Error("test unreadable");
      return marker;
    });
    for (const receiver of [bad, good]) Object.defineProperty(receiver, "password", { enumerable: true, get: read });
    expect(redactJsonValue({ bad, good, note: "safe note" }))
      .toEqual({ bad: WITHHELD, good: { password: REDACTED }, note: "safe note" });
    expect(read.mock.contexts).toEqual([good, bad]);
    expectEcho(() => bodyAt({ bad, good }), marker, REDACTED, true);
    expect(read.mock.contexts).toEqual([good, bad, good, bad, good, bad]);
  });

  it.each([true, false])("settles a request code beside an unreadable slot (code first: %s)", (codeFirst) => {
    const fields = codeFirst ? { code: neighbor, grant_type: "authorization_code" } : { grant_type: "authorization_code", code: neighbor };
    const body = { ...fields, item: failing({}, "bad", () => undefined) };
    for (const collect of collectors) {
      const registry = createCredentialRegistry();
      expect(() => registry[collect]({ body })).toThrow("A source could not be read completely");
      expect(registry.scrub(neighbor)).toBe(collect === "collectRequest" ? REDACTED : neighbor);
    }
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

  it.each([
    ["bearer prefix/Bearer", marker], ["Bearer prefix/Bearer", marker], ["Bearer prefix/bearer", marker],
    ["basic prefix/Bearer", marker], ["BEARER prefix.Basic", basic], ["Basic prefix/basic", basic],
  ])("reads a label at the end of a masked token (%s)", (labels, token) => {
    const body = `sent ${labels} ${token} upstream\nseen ${token} again`;
    const output = `sent ${labels.split(" ")[0]} ${REDACTED} ${REDACTED} upstream\nseen ${REDACTED} again`;
    expect(redactText(body)).toBe(output);
    expect(redactBody(body, { contentType: "text/plain" })).toBe(output);
    expectEcho(() => bodyAt(body), `seen ${token} again`, `seen ${REDACTED} again`);
  });

  it.each(["basic", "BEARER"])("leaves a value to the field name directly before it (%s)", (label) => {
    const source = `${label} my/token=${marker}`;
    expect(redactText(source)).toBe(`${label} my/token=${REDACTED}`);
    expect(redactJsonValue({ note: source })).toEqual({ note: `${label} my/token=${REDACTED}` });
    expectEcho(() => bodyAt(source), `seen ${marker} again`, `seen ${REDACTED} again`);
  });

  it.each([
    ["basic\tpassword=", `basic\tpassword=${REDACTED}`],
    ["BASIC\tpassword==", `BASIC\tpassword=${REDACTED}`],
    ["basic\tpassword=\t", `basic\t${REDACTED}\t${REDACTED}`],
  ])("masks a field value after an element, a label and a tab (%j)", (lead, masked) => {
    const source = `<password>x</password>${lead}${marker}`;
    const output = `<password>${REDACTED}</password>${masked}`;
    expect(redactText(source)).toBe(output);
    expect(redactJsonValue({ note: source })).toEqual({ note: output });
    expectEcho(() => bodyAt(source), `seen ${marker} again`, `seen ${REDACTED} again`);
  });

  it.each([
    ["bearer", "credentials."], ["bearer", "credentials..."],
    ["bearer", "long-term"], ["Basic", "Authentication"],
    ["Bearer", "invalid_token"], ["Bearer", "error.not_found"], ["Bearer", "HTTP_404"],
  ])("does not register ordinary prose after %s (%s)", (scheme, word) => {
    const body = `Missing ${scheme} ${word}`;
    const echo = `Unrelated note: ${word}`;
    expect(redactText(`${body}\n${echo}`)).toBe(`Missing ${scheme} ${REDACTED}\n${echo}`);
    expectEcho(() => bodyAt(body), echo, echo);
  });

  it("leaves a challenge parameter name available as diagnostic text", () => {
    const body = 'Bearer resource_metadata="example"';
    const echo = "Unrelated note: resource_metadata=";
    const output = `Bearer ${REDACTED}"example"\n${echo}`;
    expect(redactText(`${body}\n${echo}`)).toBe(output);
    expect(redactBody(`${body}\n${echo}`, { contentType: "text/plain" })).toBe(output);
    expectEcho(() => bodyAt(body), echo, echo);
  });

  it.each(["test_1234=", "test_1234.", "test.TEST.", "TestMarker.", "Credentials."])("captures a Bearer token that looks generated only as written (%s)", (token) => {
    const body = `Bearer ${token}`;
    expect(redactText(`${body}\necho ${token}`)).toBe(`Bearer ${REDACTED}\necho ${REDACTED}`);
    expectEcho(() => bodyAt(body), `echo ${token}`, `echo ${REDACTED}`);
  });

  it.each(["test.sample.value", "test.sample1.value"])("captures a lowercase Bearer token with two inner dots (%s)", (token) => {
    const body = `sent Bearer ${token} upstream\nseen ${token} again`;
    expect(redactText(body)).toBe(`sent Bearer ${REDACTED} upstream\nseen ${REDACTED} again`);
    expectEcho(() => bodyAt(body), `seen ${token} again`, `seen ${REDACTED} again`);
  });

  it.each(["TestMarker.", "Testfixture."])("captures a capitalised value before a full stop in masked prose (%s)", (value) => {
    const body = `Login failed for password: ${value} Try again.`;
    expect(redactText(body)).toBe(`Login failed for password: ${REDACTED}`);
    expectEcho(() => bodyAt(body), `rejected ${value}`, `rejected ${REDACTED}`);
    expectEcho(() => bodyAt(`Bearer ${value} ${body}`), `rejected ${value}`, `rejected ${REDACTED}`);
  });

  it("masks a long encoded spelling of a short credential beside word characters", () => {
    const short = "?/=";
    expectEcho(() => ({ headers: { authorization: `Bearer ${short}` } }), `left${encodeURIComponent(short)}right`, `left${REDACTED}right`);
  });

  it("captures mixed-case hyphenated Bearer credentials", () => {
    const token = "tEst-MaRkEr";
    const body = `Bearer ${token}\necho ${token}`;
    const output = `Bearer ${REDACTED}\necho ${REDACTED}`;
    expect(redactText(body)).toBe(output);
    expect(redactBody(body, { contentType: "text/plain" })).toBe(output);
    expectEcho(() => bodyAt(body), token, REDACTED);
  });

  it.each([
    ["Unexpected token: X", `Unexpected token: ${REDACTED}`, "X"],
    ["password: X", `password: ${REDACTED}`, REDACTED],
    ["<password>X</password>", `<password>${REDACTED}</password>`, REDACTED],
  ])("registers a short value only from a confirmed field (%s)", (body, masked, echo) => {
    expect(redactText(`${body}\necho X`)).toBe(`${masked}\necho ${echo}`);
    expectEcho(() => bodyAt(body), "X", echo);
  });

  it("keeps ordinary metrics out of the credential registry", () => {
    const body = "max_tokens: 100\nstatus: ok";
    const ordinary = "Batch size: 100";
    expect(redactText(`${body}\n${ordinary}`)).toBe(`max_tokens: ${REDACTED}\nstatus: ok\n${ordinary}`);
    for (const collect of collectors) {
      const registry = createCredentialRegistry();
      registry[collect](bodyAt(body));
      expect(redactJsonValue({ size: 100, note: ordinary }, { registry })).toEqual({ size: 100, note: ordinary });
    }
  });

  it.each(["null", "expired", "undefined", "invalid"])("preserves a diagnostic echo of %s after a prose label", (word) => {
    const source = `Unexpected token: ${word}`;
    const masked = `Unexpected token: ${REDACTED}`;
    expect(redactText(`${source}\necho ${word}`)).toBe(`${masked}\necho ${word}`);
    const json = JSON.stringify({ note: source, status: word });
    expect(redactBody(json)).toBe(JSON.stringify({ note: masked, status: word }, null, 2));
    expectEcho(() => bodyAt(json, "application/json"), word, word);
  });

  it("keeps the report available when a credential heading precedes a nested mapping", () => {
    const body = "credentials:\n  service:\n    user: example";
    expect(redactText(body)).toBe(`credentials:${REDACTED}\n    user: example`);
    expectEcho(() => bodyAt(body), "service:", "service:");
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

  it.each(["x", "xy", "xyz"])("masks a short Basic password only at word boundaries (%s)", (password) => {
    const encoded = Buffer.from(`test-user:${password}`).toString("base64");
    const body = `Basic ${encoded}\necho ${password} / test${password}test`;
    const output = `Basic ${REDACTED}\necho ${REDACTED} / test${password}test`;
    expect(redactText(body)).toBe(output);
    expectEcho(() => bodyAt(body), `echo ${password} / test${password}test`, `echo ${REDACTED} / test${password}test`);
  });

  it("withholds a source when its Basic password cannot be retained", () => {
    const encoded = Buffer.from("test-user:https:").toString("base64");
    const line = `Basic ${encoded}`;
    const body = JSON.stringify({ diagnostic: line, echo: "https:" });
    expect(redactText(`${line}\necho https:`)).toBe(WITHHELD);
    expect(redactBody(body)).toBe(REDACTED);
    expectEcho(() => bodyAt(body), encoded, REDACTED, true);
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

  it("masks a copy of a hostname credential behind userinfo that holds another key", () => {
    const host = "test-host-value1";
    const body = `https://${["test-user", "code=x"].join(":")}@token=${host}/cb\nseen ${host} again`;
    expect(redactText(body)).toBe(`https://token=${REDACTED}\nseen ${REDACTED} again`);
    expectEcho(() => bodyAt(body), host, REDACTED);
  });

  it("keeps the first of two equals signs before a masked value", () => {
    expect(redactText(`password==${piece}\nseen ${piece} again`)).toBe(`password=${REDACTED}\nseen ${REDACTED} again`);
  });

  it("masks a copy of a value written directly after a marker", () => {
    const word = "test-word";
    const source = `password=${REDACTED}${word}`;
    // The blank before the copy is masked with it.
    expect(redactText(`${source}\nseen ${word} again`)).toBe(`password=${REDACTED}\nseen${REDACTED} again`);
    expect(redactBody(JSON.stringify({ note: source, echo: word }), { contentType: "application/json" }))
      .toBe(JSON.stringify({ note: `password=${REDACTED}`, echo: REDACTED }, null, 2));
    expectEcho(() => bodyAt(source), word, REDACTED);
  });

  it("derives a piece within standalone text without mutating the supplied registry", () => {
    const registry = createCredentialRegistry();
    expect(redactText(`${tagged}\necho ${piece}`, { registry })).toBe(`${taggedOutput}\necho ${REDACTED}`);
    expect(registry.scrub(piece)).toBe(piece);
  });

  it("still refuses an ambiguous body with a masked span the registry cannot hold", () => {
    expect(redactBody("note=<password>abc</password>&ok=1", { contentType: ambiguous })).toBe(REDACTED);
  });

  it.each([form, ambiguous])("captures the form-decoded parts of a masked field (%s)", (contentType) => {
    const body = `ok=1&password=prefix+${piece}+suffix&echo=${piece}`;
    expect(redactBody(body, { contentType })).toBe(`ok=1&password=${REDACTED}&echo=${REDACTED}`);
    expectEcho(() => bodyAt(body, contentType), piece, REDACTED);
  });

  it.each([
    ["a URL that does not parse", `https://[bad/?client_secret=${piece}`, REDACTED],
    ["a URL value before a tag", `<password>https://example.test/cb?client_secret=${piece}<b>stub</password>`,
      JSON.stringify({ note: "safe", echo: REDACTED }, null, 2)],
  ])("hides an echo of %s in a member dropped by JSON.parse", (_shape, note, output) => {
    expect(redactBody(`{"note":${JSON.stringify(note)},"note":"safe","echo":"${piece}"}`)).toBe(output);
  });

  it("masks a component of a password dropped by JSON.parse", () => {
    const body = `{"password":"prefix ${piece} suffix","password":"test-replacement","echo":"${piece}","ok":1}`;
    expect(redactBody(body)).toBe(JSON.stringify({ password: REDACTED, echo: REDACTED, ok: 1 }, null, 2));
    expectEcho(() => bodyAt(body, "application/json"), piece, REDACTED);
  });

  it.each(["dropped", "kept"])("uses the written spelling of a numeric echo from a %s password", (source) => {
    const written = "123.4500";
    const duplicate = source === "dropped" ? ',"password":"test-replacement"' : "";
    const body = `{"password":"prefix ${written} suffix"${duplicate},"echo":${written},"ok":1}`;
    expect(redactBody(body)).toBe(JSON.stringify({ password: REDACTED, echo: REDACTED, ok: 1 }, null, 2));
    expectEcho(() => bodyAt(body, "application/json"), written, REDACTED);
  });

  it("derives a component inside a closing-tag-shaped part of a structured password", () => {
    const body = JSON.stringify({ password: `prefix </${piece}> suffix`, echo: piece });
    expect(redactBody(body)).toBe(JSON.stringify({ password: REDACTED, echo: REDACTED }, null, 2));
    expectEcho(() => bodyAt(body, "application/json"), piece, REDACTED);
  });

  it("retains a plain credential value masked by an explicit text assignment", () => {
    const plain = "testpassphrase";
    const body = `echo ${plain}\npassword: ${plain}\nsafe note`;
    const output = `echo ${REDACTED}\npassword: ${REDACTED}\nsafe note`;
    expect(redactText(body)).toBe(output);
    expect(redactBody(body, { contentType: "text/plain" })).toBe(output);
    expectEcho(() => bodyAt(body), plain, REDACTED);
  });

  it.each([
    [piece, `<${piece}>`, `<${REDACTED}>`, `${REDACTED}>`],
    [piece, `<user:${piece}>`, `<user:${REDACTED}>`, `${REDACTED}>`],
    [piece, `<ref-${piece}/>`, `<ref-${REDACTED}/>`, `${REDACTED}>`],
    [piece, `<note ref-${piece}="safe"/>`, `<note ref-${REDACTED}="safe"/>`, `${REDACTED} ref-${REDACTED}="safe"/>`],
    [`<${piece}>`, `<${piece}>`, REDACTED, REDACTED],
  ])("scrubs a credential echoed in markup (%s, %s)", (value, echo, maskedEcho, formEcho) => {
    const source = `<password>${value}</password>`;
    const body = `${source}\nrejected ${echo}`;
    const output = `${taggedOutput}\nrejected ${maskedEcho}`;
    expect(redactText(body)).toBe(output);
    expect(redactBody(body, { contentType: "text/plain" })).toBe(output);
    expect(redactBody(JSON.stringify({ password: value, note: `rejected ${echo}` })))
      .toBe(JSON.stringify({ password: REDACTED, note: `rejected ${maskedEcho}` }, null, 2));
    expect(redactBody(`note=${source}&echo=${echo}`, { contentType: ambiguous })).toBe(`note=${taggedOutput}&echo=${formEcho}`);
    expectEcho(() => bodyAt(body), echo, maskedEcho);
  });

  /** Built from parts, so that no committed URL holds userinfo. */
  const userinfo = (password: string, scheme = "https", rest = "/x") => [`${scheme}:/`, `/test-user:${password}`, `@example.test${rest}`].join("");

  /** A value of a masked URL is masked where the same text or JSON body repeats it on its own. */
  function expectLocalEcho(source: string, value: string, masked: string, echoFirst = false) {
    const body = echoFirst ? `echo ${value}\n${source}` : `${source}\necho ${value}`;
    const output = echoFirst ? `echo ${REDACTED}\n${masked}` : `${masked}\necho ${REDACTED}`;
    const json = JSON.stringify({ note: source, echo: value });
    expect(redactText(body)).toBe(output);
    expect(redactBody(body, { contentType: "text/plain" })).toBe(output);
    expect(redactBody(json)).toBe(JSON.stringify({ note: masked, echo: REDACTED }, null, 2));
    return { body, json };
  }

  /** And where a source collected with it does. */
  function expectUrlEcho(source: string, value: string, masked: string, { echoFirst = false, incomplete = false } = {}): void {
    const { body, json } = expectLocalEcho(source, value, masked, echoFirst);
    expectEcho(() => bodyAt(body), value, REDACTED, incomplete);
    expectEcho(() => bodyAt(json, "application/json"), value, REDACTED, incomplete);
  }

  it.each([
    ["inside", "pretend>hidden", (url: string) => `<password>${url}</password>`, taggedOutput],
    ["inside with a literal less-than sign", "test<+stub", (url: string) => `<password>${url}</password>`, taggedOutput],
    ["inside with <b> in the password", "test<b>stub", (url: string) => `<password>${url}</password>`, taggedOutput],
    ["inside with <stub> in the password", "aa<stub>bb", (url: string) => `<password>${url}</password>`, taggedOutput],
    ["before", "plainpass", (url: string) => `${url}${tagged}`, `${REDACTED}${taggedOutput}`],
    ["before with a literal less-than sign", "test<stub", (url: string) => `${url}${tagged}`, `${REDACTED}${taggedOutput}`],
    ["before with <b> in the password", "test<b>stub", (url: string) => `${url}${tagged}`, `${REDACTED}${taggedOutput}`],
    ["before with <stub> in the password", "aa<stub>bb", (url: string) => `${url}${tagged}`, `${REDACTED}${taggedOutput}`],
    ["inside an unclosed element", "testplainpass", (url: string) => `<password>${url}`, `<password>${REDACTED}`, true],
  ] as const)("retains URL userinfo masked %s a credential element", (_position, password, wrap, masked, unclosed) => {
    const source = wrap(userinfo(password));
    expectUrlEcho(source, password, masked, { echoFirst: unclosed });
  });

  describe.each([
    ["inside", (url: string) => `<password>${url}</password>`, taggedOutput],
    ["in text inside", (url: string) => `<password>see ${url} ok</password>`, taggedOutput],
    ["inside a quoted attribute of", (url: string) => `<password href="${url}">zz</password>`, `<password href="${REDACTED}">${REDACTED}</password>`],
    ["directly before", (url: string) => `${url}${tagged}`, `${REDACTED}${taggedOutput}`],
  ] as const)("a URL %s a credential element", (_position, wrap, masked) => {
    it.each([
      ["userinfo of a URL in a query", "test-password", (value: string) => `https://example.test/cb?next=${userinfo(value)}`],
      ["tagged userinfo of a URL in a query", "test<b>stub", (value: string) => `https://example.test/cb?next=${userinfo(value)}`],
      ["tagged userinfo of a URL in a fragment", "test<b>stub", (value: string) => `https://example.test/cb#next=${userinfo(value)}`],
      ["tagged userinfo of a URL two queries deep", "test<b>stub", (value: string) => `https://example.test/cb?a=https://b.test/?next=${userinfo(value)}`],
      ["tagged userinfo of a URL in an opaque path", "test<b>stub", (value: string) => `custom:${userinfo(value)}`],
      ["a credential query value with a tag", "test<b>stub", (value: string) => `https://example.test/cb?client_secret=${value}&x=1`],
      ["a credential query value up to its tag", "test-password", (value: string) => `https://example.test/cb?client_secret=${value}<b>stub&x=1`],
      ["a credential query value behind tagged userinfo", "test-password", (value: string) => userinfo("te<i>st", "https", `/cb?client_secret=${value}<br>x`)],
      ["a tagged password with a backslash", "te\\st<b>stub", (value: string) => userinfo(value), true],
      ["a tagged password with a backslash under another scheme", "te\\st<b>stub", (value: string) => userinfo(value, "postgres")],
    ] as const)("retains %s", (_shape, value, url, incomplete) => {
      expectUrlEcho(wrap(url(value)), value, masked, { incomplete });
    });

    it.each([
      ["a credential query value before a comma and a tag", "te!s!t", (value: string) => userinfo("te<i>st", "https", `/cb?client_secret=${value},<b>stub`)],
      ["a value after a tab in the slashes", "te!s!t", (value: string) => userinfo("te<i>st", "https", `/cb?client_secret=${value},<b>stub`).replace("//", "/\t/")],
      ["nested userinfo before a tag and a later at sign", "te!s!t", (value: string) => userinfo("te<i>st", "https", `/cb?next=${userinfo(value, "https", "<br>x@y")}`)],
    ] as const)("masks a local echo of %s", (_shape, value, url) => {
      expectLocalEcho(wrap(url(value)), value, masked);
    });
  });
});

describe("redirect-record-incomplete-sibling-capture", () => {
  /** Gives the answers in turn, then the last one again. */
  const inTurn = <T>(...answers: T[]) => vi.fn(() => (answers.length > 1 ? answers.shift()! : answers[0]));

  it("resolves the final URL from the later reads of each hop", () => {
    const url = inTurn("http://example.test/a", "https://example.test/a", "http://example.test/a");
    const hop = { get url() { return url(); }, location: "/b" };
    // An http base reads this Location as a path with a token parameter, an https base as a host name.
    const headers = { location: `http:/token=${marker}` };
    const registry = createCredentialRegistry();
    registry.collectResponse({ url: "https://example.test/a", redirects: [hop], headers });
    expect(url).toHaveBeenCalledTimes(3);
    expect(registry.scrub(marker)).toBe(REDACTED);
    const unredirected = createCredentialRegistry();
    unredirected.collectResponse({ url: "https://example.test/a", headers });
    expect(unredirected.scrub(marker)).toBe(marker);
  });

  const [first, second] = [{ url: "https://example.test/a", location: "/b" }, { url: "https://example.test/b", location: `/next?token=${neighbor}` }];
  const collectHops = (redirects: unknown[]) => createCredentialRegistry().collectResponse({ url: "https://example.test/a", redirects });

  it.each<[string, () => { redirects: unknown }]>([
    ["a hop adds another hop", () => {
      const list: unknown[] = [];
      list.push({ url: first.url, get location() {
        if (list.length === 1) list.push(second);
        return first.location;
      } });
      return { redirects: list };
    }],
    ["the list has its own iterator", () => ({ redirects: Object.assign([first], { *[Symbol.iterator]() { yield first; yield second; } }) })],
    ["the list is empty at the first read", () => {
      const redirects = inTurn<unknown[]>([], [second]);
      return { get redirects() { return redirects(); } };
    }],
    ["the first read of the list replaces it", () => {
      const response = { get redirects(): unknown[] {
        Object.defineProperty(response, "redirects", { value: [second] });
        return [first];
      } };
      return response;
    }],
  ])("collects the hops a response gives when %s", (_kind, make) => {
    const registry = createCredentialRegistry();
    registry.collectResponse(make());
    expect(registry.scrub(`echo ${neighbor}`)).toBe(`echo ${REDACTED}`);
  });

  it("reports a collection as incomplete when the property that holds the list changes", () => {
    const response = { url: first.url, get redirects() {
      Object.defineProperty(response, "redirects", { value: 1 });
      return [first];
    } };
    expect(() => createCredentialRegistry().collectResponse(response)).toThrow("A source could not be read completely");
  });

  it("keeps a collection complete when a getter stores the list it returned", () => {
    const response = { url: first.url, get redirects() {
      const value = [first, second];
      Object.defineProperty(response, "redirects", { value });
      return value;
    } };
    expect(() => createCredentialRegistry().collectResponse(response)).not.toThrow();
  });

  it.each<[string, () => unknown[]]>([
    ["a list", () => [first, second, first]],
    ["a frozen list", () => Object.freeze([Object.freeze({ ...first }), second]) as unknown[]],
    ["a list with a getter that keeps its value", () => [{ url: first.url, get location() { return first.location; } }, second]],
    ["a list of another realm", () => Object.assign(runInNewContext("[]") as unknown[], [first, second, first])],
  ])("keeps a collection complete for %s with several hops", (_kind, make) => {
    expect(() => collectHops(make())).not.toThrow();
  });

  /** A list whose iterator gives the hops of the first pass and then fails, or gives hops without an end from the pass given on. */
  const iterated = (firstPass: unknown[], endlessFrom: number) => {
    let passes = 0;
    const next = vi.fn<(pass: number, at: number) => IteratorResult<unknown>>((pass, at) => {
      if (pass >= endlessFrom || at < firstPass.length) return { done: false, value: pass === 1 && at < firstPass.length ? firstPass[at] : first };
      throw new Error("test-iterator-throws");
    });
    const redirects = Object.assign([first, second], { [Symbol.iterator]: () => {
      const pass = (passes += 1);
      let at = 0;
      return { next: () => next(pass, at++) };
    } });
    return { redirects, next };
  };
  const unreadable = { get url(): string { throw new Error("test-getter-throws"); }, location: "/b" };

  it("reads a list once when its iterator throws, and still collects the hops behind", () => {
    const { redirects, next } = iterated([], Infinity);
    const registry = createCredentialRegistry();
    expect(() => registry.collectResponse({ url: first.url, redirects })).toThrow("A source could not be read completely");
    expect(next).toHaveBeenCalledTimes(1);
    expect(registry.scrub(`echo ${neighbor}`)).toBe(`echo ${REDACTED}`);
  });

  it.each<[string, unknown[], number]>([
    ["a second pass", [], 2],
    ["the rest of the pass after a hop that throws", [unreadable], 1],
  ])("returns when %s would never end", (_kind, firstPass, endlessFrom) => {
    const { redirects } = iterated(firstPass, endlessFrom);
    // The runner cannot stop a loop that never yields; the time limit of a vm context can.
    const collect = () => runInNewContext("collect()", { collect: () => collectHops(redirects) }, { timeout: 2_000 }) as void;
    expect(collect).toThrow("A source could not be read completely");
  }, 5_000);

  it.each([["a string", "https://example.test/x"], ["a list", ["https://example.test/x"]], ["null", null], ["a hole", undefined]])("reads %s in place of a hop as a hop without its URL", (_kind, entry) => {
    expect(finalUrl("https://example.test/a", [entry])).toBeUndefined();
    expect(finalUrl("https://example.test/a", [entry, { url: "https://b.test/x", location: "/y" }])).toBe("https://b.test/y");
  });
});
