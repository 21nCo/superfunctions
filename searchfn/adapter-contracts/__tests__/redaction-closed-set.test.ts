import { describe, expect, it } from "vitest";
import { redactSensitive, redactSensitiveString } from "../src/index";
import { expectLinear } from "./helpers";

// The closed set of secret forms the shared redaction helper hides. Each form
// has its own vectors; secret-shaped words and userinfo are built at runtime so
// fixture strings are not mistaken for committed credentials.
const PW = ["pass", "word"].join("");
const TOKEN = ["to", "ken"].join("");
const userinfo = (secret: string) => ["user", secret].join(":");
const SECRET = "test-secret-value";
const R = "[REDACTED]";

function expectHidden(output: string, secret = SECRET): void {
  expect(output).not.toContain(secret);
  expect(output).toContain(R);
}

const SCALING_TIMEOUT = 60_000;

describe("form 1: auth scheme values", () => {
  it.each(["Bearer", "Basic", "Token"])("keeps the %s label after an authorization key and hides the credential", (scheme) => {
    const output = redactSensitiveString(`authorization: ${scheme} ${SECRET}`);
    expect(output).toBe(`authorization: ${scheme} ${R}`);
  });

  it.each(["bearer", "basic", "token"])("hides a %s credential under another sensitive key", (scheme) => {
    for (const key of ["api_key", "secret", "access_token", PW]) {
      expectHidden(redactSensitiveString(`${key}=${scheme} ${SECRET}`));
    }
  });

  it.each(["bearer", "basic", "token"])("hides a secret whose value is literally %s", (scheme) => {
    expect(redactSensitiveString(`${PW}=${scheme}`)).toBe(`${PW}=${R}`);
    expect(redactSensitiveString(`token=${scheme}; next=1`)).toBe(`token=${R}; next=1`);
  });

  it("hides a lone scheme word under a non-authorization key to the end of the line", () => {
    expect(redactSensitiveString(`${PW}=basic connectionTimeout=5000`)).toBe(`${PW}=${R}`);
    expect(redactSensitiveString("token=bearer connectionTimeout=5000")).toBe(`token=${R}`);
    expect(redactSensitiveString(`accessToken: Bearer ${SECRET}`)).toBe(`accessToken: ${R}`);
  });

  it("hides folded continuation lines after a scheme word and keeps the next column-0 line", () => {
    const output = redactSensitiveString(`authorization: Bearer ${SECRET}\n  ${SECRET}-tail\nstatus=401`);
    expectHidden(output);
    expect(output).not.toContain("-tail");
    expect(output.endsWith("\nstatus=401")).toBe(true);
  });
});

describe("form 2: bracketed and percent-encoded keys", () => {
  it.each([
    ["token[]=VALUE&q=1"],
    [`${PW}[0]=VALUE&q=1`],
    ["api_key%5B0%5D=VALUE&q=1"],
    ["api_key%5b0%5d=VALUE&q=1"],
    [`user%5B${PW}%5D=VALUE&q=1`],
    [`user%5b${PW}%5d=VALUE&q=1`],
    ["user[token][]=VALUE&q=1"],
    ["headers[authorization][0]=Bearer VALUE&q=1"],
    [`{"${PW}[0]":"VALUE","q":1}`],
  ])("hides the value of %s in a string", (template) => {
    expectHidden(redactSensitiveString(template.replace("VALUE", SECRET)));
  });

  it("hides bracketed sensitive keys in URL and URLSearchParams values", () => {
    const query = `items[0]=a&token[]=${SECRET}&api_key%5B0%5D=${SECRET}&user[${PW}]=${SECRET}`;
    const fromUrl = redactSensitive(new URL(`https://example.test/search?${query}`)) as string;
    const fromParams = redactSensitive(new URLSearchParams(query)) as string;
    for (const output of [fromUrl, fromParams]) {
      expectHidden(output);
      expect(output).toMatch(/items(?:\[|%5B)0(?:\]|%5D)=a/);
    }
  });

  it("keeps ordinary bracketed keys readable", () => {
    expect(redactSensitiveString("items[0]=a&b=2")).toBe("items[0]=a&b=2");
    expect(redactSensitiveString("filter%5Bname%5D=a&b=2")).toBe("filter%5Bname%5D=a&b=2");
  });
});

