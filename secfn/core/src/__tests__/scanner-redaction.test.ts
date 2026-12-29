import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { redactSecrets } from "../index.js";
import * as matcher from "../redaction/matcher.js";
import { MAX_REGISTRY_CHARS } from "../redaction/registry.js";
import { formatFindingsJson, formatFindingsSarif, formatFindingsTable } from "../scanner/reporters.js";
import { PatternSecurityRule } from "../scanner/rules.js";
import { createSecurityScanner } from "../scanner/scanner.js";
import { fingerprintFinding, redactPrivateKeyBlocks } from "../scanner/utils.js";
import type { SecurityFinding, SecurityRule, SecurityRuleContext } from "../types.js";

const target = { path: "example.txt" };
const rejected = "a".repeat(24);
const accepted = "test-abcdefghijklmnopqrstuvwxyz";

function patternConfig(pattern: RegExp, entropy = 3.5) {
  return {
    id: "test.pattern",
    name: "Example pattern",
    description: "Example pattern matched",
    severity: "high" as const,
    pattern,
    entropy,
  };
}

function patternRule(pattern: RegExp, entropy = 3.5) {
  return new PatternSecurityRule(patternConfig(pattern, entropy));
}

function scannerFor(...rules: SecurityRule[]) {
  return createSecurityScanner({ rulePacks: [{ id: "test", name: "Example rules", rules }] });
}

