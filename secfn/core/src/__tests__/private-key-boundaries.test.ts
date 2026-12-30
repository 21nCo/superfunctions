import { describe, expect, it } from "vitest";
import { DEFAULT_MARKER, redactText } from "../redaction/index.js";
import { BEGIN_KEY, END_KEY } from "../redaction/__tests__/pem-fixtures.js";
import { redactPrivateKeyBlocks } from "../scanner/utils.js";

const header = (name: string) => BEGIN_KEY.replace("BEGIN ", `BEGIN ${name} `);
const footer = (name: string) => END_KEY.replace("END ", `END ${name} `);
const longName = "EXAMPLE ".repeat(9).trimEnd();
const safeSuffix = "safe-after-keys";

describe.each([
  { surface: "shared redactor", redact: redactText, marker: DEFAULT_MARKER, keepTextAfterCoveringFooter: false },
  { surface: "scanner", redact: redactPrivateKeyBlocks, marker: "[redacted]", keepTextAfterCoveringFooter: true },
])("$surface private-key boundaries", ({ redact, marker, keepTextAfterCoveringFooter }) => {
  const masked = (count: number, separator: string) => separator === "\n"
    ? Array<string>(count).fill(marker).join(separator)
    : marker;

  describe.each([
    { lineBreak: "literal", separator: "\n" },
    { lineBreak: "escaped", separator: "\\n" },
  ])("with $lineBreak line breaks", ({ separator }) => {
    const adjacent = [
      header("RSA"), "test-first-body", footer("RSA").slice(0, -5) + header("EC"), "test-second-body",
    ];

    it("masks both blocks when a footer shares dashes with the next header", () => {
      const input = [...adjacent, footer("EC"), safeSuffix].join(separator);
      expect(redact(input)).toBe(masked(5, separator) + separator + safeSuffix);
    });

    it("masks through end of input when the second footer is missing", () => {
      expect(redact([...adjacent, "test-second-body-tail"].join(separator))).toBe(masked(5, separator));
    });

    it.each([
      { width: "standard", name: "X".repeat(63) },
      { width: "long", name: "X".repeat(64) },
    ])("handles a truncated standard key inside a closed $width label", ({ name }) => {
      const block = [header(name), header("RSA"), "test-inner-body", footer(name)];
      const tail = "test-trailing-text";
      const expected = keepTextAfterCoveringFooter
        ? masked(block.length, separator) + separator + tail
        : masked(block.length + 1, separator);
      expect(redact([...block, tail].join(separator))).toBe(expected);
    });

    it.each([
      { order: "crossing with a distinct label", start: [header("EC"), footer("RSA")], truncated: "OPENSSH" },
      { order: "crossing with a repeated label", start: [header("EC"), footer("RSA")], truncated: "RSA" },
      { order: "sharing a footer's dashes", start: [footer("RSA").slice(0, -5) + header("EC")], truncated: "OPENSSH" },
    ])("handles a truncated standard key after the first footer ($order)", ({ start, truncated }) => {
      const block = [header("RSA"), "test-first-body", ...start, header(truncated), "test-inner-body", footer("EC")];
      const tail = "test-truncated-body-tail";
      const expected = keepTextAfterCoveringFooter
        ? masked(block.length, separator) + separator + tail
        : masked(block.length + 1, separator);
      expect(redact([...block, tail].join(separator))).toBe(expected);
    });

    it.each([
      {
        layout: "a crossing standard block",
        starts: [header("RSA"), header("EC")],
        boundary: footer("RSA").slice(0, -5),
        truncated: "OPENSSH",
        laterFooter: footer("EC"),
      },
      {
        layout: "an enclosing long-label block",
        starts: [header(longName), header("RSA")],
        boundary: footer("RSA").slice(0, -5),
        truncated: "EC",
        laterFooter: footer(longName),
      },
      {
        layout: "a crossing standard block and a partial dash overlap",
        starts: [header("RSA"), header("EC")],
        boundary: footer("RSA").slice(0, -1),
        truncated: "OPENSSH",
        laterFooter: footer("EC"),
      },
    ])("masks a truncated header on a completed footer's dashes with $layout", ({ starts, boundary, truncated, laterFooter }) => {
      const lines = [
        ...starts, "test-first-body", boundary + header(truncated),
        "test-truncated-body", laterFooter, "test-truncated-body-tail",
      ];
      expect(redact(lines.join(separator))).toBe(masked(lines.length, separator));
    });

    it.each([
      {
        order: "two nested footers share dashes",
        armor: [header("RSA"), "test-nested-body", footer("RSA").slice(0, -5) + footer("RSA")],
      },
      {
        order: "an unmatched footer shares dashes with the matching footer",
        armor: ["test-first-body", footer("EC").slice(0, -5) + footer("RSA")],
      },
      {
        order: "a different-label header shares dashes with the first matching footer",
        armor: [header("EC").slice(0, -5) + footer("RSA"), header("OPENSSH"), "test-inner-body", footer("RSA")],
      },
      {
        order: "a same-label header shares dashes with an inner footer",
        armor: [
          header("RSA"), footer("RSA").slice(0, -5) + header("RSA"), footer("RSA"),
          header("OPENSSH"), "test-inner-body", footer("RSA"),
        ],
      },
    ])("preserves truncation coverage when $order", ({ armor }) => {
      const block = [header("RSA"), ...armor];
      const tail = "test-truncated-body-tail";
      const expected = keepTextAfterCoveringFooter
        ? masked(block.length, separator) + separator + tail
        : masked(block.length + 1, separator);
      expect(redact([...block, tail].join(separator))).toBe(expected);
    });

    it("masks adjacent same-label blocks when a top-level footer shares the next header's dashes", () => {
      const blocks = [
        header("RSA"), "test-first-body", footer("RSA").slice(0, -5) + header("RSA"), "test-second-body", footer("RSA"),
      ];
      expect(redact([...blocks, safeSuffix].join(separator))).toBe(masked(blocks.length, separator) + separator + safeSuffix);
    });

    it.each([
      { order: "nested EC headers inside a completed RSA block", enclosing: "RSA", nested: "EC", crosses: true },
      { order: "nested RSA headers inside a completed EC block", enclosing: "EC", nested: "RSA", crosses: true },
      { order: "a complete RSA block after a covered RSA header", enclosing: "EC", nested: "RSA", crosses: false },
    ])("masks a shared-dash truncated header after $order", ({ enclosing, nested, crosses }) => {
      const boundaries = crosses
        ? [header(nested), footer(enclosing)]
        : [footer(enclosing), header(nested)];
      const lines = [
        header(enclosing), header(nested), ...boundaries, "test-nested-body",
        footer(nested).slice(0, -5) + header(nested), "test-truncated-body-tail",
      ];
      const expected = !crosses && keepTextAfterCoveringFooter && separator === "\\n"
        ? [marker, marker].join(separator)
        : masked(lines.length, separator);
      expect(redact(lines.join(separator))).toBe(expected);
    });

    it("masks a truncated key after a block whose repeated header shares a completed footer's dashes", () => {
      const lines = [
        header("RSA"), "test-first-body", footer("RSA").slice(0, -5) + header("EC").slice(0, -5) + header("EC"),
        header("OPENSSH"), "test-inner-body", footer("EC"),
        header("DSA"), "test-truncated-body", footer("OPENSSH"), "test-truncated-body-tail",
      ];
      expect(redact(lines.join(separator))).toBe(masked(lines.length, separator));
    });

    it("masks through end of input when an earlier header stays open and a newer one is covered", () => {
      const lines = [
        header("RSA"), header("EC"), header("RSA"), header("RSA"), footer("EC"),
        footer("RSA").slice(0, -5) + header("RSA"), footer("RSA"), footer("RSA"),
      ];
      expect(redact([...lines, "test-open-body-tail"].join(separator))).toBe(masked(lines.length + 1, separator));
    });

    it.each([
      { order: "long then standard", names: [longName, "RSA"] },
      { order: "standard then long", names: ["RSA", longName] },
      { order: "RSA then EC", names: ["RSA", "EC"] },
      { order: "EC then RSA", names: ["EC", "RSA"] },
      { order: "three standard", names: ["RSA", "EC", "OPENSSH"] },
      { order: "three with a long one", names: ["RSA", longName, "EC"] },
    ])("masks crossing blocks through their own footers ($order)", ({ names }) => {
      const starts = names.flatMap((name, index) => [header(name), `test-key-start-${index}`]);
      const ends = names.flatMap((name, index) => [`test-key-tail-${index}`, footer(name)]);
      expect(redact([...starts, ...ends, safeSuffix].join(separator))).toBe(
        masked(starts.length + ends.length, separator) + separator + safeSuffix,
      );
    });
  });
});
