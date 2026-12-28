import { expect, it } from "vitest";
import { redactSensitive, redactSensitiveString } from "../src/redaction";
import { expectLinear } from "./helpers";

const key = ["to", "ken"].join("");
const sample = "test-private-value";
const nextLine = "\nstatus=ok";
const userinfo = ["test-user", "test-password"].join(":");

it.each([",", ";", "}", "]"])(
  "keeps a quoted URL value masked after an interior quote followed by %s",
  (punctuation) => {
    const input = `https://example.test:8443?${key}="start"${punctuation}part@host ${sample}"`;
    expect(redactSensitiveString(input + nextLine)).toBe(`https://[REDACTED]${nextLine}`);
  },
);

it("keeps URL quote handling for a key following a masked fragment prefix", () => {
  const input = `https://example.test:8443#${key}=part@host,secret="start"]tail ${sample}"`;
  expect(redactSensitiveString(input + nextLine)).toBe(`https://[REDACTED]${nextLine}`);
});

it("keeps URL quote handling when extending the mask consumes the query opener", () => {
  const input = `https://user:mixed&${key}=part@host/path?q=1,secret="start"]tail ${sample}"`;
  expect(redactSensitiveString(input + nextLine)).toBe(`https://[REDACTED],secret="[REDACTED]${nextLine}`);
});

it.each(["?", "#"])("keeps URL quote handling after an empty key in a masked %s component", (opener) => {
  const input = `https://example.test:8443${opener}${key}=part@host&password=,secret="start"]${sample}"`;
  expect(redactSensitiveString(input + nextLine)).toBe(`https://[REDACTED]${nextLine}`);
});

it.each([
  ["authority", `https://user:${key}='start@host\r${sample}'`, ""],
  ["query", `https://example.test:8443?${key}="start@host\r${sample}"`, '"'],
])("masks a quoted %s value through a bare carriage return", (_part, input, closing) => {
  expect(redactSensitiveString(input + nextLine)).toBe(`https://[REDACTED]${closing}${nextLine}`);
});

it.each(["?", "#"])("masks later sensitive parameter names in a parsed URL's %s component", (opener) => {
  const url = new URL(`redis://example.test:6379${opener}${key}=part@host,x&secretAccessKey=${sample}&q=1`);
  expect(redactSensitive(url)).toContain("secretAccessKey=[REDACTED]&q=1");
});

it.each([
  [
    "escaped outer quote",
    `https://example.test/?${key}="redis://${userinfo}?password=x,@host\\" ${sample}"`,
    `https://example.test/?${key}="[REDACTED]"`,
  ],
  [
    "separate quoted fields",
    `password="https://example.test:8443?${key}=part@host" secret="]${sample}"`,
    'password="[REDACTED]" secret="[REDACTED]"',
  ],
  [
    "an authority mask that extends into the URL query",
    `password="https://user:${key}=part@host?q=1,secret=x" secret="]${sample}"`,
    'password="[REDACTED]" secret="[REDACTED]"',
  ],
  [
    "an authority mask that extends into the URL fragment",
    `password="https://user:${key}=part@host#q=1;secret=x" secret="]${sample}"`,
    'password="[REDACTED]" secret="[REDACTED]"',
  ],
  ["interior quotes", `secret="https://example.test:8443?${key}="part@host" more" ${sample}"`, 'secret="[REDACTED]'],
])("keeps the original boundary of an enclosing sensitive value with %s", (_form, input, expected) => {
  expect(redactSensitiveString(input + nextLine)).toBe(expected + nextLine);
});

it.each([",", ";"])("hides userinfo behind a mask and keeps a quoted field separate from enclosing plain userinfo split by %s", (delimiter) => {
  const prefix = "https://example.test/?password=";
  const input = `${prefix}redis://${userinfo}?${key}=part${delimiter}test-userinfo-tail@host&secret="start ${sample}"`;
  expect(redactSensitiveString(input + nextLine)).toBe(
    `${prefix}[REDACTED]@host&secret="[REDACTED]"${nextLine}`,
  );
});

it("keeps the next JSON field and an address behind a finished value", () => {
  const input = JSON.stringify({ remote: `https://user:${key}=${sample}@example.test`, authorization: sample });
  expect(redactSensitiveString(input)).toBe('{"remote":"https://[REDACTED],"authorization":"[REDACTED]"}');
  expect(redactSensitiveString(`${key}=${sample}, sent to person@example.test`)).toBe(
    `${key}=[REDACTED], sent to person@example.test`,
  );
});