describe("scanner context redaction", () => {
  it("masks rejected matches and their echoes in every context without changing the findings", () => {
    const content = [
      `safe-before ${rejected}`,
      `token=${rejected} safe-neighbor`,
      `token=${accepted}`,
      `token=${accepted.toUpperCase()}`,
      `safe-after ${rejected}`,
    ].join("\n");
    const findings = createSecurityScanner().scanContent(content, target);
    expect(findings.map(({ ruleId, line, column, match, fingerprint }) => ({ ruleId, line, column, match, fingerprint })))
      .toEqual([accepted, accepted.toUpperCase()].map((value, index) => ({
        ruleId: "secret.generic_api_key", line: index + 3, column: 1, match: value,
        fingerprint: fingerprintFinding({ ruleId: "secret.generic_api_key", file: target.path, line: index + 3, column: 1, value }),
      })));
    for (const finding of findings) {
      expect(finding.context).not.toContain(rejected);
      expect(finding.context).not.toContain("token=");
      expect(finding.context).toContain("safe-neighbor");
      expect(finding.context).toContain("safe-after [redacted]");
    }
    for (const format of [formatFindingsTable, formatFindingsJson, formatFindingsSarif]) {
      expect(format(findings)).not.toContain(rejected);
    }
  });

  it.each(["test123", "test1234"])("redacts the whole match and respects the echo length for %s", (value) => {
    const scanner = scannerFor(patternRule(/check=([a-z0-9-]+)/g));
    const findings = scanner.scanContent(`check=${value}\ncheck=${accepted}\necho(${value})`, target);
    expect(findings).toHaveLength(1);
    expect(findings[0].context).toBe(`[redacted]\n[redacted]\necho(${value.length < 8 ? value : "[redacted]"})`);
  });

  it("leaves an unrelated echo of a short captured value that passed the entropy filter", () => {
    const scanner = scannerFor(patternRule(/check=([a-z]+)/g, 1));
    const findings = scanner.scanContent("check=test\necho(test)", target);
    expect(findings).toHaveLength(1);
    expect(findings[0].context).toBe("[redacted]\necho(test)");
  });

  it.each([
    { pattern: /check=(?=([a-z]+))/g, content: "check=test", expected: "[redacted]" },
    { pattern: /(?<=([a-z]+) safe )check/g, content: "test safe check", expected: "[redacted] safe [redacted]" },
  ])("masks the short capture of $pattern at its location and keeps unrelated echoes", ({ pattern, content, expected }) => {
    const scanner = scannerFor(patternRule(pattern, 1));
    const findings = scanner.scanContent(`${content}\necho(test)`, target);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ match: "test", context: `${expected}\necho(test)` });
  });

  it("accepts finding objects in the public redactSecrets helper", () => {
    const content = "check=test\necho(test)";
    const findings = scannerFor(patternRule(/check=([a-z]+)/g, 1)).scanContent(content, target);
    expect(redactSecrets(content, findings)).toBe("check=[redacted]\necho([redacted])");
  });

  it("redacts overlapping echoes even when the source matches are outside the window", () => {
    const first = "test-abcd";
    const second = "abcd-test";
    const scanner = scannerFor(patternRule(/check=([a-z-]+)/g));
    const content = [`check=${first} check=${second}`, "", "", `check=${accepted}`, "test-abcd-test"].join("\n");
    const findings = scanner.scanContent(content, target);
    expect(findings).toHaveLength(1);
    expect(findings[0].context).toBe("\n\n[redacted]\n[redacted]");
  });

  it("preserves evaluate-only rules and masks their reported matches", () => {
    const value = "test-legacy-value";
    const rule: SecurityRule = {
      id: "legacy", name: "Legacy", description: "Legacy rule matched", severity: "high",
      evaluate: () => [{
        id: "test-finding", ruleId: "legacy", ruleName: "Legacy", severity: "high", message: "Legacy rule matched",
        file: target.path, line: 1, column: 1, match: value, context: value, fingerprint: "test-fingerprint",
      }],
    };
    const scanner = scannerFor(rule);
    expect(scanner.scanContent(`${value}\necho ${value}`, target)[0]).toMatchObject({
      match: value, fingerprint: "test-fingerprint", context: "[redacted]\necho [redacted]",
    });
  });

  it.each(["test-unmatched-value", "short"])("masks %s reported by a rule with an inherited raw matcher", (value) => {
    class CustomRule extends PatternSecurityRule {
      override evaluate(input: SecurityRuleContext): SecurityFinding[] {
        const [finding] = super.evaluate(input);
        return [finding, { ...finding, line: 2, match: value, context: value }];
      }
    }
    const scanner = scannerFor(new CustomRule(patternConfig(/check=([a-z-]+)/g, 1)));
    const findings = scanner.scanContent(`check=short\n${value}\necho ${value}`, target);
    expect(findings).toHaveLength(2);
    for (const finding of findings) {
      expect(finding.context).toBe("[redacted]\n[redacted]\necho [redacted]");
    }
  });

  it.each([
    { size: MAX_REGISTRY_CHARS + 1, count: 1 },
    { size: MAX_REGISTRY_CHARS / 2, count: 2 },
  ])("masks $count large values and their echoes within matcher capacity", ({ size, count }) => {
    const buildAutomaton = matcher.buildAutomaton;
    const bounded = vi.spyOn(matcher, "buildAutomaton").mockImplementation((values) => {
      let chars = 0;
      for (const value of values.keys()) chars += value.length;
      if (chars > MAX_REGISTRY_CHARS) throw new RangeError("Matcher capacity exceeded");
      return buildAutomaton(values);
    });
    try {
      const values = [accepted, ...Array.from({ length: count }, (_, index) => `test-value-${index}`.padEnd(size, "x"))];
      const captured = values.join("\n");
      const rawMatches = [{ span: [0, captured.length] as [number, number], values }];
      const expected = values.map(() => "[redacted]").join("\n");
      expect(redactSecrets(`${captured}\nsafe\n${captured}`, [], rawMatches)).toBe(`${expected}\nsafe\n${expected}`);
    } finally {
      bounded.mockRestore();
    }
  });

  it("masks a 1 MiB input with many distinct entropy rejections and one finding", () => {
    const entries = Array.from({ length: 20_000 }, (_, index) => `token=${rejected}${index.toString(36)}\n`).join("");
    const tail = `${entries}token=${rejected}\ntoken=${accepted}\necho ${rejected}`;
    const content = " ".repeat(1024 * 1024 - tail.length - 1) + "\n" + tail;
    expect(Buffer.byteLength(content)).toBe(1024 * 1024);
    const findings = createSecurityScanner().scanContent(content, target);
    expect(findings).toHaveLength(1);
    expect(findings[0].context).not.toContain(rejected);
    expect(findings[0].context).toContain("\n[redacted]\n[redacted]\necho [redacted]");
  });
});

const lineBreaks = [{ format: "literal", separator: "\n" }, { format: "escaped", separator: "\\n" }];