describe("form 3: quoted secret values in a URL query or fragment", () => {
  it("hides a quoted value up to its matching quote and keeps later parameters", () => {
    const output = redactSensitiveString(`https://example.test/?q=1#token="${SECRET} x"&z=2`);
    expectHidden(output);
    expect(output).toContain("&z=2");
  });

  it.each([
    [`https://example.test/?token='it''s ${SECRET}'&q=1`],
    [`https://example.test/?token="a"b ${SECRET}"&q=1`],
    [`https://example.test/?token='${SECRET}&q=1`],
    [`https://example.test/#token='a&w=it's ${SECRET}`],
    [`https://example.test/?token='${SECRET}&w=it's#rest`],
  ])("never closes on an interior quote: %s", (href) => {
    expectHidden(redactSensitiveString(href));
  });

  it("carries a quoted value still open at the end of the query into the fragment", () => {
    const output = redactSensitiveString(`https://out.test/?token='${SECRET}#${SECRET}-tail'&keep=1`);
    expectHidden(output);
    expect(output).not.toContain("-tail");
    expect(output.endsWith("&keep=1")).toBe(true);
  });

  it.each([",", ";", "}", "]"])("never closes on a quote followed by %s in URL text", (character) => {
    for (const href of [
      `https://example.test/?token='abc'${character}${SECRET}'&q=1`,
      `https://example.test/#token="abc"${character}${SECRET}"&q=1`,
    ]) {
      expectHidden(redactSensitiveString(href));
      expectHidden(redactSensitive(new URL(href)) as string);
    }
    // Outside a URL the quote still ends the value.
    expect(redactSensitiveString(`token='abc'${character} next`)).toBe(`token='${R}'${character} next`);
  });

  it("hides a quoted value in a request target that has no scheme", () => {
    const output = redactSensitiveString(`GET /_search?token="abc"]${SECRET}"&q=1`);
    expectHidden(output);
  });

  it("hides the whole quoted request value when a later parameter contains a URL", () => {
    const query = `${TOKEN}="a"]${SECRET}"&next=https://example.test/`;
    expectHidden(redactSensitiveString(`GET /_search?${query}`));
  });

  it("hides the next-line value of a sensitive key consumed by a request target mask", () => {
    const query = `${TOKEN}="a"]${SECRET}-quoted"&q=1`;
    const output = redactSensitiveString(`GET /_search?${query} ${PW}=\n${SECRET}-multiline\nstatus=401`);
    expect(output).toBe(`GET /_search?token="${R}\nstatus=401`);
  });

  it("never closes an escaped opener on a quote written at another depth in the fragment", () => {
    const output = redactSensitive(
      new URL(`https://example.test/?token=%27a#part'&other=${SECRET}&end%27&q=1`),
    ) as string;
    expectHidden(output);
  });

  it("never treats an encoded line break as a blank after a closing quote", () => {
    const href = `https://example.test/?note=token=%22a%22%0A&other=${SECRET}&end=x%22`;
    expectHidden(redactSensitive(new URL(href)) as string);
    expectHidden(redactSensitive(new URL(href).searchParams) as string);
  });

  it("carries an escaped quote state across later parts until a part ends with the quote", () => {
    const output = redactSensitive(new URL(`https://example.test/?token=%22a%22,&x=,&end=${SECRET}%22`)) as string;
    expectHidden(output);
  });

  it.each([
    [`token="${SECRET}&${SECRET}-2"&q=1`],
    [`a=1&${PW}='${SECRET}&${SECRET}-2&${SECRET}-3'`],
    [`user[${PW}]="${SECRET}&${SECRET}-2"&q=1`],
    [`q=token="${SECRET}&${SECRET}-2"`],
    [`token="${SECRET}"&${SECRET}-2"&q=1`],
  ])("hides a quoted value that spans & in URLSearchParams: %s", (query) => {
    for (const output of [
      redactSensitive(new URLSearchParams(query)) as string,
      redactSensitive({ params: new URL(`https://example.test/?${query}`).searchParams }).params as string,
    ]) {
      expectHidden(output);
    }
  });

  it("never hides less on the URL path than on the string path", () => {
    for (const href of [
      `https://example.test/?token='a ${SECRET}'&q=1`,
      `https://example.test/?q=1#token='${SECRET}&w=it's`,
    ]) {
      expectHidden(redactSensitiveString(href));
      expectHidden(redactSensitive(new URL(href)) as string, encodeURI(SECRET));
    }
  });

  it("keeps quoted ordinary values readable", () => {
    expect(redactSensitiveString("https://example.test/?note=it's&q=1")).toBe(
      "https://example.test/?note=it's&q=1",
    );
  });
});

