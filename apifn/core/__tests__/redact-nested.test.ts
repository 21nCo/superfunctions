/**
 * The rule for an address inside another address's path: everything between its // and the last @ that can still belong
 * to its sign-in data is masked. Addresses are assembled at runtime from made-up parts.
 */
import { describe, expect, it, vi } from "vitest";
import { REDACTED, createCredentialRegistry, redactBody, redactHeaders, redactJsonValue, redactText, redactUrl } from "../src/index.js";

const address = (scheme: string, signIn: string, rest: string): string => [scheme, "//", signIn, "@", rest].join("");
const inside = (inner: string): string => `https://o.example.test/go/${inner}`;
const HOST = "h.example.test/x";

const emitters: Record<string, (url: string) => string> = {
  redactUrl: (url) => redactUrl(url),
  "redactUrl with a base": (url) => redactUrl(url.slice("https://o.example.test".length), { base: "https://o.example.test/a" }),
  redactText: (url) => redactText(`see ${url} here`),
  "Location header": (url) => redactHeaders({ location: url }).location,
  "relative Location header": (url) => redactHeaders({ location: url.slice("https://o.example.test/".length) }).location,
  "plain header": (url) => redactHeaders({ "x-note": url })["x-note"],
  "JSON body": (url) => redactBody(JSON.stringify({ list: [{ url }] })) ?? "",
  "text body": (url) => redactBody(`see ${url}`, { contentType: "text/plain" }) ?? "",
  "form body": (url) => redactBody(`next=${encodeURIComponent(url)}&ok=1`, { contentType: "application/x-www-form-urlencoded" }) ?? "",
  "JSON value": (url) => JSON.stringify(redactJsonValue({ list: [url] })),
};

const passwords = {
  "one slash": "left/right1234",
  "several slashes": "left/mid//right1234",
  "a slash first": "/right1234",
  "a slash last": "right1234/",
  "a slash and :": "left/x:right1234",
  "a slash and ?": "left/x?right1234",
  "a slash and #": "left/x#right1234",
  "a slash and @": "left/x@right1234",
  "a slash, ? and //": "left/x?//right1234",
  "digits before a slash": "8443/right1234",
  "no delimiter": "right1234",
};
const users = { "user and password": "test-user:", "empty user": ":", "user only": "" };
const schemes = ["https:", "http:", "ws:", "", "https%3A"];

describe("masks the sign-in data of an address inside a path", () => {
  const rows = Object.entries(passwords).flatMap(([label, password]) => Object.entries(users).flatMap(([user, lead]) => schemes.map((scheme) => [label, user, scheme, `${lead}${password}`] as const)));

  it.each(rows)("%s, %s, scheme '%s': no part stays in any output", (_label, _user, scheme, signIn) => {
    const url = inside(address(scheme, signIn, HOST));
    for (const [name, emit] of Object.entries(emitters)) {
      const out = emit(url);
      expect(out, name).not.toMatch(/right1234|left|mid|test-user|8443/);
      expect(out, name).toContain(REDACTED);
    }
  });

  it("keeps the outer address and the inner host", () => {
    expect(redactUrl(inside(address("https:", "test-user:left/right1234", HOST)))).toBe(inside(address("https:", REDACTED, HOST)));
  });

  it("masks from the first inner address to the last @ when a path holds two", () => {
    const url = `${inside(address("https:", "test-user:first1234", "one.example.test/b"))}/${address("https:", "test-user:second/5678", HOST)}`;
    expect(redactUrl(url)).toBe(inside(address("https:", REDACTED, HOST)));
  });

  it("masks an inner address in a query value that is an address itself", () => {
    const outer = inside(address("https:", "test-user:left/right1234", HOST));
    for (const value of [outer, encodeURIComponent(outer)]) expect(redactUrl(`https://q.example.test/?next=${value}&ok=1`)).toMatch(/^https:\/\/q\.example\.test\/\?next=[^&]*REDACTED[^&]*&ok=1$/);
  });

  it("changes nothing in its own output", () => {
    for (const signIn of Object.values(passwords)) for (const emit of [redactUrl, redactText]) {
      const out = emit(inside(address("https:", `test-user:${signIn}`, HOST)));
      expect(emit(out)).toBe(out);
    }
  });
});

it("leaves a JSON body readable when a repeated member drops the address", () => {
  for (const dropped of [inside("https://h.example.test/@scope/name"), inside(address("https:", "deploy:test-pass-1", HOST)), inside(address("https:", "u:left/right1234", HOST))]) {
    expect(JSON.parse(redactBody(`{"link":"${dropped}","link":"x","count":3}`)!)).toEqual({ link: "x", count: 3 });
  }
});

