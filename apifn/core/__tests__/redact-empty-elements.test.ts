import { describe, expect, it } from "vitest";
import { REDACTED, createCredentialRegistry, redactBody, redactHeaders, redactJsonValue, redactText, redactUrl } from "../src/index.js";
import { WITHHELD } from "../src/redact.js";
import { emptyElementAttributes } from "../src/redact-scan.js";

const fake = (...parts: string[]) => ["test", ...parts, "value"].join("-");
const xml = (name: string, attributes: string, end = "/>") => `<${name} ${attributes}${end}`;

describe("empty XML elements", () => {
  const emitters = {
    text: redactText,
    header: (text: string) => redactHeaders({ "x-note": text })["x-note"],
    body: (text: string) => redactBody(text, { contentType: "application/xml" }),
    "JSON text value": (text: string) => redactJsonValue(text),
  };

  it.each(Object.entries(emitters))("masks every attribute value in credential elements in %s", (_name, emit) => {
    const attr = fake("xml");
    const input = xml("password", `a="${attr}"`) + xml("ns:token", `a='${attr}' b="${attr}"`, "></ns:token>");
    const expected = xml("password", `a="${REDACTED}"`) + xml("ns:token", `a='${REDACTED}' b="${REDACTED}"`, "></ns:token>");
    expect(emit(input)).toBe(expected);
    expect(emit(expected)).toBe(expected);
  });

  it("keeps attributes on ordinary empty elements", () => {
    const input = xml("ns:item", `a='${fake("xml")}' b="${fake("note")}"`);
    expect(redactText(input)).toBe(input);
  });

  it("reads values beside valueless attributes and keeps markup labels", () => {
    const input = xml("password", 'hidden note="note"');
    expect(redactText(`${input} echo note`)).toBe(`${xml("password", `hidden note="${REDACTED}"`)} echo ${REDACTED}`);
    expect(redactText('<code class="example" data-scope>sample</code>')).toBe(`<code class="example" data-scope>${REDACTED}</code>`);
  });

  it("keeps the header mask through the existing field boundary", () => {
    const suffix = fake("suffix");
    const field = xml("token", "note='><' token=") + suffix;
    const out = redactHeaders({ "x-note": field })["x-note"];
    expect(out).toMatch(/\[REDACTED(?::|\])/);
    expect(out).not.toContain(suffix);
  });

  it("masks XML attributes and their echoes under a scrubbed header name", () => {
    const registry = createCredentialRegistry();
    const label = fake("header");
    registry.add(label);
    const value = fake("attribute");
    const key = `x-${label}`;
    const emit = (text: string) => redactHeaders({ [key]: text }, { registry })[`x-${REDACTED}`];
    const complete = `${xml("password", `a="${value}"`)} echo ${value}`;
    expect(emit(complete)).toBe(`${xml("password", `a="${REDACTED}"`)} echo ${REDACTED}`);
    expect(emit(xml("password", `a="${value}`, ""))).toBe(WITHHELD);
    const address = `https://outer.example.test/go/https://${fake("user")}:${fake("pass")}@inner.example.test/path`;
    expect(emit(address)).toBe(`https://outer.example.test/go/https://${REDACTED}`);
  });

  it("masks later copies of attribute values in text", () => {
    const value = fake("echo");
    expect(redactText(`${xml("password", `a="${value}"`)} echo ${value}`)).toBe(`${xml("password", `a="${REDACTED}"`)} echo ${REDACTED}`);
  });

  it.each(["collectRequest", "collectResponse"] as const)("masks echoes after %s using the element name", (collect) => {
    const strong = "plainword";
    const weak = ["test", "stage", "0527"].join("/");
    const ordinary = fake("ordinary");
    const input = xml("password", `a='${strong}'`) + xml("ns:state", `a="${weak}" b="idle"`) + xml("item", `a="${ordinary}"`);
    const registry = createCredentialRegistry();
    registry[collect]({ body: input });
    expect(registry.scrub(`echo ${strong} ${weak} idle ${ordinary}`)).toBe(`echo ${REDACTED} ${REDACTED} idle ${ordinary}`);
  });

  it("masks an unfinished attribute and reports incomplete collection", () => {
    const value = fake("unfinished");
    const body = xml("password", `a="${value}`, "");
    expect(redactText(body)).not.toContain(value);
    expect(() => createCredentialRegistry().collectResponse({ body })).toThrow(/could not be read completely/);
  });

  it.each(['"', "'", ""])("withholds an unfinished attribute with quote %j and a trailing marker", (quote) => {
    const value = fake("unfinished");
    const body = xml("password", `a=${quote}${value}${quote ? ">" : ""}${REDACTED}`, "");
    expect(redactText(body)).toBe(WITHHELD);
    expect(redactText(WITHHELD)).toBe(WITHHELD);
    expect(() => createCredentialRegistry().collectResponse({ body })).toThrow(/could not be read completely/);
  });

  describe.each([
    ["bare marker", REDACTED],
    ["quoted marker", `"test-note: ${REDACTED}`],
    ["quoted marker after another marker", `"${REDACTED}>${REDACTED}`],
  ])("an unfinished XML element with a %s inside a quoted value", (_form, tail) => {
    const value = fake("attribute");
    const element = xml("password", `b="${value}" a=${tail}`, "");
    const body = xml("item", `example='${element}'`);

    it("withholds the text", () => {
      expect(redactText(body)).toBe(WITHHELD);
    });

    it("withholds the JSON leaf", () => {
      expect(redactJsonValue({ data: body, status: "ok" })).toEqual({ data: WITHHELD, status: "ok" });
    });

    it("reports incomplete collection", () => {
      expect(() => createCredentialRegistry().collectResponse({ body })).toThrow(/could not be read completely/);
    });
  });

  it.each(["", '"'])("withholds an unfinished XML value after rendering with quote %j", (quote) => {
    const url = `https://service.example.test/?client_secret=${fake("query")}`;
    const element = xml("password", `b="${fake("attribute")}" a=${quote}${url}${quote}`);
    const body = xml("item", `example='${element}x'`, " />");
    expect(redactText(body)).toBe(WITHHELD);
    expect(redactJsonValue({ data: body })).toEqual({ data: WITHHELD });
    expect(() => createCredentialRegistry().collectResponse({ body: redactText(body) })).not.toThrow();
  });

  it("masks an unfinished tag even after an earlier marker", () => {
    const unfinished = xml("password", `a="${fake("unfinished")}`, "");
    const input = `other ${REDACTED} then ${unfinished}`;
    const out = redactText(input);
    expect(out).toBe(redactText(unfinished));
    expect(redactText(out)).toBe(out);
    expect(() => createCredentialRegistry().collectResponse({ body: input })).toThrow(/could not be read completely/);
  });

  it("checks unfinished attributes and continues collecting at the next tag", () => {
    const value = fake("second");
    const first = xml("token", `a="${REDACTED}" b="${fake("first")}"`, "");
    const registry = createCredentialRegistry();
    expect(() => registry.collectResponse({ body: `${first}\n${xml("password", `a="${value}"`)}` })).toThrow(/could not be read completely/);
    expect(registry.scrub(`echo ${value}`)).toBe(`echo ${REDACTED}`);
    expect(redactText(`${xml("password", `a="${value}`, "")}\nstatus >${REDACTED}`)).toBe(WITHHELD);
  });

  it("keeps sibling JSON strings beside an unfinished tag", () => {
    const input = { data: xml("password", `a="${fake("unfinished")}`, ""), status: "ok" };
    const expected = { data: WITHHELD, status: "ok" };
    expect(redactJsonValue(input)).toEqual(expected);
    expect(JSON.parse(redactBody(JSON.stringify(input))!)).toEqual(expected);
  });

  it.each(['', '"c="test-other"/>'])("withholds a broken XML leaf with a later credential attribute ending in %j", (end) => {
    const data = xml("password", `a="${fake("first")}" b="token=${fake("second")}`, end);
    const input = { keep: "status ok", nested: [{ data }], tail: "test-footer" };
    const expected = { ...input, nested: [{ data: WITHHELD }] };
    expect(redactJsonValue(input)).toEqual(expected);
    expect(JSON.parse(redactBody(JSON.stringify(input))!)).toEqual(expected);
    expect(redactJsonValue(expected)).toEqual(expected);
    expect(JSON.parse(redactBody(JSON.stringify(expected))!)).toEqual(expected);
  });

  it("keeps the result stable after a keyword cut inside a quoted attribute", () => {
    const out = redactText(xml("password", `title="token=${fake("inside")}"`));
    expect(out).toContain(REDACTED);
    expect(redactText(out)).toBe(out);
  });

  it.each(["status ok", 'status "ok"'])("keeps a keyword cut stable before a later line with %s", (line) => {
    const input = `${xml("password", `title="token=${fake("inside")}"`)}\n${line}`;
    const out = redactText(input);
    expect(out).toBe(`<password title="token=${REDACTED}\n${line}`);
    expect(redactText(out)).toBe(out);
    expect(() => createCredentialRegistry().collectResponse({ body: out })).not.toThrow();
  });

  it.each(['/>', '></password>'])("withholds unreadable attributes in an empty tag ending with %s", (end) => {
    const attributes = `a="${fake("attribute")}"b="test-other"`;
    expect(redactText(xml("password", attributes, end))).toBe(WITHHELD);
    expect(redactText(xml("password", attributes, ">sample</password>")))
      .toBe(xml("password", attributes, `>${REDACTED}</password>`));
  });

  it("finds an empty element after a quoted name in prose", () => {
    const prefix = "<user's name> then ";
    expect(redactText(prefix + xml("password", `note="${fake("attribute")}"`)))
      .toBe(prefix + xml("password", `note="${REDACTED}"`));
  });

  it.each(['<token a="', "<!--"])("finds the next empty element after %j in a quoted attribute", (start) => {
    const prefix = xml("item", `example='${start}'`);
    const value = fake("attribute");
    const input = prefix + xml("password", `a='${value}'`);
    const registry = createCredentialRegistry();
    registry.collectResponse({ body: input });
    expect(registry.scrub(`echo ${value}`)).toBe(`echo ${REDACTED}`);
    const out = redactText(input);
    expect(out).not.toContain(value);
    expect(redactText(out)).toBe(out);
  });

  it.each(["quoted XML", "prose"])("masks an empty credential element in %s", (carrier) => {
    const wrap = (text: string) => carrier === "quoted XML" ? xml("item", `example='${text}'`) : `<user's example ${text} in today's log>`;
    const value = fake("quoted");
    const input = wrap(xml("password", `a="${value}"`));
    const expected = wrap(xml("password", `a="${REDACTED}"`));
    expect(redactText(input)).toBe(expected);
    expect(redactText(expected)).toBe(expected);
    const registry = createCredentialRegistry();
    registry.collectResponse({ body: input });
    expect(registry.scrub(`echo ${value}`)).toBe(`echo ${REDACTED}`);
  });

  it.each([["<!--", "-->"], ["<![CDATA[", "]]>"]])("masks text in %s that has the shape of a tag label", (open, close) => {
    const value = fake("label");
    const input = `${xml("password", `a="${value}"`)}${open}<item ${value}="1">${close}`;
    const expected = `${xml("password", `a="${REDACTED}"`)}${open}<item ${REDACTED}="1">${close}`;
    expect(redactText(input)).toBe(expected);
    expect(redactText(expected)).toBe(expected);
  });

  it("masks echoes while keeping attribute names after a long value", () => {
    const item = xml("item", `padding="${"x".repeat(700)}" note="plain"`);
    expect(redactText(`${xml("password", 'a="note"')}${item} echo note`))
      .toBe(`${xml("password", `a="${REDACTED}"`)}${item} echo ${REDACTED}`);
  });

  it.each(["<user note>", "<item echo note"])("masks an echo in %s", (text) => {
    expect(redactText(`${xml("password", 'a="note"')} ${text}`))
      .toBe(`${xml("password", `a="${REDACTED}"`)} ${text.replace("note", REDACTED)}`);
  });

  it("masks a complete quoted value that contains a line-ending marker", () => {
    const input = xml("password", `note="token=${REDACTED}\n${fake("sample")}"`);
    expect(redactText(input)).toBe(xml("password", `note="${REDACTED}"`));
  });

  it("masks later attributes after a marker on their own preceding line", () => {
    const input = `<auth\n  password="${fake("inside")}"\n  user="alice"/>`;
    expect(redactText(input)).toContain(`user="${REDACTED}"`);
  });

  it.each(["token: ", "heading\ntoken="])("keeps a keyword cut stable after %j", (prefix) => {
    const input = `${xml("password", `title="${prefix}${fake("inside")}"`)}\nstatus "ok"`;
    const out = redactText(input);
    expect(out).toContain(`${REDACTED}\nstatus "ok"`);
    expect(redactText(out)).toBe(out);
    expect(() => createCredentialRegistry().collectResponse({ body: out })).not.toThrow();
  });

  it("masks a short attribute inside a tag whose boundary was masked", () => {
    const input = `${xml("password", `note="x" token="${fake("xml")}"`)} echo x`;
    for (const emit of Object.values(emitters)) {
      const out = emit(input);
      expect(out).toMatch(/^<password note="\[REDACTED\]" token=\[REDACTED\]/);
      expect(emit(out as string)).toBe(out);
    }
    const registry = createCredentialRegistry();
    registry.collectResponse({ body: input });
    expect(registry.scrub("echo x")).toBe("echo x");
  });
});

const outer = "https://outer.example.test/go/https://";
const host = "inner.example.test/path";
const address = (label: string, separator = "@") => `${outer}${fake("user")}:${fake(label)}${separator}${host}`;

it("masks address keys in JSON values and bodies and keeps both members", () => {
  const value = { [address("first")]: 1, [address("second")]: 2, normal: address("third") };
  for (const out of [redactJsonValue(value), JSON.parse(redactBody(JSON.stringify(value))!)]) {
    const members = Object.entries(out);
    const masked = `${outer}${REDACTED}@${host}`;
    expect(members).toEqual([[masked, 1], [`${masked} (2)`, 2], ["normal", masked]]);
  }
});

it("masks a slashless HTTPS address in a JSON key", () => {
  const key = `https:${fake("user")}:${fake("pass")}@${host}`;
  expect(redactJsonValue({ [key]: 1 })).toEqual({ [redactUrl(key)]: 1 });
});

it("masks a single-slash HTTPS address in a JSON key", () => {
  const key = `https:/${fake("user")}:${fake("pass")}@${host}`;
  expect(redactJsonValue({ [key]: 1 })).toEqual({ [redactUrl(key)]: 1 });
});

it("masks both authorities in a single-slash HTTPS address key", () => {
  const key = `https:/${fake("user")}:${fake("pass")}@example.test//${fake("inner")}@inner.example.test`;
  expect(redactJsonValue({ [key]: 1 })).toEqual({ [redactUrl(key)]: 1 });
});

it.each(["", "/"])("masks a space-prefixed HTTPS address key with %j after the scheme", (slash) => {
  const key = ` https:${slash}${fake("user")}:${fake("pass")}@${host}`;
  const expected = { [`https://${host}`]: 1 };
  expect(redactJsonValue({ [key]: 1 })).toEqual(expected);
  expect(JSON.parse(redactBody(JSON.stringify({ [key]: 1 }))!)).toEqual(expected);
  expect(redactJsonValue(expected)).toEqual(expected);
});

it("masks sign-in data through a literal question mark before an encoded @", () => {
  const input = address("left?right", encodeURIComponent("@"));
  const expected = `${outer}${REDACTED}%40${host}`;
  expect(redactUrl(input)).toBe(expected);
  expect(redactText(`see ${input}`)).toBe(`see ${expected}`);
});

it.each(["left/right", "123", "123left", "123/right"])("masks an inner password of the form %j before a question mark and encoded @", (password) => {
  const input = `${outer}${fake("user")}:${password}?tail${encodeURIComponent("@")}${host}`;
  const expected = `${outer}${REDACTED}%40${host}`;
  expect(redactUrl(input)).toBe(expected);
  expect(redactText(input)).toBe(expected);
  expect(redactUrl(expected)).toBe(expected);
});

it("masks an inner host with a port before an encoded @ in the query", () => {
  const input = `${outer}inner.example.test:8443?email=${encodeURIComponent("help@example.test")}`;
  expect(redactUrl(input)).toBe(`${outer}${REDACTED}%40example.test`);
});

it("masks JSON keys that repeat an XML attribute and keeps colliding members", () => {
  const value = fake("member");
  const other = fake("ordinary");
  const input = { data: xml("password", `a='${value}'`), [value]: 1, [REDACTED]: 2 };
  const expected = { data: xml("password", `a='${REDACTED}'`), [`${REDACTED} (2)`]: 1, [REDACTED]: 2 };
  expect(redactJsonValue(input)).toEqual(expected);
  expect(JSON.parse(redactBody(JSON.stringify(input))!)).toEqual(expected);
  expect(redactJsonValue(expected)).toEqual(expected);
  expect(JSON.parse(redactBody(JSON.stringify(expected))!)).toEqual(expected);
  expect(redactJsonValue({ password: other, [other]: 3 })).toEqual({ password: REDACTED, [other]: 3 });
});

const addressKeyEmitters = [
  ["JSON value", redactJsonValue],
  ["JSON body", (value: unknown, options: object = {}) => JSON.parse(redactBody(JSON.stringify(value), options)!)],
] as const;

describe("registered host and path values", () => {
  const value = "example.test/test-value";
  type Options = { registry: ReturnType<typeof createCredentialRegistry> };
  const emitters: Array<[string, (text: string, options: Options) => string]> = [
    ["URL", redactUrl],
    ["text", redactText],
    ["text body", (text, options) => redactBody(text, { ...options, contentType: "text/plain" })!],
    ["form body", (text, options) => redactBody(`next=${encodeURIComponent(text)}`, {
      ...options, contentType: "application/x-www-form-urlencoded",
    })!],
    ["Location header", (text, options) => redactHeaders({ location: text }, options).location],
    ["ordinary header", (text, options) => redactHeaders({ "x-note": text }, options)["x-note"]],
    ["query", (text, options) => redactUrl(`https://outer.test/?next=${encodeURIComponent(text)}`, options)],
    ...addressKeyEmitters.map(([name, emit]): [string, (text: string, options: Options) => string] =>
      [`${name} address key`, (text, options) => {
        const entries = Object.entries(emit({ [text]: 1, keep: 2 }, options) as Record<string, unknown>);
        expect(entries.map(([, entry]) => entry)).toEqual([1, 2]);
        return entries[0][0];
      }]),
    ...addressKeyEmitters.map(([name, emit]): [string, (text: string, options: Options) => string] =>
      [`${name} address value`, (text, options) => {
        const result = emit({ address: text, keep: 2 }, options) as { address: string; keep: number };
        expect(result.keep).toBe(2);
        return result.address;
      }]),
  ];

  describe.each(emitters)("%s", (_name, emit) => {
    it.each([
      ["alone", value, false],
      ["alone with a separately known host", value, true],
      ["in an address", `https://${value}/keep`, false],
      ["followed by a query", `https://${value}/keep?view=full`, true],
      ["with a capitalized host", "https://EXAMPLE.TEST/test-value/keep?view=full", true],
      ["with a written HTTPS default port", "https://example.test:443/test-value/keep?view=full", true],
      ["with a written HTTP default port", "http://example.test:80/test-value/keep?view=full", true],
      ["with capitals and a default port", "https://EXAMPLE.TEST:443/test-value/keep?view=full", true],
      ["with a capitalized path as registered", "https://EXAMPLE.TEST:443/TEST-VALUE/keep?view=full", true, "example.test/TEST-VALUE"],
      ["with a capitalized host behind a hostname label", "https://www.EXAMPLE.TEST/test-value", true],
      ["with a default port behind a hostname label", "https://www.example.test:443/test-value", true],
    ] as const)("hides the host and path %s", (_form, text, knownHost, registered = value) => {
      const registry = createCredentialRegistry();
      registry.add(registered);
      if (knownHost) registry.add("example.test");
      const output = decodeURIComponent(emit(text, { registry }));
      expect(output).toContain(REDACTED);
      expect(output.toLowerCase()).not.toContain("example.test");
      expect(output.toLowerCase()).not.toContain("test-value");
    });

    it.each([
      ["https://example.test/other", "/other"],
      ["https://other.test/test-value", "other.test/test-value"],
      ["https://other-example.test:443/test-value/keep", "/test-value/keep"],
    ])("keeps the unrelated path in %s", (text, visible) => {
      const registry = createCredentialRegistry();
      registry.add(value);
      registry.add("example.test");
      expect(decodeURIComponent(emit(text, { registry }))).toContain(visible);
    });
  });

  it("keeps the rest of a serialized URL", () => {
    const registry = createCredentialRegistry();
    registry.add(value);
    registry.add("example.test");
    expect(redactUrl("https://EXAMPLE.TEST:443/test-value/keep?view=full", { registry }))
      .toBe(`https://${REDACTED}/${REDACTED}/keep?view=full`);
  });

  it("keeps masking a value made visible by URL serialization", () => {
    const registry = createCredentialRegistry();
    registry.add(value);
    expect(redactUrl("https://EXAMPLE.TEST:443/test-value/keep?token=test-query-value", { registry }))
      .toBe(`https://${REDACTED}/keep?token=${REDACTED}`);
  });

  it.each(addressKeyEmitters)("keeps both members when their address keys collide in a %s", (_name, emit) => {
    const registry = createCredentialRegistry();
    registry.add(value);
    registry.add("example.test/test-second-value");
    registry.add("example.test");
    const first = "https://example.test:443/test-value";
    const second = "https://example.test:443/test-second-value";
    const masked = `https://${REDACTED}:443/${REDACTED}`;
    const output = emit({ [first]: 1, [second]: 2, [masked]: 3 }, { registry });
    expect(output).toEqual({ [`${masked} (2)`]: 1, [`${masked} (3)`]: 2, [masked]: 3 });
    expect(emit(output, { registry })).toEqual(output);
  });
});

it.each(addressKeyEmitters)("keeps an address key stable after masking an XML echo in a %s", (_name, emit) => {
  const path = `/${fake("download")}`;
  const key = `${outer}inner.example.test${path}`;
  const input = { data: xml("password", `a='${path}'`), [key]: 1 };
  const once = emit(input);
  expect(emit(once)).toEqual(once);
  expect(once).toEqual({ data: xml("password", `a='${REDACTED}'`), [`${outer}${REDACTED}`]: 1 });
});

it.each(addressKeyEmitters)("keeps colliding address members stable after XML echo masking in a %s", (_name, emit) => {
  const first = `/${fake("first")}`;
  const second = `/${fake("second")}`;
  const prefix = "https://outer.example.test/signatu//inner.example.test";
  const input = { data: xml("password", `a='${first}' b='${second}'`), [`${prefix}${first}`]: 1, [`${prefix}${second}`]: 2 };
  const once = emit(input);
  expect(emit(once)).toEqual(once);
  expect(once).toEqual({ data: xml("password", `a='${REDACTED}' b='${REDACTED}'`), [REDACTED]: 1, [`${REDACTED} (2)`]: 2 });
});

describe.each(addressKeyEmitters)("address keys that repeat an XML attribute in a %s", (_name, emit) => {
  const site = "https://outer.example.test/";
  const evidence = (value: string) => xml("password", `a='${value}'`);

  it.each([
    ["after two slashes", `/${fake("download")}`, `${site}go//token/${fake("download")}`],
    ["as an inner host", "/endpoint", `${site}${fake("path")}/https://token.example.test/endpoint`],
  ])("masks a key whose credential word stands %s", (_form, value, key) => {
    const once = emit({ data: evidence(value), [key]: 1 });
    expect(once).toEqual({ data: evidence(REDACTED), [REDACTED]: REDACTED });
    expect(emit(once)).toEqual(once);
  });

  it("reads a key again as an address when the mask covers its slashes", () => {
    const once = emit({ data: evidence("//outer.example.test/"), [`${site}path@name`]: 1, [`${site}other@name`]: 2 });
    expect(once).toEqual({ data: evidence(REDACTED), "https://name/": 1, "https://name/ (2)": 2 });
    expect(emit(once)).toEqual(once);
  });
});

describe.each(addressKeyEmitters)("address keys and values of XML attributes in a %s", (_name, emit) => {
  const signIn = `${fake("user")}:${fake("pass")}@`;

  it.each([["https:", "https://"], ["https:/", "https://"], [" https:", "https://"]])("masks a value in the host of a key that starts with %j whatever its capitals", (scheme, shown) => {
    const input = { data: xml("password", 'a="Test-Host-Value"'), [`${scheme}${signIn}Test-Host-Value.example.test/Path`]: 1 };
    const once = emit(input);
    expect(once).toEqual({ data: xml("password", `a="${REDACTED}"`), [`${shown}${REDACTED}.example.test/Path`]: 1 });
    expect(emit(once)).toEqual(once);
  });

  it("compares capitals in a key that is not an address", () => {
    const data = xml("password", 'a="Test-Member-Value"');
    expect(emit({ data, "test-member-value": 1 })).toEqual({ data: xml("password", `a="${REDACTED}"`), "test-member-value": 1 });
  });

  it.each(["https://", "https:/", "https:"])("masks a whole key that starts with %j and is the value of an attribute", (scheme) => {
    const key = `${scheme}${signIn}files.example.test/reports`;
    const once = emit({ data: xml("password", `a="${key}"`), [key]: 1, [`${key}/other`]: 2 }) as Record<string, unknown>;
    expect(Object.entries(once)[1]).toEqual([REDACTED, 1]);
    // An address that only starts with the value is still read as an address.
    expect(Object.keys(once)[2]).toMatch(/\/other$/);
    expect(Object.keys(emit(once))).toEqual(Object.keys(once));
  });
});

describe.each(addressKeyEmitters)("finished address keys in a %s", (emitter, emit) => {
  const signed = "https://test-user:test-pass@";
  const site = "files.example.test";
  const dotted = "192.0.2.1";
  const attributes = (...values: string[]) => values.map((value) => xml("password", `a="${value}"`)).join("");
  const numberKey = (host: string, outerHost = "ÉXAMPLE.test") =>
    `https://${outerHost}/a//test-user:test-pass@${host}/`;

  it.each([
    ["decimal", "3221225985"],
    ["hexadecimal", "0xc0000201"],
    ["octal", "030000001001"],
    ["short", "192.0.513"],
    ["encoded dot", "192%2e0.513"],
  ])("masks a numeric address written in %s", (_form, number) => {
    const input = { data: attributes("//éxample.test/a//", dotted), [numberKey(number)]: 1 };
    const once = emit(input);
    expect(once).toEqual({ data: attributes(REDACTED, REDACTED), [REDACTED]: 1 });
    expect(emit(once)).toEqual(once);
  });

  it.each([
    ["namespaced names", "admin", { "role:Admin": true, "group:Admin": false }],
    ["comment", "test-value", { "// uses TEST-VALUE here": 1 }],
    ["drive path", "test-value", { "C:\\TEST-VALUE\\x": 1 }],
    ["number after an at sign in a path", "1.0.0.5", { "https://cdn.test/pkg@1.5/app.js": 1 }],
    ["malformed slashless address", "test-value", { "https:uses TEST-VALUE here": 1 }],
  ] as const)("keeps the keys unchanged for a %s", (_label, password, members) => {
    expect(emit({ password, ...members })).toEqual({ password: REDACTED, ...members });
  });

  it.each(["postgres://", "mongodb+srv://", "https:/", "https:", "https:\\\\", "//", "\\\\"])(
    "checks known values in a key beginning with %j", (prefix) => {
      const key = `${prefix}${site}/TEST-VALUE`;
      expect(emit({ password: "test-value", [key]: 1 })).toEqual({ password: REDACTED, [REDACTED]: 1 });
    },
  );

  it("checks a scheme-relative key whose host was already masked", () => {
    const registry = createCredentialRegistry();
    registry.add(site);
    registry.add("test-value");
    expect(emit({ [`//${site}/TEST-VALUE`]: 1 }, { registry })).toEqual({ [REDACTED]: 1 });
  });

  it.each(["ÉXAMPLE.test", "éxample.test"])("matches a dotted address from a password after %s", (outerHost) => {
    const input = { data: attributes("//éxample.test/a//"), password: dotted, [numberKey("3221225985", outerHost)]: 1 };
    const once = emit(input);
    expect(once).toEqual({ data: attributes(REDACTED), password: REDACTED, [REDACTED]: 1 });
    expect(emit(once)).toEqual(once);
  });

  it.each([
    ["ÉXAMPLE.test", "ÉX\tAB", REDACTED],
    ["éxample.test", "éx\tab", REDACTED],
  ])("checks the finished spelling of a tab-split path after %s", (outerHost, path, expected) => {
    const key = `https://${outerHost}/a//test-user:test-pass@files.test/${path}`;
    expect(emit({ data: attributes("//éxample.test/a//", "éxab"), [key]: 1 }))
      .toEqual({ data: attributes(REDACTED, REDACTED), [expected]: 1 });
  });

  it.each([
    ["dotted", numberKey(dotted), REDACTED],
    ["lowercase outer host", numberKey("3221225985", "éxample.test"), REDACTED],
    ["signed", signed + "3221225985/", REDACTED],
    ["unsigned", "https://3221225985/", REDACTED],
    ["path segment", signed + site + "/3221225985/", `https://[REDACTED]@${site}/3221225985/`],
  ])("checks numeric hosts in a %s address", (_form, key, expected) => {
    expect(emit({ data: attributes("//éxample.test/a//", dotted), [key]: 1 }))
      .toEqual({ data: attributes(REDACTED, REDACTED), [expected]: 1 });
  });

  it.each([
    ["path with É", "test-écho-value", signed + site + "/before/Test-Écho-Value/after",
      `https://[REDACTED]@${site}/before/[REDACTED]É[REDACTED]/after`],
    ["host with É", "test-écho-value", signed + "TEST-ÉCHO-VALUE.example.test/Path",
      "https://[REDACTED]@[REDACTED]É[REDACTED].example.test/Path"],
    ["path with İ", "test-İcho-value", signed + site + "/İ-before/Test-İcho-Value/after",
      `https://[REDACTED]@${site}/İ-before/[REDACTED]İ[REDACTED]/after`],
    ["lowercase spelling of İ", "test-İcho-value", signed + site + "/before/Test-i\u0307cho-Value/after",
      `https://[REDACTED]@${site}/before/[REDACTED]/after`],
    ["ASCII path", "test-echo-value", signed + site + "/before/Test-Echo-Value/after",
      `https://[REDACTED]@${site}/before/[REDACTED]/after`],
    ["supplementary letter", "test-𐐨cho", signed + site + "/Test-𐐀cho", `https://[REDACTED]@${site}/[REDACTED]𐐀cho`],
    ["surrogate boundary", "\uDC00éabc", signed + site + "/before/\u{10400}éABC/after",
      `https://[REDACTED]@${site}/before/\uD801[REDACTED]/after`],
    ["encoded on output", "éèêë", `https:/test-user:test-pass@${site}/ÉÈÊË/after`],
    ["encoded on input", "éèêë", signed + site + "/%C3%89%C3%88%C3%8A%C3%8B/after"],
    ["encoded with inner sign-in data", "éèêë@", `https:/test-user:test-pass@${site}/ÉÈÊË@=DELTA/after`],
  ])("checks a %s for a known value", (_form, known, key, expected = REDACTED) => {
    const once = emit({ data: attributes(known), [key]: 1 });
    expect(once).toEqual({ data: attributes(REDACTED), [expected]: 1 });
    expect(emit(once)).toEqual(once);
  });

  it.each([
    ["configured name", ["test-first-value", "éèêë"], signed + site + "/test-first-value/test-other-value#ÉÈÊË-part", ["ÉÈÊË-part"]],
    ["built-in name", [".example", "éèêëtoken"], signed + site + "/ÉÈÊËTOKENtest-other-value/.EXAMPLE", [],
      emitter === "JSON body" ? "https://[REDACTED]@files[REDACTED].test/ÉÈÊË[REDACTED][REDACTED]/[REDACTED]" : REDACTED],
    ["name after sign-in masking", ["éèêë"], signed + site + "/ÉÈÊË", [`https://[REDACTED]@${site}/ÉÈÊË`]],
  ] as const)("keeps the credential value masked for a %s", (_form, known, key, redactHeaders, expected = REDACTED) => {
    const input = { password: "test-other-value", data: attributes(...known), [key]: 1 };
    expect(emit(input, { redactHeaders })).toEqual({
      password: REDACTED, data: attributes(...known.map(() => REDACTED)),
      [expected]: REDACTED,
    });
  });

  it.each([
    ["known host suffix", ["demoσ", "test-suffix"], "next=https:/DemoΣ;TEST-SUFFIX/end"],
    ["escaped host and suffix", ["demoσ", "demoς;test-suffix"], "next=https%3A/DemoΣ;TEST-SUFFIX/end"],
    ["host continuation", ["demoσ", "part;test-suffix"], "next=https:/DemoΣ-Part;TEST-SUFFIX/end"],
    ["encoded soft hyphen", ["demoσ", "test-suffix"], "next=https:/DemoΣ;TEST-SUF%C2%ADFIX/end"],
    ["raw soft hyphen", ["demoσ", "test-suffix"], "next=https:/DemoΣ;TEST-SUF\u00adFIX/end"],
    ["suffix after final sigma", ["DEMOΣ", "test-é-tail"], "go/https://demoσ;TEST-É-TAIL/end"],
    ["soft hyphen after a host label", ["TAILΣ", "deMoΣ"], "a;b=https:/TAiL%CE%A3.x9;dE\u00adMOΣ;m=1/end"],
    ["tab in sign-in data", ["demoσ", "test-pass@DemoΣ;test-tail"], "next=https:/test-user:test-pa%09ss@DemoΣ;test-tail/end"],
    ["fullwidth letter", ["DemoΣ", "test-Ｆlag"], "go/https:/demoσ;TEST-ＦLAG/end"],
    ["fullwidth semicolon", ["test-prefix"], "next=https%3A/Site；TEST-PREFIX;m=1/end"],
    ["unkeyed final sigma", ["demoσ"], "go/https://DemoΣ;m=1/end"],
    ["keyed final sigma", ["demoσ"], "next=https:/DemoΣ;m=1/end"],
    ["short value after Kelvin sign", ["demo"], "path/KDEMO/end"],
  ] as const)("compares a %s against the registry", (_form, values, path) => {
    const registry = createCredentialRegistry();
    for (const value of values) registry.add(value);
    const input = { [`https://outer.example.test/${path}`]: 1 };
    expect(emit(input, { registry })).toEqual({ [REDACTED]: 1 });
  });

  it.each([
    ["inner sign-in data", ["test-path", "test-name@hosté"],
      site + "/test-pathhttp:test-inner-value:TEST-NAME@HOSTÉ/after", [],
      `https://[REDACTED]@${site}/[REDACTED]http:[REDACTED]@[REDACTED]É/after`],
    ["host after an at sign", ["TeSt/ÉèÊë@ÉTAt"], "files.test/ÉÈÊË@état", ["ÉÈÊË@état"],
      "https://[REDACTED]@état"],
  ] as const)("keeps a key that is already masked in part: %s", (_form, values, suffix, redactHeaders, expected) => {
    const input = { data: attributes(...values), [signed + suffix]: 1 };
    expect(emit(input, { redactHeaders })).toEqual({ data: attributes(...values.map(() => REDACTED)), [expected]: 1 });
  });

  it("keeps a masked host-path member masked", () => {
    const registry = createCredentialRegistry();
    registry.add("demoσ");
    registry.add("example.test/test-secret");
    const input = { [signed + "DemoΣ-x.EXAMPLE.test/test-secret/end"]: 1 };
    expect(emit(input, { registry })).toEqual({ [REDACTED]: REDACTED });
  });

  it("keeps the numbering of keys that are already masked", () => {
    const data = attributes("test-first-value", "test-second-value", "test-echo-value");
    const prefix = "https://outer.example.test/signatu//inner.example.test";
    const options = { redactHeaders: [`${REDACTED} (2)`] };
    expect(emit({
      data, [prefix + "test-first-value"]: 1, [prefix + "test-second-value"]: 2, "test-echo-value": 3,
    }, options)).toEqual({
      data: attributes(REDACTED, REDACTED, REDACTED), [REDACTED]: 1, [`${REDACTED} (3)`]: 2, [`${REDACTED} (4)`]: 3,
    });
  });

  it("numbers new masks around existing names and preserves every member", () => {
    const input = {
      data: attributes("//éxample.test/a//", dotted),
      [REDACTED]: 0,
      [numberKey("3221225985")]: 1,
      [numberKey("0xc0000201")]: 2,
      [`${REDACTED} (3)`]: 3,
      [numberKey("192.0.513")]: 4,
    };
    const options = { redactHeaders: ["https://ÉXAMPLE.test/a//[REDACTED]@0xc0000201/", `${REDACTED} (2)`] };
    const once = emit(input, options);
    expect(once).toEqual({
      data: attributes(REDACTED, REDACTED), [REDACTED]: 0,
      [`${REDACTED} (4)`]: 1, [`${REDACTED} (5)`]: REDACTED, [`${REDACTED} (3)`]: 3,
      [`${REDACTED} (6)`]: 4,
    });
    expect(emit(once, options)).toEqual(once);
  });

  it("checks registry values and preserves the rest of the result", () => {
    const registry = createCredentialRegistry();
    registry.add("test-Écho-value");
    registry.add("demo");
    const visible = `https://[REDACTED]@${site}/test-public-value`;
    const input = {
      data: attributes("éèêëîïôx"),
      [signed + site + "/TEST-éCHO-VALUE"]: 1,
      [signed + site + "/ÉÈÊËÎÏÔxdemo/end"]: 2,
      [signed + site + "/test-public-value"]: 3,
      "TEST-éCHO-VALUE": 4,
    };
    const once = emit(input, { registry });
    expect(once).toEqual({
      data: attributes(REDACTED), [REDACTED]: 1, [`${REDACTED} (2)`]: 2, [visible]: 3, "TEST-éCHO-VALUE": 4,
    });
    expect(emit(once, { registry })).toEqual(once);
  });
});

it("checks a JSON body key against a credential found in a text member", () => {
  const input = { message: "password=test-memo-value", "https://files.example.test/TEST-MEMO-VALUE": 7 };
  expect(JSON.parse(redactBody(JSON.stringify(input))!)).toEqual({ message: `password=${REDACTED}`, [REDACTED]: 7 });
});

describe("names inside comments, CDATA sections and processing instructions", () => {
  const label = fake("label");
  const literals = [["<!--", "-->"], ["<![CDATA[", "]]>"], ["<?note ", "?>"]];

  it.each(literals)("masks a repeated attribute value that stands as a name in %s", (open, close) => {
    const expected = `${xml("password", `a="${REDACTED}"`)}${open}<${REDACTED} id="1">${close}`;
    expect(redactText(`${xml("password", `a="${label}"`)}${open}<${label} id="1">${close}`)).toBe(expected);
    expect(redactText(expected)).toBe(expected);
  });

  it.each(literals)("masks a repeated element value that stands as a name in %s and keeps the tag after it", (open, close) => {
    const generated = ["Test", "Label", "2026", "Value", "99"].join("");
    const text = (value: string, name: string) => `<password>${value}</password> ${open}<${name} id="1">${close} <${generated} id="2">`;
    const expected = text(REDACTED, REDACTED);
    expect(redactText(text(`note <${generated} id="1"/>`, generated))).toBe(expected);
    expect(redactText(expected)).toBe(expected);
  });

  it.each(literals)("keeps the end of an element whose value names it in %s", (open, close) => {
    const text = `<password>${fake("own")}${open}</password>${close}${fake("own")}</password> safe text`;
    expect(redactText(text)).toBe(`<password>${REDACTED}</password> safe text`);
  });

  it("masks an attribute of a credential element in a CDATA section after a value that runs into the element's name", () => {
    const once = redactText(`https://inner.example.test/?token=item<password>${fake("own")}</password><![CDATA[${xml("password", `a="${fake("attribute")}"`)}]]>`);
    expect(once).toContain(xml("password", `a="${REDACTED}"`));
    expect(once).not.toContain(fake("attribute"));
    expect(redactText(once)).toBe(once);
  });

  it.each(literals)("keeps the tags of a credential element in %s when a later value names it", (open, close) => {
    const text = (first: string, second: string) => `${open} <password>${first}</password>${close} <password>${second}`;
    const once = redactText(text(fake("one"), `<password>${fake("two")}</password> safe text`));
    expect(once).toBe(text(REDACTED, REDACTED));
    expect(redactText(once)).toBe(once);
  });

  it.each(literals)("keeps the tags of a configured element in %s", (open, close) => {
    const options = { redactHeaders: ["x-custom"] };
    const text = (first: string, second: string) => `${open} <x-custom>${first}</x-custom>${close} <x-custom>${second}`;
    const once = redactText(text(fake("one"), `<x-custom>${fake("two")}</x-custom> safe text`), options);
    expect(once).toBe(text(REDACTED, REDACTED));
    expect(redactText(once, options)).toBe(once);
  });

  it.each(literals.flatMap(([open, close]) => [[open, ""], [open, `${open}x${close}`]]))("keeps the names of elements after a quoted %s, then %j", (open, end) => {
    const rest = ` <div title="${open}"><${fake("name")} id="2">hello</${fake("name")}></div>${end}`;
    const once = redactText(`<password>note <${fake("name")}></${fake("name")}></password>${rest}`);
    expect(once).toBe(`<password>${REDACTED}</password>${rest}`);
    expect(redactText(once)).toBe(once);
  });

  it.each([
    ["an attribute name in a comment", "<?note <!-- <password ", '="1"/> --> ?>'],
    ["an attribute name in a CDATA section", "<?note <![CDATA[<password ", '="1"/>]]> ?>'],
    ["an element name in a comment", "<?note <!-- <token-", ' b="1"/> --> ?>'],
    ["an attribute name in a quoted value", '<?note <item a="<password ', `='1'/>"/> ?>`],
    ["an element name after an end in a comment", "<?note <!-- ?><", ' id="1"> -->'],
    ["an element name after an end in a quoted value", '<?note <item a="?><', ' >"/>'],
  ])("masks a repeated attribute value in a processing instruction as %s", (_where, before, after) => {
    const text = (value: string) => `${xml("password", `a="${value}"`)}${before}${value}${after}`;
    expect(redactText(text(label))).toBe(text(REDACTED));
    expect(redactText(text(REDACTED))).toBe(text(REDACTED));
  });
});

describe("a masked name that is configured as a credential name", () => {
  const options = { redactHeaders: [REDACTED] };

  it.each(addressKeyEmitters)("masks the value under a numbered masked name in a %s", (_name, emit) => {
    const names = { redactHeaders: [`${REDACTED} (2)`] };
    const key = address("first");
    const once = emit({ data: xml("password", `a="${key}"`), [key]: "plain note", [REDACTED]: "other" }, names);
    expect(once).toMatchObject({ [`${REDACTED} (2)`]: REDACTED, [REDACTED]: "other" });
    expect(emit(once, names)).toEqual(once);
  });

  it("masks the value with the name of a JSON member or header", () => {
    const registry = createCredentialRegistry();
    registry.add(fake("known"));
    for (const emit of [redactJsonValue, redactHeaders] as Array<(value: any, options: object) => unknown>) {
      const once = emit({ [fake("known")]: "plain note", other: "plain note" }, { ...options, registry });
      expect(once).toEqual({ [REDACTED]: REDACTED, other: "plain note" });
      expect(emit(once, options)).toEqual(once);
    }
  });

  it("masks the value when the name repeats an XML attribute", () => {
    const once = redactJsonValue({ data: xml("password", `a="${fake("member")}"`), [fake("member")]: "plain note" }, options);
    expect(once).toEqual({ data: xml("password", `a="${REDACTED}"`), [REDACTED]: REDACTED });
    expect(redactJsonValue(once, options)).toEqual(once);
  });

  it("masks the value when only the address in the name is masked", () => {
    const names = { redactHeaders: [`${outer}${REDACTED}@${host}`] };
    const once = redactJsonValue({ [address("first")]: "plain note" }, names);
    expect(once).toEqual({ [`${outer}${REDACTED}@${host}`]: REDACTED });
    expect(redactJsonValue(once, names)).toEqual(once);
  });
});

it.each([
  ["JSON value", redactJsonValue],
  ["JSON body", (value: unknown, options: object) => JSON.parse(redactBody(JSON.stringify(value), options)!)],
] as const)("masks a numbered address key that is a credential name in a %s", (_name, emit) => {
  const inner = `${outer}inner.example.test`;
  const paths = ["first", "second", "third"].map((part) => `/${fake(part)}`);
  const attributes = (values: string[]) => xml("password", values.map((value, i) => `${"abc"[i]}='${value}'`).join(" "));
  const options = { redactHeaders: [`${outer}${REDACTED} (3)`] };
  const input = { data: attributes(paths), ...Object.fromEntries(paths.map((path, i) => [`${inner}${path}`, i + 1])) };
  const once = emit(input, options);
  expect(once).toEqual({ data: attributes([REDACTED, REDACTED, REDACTED]), [`${outer}${REDACTED}`]: 1, [`${outer}${REDACTED} (2)`]: 2, [REDACTED]: 3 });
  expect(emit(once, options)).toEqual(once);
});

it("withholds an unfinished XML element with a plain value before a marker inside a quoted value", () => {
  const element = (value: string) => xml("item", `example='${xml("password", `b="${value}" a="${REDACTED}`, "")}'`);
  const body = element(fake("attribute"));
  expect(redactText(body)).toBe(WITHHELD);
  expect(redactJsonValue({ data: body })).toEqual({ data: WITHHELD });
  expect(() => createCredentialRegistry().collectResponse({ body })).toThrow(/could not be read completely/);
  expect(redactText(element(REDACTED))).toBe(element(REDACTED));
});

it("keeps an unfinished XML element that holds only markers inside a quoted value", () => {
  const body = xml("item", `example='${xml("password", `b="${WITHHELD}" a="${REDACTED}`, "")}'`);
  expect(redactText(body)).toBe(body);
  expect(redactJsonValue({ data: body })).toEqual({ data: body });
  expect(JSON.parse(redactBody(JSON.stringify({ data: body }))!)).toEqual({ data: body });
});

it("withholds an XML element whose end repeats an attribute value", () => {
  const body = xml("password", `a='" />'`) + xml("item", `example='${xml("password", `a="${fake("attribute")}"`, " />")}'`);
  expect(redactText(body)).toBe(WITHHELD);
  expect(redactJsonValue({ data: body })).toEqual({ data: WITHHELD });
  expect(redactText(WITHHELD)).toBe(WITHHELD);
});

it("keeps a metadata value stable when XML evidence masks its key", () => {
  const endpoint = "https://service.example.test/";
  const input = { data: xml("password", 'a="endpoint"'), token_endpoint: endpoint };
  const expected = { data: xml("password", `a="${REDACTED}"`), [REDACTED]: endpoint };
  expect(redactJsonValue(input)).toEqual(expected);
  expect(redactJsonValue(expected)).toEqual(expected);
  expect(JSON.parse(redactBody(JSON.stringify(input))!)).toEqual(expected);
  expect(JSON.parse(redactBody(JSON.stringify(expected))!)).toEqual(expected);
});

it("keeps a sibling address beside a withheld XML leaf", () => {
  const data = xml("password", `a="${outer}${fake("user")}:test/pass@${host}`, "");
  const input = { data, next: `${outer}${host}` };
  const expected = { ...input, data: WITHHELD };
  expect(redactJsonValue(input)).toEqual(expected);
  expect(JSON.parse(redactBody(JSON.stringify(input))!)).toEqual(expected);
});

it("keeps an encoded email delimiter in an ordinary query", () => {
  const query = `?email=${encodeURIComponent("help@example.test")}`;
  expect(redactUrl(`${outer}${host}${query}`)).toBe(`${outer}${host}${query}`);
  expect(redactUrl(`${address("sign-in")}${query}`)).toBe(`${outer}${REDACTED}@${host}${query}`);
});

it("masks empty elements in linear work across text, headers and JSON leaves", () => {
  const sample = xml("password", `a="${fake("scale")}>" b='test-note'`);
  const expected = xml("password", `a="${REDACTED}" b='${REDACTED}'`);
  const headers = (n: number, text: string) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`x-note-${i}`, text]));
  const json = (n: number, text: string) => Array<string>(n).fill(text);
  const families = [
    [redactText, (n: number, text: string) => text.repeat(n)],
    [redactHeaders, headers],
    [redactJsonValue, json],
  ] as const;
  const time = (run: () => unknown, wanted: unknown) => {
    return Math.min(...[1, 2, 3].map(() => {
      const start = performance.now();
      const out = run();
      const elapsed = performance.now() - start;
      expect(out).toEqual(wanted);
      return elapsed;
    }));
  };
  for (const [emit, make] of families) {
    const measure = (n: number) => {
      const input = make(n, sample);
      return time(() => (emit as (value: unknown) => unknown)(input), make(n, expected));
    };
    measure(128);
    expect(measure(4_096)).toBeLessThan(Math.max(measure(512), 2) * 28);
  }
  // Exercise cut in the attribute and close/endTag at the two padded boundaries.
  const padding = " ".repeat(64);
  const paired = xml("password", `a="test: ${padding}>${padding}value"${padding}`, `></password${padding}>`);
  const scan = (n: number) => {
    const input = paired.repeat(n);
    return time(() => emptyElementAttributes(input, (name) => name === "password").length, n);
  };
  scan(128);
  expect(scan(4_096)).toBeLessThan(Math.max(scan(512), 2) * 28);
}, 30_000);