it.each([
  ["with userinfo that holds another secret", `v://user:${key}="p q",${sample}@h`],
  ["with a secret before a key in userinfo", `redis://${sample}_${key}='p q',x@db.test/0`],
  ["with a raw ? in userinfo", `https://user:x?${sample}${key}=x,@host`],
  ["on folded lines", `bearer\n ${sample}\n\t${sample}`],
])("hides the value of a key at the end of a masked line %s", (_name, value) => {
  const input = `GET /_search?${key}="start"] secret=`;
  for (const blanks of ["", " ".repeat(600)]) {
    for (const lineBreak of ["\n", "\r\n", "\n\n"]) {
      const expected = `GET /_search?${key}="[REDACTED]${nextLine}`;
      expect(redactSensitiveString(input + blanks + lineBreak + value + nextLine)).toBe(expected);
    }
  }
});

it.each([
  ["the same line twice", `GET /_search?${key}="start"] secret=`],
  ["a folded line", ` /_search?${key}="start"] secret=`],
  ["a line that names a scheme", `foo authorization: Digest a, ${key}=`],
])("hides the value behind two masked lines in a row, the second one %s", (_name, second) => {
  const first = `GET /_search?${key}="start"] secret=`;
  for (const lines of [[second], [second, second], [first, second], [second, first]]) {
    const output = redactSensitiveString(`${[first, ...lines].join("\n")}\n${sample}${nextLine}`);
    expect(output).not.toContain(sample);
    expect(output.endsWith(nextLine)).toBe(true);
  }
});

it("reads a very long run of plain text without whitespace", () => {
  const text = `failed: ${"a".repeat(10_000_000)}${nextLine}`;
  expect(redactSensitiveString(text) === text).toBe(true);
}, 30_000);

it("reads a very long run of line marks without whitespace", () => {
  expect(redactSensitiveString(`failed: ${"\uFDD0".repeat(3_000_000)}`)).toBe("failed: ");
}, 30_000);

it("replaces text nested too deeply whole", () => {
  let value = `${key}=${sample}`;
  for (let level = 0; level < 6; level += 1) value = `https://u:${key}='${encodeURIComponent(value)}'@h`;
  expect(redactSensitiveString(`failed for ${value}`)).toBe("[REDACTED]");
});

it("scans repeated masked authorities and masks in linear time", () => {
  const field = `x://u:${key}=a@h,`;
  expectLinearOutput((count) => field.repeat(count) + nextLine, (count) => "x://[REDACTED],".repeat(count) + nextLine);
}, 30_000);

it.each([
  ["a folded value", "authorization=\n", ""],
  ["a scheme word", `${key}=\n bearer\n`, "\n"],
  ["a carriage return", "secret=\r", ""],
])("scans masked lines that end with a key and %s in linear time", (_name, end, rest) => {
  expectLinearOutput((count) => ` /?${key}="start"],${end}`.repeat(count), ` /?${key}="[REDACTED]${rest}`);
}, 30_000);

it("scans repeated masked lines that end with a key in linear time", () => {
  expectLinearOutput((count) => `GET /?${key}="start"],secret=\n`.repeat(count), `GET /?${key}="[REDACTED]`);
}, 30_000);

function expectLinearOutput(inputAtSize: (count: number) => string, expected: string | ((count: number) => string)): void {
  expectLinear(3_000, (count) => {
    expect(redactSensitiveString(inputAtSize(count))).toBe(typeof expected === "string" ? expected : expected(count));
  });
}

it.each(["", `\r${sample}`])("scans a masked request-target line ending in %j in linear time", (tail) => {
  const prefix = `GET /_search?${key}="start"]`;
  const field = `&${key}="${sample}`;
  expectLinearOutput((count) => prefix + field.repeat(count) + tail + nextLine, `GET /_search?${key}="[REDACTED]${nextLine}`);
}, 30_000);

it("scans scheme-like plain values in comma-terminated userinfo in linear time", () => {
  const field = `&${key}=basically`;
  expectLinearOutput(
    (count) => `https://example.test:8443?${key}=basically${field.repeat(count)}@host,status=ok${nextLine}`,
    `https://[REDACTED],status=ok${nextLine}`,
  );
}, 30_000);
