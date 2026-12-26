import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { tempDir } from "./temp-dirs.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const CANONICAL_REPO = "21nCo/superfunctions";
const CANONICAL_GIT_URL = `git+https://github.com/${CANONICAL_REPO}.git`;
const CANONICAL_HTTP_URL = `https://github.com/${CANONICAL_REPO}`;
const CANONICAL_ISSUES_URL = `${CANONICAL_HTTP_URL}/issues`;
const WORKFLOW_USE_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml)@([^\s#]+)$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/;

interface WorkflowDoc {
  on?: {
    workflow_call?: {
      inputs?: Record<string, { default?: string | number | boolean }>;
    };
    workflow_dispatch?: {
      inputs?: Record<string, { default?: string | number | boolean }>;
    };
  };
  jobs?: Record<
    string,
    {
      uses?: string;
      with?: Record<string, unknown>;
    }
  >;
}

interface PackageManifest {
  name: string;
  version: string;
  private?: boolean;
  repository?: { type?: string; url?: string; directory?: string };
  bugs?: { url?: string };
  peerDependencies?: Record<string, string>;
}

function readUtf8(rootDir: string, relPath: string): string {
  return readFileSync(path.join(rootDir, relPath), "utf8");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function discoverPublishablePackages(rootDir: string): string[] {
  const apifnDir = path.join(rootDir, "apifn");
  return readdirSync(apifnDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((dir) => {
      const manifestPath = path.join(apifnDir, dir, "package.json");
      if (!existsSync(manifestPath)) return false;
      const pkg = JSON.parse(readFileSync(manifestPath, "utf8")) as PackageManifest;
      return pkg.private !== true;
    })
    .sort();
}

function parsePyproject(tomlText: string): { version?: string; repository?: string; issues?: string } {
  const sections = new Map<string, string[]>();
  let current = "";
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const header = line.match(/^\[([^\]]+)\](?:\s*#.*)?$/);
    if (header) {
      current = header[1]!.trim();
      if (!sections.has(current)) sections.set(current, []);
      continue;
    }
    if (current) sections.get(current)!.push(rawLine);
  }
  const projectBlock = (sections.get("project") ?? []).join("\n");
  const urlsBlock = (sections.get("project.urls") ?? []).join("\n");
  return {
    version: projectBlock.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1],
    repository: urlsBlock.match(/^\s*Repository\s*=\s*"([^"]+)"/m)?.[1],
    issues: urlsBlock.match(/^\s*Issues\s*=\s*"([^"]+)"/m)?.[1],
  };
}

function extractSection(markdown: string, heading: string): string | null {
  const startPattern = new RegExp(`^${escapeRegExp(heading)}\\s*$`, "m");
  const match = startPattern.exec(markdown);
  if (!match) return null;
  const level = heading.match(/^#+/)?.[0].length ?? 2;
  const rest = markdown.slice(match.index + match[0].length);
  const nextHeading = new RegExp(`^#{1,${level}}\\s+`, "m").exec(rest);
  return (nextHeading ? rest.slice(0, nextHeading.index) : rest).trim();
}

function readWorkflowPin(rootDir: string): { pin: string | null; errors: string[] } {
  const errors: string[] = [];
  const workflowRel = ".github/workflows/apifn-api-check.yml";
  const workflow = parseYaml(readUtf8(rootDir, workflowRel)) as WorkflowDoc;
  const callDefault = workflow.on?.workflow_call?.inputs?.cli_version?.default;
  const dispatchDefault = workflow.on?.workflow_dispatch?.inputs?.cli_version?.default;

  const installPkg = JSON.parse(readUtf8(rootDir, ".github/apifn-cli-install/package.json")) as {
    dependencies?: Record<string, string>;
  };
  const installLock = JSON.parse(readUtf8(rootDir, ".github/apifn-cli-install/package-lock.json")) as {
    packages?: Record<string, { version?: string; dependencies?: Record<string, string> }>;
  };

  const pkgPin = installPkg.dependencies?.["@apifn/cli"];
  const lockRootPin = installLock.packages?.[""]?.dependencies?.["@apifn/cli"];
  const lockResolvedPin = installLock.packages?.["node_modules/@apifn/cli"]?.version;

  const entries: Array<[string, unknown]> = [
    ["workflow_call cli_version default", callDefault],
    ["workflow_dispatch cli_version default", dispatchDefault],
    [".github/apifn-cli-install/package.json @apifn/cli", pkgPin],
    [".github/apifn-cli-install/package-lock.json root @apifn/cli", lockRootPin],
    [".github/apifn-cli-install/package-lock.json resolved @apifn/cli", lockResolvedPin],
  ];

  const values = new Set<string>();
  for (const [label, value] of entries) {
    if (typeof value !== "string" || value.length === 0) {
      errors.push(`workflow pin missing: ${label}`);
    } else {
      values.add(value);
    }
  }
  if (values.size > 1) {
    errors.push(
      `workflow pin mismatch: ${entries.map(([label, value]) => `${label}=${String(value)}`).join(", ")}`
    );
  }
  return { pin: values.size === 1 ? [...values][0]! : null, errors };
}

function checkCanonicalExample(rootDir: string): { ref: string | null; workflowPath: string | null; errors: string[] } {
  const errors: string[] = [];
  const exampleRel = "apifn/examples/ci-cd/github-actions.yml";
  const raw = readUtf8(rootDir, exampleRel);
  if (raw.includes("21nCo/super-functions")) {
    errors.push(`${exampleRel} references non-canonical repository 21nCo/super-functions`);
  }

  const parsed = parseYaml(raw) as WorkflowDoc;
  const jobs = Object.entries(parsed?.jobs ?? {});
  if (jobs.length === 0) {
    errors.push(`${exampleRel} defines no jobs`);
    return { ref: null, workflowPath: null, errors };
  }

  let foundRef: string | null = null;
  let foundWorkflow: string | null = null;
  let reusableJobCount = 0;

  for (const [jobId, job] of jobs) {
    if (!job?.uses) continue;
    reusableJobCount += 1;
    const match = WORKFLOW_USE_RE.exec(job.uses.trim());
    if (!match) {
      errors.push(`${exampleRel} job ${jobId} uses malformed workflow reference: ${job.uses}`);
      continue;
    }
    const [, repo, workflowPath, ref] = match;
    if (repo !== CANONICAL_REPO) {
      errors.push(`${exampleRel} job ${jobId} uses non-canonical repo ${repo} (expected ${CANONICAL_REPO})`);
    }
    if (!FULL_SHA_RE.test(ref!)) {
      errors.push(`${exampleRel} job ${jobId} must pin a 40-character commit SHA (got @${ref})`);
    }
    const targetAbs = path.join(rootDir, workflowPath!);
    if (!existsSync(targetAbs)) {
      errors.push(`${exampleRel} job ${jobId} names missing workflow ${workflowPath}`);
      continue;
    }
    foundRef = ref!;
    foundWorkflow = workflowPath!;

    const targetWorkflow = parseYaml(readFileSync(targetAbs, "utf8")) as WorkflowDoc;
    const declaredInputs = targetWorkflow.on?.workflow_call?.inputs;
    if (!declaredInputs) {
      errors.push(`${workflowPath} does not declare on.workflow_call.inputs`);
      continue;
    }
    for (const [key, value] of Object.entries(job.with ?? {})) {
      if (!(key in declaredInputs)) {
        errors.push(`${exampleRel} job ${jobId} sets undeclared input "${key}" for ${workflowPath}`);
      }
      if (key === "cli_version" && String(value) !== String(declaredInputs.cli_version?.default)) {
        errors.push(
          `${exampleRel} job ${jobId} cli_version=${String(value)} disagrees with workflow default ${String(declaredInputs.cli_version?.default)}`
        );
      }
    }
  }

  if (reusableJobCount === 0) {
    errors.push(`${exampleRel} does not call a reusable workflow`);
  }

  return { ref: foundRef, workflowPath: foundWorkflow, errors };
}

function checkPackageMetadata(rootDir: string): { manifests: Map<string, PackageManifest>; errors: string[] } {
  const errors: string[] = [];
  const manifests = new Map<string, PackageManifest>();
  const discovered = discoverPublishablePackages(rootDir);
  if (discovered.length === 0) {
    errors.push("no publishable packages found under apifn/");
  }

  for (const dir of discovered) {
    const rel = `apifn/${dir}/package.json`;
    const raw = readUtf8(rootDir, rel);
    if (raw.includes("21nCo/super-functions")) {
      errors.push(`${rel} references non-canonical repository 21nCo/super-functions`);
    }
    const pkg = JSON.parse(raw) as PackageManifest;
    manifests.set(pkg.name, pkg);
    if (pkg.repository?.url !== CANONICAL_GIT_URL) {
      errors.push(`${rel} repository.url is ${String(pkg.repository?.url)} (expected ${CANONICAL_GIT_URL})`);
    }
    if (pkg.repository?.directory !== `apifn/${dir}`) {
      errors.push(`${rel} repository.directory is ${String(pkg.repository?.directory)} (expected apifn/${dir})`);
    }
    if (pkg.bugs?.url !== CANONICAL_ISSUES_URL) {
      errors.push(`${rel} bugs.url is ${String(pkg.bugs?.url)} (expected ${CANONICAL_ISSUES_URL})`);
    }
  }

  const pyRel = "apifn/python/pyproject.toml";
  const pyRaw = readUtf8(rootDir, pyRel);
  if (pyRaw.includes("21nCo/super-functions")) {
    errors.push(`${pyRel} references non-canonical repository 21nCo/super-functions`);
  }
  const py = parsePyproject(pyRaw);
  if (py.repository !== CANONICAL_HTTP_URL) {
    errors.push(`${pyRel} Repository URL is ${String(py.repository)} (expected ${CANONICAL_HTTP_URL})`);
  }
  if (py.issues !== CANONICAL_ISSUES_URL) {
    errors.push(`${pyRel} Issues URL is ${String(py.issues)} (expected ${CANONICAL_ISSUES_URL})`);
  }

  return { manifests, errors };
}

function checkDocsConsistency(rootDir: string): string[] {
  const example = checkCanonicalExample(rootDir);
  const metadata = checkPackageMetadata(rootDir);
  const workflowPin = readWorkflowPin(rootDir);
  const errors = [...example.errors, ...metadata.errors, ...workflowPin.errors];

  const readmeRel = "apifn/README.md";
  const readme = readUtf8(rootDir, readmeRel);
  const cliReadmeRel = "apifn/cli/README.md";
  const cliReadme = readUtf8(rootDir, cliReadmeRel);

  if (readme.includes("21nCo/super-functions")) {
    errors.push(`${readmeRel} references non-canonical repository 21nCo/super-functions`);
  }
  if (cliReadme.includes("21nCo/super-functions")) {
    errors.push(`${cliReadmeRel} references non-canonical repository 21nCo/super-functions`);
  }
  if (cliReadme.includes("Not yet in the CLI")) {
    errors.push(`${cliReadmeRel} still marks an implemented command as "Not yet in the CLI"`);
  }

  // Verify every external reusable workflow reference in apifn/README.md is canonical, exists, and matches the pinned SHA.
  const readmeUses = [...readme.matchAll(/^\s*uses:\s*([^\s#]+)/gm)]
    .map((m) => m[1]!)
    .filter((ref) => !ref.startsWith("./"));
  if (readmeUses.length === 0) {
    errors.push(`${readmeRel} has no external reusable workflow uses: example`);
  }
  for (const useRef of readmeUses) {
    const match = WORKFLOW_USE_RE.exec(useRef);
    if (!match) {
      errors.push(`${readmeRel} has malformed workflow reference: ${useRef}`);
      continue;
    }
    const [, repo, wfPath, ref] = match;
    if (repo !== CANONICAL_REPO) {
      errors.push(`${readmeRel} uses non-canonical repo ${repo}`);
    }
    if (!FULL_SHA_RE.test(ref!)) {
      errors.push(`${readmeRel} workflow example must pin a 40-character commit SHA (got @${ref})`);
    }
    if (!existsSync(path.join(rootDir, wfPath!))) {
      errors.push(`${readmeRel} names missing workflow ${wfPath}`);
    }
    if (example.ref && ref !== example.ref) {
      errors.push(`${readmeRel} workflow SHA @${ref} disagrees with example SHA @${example.ref}`);
    }
    if (example.workflowPath && wfPath !== example.workflowPath) {
      errors.push(`${readmeRel} workflow path ${wfPath} disagrees with example path ${example.workflowPath}`);
    }
  }

  // Verify npm packages table covers every published workspace package.
  const npmSection = extractSection(readme, "## npm packages");
  if (!npmSection) {
    errors.push(`${readmeRel} is missing "## npm packages" section`);
  } else {
    for (const pkgName of metadata.manifests.keys()) {
      if (!npmSection.includes(`\`${pkgName}\``)) {
        errors.push(`${readmeRel} "## npm packages" does not list ${pkgName}`);
      }
    }
  }

  // Verify release notes list every prepared workspace version and distinguish prepared vs published availability.
  const releaseSection = extractSection(readme, "### Release notes and npm release dependency order");
  if (!releaseSection) {
    errors.push(`${readmeRel} is missing "### Release notes and npm release dependency order" section`);
  } else {
    for (const [pkgName, manifest] of metadata.manifests.entries()) {
      const pattern = new RegExp(`\`${escapeRegExp(pkgName)}\`\\s+\\*\\*${escapeRegExp(manifest.version)}\\*\\*`);
      if (!pattern.test(releaseSection)) {
        errors.push(`${readmeRel} release notes do not record prepared ${pkgName} **${manifest.version}**`);
      }
    }
    const adminPeer = metadata.manifests.get("@apifn/admin")?.peerDependencies?.["@superfunctions/admin"];
    if (adminPeer && !releaseSection.includes(`\`@superfunctions/admin\` **${adminPeer}**`)) {
      errors.push(`${readmeRel} release notes do not match @apifn/admin peer @superfunctions/admin ${adminPeer}`);
    }
    const coreVersion = metadata.manifests.get("@apifn/core")?.version;
    if (coreVersion && !releaseSection.includes(`Packages pinning \`@apifn/core\` **${coreVersion}**`)) {
      errors.push(`${readmeRel} release notes do not record the @apifn/core **${coreVersion}** pin group`);
    }
    if (!/prepared/i.test(releaseSection) || !/published/i.test(releaseSection) || !/unreleased/i.test(releaseSection)) {
      errors.push(`${readmeRel} release notes must distinguish prepared (unreleased) workspace versions from published npm availability`);
    }
    if (workflowPin.pin && !releaseSection.includes(`\`${workflowPin.pin}\``)) {
      errors.push(`${readmeRel} release notes do not record workflow pinned CLI version ${workflowPin.pin}`);
    }
  }

  // Verify CI/CD section documents the workflow's pinned cli_version default.
  if (workflowPin.pin) {
    if (!readme.includes(`static default (\`${workflowPin.pin}\`)`)) {
      errors.push(`${readmeRel} CI/CD section static default does not match workflow pin ${workflowPin.pin}`);
    }
    if (!readme.includes(`\`cli_version\` (optional, default \`${workflowPin.pin}\`)`)) {
      errors.push(`${readmeRel} Inputs section cli_version default does not match workflow pin ${workflowPin.pin}`);
    }
  }

  // Verify Python SDK section matches pyproject.toml version and notes unpublished status.
  const pythonSection = extractSection(readme, "## Python SDK");
  const pyVersion = parsePyproject(readUtf8(rootDir, "apifn/python/pyproject.toml")).version;
  if (!pythonSection) {
    errors.push(`${readmeRel} is missing "## Python SDK" section`);
  } else {
    if (!pyVersion || !pythonSection.includes(`**${pyVersion}**`)) {
      errors.push(`${readmeRel} "## Python SDK" does not match pyproject.toml version ${String(pyVersion)}`);
    }
    if (!/not yet published/i.test(pythonSection)) {
      errors.push(`${readmeRel} "## Python SDK" must distinguish prepared source from published PyPI availability`);
    }
  }

  return errors;
}

function writeFixtureFile(rootDir: string, relPath: string, content: string): void {
  const abs = path.join(rootDir, relPath);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

function createValidFixture(rootDir: string): void {
  const files = [
    "apifn/README.md",
    "apifn/cli/README.md",
    "apifn/examples/ci-cd/github-actions.yml",
    "apifn/python/pyproject.toml",
    ".github/workflows/apifn-api-check.yml",
    ".github/apifn-cli-install/package.json",
    ".github/apifn-cli-install/package-lock.json",
    ...discoverPublishablePackages(REPO_ROOT).map((dir) => `apifn/${dir}/package.json`),
  ];
  for (const rel of files) {
    writeFixtureFile(rootDir, rel, readUtf8(REPO_ROOT, rel));
  }
}

describe("ApiFn canonical URLs, workflow pins, and release notes consistency (N-07 / N-08)", () => {
  it("repository example, metadata, workflow pins, and README release notes are consistent", () => {
    expect(checkDocsConsistency(REPO_ROOT)).toEqual([]);
  });

  const negativeCases: Array<{
    name: string;
    mutate: (rootDir: string) => void;
    expected: RegExp;
  }> = [
    {
      name: "rejects non-canonical repository in CI example",
      mutate: (rootDir) => {
        const rel = "apifn/examples/ci-cd/github-actions.yml";
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replace(CANONICAL_REPO, "21nCo/super-functions"));
      },
      expected: /non-canonical/i,
    },
    {
      name: "rejects unpinned branch ref in CI example",
      mutate: (rootDir) => {
        const rel = "apifn/examples/ci-cd/github-actions.yml";
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replace(/@[0-9a-f]{40}/, "@dev"));
      },
      expected: /40-character commit SHA/,
    },
    {
      name: "rejects missing workflow path in CI example",
      mutate: (rootDir) => {
        const rel = "apifn/examples/ci-cd/github-actions.yml";
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replaceAll("apifn-api-check.yml", "apifn-missing.yml"));
      },
      expected: /missing workflow/,
    },
    {
      name: "rejects mismatched explicit cli_version in CI example",
      mutate: (rootDir) => {
        const rel = "apifn/examples/ci-cd/github-actions.yml";
        writeFixtureFile(rootDir, rel, `${readUtf8(rootDir, rel)}      cli_version: "0.9.9"\n`);
      },
      expected: /cli_version=0\.9\.9 disagrees with workflow default/,
    },
    {
      name: "rejects README workflow SHA diverging from CI example",
      mutate: (rootDir) => {
        const rel = "apifn/README.md";
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replace(/@[0-9a-f]{40}/, `@${"0".repeat(40)}`));
      },
      expected: /disagrees with example SHA/,
    },
    {
      name: "rejects undeclared workflow input in CI example",
      mutate: (rootDir) => {
        const rel = "apifn/examples/ci-cd/github-actions.yml";
        writeFixtureFile(rootDir, rel, `${readUtf8(rootDir, rel)}      unknown_input: true\n`);
      },
      expected: /undeclared input "unknown_input"/,
    },
    {
      name: "rejects non-canonical bugs URL in package metadata",
      mutate: (rootDir) => {
        const rel = "apifn/admin/package.json";
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replace(CANONICAL_ISSUES_URL, "https://github.com/21nCo/super-functions/issues"));
      },
      expected: /non-canonical|bugs\.url/,
    },
    {
      name: "rejects non-canonical Repository URL in pyproject.toml",
      mutate: (rootDir) => {
        const rel = "apifn/python/pyproject.toml";
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replace(CANONICAL_HTTP_URL, "https://github.com/21nCo/super-functions"));
      },
      expected: /non-canonical|Repository URL/,
    },
    {
      name: "rejects workspace manifest version drift against README release notes",
      mutate: (rootDir) => {
        const rel = "apifn/core/package.json";
        const pkg = JSON.parse(readUtf8(rootDir, rel)) as PackageManifest;
        pkg.version = "0.9.9";
        writeFixtureFile(rootDir, rel, `${JSON.stringify(pkg, null, 2)}\n`);
      },
      expected: /@apifn\/core \*\*0\.9\.9\*\*/,
    },
    {
      name: "rejects Python version drift against README",
      mutate: (rootDir) => {
        const rel = "apifn/python/pyproject.toml";
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replace('version = "0.1.0"', 'version = "0.9.9"'));
      },
      expected: /pyproject\.toml version 0\.9\.9/,
    },
    {
      name: "rejects workflow default diverging from CLI install lockfile",
      mutate: (rootDir) => {
        const rel = ".github/apifn-cli-install/package.json";
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replace('"0.1.2"', '"0.1.9"'));
      },
      expected: /workflow pin mismatch/,
    },
    {
      name: "rejects README missing prepared-vs-published availability distinction",
      mutate: (rootDir) => {
        const rel = "apifn/README.md";
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replace(/unreleased/gi, "staged"));
      },
      expected: /distinguish prepared \(unreleased\)/,
    },
    {
      name: "rejects stale Not yet in the CLI note in apifn/cli/README.md",
      mutate: (rootDir) => {
        const rel = "apifn/cli/README.md";
        writeFixtureFile(rootDir, rel, `${readUtf8(rootDir, rel)}\nNot yet in the CLI\n`);
      },
      expected: /Not yet in the CLI/,
    },
  ];

  it.each(negativeCases)("$name", async ({ mutate, expected }) => {
    const fixtureRoot = await tempDir("apifn-docs-consistency-");
    createValidFixture(fixtureRoot);
    expect(checkDocsConsistency(fixtureRoot)).toEqual([]);
    mutate(fixtureRoot);
    const errors = checkDocsConsistency(fixtureRoot);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toMatch(expected);
  });
});
