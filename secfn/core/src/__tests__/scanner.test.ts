import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createSecurityScanner } from "../scanner/scanner.js";
import { formatFindingsJson, formatFindingsSarif, formatFindingsTable } from "../scanner/reporters.js";

// Published AWS CLI credentials file example:
// https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-files.html
const awsExampleAccessKeyId = "AKIA" + "IOSFODNN7EXAMPLE";

describe("security scanner", () => {
  it("detects default secret rules in content", () => {
    const scanner = createSecurityScanner();
    const findings = scanner.scanContent(
      "const key = 'sk-" + "test1234567890abcdefghijklmnopqrstuvwxyz';",
      { path: "config.ts" },
    );

    expect(findings.some((finding) => finding.ruleId === "secret.openai_key")).toBe(true);
    expect(findings[0].redactedMatch).toContain("...");
  });

  it("renders SARIF output", () => {
    const scanner = createSecurityScanner();
    const findings = scanner.scanContent(awsExampleAccessKeyId, { path: "aws.txt" });
    const sarif = JSON.parse(formatFindingsSarif(findings));

    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0].results[0].ruleId).toBe("secret.aws_access_key");
  });

  it("never serializes the raw matched secret in JSON output", () => {
    const scanner = createSecurityScanner();
    const secretValue = ("sk-" + "test1234567890abcdefghijklmnopqrstuvwxyz");
    const findings = scanner.scanContent(`const key = '${secretValue}';`, { path: "config.ts" });
    expect(findings.length).toBeGreaterThan(0);

    const json = formatFindingsJson(findings);
    expect(json).not.toContain(secretValue);
    const parsed = JSON.parse(json) as { findings: Array<Record<string, unknown>> };
    expect(parsed.findings[0]).not.toHaveProperty("match");
    expect(parsed.findings[0].redactedMatch).toContain("...");
  });

  it("scrubs neighboring findings' secrets out of every context snippet", () => {
    const scanner = createSecurityScanner();
    const first = ("sk-" + "test1234567890abcdefghijklmnopqrstuvwxyz");
    const second = ("sk-" + "live0987654321zyxwvutsrqponmlkjihgfedcba");
    const findings = scanner.scanContent(
      `const a = '${first}';\nconst b = '${second}';\n`,
      { path: "config.ts" },
    );
    // Each finding's context spans both lines, so unredacted it would hold the
    // other finding's secret too.
    const matched = new Set(findings.map((finding) => finding.match));
    expect(matched).toEqual(new Set([first, second]));
    expect(findings.every((finding) => finding.context?.includes("const a") && finding.context.includes("const b"))).toBe(true);

    // Filtering one finding out (as a baseline does) must not expose its
    // secret through the surviving finding's context.
    for (const subset of [findings, findings.filter((finding) => finding.match === first)]) {
      for (const output of [formatFindingsJson(subset), formatFindingsSarif(subset), formatFindingsTable(subset)]) {
        expect(output).not.toContain(first);
        expect(output).not.toContain(second);
      }
    }
  });

  it("never emits private-key material from a PEM block in any output", () => {
    const scanner = createSecurityScanner();
    const pkcs8 = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pkcs1 = generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey
      .export({ type: "pkcs1", format: "pem" }).toString();
    const bodyLines = (pem: string) => pem.split("\n").filter((line) => line && !line.startsWith("-----"));

    const cases = [
      { content: `# deploy key\n${pkcs8}const after = 1;\n`, bodies: bodyLines(pkcs8) },
      { content: `${pkcs1}`, bodies: bodyLines(pkcs1) },
      // A key embedded as a single `\n`-escaped line, as in .env or JSON files.
      { content: `KEY="${pkcs8.trim().split("\n").join("\\n")}"\n`, bodies: bodyLines(pkcs8) },
    ];
    for (const { content, bodies } of cases) {
      const findings = scanner.scanContent(content, { path: "key.pem" });
      expect(findings.some((finding) => finding.ruleId === "secret.private_key")).toBe(true);
      expect(bodies.length).toBeGreaterThan(0);
      for (const output of [formatFindingsJson(findings), formatFindingsSarif(findings), formatFindingsTable(findings)]) {
        for (const body of bodies) expect(output).not.toContain(body);
      }
    }
  });

  it("redacts partly overlapping matches whole, whichever match is longer", () => {
    const scanner = createSecurityScanner();
    const key = ("Zx9Qw3Er" + "7Ty1Ui5Op2As8Df4==");
    const cases = [
      // The generic API key value (key + "postgres") is longer than the URL.
      { url: ("postgres:" + "//a:pw@h"), leaks: [key, "a:pw@h"] },
      // The URL is longer than the generic API key value.
      {
        url: ("postgres:" + "//admin:Longpassword123@db.example.com/app"),
        leaks: [key, "Zx9Qw3Er7Ty1Ui5Op2As8Df4", "admin:Longpassword123", "Longpassword123@db.example.com"],
      },
    ];
    for (const { url, leaks } of cases) {
      const findings = scanner.scanContent(`api_key=${key}${url}\nconst x = 1;\n`, { path: "config.ts" });
      expect(new Set(findings.map((finding) => finding.ruleId))).toEqual(
        new Set(["secret.generic_api_key", "secret.database_url"]),
      );
      for (const finding of findings) {
        for (const leak of leaks) expect(finding.context).not.toContain(leak);
      }
      for (const output of [formatFindingsJson(findings), formatFindingsSarif(findings), formatFindingsTable(findings)]) {
        for (const leak of leaks) expect(output).not.toContain(leak);
      }
    }
  });

  it("never emits a PGP-armored private-key body through a neighboring finding's context", () => {
    const scanner = createSecurityScanner();
    const body = [
      "lQOYBGXk3vEBCADQx7pB2nG8kZ1vQm4eW9sYt0cR5uJ3hL6aF2dK8pN1oV7iX4b",
      "Hc9TqM2wE5rY8uI1oP4aS7dF0gJ3kL6zX9cV2bN5mQ8wE1rT4yU7iO0pA3sD6f",
      "=Xk3v",
    ];
    const content = [
      `aws = ${awsExampleAccessKeyId}`,
      ("-----BEGIN" + " PGP PRIVATE KEY BLOCK-----"),
      ...body,
      "-----END PGP PRIVATE KEY BLOCK-----",
      ("aws2 = AKIA" + "I44QH8DHBEXAMPLE"),
      "",
    ].join("\n");
    const findings = scanner.scanContent(content, { path: "keys.txt" });
    expect(findings.filter((finding) => finding.ruleId === "secret.aws_access_key")).toHaveLength(2);
    // Redaction keeps the line count, so snippets still line up with the file.
    expect(findings.find((finding) => finding.line === 1)?.context).toBe("aws = [redacted]\n[redacted]\n[redacted]");
    for (const output of [formatFindingsJson(findings), formatFindingsSarif(findings), formatFindingsTable(findings)]) {
      for (const line of body) expect(output).not.toContain(line);
    }
  });
});