describe.each(["RSA PRIVATE KEY", "EC PRIVATE KEY", "OPENSSH PRIVATE KEY", "ENCRYPTED PRIVATE KEY", "PRIVATE KEY", "PGP PRIVATE KEY BLOCK"])(
  "%s masking",
  (label) => {
    it.each(lineBreaks.flatMap((lineBreak) =>
      ["matching", "different", "missing"].map((footer) => ({ ...lineBreak, footer })),
    ))("handles a $footer footer with $format line breaks", ({ separator, footer }) => {
      const wrongLabel = label === "RSA PRIVATE KEY" ? "EC PRIVATE KEY" : "RSA PRIVATE KEY";
      const block = [`-----BEGIN ${label}-----`, "test-key-body-first"];
      if (footer !== "missing") block.push(`-----END ${wrongLabel}-----`, "test-key-body-after-wrong-footer");
      if (footer === "matching") block.push(`-----END ${label}-----`);
      const input = `${block.join(separator)}${separator}safe-after-key`;
      const redacted = redactPrivateKeyBlocks(input);
      const marker = "[redacted]";
      const markerCount = separator === "\n" ? block.length + Number(footer !== "matching") : 1;
      const expectedTail = footer === "matching" ? separator + "safe-after-key" : "";
      expect(redacted).toBe(Array<string>(markerCount).fill(marker).join("\n") + expectedTail);

      const findings = createSecurityScanner().scanContent(`token=${accepted}\n${input}\ntoken=${accepted}`, target);
      expect(findings.filter((finding) => finding.ruleId === "secret.generic_api_key")).toHaveLength(2);
      for (const { context } of findings) {
        expect(context).not.toContain("test-key-body");
        if (footer !== "matching") expect(context).not.toContain("safe-after-key");
      }
    });
  },
);

it("keeps masking private-key armor with a long label", () => {
  const label = `${"EXAMPLE ".repeat(9)}PRIVATE KEY`;
  const input = `-----BEGIN ${label}-----\ntest-key-body\n-----END ${label}-----\nsafe-after-key`;
  expect(redactPrivateKeyBlocks(input)).toBe("[redacted]\n[redacted]\n[redacted]\nsafe-after-key");
});

it.each([
  { nestedLabel: `${"EXAMPLE ".repeat(9)}PRIVATE KEY`, nestedFooter: true },
  { nestedLabel: "RSA PRIVATE KEY", nestedFooter: false },
])("pairs a long-label block around a nested $nestedLabel header", ({ nestedLabel, nestedFooter }) => {
  const label = `${"EXAMPLE ".repeat(9)}PRIVATE KEY`;
  const block = [`-----BEGIN ${label}-----`, `-----BEGIN ${nestedLabel}-----`, "test-inner-key-body"];
  if (nestedFooter) block.push(`-----END ${nestedLabel}-----`);
  block.push("test-outer-key-body", `-----END ${label}-----`);
  const nextLabel = "EC PRIVATE KEY";
  const input = [...block, "safe-between-keys", `-----BEGIN ${nextLabel}-----`, "test-next-key-body",
    `-----END ${nextLabel}-----`, "safe-after-keys"].join("\n");
  expect(redactPrivateKeyBlocks(input)).toBe([
    ...block.map(() => "[redacted]"), "safe-between-keys", "[redacted]", "[redacted]", "[redacted]", "safe-after-keys",
  ].join("\n"));
});

const longPrivateKeyLabel = `${"EXAMPLE ".repeat(9)}PRIVATE KEY`;

it.each([
  { order: "long then standard", first: longPrivateKeyLabel, second: "RSA PRIVATE KEY" },
  { order: "standard then long", first: "RSA PRIVATE KEY", second: longPrivateKeyLabel },
])("masks blocks with shared footer and header dashes ($order)", ({ first, second }) => {
  const input = [
    `-----BEGIN ${first}-----`,
    "test-first-key-body",
    `-----END ${first}-----BEGIN ${second}-----`,
    "test-next-key-body",
    `-----END ${second}-----`,
  ].join("\n");
  expect(redactPrivateKeyBlocks(`${input}\nsafe-after-keys`)).toBe(
    `${Array<string>(5).fill("[redacted]").join("\n")}\nsafe-after-keys`,
  );

  const findings = createSecurityScanner().scanContent(`${input}\ntoken=${accepted}`, target);
  const neighboringFinding = findings.find((finding) => finding.ruleId === "secret.generic_api_key");
  expect(neighboringFinding?.context).toBe("[redacted]\n[redacted]\n[redacted]");
});

const header = (label: string) => `-----BEGIN ${label}-----`;
const footer = (label: string) => `-----END ${label}-----`;
const redactedLines = (count: number) => Array<string>(count).fill("[redacted]");