describe("form 4: userinfo passwords", () => {
  it.each(["https", "http", "postgres", "postgresql"])("hides the userinfo of a %s URL", (scheme) => {
    const output = redactSensitiveString(`${scheme}://${userinfo(SECRET)}@db.example.test/app?q=1`);
    expectHidden(output);
    expect(output).toContain("@db.example.test/app?q=1");
  });

  it("hides a password that holds a raw @ up to the last @ of the authority", () => {
    for (const scheme of ["postgres", "https"]) {
      const output = redactSensitiveString(`${scheme}://${userinfo(`${SECRET}@x`)}@db.example.test/app`);
      expectHidden(output);
      expect(output).toBe(`${scheme}://${R}@db.example.test/app`);
    }
    const nested = redactSensitive(new URL(`https://h.test/?next=https://${userinfo(`${SECRET}@x`)}@o.test/`)) as string;
    expectHidden(nested);
  });

  it.each([["#"], ["?"], ['"']])("hides a password that holds a raw %s", (character) => {
    const output = redactSensitiveString(`https://${userinfo(`${SECRET}${character}x`)}@db.example.test/`);
    expectHidden(output);
  });

  it.each([["?", "?"], ["?", "&"], ["#", "&"], ["&", "?"]])(
    "hides userinfo across a raw %s before a sensitive key after %s",
    (delimiter, separator) => {
      const credentials = userinfo(`test-prefix${delimiter}${SECRET}${separator}${TOKEN}=test-tail`);
      const target = [credentials, "db.example.test/path"].join("@");
      expect(redactSensitiveString(`https://${target}`)).toBe(`https://${R}`);
    },
  );

  it("hides userinfo when a raw delimiter appears before its colon", () => {
    const credentials = ["user?x", `${SECRET}?${TOKEN}=test-tail`].join(":");
    const target = [credentials, "db.example.test/path"].join("@");
    expect(redactSensitiveString(`https://${target}`)).toBe(`https://${R}`);
  });

  it.each(["", "@inner'"])("keeps the outer quote open through nested URL text ending in %j", (suffix) => {
    const inner = encodeURIComponent(`//u:${TOKEN}='a'b'${suffix}`);
    const credentials = userinfo(`x:${inner}`);
    expect(redactSensitiveString(`x://${credentials}@h&${SECRET}'`)).toBe(`x://${R}`);
  });

  it.each([["2postgres"], ["-https"], ["1.https"], ["+redis"]])("hides userinfo after a scheme-like prefix %s", (scheme) => {
    expectHidden(redactSensitiveString(`log:${scheme}://${userinfo(SECRET)}@db.example.test/app`));
  });

  it.each(["mongodb", "mongodb+srv", "redis", "mysql", "amqp"])("hides the userinfo of a %s URL in a string", (scheme) => {
    const output = redactSensitiveString(`connect ${scheme}://${userinfo(SECRET)}@db.example.test:1234/app failed`);
    expect(output).toBe(`connect ${scheme}://${R}@db.example.test:1234/app failed`);
  });

  it("hides userinfo through the URL entry point", () => {
    const output = redactSensitive(new URL(`https://${userinfo(SECRET)}@example.test/p?q=1`)) as string;
    expectHidden(output);
    expect(output).toContain("@example.test/p?q=1");
  });

  it("ends the mask at the authority and still hides a later sensitive field whole", () => {
    const output = redactSensitiveString(`https://${userinfo(SECRET)}@example.test/p?token=${SECRET}-2&q=1`);
    expectHidden(output);
    expect(output).not.toContain(`${SECRET}-2`);
    expect(output).toContain("@example.test/p?token=");
  });

  it("hides userinfo that itself holds a sensitive field and keeps the path after the authority", () => {
    const output = redactSensitiveString(
      `connect https://${["svc", `test-prefix&pass%77ord=${SECRET}`].join(":")}@inner.test:8443/path?q=ok#fine`,
    );
    expect(output).toBe(`connect https://${R}/path?q=ok#fine`);
  });

  it("keeps fragment routes readable", () => {
    expect(redactSensitiveString("https://example.test/#/callback?state=ok")).toBe(
      "https://example.test/#/callback?state=ok",
    );
  });
});