it('omits plaintext matches and context from JSON reports', () => {
  const secret = 'AKIA' + 'IOSFODNN7EXAMPLE';
  const findings = createSecurityScanner().scanContent(secret, { path: 'aws.txt' });
  expect(findings.length).toBeGreaterThan(0);
  const report = formatFindingsJson(findings);
  expect(report).not.toContain(secret);
  expect(JSON.parse(report).findings[0]).not.toHaveProperty('context');
  expect(JSON.parse(report).findings[0]).not.toHaveProperty('match');
});

it('scans an exact byte limit and rejects larger input',async()=>{
 const {mkdtemp,writeFile,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const dir=await mkdtemp(`${tmpdir()}/rex-scanner-`);
 try {
  const secret='AKIA' + 'IOSFODNN7EXAMPLE';const file=`${dir}/key`;
  const scanner=createSecurityScanner({maxFileSize:Buffer.byteLength(secret)});
  await writeFile(file,secret);expect(await scanner.scanFile(file)).toHaveLength(1);
  await writeFile(file,secret+'x');expect(await scanner.scanFile(file)).toEqual([]);
 }finally{await rm(dir,{recursive:true});}
});

it("does not allocate the configured ceiling for a tiny file", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(`${tmpdir()}/rex-small-scan-`);
  try {
    await writeFile(`${dir}/key`, "AKIA" + "IOSFODNN7EXAMPLE");
    const allocate = Buffer.alloc;
    const spy = vi.spyOn(Buffer, "alloc").mockImplementation((size) => {
      if (size > 64 * 1024) throw new Error("Eager allocation");
      return allocate(size);
    });
    try { expect(await createSecurityScanner({ maxFileSize: 2 ** 32 - 1 }).scanFile(`${dir}/key`)).toHaveLength(1); } finally { spy.mockRestore(); }
  } finally { await rm(dir, { recursive: true }); }
});

it("propagates rule evaluation failures from directory scans", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(`${tmpdir()}/rex-rule-failure-`);
  try {
    await writeFile(`${dir}/input.txt`, "scan me");
    const scanner = createSecurityScanner({
      rulePacks: [{
        id: "failing-pack",
        name: "Failing pack",
        rules: [{
          id: "failing-rule",
          name: "Failing rule",
          description: "throws during evaluation",
          severity: "high",
          evaluate() { throw new Error("rule evaluation failed"); },
        }],
      }],
    });

    await expect(scanner.scanDirectory(dir)).rejects.toThrow("rule evaluation failed");
  } finally {
    await rm(dir, { recursive: true });
  }
});

it("does not follow file or directory symlinks outside the scan root", async () => {
  const { mkdtemp, mkdir, writeFile, symlink, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const base = await mkdtemp(`${tmpdir()}/rex-symlink-scan-`);
  const root = join(base, "root");
  const outside = join(base, "outside");
  try {
    await mkdir(root);
    await mkdir(outside);
    const secret = join(outside, "secret.txt");
    await writeFile(secret, "AKIA" + "IOSFODNN7EXAMPLE");
    await symlink(outside, join(root, "linked-directory"));
    await symlink(secret, join(root, "linked-file"));

    await expect(createSecurityScanner().scanDirectory(root)).resolves.toEqual([]);
  } finally {
    await rm(base, { recursive: true });
  }
});