it.each([
  { order: "long then standard", labels: [longPrivateKeyLabel, "RSA PRIVATE KEY"] },
  { order: "standard then long", labels: ["RSA PRIVATE KEY", longPrivateKeyLabel] },
  { order: "RSA then EC", labels: ["RSA PRIVATE KEY", "EC PRIVATE KEY"] },
  { order: "EC then RSA", labels: ["EC PRIVATE KEY", "RSA PRIVATE KEY"] },
  { order: "three standard", labels: ["RSA PRIVATE KEY", "EC PRIVATE KEY", "OPENSSH PRIVATE KEY"] },
  { order: "three with a long one", labels: ["RSA PRIVATE KEY", longPrivateKeyLabel, "EC PRIVATE KEY"] },
])("masks each crossing block through its own footer ($order)", ({ labels }) => {
  const blocks = [
    ...labels.flatMap((label) => [header(label), "test-key-body"]),
    ...labels.flatMap((label) => ["test-key-body", footer(label)]),
  ];
  expect(redactPrivateKeyBlocks([...blocks, "safe-after-keys"].join("\n"))).toBe(
    [...redactedLines(blocks.length), "safe-after-keys"].join("\n"),
  );

  const content = [...blocks, `token=${accepted}`, "safe-after-keys"].join("\n");
  const findings = createSecurityScanner().scanContent(content, target);
  const neighboringFinding = findings.find((finding) => finding.ruleId === "secret.generic_api_key");
  expect(neighboringFinding?.context).toBe([...redactedLines(3), "safe-after-keys"].join("\n"));
});

describe.each([
  { name: "standard", label: "RSA PRIVATE KEY" },
  { name: "long", label: longPrivateKeyLabel },
])("private-key pairing with a $name label", ({ label }) => {
  it.each([
    { footers: 1, tail: "[redacted]" },
    { footers: 2, tail: "safe-after-keys" },
  ])("masks two headers with the same label and $footers footer(s)", ({ footers, tail }) => {
    const blocks = [header(label), "test-outer-body", header(label), "test-inner-body"];
    for (let count = 0; count < footers; count += 1) blocks.push("test-key-body", footer(label));
    expect(redactPrivateKeyBlocks([...blocks, "safe-after-keys"].join("\n"))).toBe(
      [...redactedLines(blocks.length), tail].join("\n"),
    );
  });

  it.each([
    { ending: "another last word", footerLabel: label.replace(/PRIVATE KEY$/, "B PRIVATE KEY") },
    { ending: "a block suffix", footerLabel: `${label} BLOCK` },
  ])("masks to the end when the footer label has $ending", ({ footerLabel }) => {
    const input = [header(label), "test-key-body", footer(footerLabel), "test-key-body"].join("\n");
    expect(redactPrivateKeyBlocks(input)).toBe(redactedLines(4).join("\n"));
  });

  it("does not close a block with a footer before its header", () => {
    const before = [footer(label), "safe-before-key"];
    const input = [...before, header(label), "test-key-body"].join("\n");
    expect(redactPrivateKeyBlocks(input)).toBe([...before, ...redactedLines(2)].join("\n"));
    expect(redactPrivateKeyBlocks(`${input}\n${footer(label)}\nsafe-after-key`)).toBe(
      [...before, ...redactedLines(3), "safe-after-key"].join("\n"),
    );
  });
});

it.each([
  { labels: "one label", labelAt: () => "RSA PRIVATE KEY" },
  { labels: "alternating labels", labelAt: (index: number) => (index % 2 ? "RSA PRIVATE KEY" : longPrivateKeyLabel) },
  { labels: "distinct labels", labelAt: (index: number) => `EXAMPLE ${index} PRIVATE KEY` },
])("masks 1 MiB of headers without footers ($labels)", ({ labelAt }) => {
  const lines: string[] = [];
  for (let size = 0; size < 1024 * 1024; size += lines[lines.length - 1].length + 1) {
    lines.push(header(labelAt(lines.length)));
  }
  expect(redactPrivateKeyBlocks(lines.join("\n")) === redactedLines(lines.length).join("\n")).toBe(true);
});

describe("directory scanning", () => {
  it("includes dotfiles and dot folders but keeps default exclusions", async () => {
    const root = await mkdtemp(join(tmpdir(), "secfn-scanner-redaction-"));
    try {
      const included = [".env", ".env.local", join(".config", "example.txt")];
      const defaults = ["node_modules", "dist", "build", ".next", "coverage"].map((dir) => join(dir, "example.txt"));
      defaults.push(join("apps", "web", ".next", "example.txt"));
      const gitFiles = [join(".git", "example.txt"), join("nested", ".git", "example.txt")];
      for (const path of [...included, ...defaults, ...gitFiles]) {
        const file = join(root, path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, `token=${accepted}`);
      }
      const scanned = (findings: SecurityFinding[]) =>
        findings.map((finding) => relative(root, finding.file)).sort();
      expect(scanned(await createSecurityScanner().scanDirectory(root))).toEqual(included.sort());
      expect(scanned(await createSecurityScanner({ excludePaths: [] }).scanDirectory(root)))
        .toEqual([...included, ...defaults].sort());
    } finally {
      await rm(root, { recursive: true });
    }
  });
});