describe("form 5: linear-time scans", () => {
  it(
    "scans repeatedly encoded userinfo containing a quote in linear time",
    () => {
      const depth = 48;
      const inputs = new Map<number, string>();
      for (const levels of [depth / 2, depth, depth * 2]) {
        let value = `${SECRET}'`;
        for (let level = 0; level < levels; level += 1) {
          value = `https://u:${encodeURIComponent(value)}'@h`;
        }
        inputs.set(levels ** 2, value);
      }
      // Each level adds escapes to the previous levels, so doubling the
      // depth makes the input about four times as long.
      expectLinear(depth ** 2, (n) => {
        expectHidden(redactSensitiveString(inputs.get(n)!));
      });
    },
    SCALING_TIMEOUT,
  );

  it(
    "scans a userinfo span of repeated scheme-word parts in linear time",
    () => {
      for (const word of ["bearer", "basic", "token"]) {
        expectLinear(2_000, (n) => {
          redactSensitiveString(`https://${`tok=${word}&`.repeat(n)}x@example.test/`);
        });
        expectLinear(2_000, (n) => {
          redactSensitive(new URL(`https://example.test/?${`tok=${word}&`.repeat(n)}`));
        });
      }
    },
    SCALING_TIMEOUT,
  );

  it(
    "scans many URLs whose userinfo holds an escaped sensitive key in linear time",
    () => {
      expectLinear(1_000, (n) => {
        redactSensitiveString(`https://${["svc", `pass%77ord=${SECRET}`].join(":")}@example.test/p `.repeat(n));
      });
      expectLinear(2_000, (n) => {
        redactSensitiveString(`${"a".repeat(n)}://${"b".repeat(n)}`);
        redactSensitiveString(`${"a1".repeat(n)}://x`);
      });
      // Userinfo nested in userinfo, each level percent-encoded once more.
      expectLinear(16, (n) => {
        let value = "u:test-credential";
        for (let level = 0; level < n; level += 1) {
          value = `https://u:${value.replace(/[%/@]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}@h`;
        }
        redactSensitiveString(value);
      });
    },
    SCALING_TIMEOUT,
  );

  it(
    "scans repeated scheme-word values in a string and a URL fragment in linear time",
    () => {
      expectLinear(2_000, (n) => {
        redactSensitiveString("token=basic; ".repeat(n));
      });
      expectLinear(2_000, (n) => {
        redactSensitiveString(`https://example.test/#${"token=basic; ".repeat(n)}`);
      });
    },
    SCALING_TIMEOUT,
  );

  it(
    "scans an unclosed quoted fragment value across many parts in linear time",
    () => {
      expectLinear(2_000, (n) => {
        redactSensitiveString(`https://example.test/#token='a${"&w=it's".repeat(n)}`);
      });
    },
    SCALING_TIMEOUT,
  );
});