describe("a registry is left as it is", () => {
  const url = inside("https://h.example.test/@scope/name");

  it("collects an ordinary inner address with an @ in its path as complete", () => {
    const registry = createCredentialRegistry();
    expect(() => { registry.collectRequest({ url }); registry.collectResponse({ headers: { location: url } }); }).not.toThrow();
    expect(registry.scrub("see h.example.test")).toBe("see h.example.test");
  });

  it("uses a method the caller replaced", () => {
    const registry = createCredentialRegistry();
    const scrub = registry.scrub.bind(registry);
    registry.scrub = (text) => scrub(text).replace(/acct-\d+/g, REDACTED);
    expect(redactText("customer acct-12345 failed", { registry })).toBe(`customer ${REDACTED} failed`);
  });
});

it("reads each header and option once", () => {
  let reads = 0;
  const headers = { get "x-note"() { return (reads += 1) === 1 ? "first" : "second"; } };
  expect(redactHeaders(headers)).toEqual({ "x-note": "first" });
  let types = 0;
  redactBody("{}", { get contentType() { types += 1; return "application/json"; } });
  expect([reads, types]).toEqual([1, 1]);
});

it("joins header fields that repeat a name", () => {
  const fields = [["x-note", "first"], ["x-note", inside(address("https:", "u:left/right1234", HOST))]] as unknown as Record<string, string>;
  expect(redactHeaders(fields)).toEqual({ "x-note": `first, ${inside(address("https:", REDACTED, HOST))}` });
});

describe("an @ in a path", () => {
  it.each(["https://o.example.test/@scope/name", "https://o.example.test/users/test@example.test", "https://o.example.test/go/https://h.example.test/name?ok=1"])("keeps %s", (url) => {
    for (const emit of [redactUrl, redactText]) expect(emit(url)).toBe(url);
  });

  it("masks a host before /@scope in an inner address, which reads the same as a user name with a slash", () => {
    const url = inside("https://h.example.test/@scope/name");
    expect(redactUrl(url)).toBe(inside(address("https:", REDACTED, "scope/name")));
  });

  it("ends an address in quotes at the closing quote", () => {
    const text = `{"a":"${inside("https://h.example.test/x")}","mail":"test@example.test"}`;
    expect(redactText(text)).toBe(text);
  });
});

it("reads a path with many inner addresses and slashes in linear work", () => {
  const families: Array<(n: number) => string> = [(n) => inside(`${"https://a:b/".repeat(n)}@h.example.test`), (n) => inside(`https://${"@/".repeat(n)}`), (n) => `https://o.example.test/?${"a=https://b//c&".repeat(n)}`];
  for (const family of families) {
    const time = (n: number): number => {
      const url = family(n);
      return Math.min(...[1, 2, 3].map(() => {
        const started = performance.now();
        redactUrl(url);
        redactText(url);
        return performance.now() - started;
      }));
    };
    time(500);
    // Eight times the length: linear work takes about 8 times as long, quadratic work 64 times.
    expect(time(16_000)).toBeLessThan(Math.max(time(2_000), 2) * 28);
  }
}, 30_000);

describe("redactHeaders reads its input as before", () => {
  it("reads the base before the header values, and keeps each field of a record past the list limit", () => {
    let read = false;
    const options = { get base() { read = true; return undefined; } };
    expect(redactHeaders({ get "x-note"() { return read ? "after" : "before"; } }, options)).toEqual({ "x-note": "after" });
    const many = Object.fromEntries(Array.from({ length: 200_001 }, (_, i) => [`x-${i}`, "a"]));
    expect(Object.keys(redactHeaders(many))).toHaveLength(200_001);
  }, 60_000);

  it("keeps the order of a pair list with number-like names, and a repeated name past the list limit", () => {
    const registry = createCredentialRegistry();
    for (const value of ["2000", "1000", "test-left, test-right"]) registry.add(value);
    const pairs = [["2000", "test-left"], ["1000", "test-right"]] as unknown as Record<string, string>;
    expect(redactHeaders(pairs, { registry })).toEqual({ [REDACTED]: REDACTED });
    const like = Object.create({ get() {}, append() {}, forEach(visit: (value: string, name: string) => void) {
      visit("test-left", "x-note");
      for (let i = 0; i < 199_999; i += 1) visit("a", `x-${i}`);
      visit("test-right", "x-note");
    } }) as Record<string, string>;
    expect(redactHeaders(like, { registry })["x-note"]).toBe(REDACTED);
  }, 60_000);
});

it("reads a long run of schemes without slashes", () => {
  expect(redactUrl(`${"a:".repeat(3_600_000)}@`).length).toBeLessThan(100);
}, 60_000);

it("writes a JSON body once when it holds nothing to mask", () => {
  const stringify = vi.spyOn(JSON, "stringify");
  try {
    redactBody("[1,2]");
    const engine = stringify.mock.calls.length;
    stringify.mockClear();
    redactBody(`["${inside("https://h.example.test/@scope/name")}"]`);
    expect(stringify.mock.calls.length).toBe(engine + 1);
  } finally {
    stringify.mockRestore();
  }
});
