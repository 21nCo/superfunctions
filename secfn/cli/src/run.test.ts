import { generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSecurityScanner } from "@secfn/core";
import { runScan, runSecFnCli } from "./run.js";

describe("secfn cli", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    process.exitCode = undefined;
  });

  it("scans a path and emits JSON findings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "secfn-scan-"));
    await writeFile(join(dir, "leak.ts"), ("const token = 'ghp_" + "aB3dE5gH7jK9mN2pQ4sT6vW8xY1zA3cD5fG7';\n"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const findings = await runScan({
      command: "scan",
      values: { path: dir, format: "json" },
      rest: [],
    });

    expect(findings.length).toBeGreaterThan(0);
    const output = JSON.parse(log.mock.calls[0]?.[0] as string) as { findings: unknown[] };
    expect(output.findings.length).toBe(findings.length);
  });

  it("scans staged files from a subdirectory of the repository", async () => {
    const dir = await mkdtemp(join(tmpdir(), "secfn-staged-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    await mkdir(join(dir, "app"));
    await mkdir(join(dir, "lib"));
    await writeFile(join(dir, "lib", "leak.ts"), ("const token = 'ghp_" + "aB3dE5gH7jK9mN2pQ4sT6vW8xY1zA3cD5fG7';\n"));
    execFileSync("git", ["add", "lib/leak.ts"], { cwd: dir });
    // diff.relative would limit porcelain diffs to the current subdirectory.
    execFileSync("git", ["config", "diff.relative", "true"], { cwd: dir });
    vi.spyOn(console, "log").mockImplementation(() => {});
    const cwd = process.cwd();
    process.chdir(join(dir, "app"));
    try {
      const findings = await runScan({ command: "scan", values: { staged: true, format: "json" }, rest: [] });
      expect(findings.length).toBeGreaterThan(0);
    } finally {
      process.chdir(cwd);
    }
  });

  it("scans the staged blobs rather than the working-tree files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "secfn-staged-index-"));
    const cwd = process.cwd();
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      // Start from a commit so the staged changes are diffed against HEAD.
      await writeFile(join(dir, "clean.ts"), "export {};\n");
      execFileSync("git", ["add", "clean.ts"], { cwd: dir });
      // Keep the fixture commit independent of the machine's signing and hooks
      // (prepare-commit-msg runs even with --no-verify).
      execFileSync("git", [
        "-c", "user.name=test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false",
        "-c", `core.hooksPath=${join(dir, ".git", "no-hooks")}`,
        "commit", "-q", "--no-verify", "-m", "init",
      ], { cwd: dir });
      const staged = ("ghp_" + "aB3dE5gH7jK9mN2pQ4sT6vW8xY1zA3cD5fG7");
      const unstaged = ("xoxb-" + "1234567890-abcdefghijKLMNOP");
      // Staged with a secret, then cleaned locally without restaging.
      await writeFile(join(dir, "staged.ts"), `const token = '${staged}';\n`);
      // Staged clean, then a secret added locally without restaging.
      await writeFile(join(dir, "clean.ts"), "const token = 'test-placeholder';\n");
      execFileSync("git", ["add", "staged.ts", "clean.ts"], { cwd: dir });
      await writeFile(join(dir, "staged.ts"), "const token = 'test-placeholder';\n");
      await writeFile(join(dir, "clean.ts"), `const token = '${unstaged}';\n`);
      vi.spyOn(console, "log").mockImplementation(() => {});
      process.chdir(dir);
      const findings = await runScan({ command: "scan", values: { staged: true, format: "json" }, rest: [] });
      expect(findings.some((finding) => finding.match === staged)).toBe(true);
      expect(findings.some((finding) => finding.file.endsWith("staged.ts"))).toBe(true);
      expect(findings.some((finding) => finding.match === unstaged)).toBe(false);
      expect(findings.some((finding) => finding.file.endsWith("clean.ts"))).toBe(false);
    } finally {
      process.chdir(cwd);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports SARIF output and fail-on thresholds", async () => {
    const dir = await mkdtemp(join(tmpdir(), "secfn-sarif-"));
    const outputPath = join(dir, "secfn.sarif");
    await writeFile(join(dir, "key.pem"), ("-----BEGIN" + " RSA PRIVATE KEY-----\nsecret\n-----END RSA PRIVATE KEY-----\n"));

    await runScan({
      command: "scan",
      values: { path: dir, format: "sarif", output: outputPath, "fail-on": "critical" },
      rest: [],
    });

    const sarif = JSON.parse(await readFile(outputPath, "utf8")) as { version: string; runs: unknown[] };
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs).toHaveLength(1);
    expect(process.exitCode).toBe(1);
  });

  it("filters findings present in a baseline file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "secfn-baseline-"));
    const target = join(dir, "leak.ts");
    await writeFile(target, ("-----BEGIN" + " RSA PRIVATE KEY-----\nsecret\n-----END RSA PRIVATE KEY-----\n"));
    const [finding] = await createSecurityScanner().scanFile(target);
    const baseline = join(dir, "baseline.json");
    await writeFile(baseline, JSON.stringify({ findings: [{ fingerprint: finding.fingerprint }] }));

    const findings = await runScan({
      command: "scan",
      values: { path: dir, format: "json", baseline },
      rest: [],
    });

    expect(findings).toHaveLength(0);
  });

  it("keeps baselined and private-key secrets out of JSON output", async () => {
    const dir = await mkdtemp(join(tmpdir(), "secfn-baseline-adjacent-"));
    const target = join(dir, "leak.ts");
    const baselined = ("ghp_" + "aB3dE5gH7jK9mN2pQ4sT6vW8xY1zA3cD5fG7");
    const reported = ("xoxb-" + "1234567890-abcdefghijKLMNOP");
    const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    await writeFile(target, `const a = '${baselined}';\nconst b = '${reported}';\n${pem}`);
    const scanned = await createSecurityScanner().scanFile(target);
    const old = scanned.find((finding) => finding.match === baselined);
    expect(old).toBeDefined();
    const baseline = join(dir, "baseline.json");
    await writeFile(baseline, JSON.stringify({ findings: [{ fingerprint: old!.fingerprint }] }));
    const outputPath = join(dir, "out.json");

    const findings = await runScan({
      command: "scan",
      values: { path: dir, format: "json", baseline, output: outputPath },
      rest: [],
    });

    expect(findings.some((finding) => finding.match === reported)).toBe(true);
    expect(findings.some((finding) => finding.match === baselined)).toBe(false);
    const output = await readFile(outputPath, "utf8");
    expect(output).not.toContain(baselined);
    expect(output).not.toContain(reported);
    for (const body of pem.split("\n").filter((line) => line && !line.startsWith("-----"))) {
      expect(output).not.toContain(body);
    }
  });

  it("pulls a secret set as dotenv text", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ok: true,
      data: { name: "prod", secrets: { API_KEY: "abc 123" } },
    })));

    await runSecFnCli([
      "env",
      "pull",
      "--endpoint",
      "https://app.test/secfn",
      "--api-key",
      "token",
      "--set",
      "prod",
    ]);

    expect(log.mock.calls[0]?.[0]).toBe("API_KEY=\"abc 123\"");
  });

  it("runs a child command with resolved env values", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ok: true,
      data: { name: "prod", secrets: { SECFN_TEST_VALUE: "present" } },
    })));

    await runSecFnCli([
      "env",
      "run",
      "--endpoint",
      "https://app.test/secfn",
      "--api-key",
      "token",
      "--set",
      "prod",
      "--",
      process.execPath,
      "-e",
      "if (process.env.SECFN_TEST_VALUE !== 'present') process.exit(9)",
    ]);

    expect(process.exitCode).toBe(0);
  });
});
