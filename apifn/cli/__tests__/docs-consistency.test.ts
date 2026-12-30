import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { tempDir } from "./temp-dirs.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const CANONICAL_REPO = "21nCo/superfunctions";
const CANONICAL_GIT_URL = `git+https://github.com/${CANONICAL_REPO}.git`;
const CANONICAL_HTTP_URL = `https://github.com/${CANONICAL_REPO}`;
const CANONICAL_ISSUES_URL = `${CANONICAL_HTTP_URL}/issues`;
const WORKFLOW_USE_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml)@([^\s#]+)$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const WORKFLOW_INSTALL_MANIFEST = ".github/apifn-cli-install/package.json";
const WORKFLOW_INSTALL_LOCK = ".github/apifn-cli-install/package-lock.json";
// Any address that leads to the lockfile, whatever Markdown is around it. The bare path in a link text has no prefix.
const WORKFLOW_LOCK_LINK_RE = /[^\s()<>[\]"'`]+\.github\/apifn-cli-install\/package-lock\.json/g;
const WORKFLOW_DOCS = ["apifn/README.md", "apifn/docs/content/docs/reference/overview.md"];

// A byte-exact copy of the workflow files at the commit the documentation pins, so these tests need no Git history.
// To pin another commit, write it to commit.txt and save each file again with `git show <commit>:<path>`. Then renew
// STORED_WORKFLOW_BLOB, the Git blob ID of the stored workflow file, in the repository check under scripts/.
const STORED_WORKFLOW_DIR = path.join(import.meta.dirname, "fixtures/pinned-workflow");
const STORED_COMMIT = readUtf8(STORED_WORKFLOW_DIR, "commit.txt").trim();
const STORED_WORKFLOW_FILES = new Map(
  [".github/workflows/apifn-api-check.yml", WORKFLOW_INSTALL_MANIFEST, WORKFLOW_INSTALL_LOCK].map(
    (rel): [string, string] => [rel, path.join(STORED_WORKFLOW_DIR, `${path.basename(rel)}.txt`)],
  ),
);

type ReadWorkflowFile = (ref: string, relativePath: string) => string | null;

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

function readWorkflowPin(
  ref: string,
  workflowPath: string,
  readWorkflowFile: ReadWorkflowFile,
): { pin: string | null; errors: string[] } {
  const errors: string[] = [];
  const workflowText = readWorkflowFile(ref, workflowPath);
  const packageText = readWorkflowFile(ref, WORKFLOW_INSTALL_MANIFEST);
  const lockText = readWorkflowFile(ref, WORKFLOW_INSTALL_LOCK);
  if (workflowText === null || packageText === null || lockText === null) {
    return { pin: null, errors: [`workflow or CLI install files missing at @${ref}`] };
  }
  const workflow = parseYaml(workflowText) as WorkflowDoc;
  const callDefault = workflow.on?.workflow_call?.inputs?.cli_version?.default;
  const dispatchDefault = workflow.on?.workflow_dispatch?.inputs?.cli_version?.default;

  const installPkg = JSON.parse(packageText) as {
    dependencies?: Record<string, string>;
  };
  const installLock = JSON.parse(lockText) as {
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

function checkCanonicalExample(
  rootDir: string,
  readWorkflowFile: ReadWorkflowFile,
): { ref: string | null; workflowPath: string | null; errors: string[] } {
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
      continue;
    }
    const workflowText = readWorkflowFile(ref!, workflowPath!);
    if (workflowText === null) {
      errors.push(`${exampleRel} job ${jobId} names missing workflow ${workflowPath} at @${ref}`);
      continue;
    }
    // Every job must share one pin: the docs are compared with this one.
    if (foundRef === null) {
      foundRef = ref!;
      foundWorkflow = workflowPath!;
    } else if (ref !== foundRef || workflowPath !== foundWorkflow) {
      errors.push(`${exampleRel} job ${jobId} pins ${workflowPath}@${ref} but an earlier job pins ${foundWorkflow}@${foundRef}`);
    }

    const targetWorkflow = parseYaml(workflowText) as WorkflowDoc;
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

/** Lists each `@apifn/*` name in the text with the bold version that follows it. */
function readPackageVersions(text: string): Array<[name: string, version: string]> {
  const packageVersion = /(`@apifn\/[^`\s]+`(?:\s+and\s+`@apifn\/[^`\s]+`)*)\s+\*\*([^*\s]+)\*\*/g;
  return [...text.matchAll(packageVersion)].flatMap(([, names, version]) =>
    [...names!.matchAll(/`([^`]+)`/g)].map(([, name]): [string, string] => [name!, version!]),
  );
}

/** Checks that the release notes give every prepared version its own, correct publication status. */
function checkReleaseStatus(releaseText: string, manifests: Map<string, PackageManifest>): string[] {
  const errors: string[] = [];
  if (!releaseText.includes("These prepared workspace builds are **unreleased**.")) {
    errors.push("release notes must distinguish prepared (unreleased) workspace versions from published npm availability");
  }
  const status = /latest versions published on npm were (.*?)\.\s(?:(.*?) (?:is|are) already published)?/.exec(releaseText);
  const readList = (label: string, text = ""): Map<string, string> => {
    const names = [...text.matchAll(/`(@apifn\/[^`\s]+)`/g)].map(([, name]) => name!);
    for (const name of new Set(names.filter((name, index) => names.indexOf(name) !== index))) {
      errors.push(`release notes name ${name} twice in the ${label} versions`);
    }
    return new Map(readPackageVersions(text));
  };
  const latest = readList("latest published", status?.[1]);
  const alreadyPublished = readList("already published", status?.[2]);
  for (const [name, { version }] of manifests) {
    if (latest.get(name) === version) {
      errors.push(`release notes list prepared ${name} **${version}** as the latest published version`);
    } else if (latest.has(name) && alreadyPublished.has(name)) {
      errors.push(`release notes call ${name} already published but list another latest version`);
    } else if (!latest.has(name) && alreadyPublished.get(name) !== version) {
      errors.push(`release notes do not state the published npm version of ${name}`);
    }
  }
  return errors;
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

function checkDocsConsistency(
  rootDir: string,
  readWorkflowFile: ReadWorkflowFile = (_ref, relativePath) =>
    existsSync(path.join(rootDir, relativePath)) ? readUtf8(rootDir, relativePath) : null,
): string[] {
  const example = checkCanonicalExample(rootDir, readWorkflowFile);
  const metadata = checkPackageMetadata(rootDir);
  const workflowPin = example.ref && example.workflowPath
    ? readWorkflowPin(example.ref, example.workflowPath, readWorkflowFile)
    : { pin: null, errors: [] };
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

  for (const docPath of WORKFLOW_DOCS) {
    const uses = [...readUtf8(rootDir, docPath).matchAll(/^\s*uses:\s*([^\s#]+)/gm)]
      .map((m) => m[1]!)
      .filter((ref) => !ref.startsWith("./"));
    if (uses.length === 0) {
      errors.push(`${docPath} has no external reusable workflow uses: example`);
    }
    for (const useRef of uses) {
      const match = WORKFLOW_USE_RE.exec(useRef);
      if (!match) {
        errors.push(`${docPath} has malformed workflow reference: ${useRef}`);
        continue;
      }
      const [, repo, wfPath, ref] = match;
      if (repo !== CANONICAL_REPO) {
        errors.push(`${docPath} uses non-canonical repo ${repo}`);
      }
      if (!FULL_SHA_RE.test(ref!)) {
        errors.push(`${docPath} workflow example must pin a 40-character commit SHA (got @${ref})`);
      }
      if (example.ref && ref !== example.ref) {
        errors.push(`${docPath} workflow SHA @${ref} disagrees with example SHA @${example.ref}`);
      }
      if (example.workflowPath && wfPath !== example.workflowPath) {
        errors.push(`${docPath} workflow path ${wfPath} disagrees with example path ${example.workflowPath}`);
      }
    }
    if (example.ref) {
      const lockUrl = `${CANONICAL_HTTP_URL}/blob/${example.ref}/${WORKFLOW_INSTALL_LOCK}`;
      const docText = readUtf8(rootDir, docPath);
      for (const [link] of docText.matchAll(WORKFLOW_LOCK_LINK_RE)) {
        if (link !== lockUrl) errors.push(`${docPath} links to CLI lockfile ${link} (expected ${lockUrl})`);
      }
      if (!docText.split("\n").some((line) => line.startsWith("- `cli_version`") && line.includes(`](${lockUrl})`))) {
        errors.push(`${docPath} cli_version input does not link to the pinned CLI lockfile`);
      }
    }
  }

  // Only package rows count. Release notes also name the packages.
  const npmSection = extractSection(readme, "## npm packages");
  if (!npmSection) {
    errors.push(`${readmeRel} is missing "## npm packages" section`);
  } else {
    for (const pkgName of metadata.manifests.keys()) {
      const row = new RegExp(`^\\|\\s+\\[?\`${escapeRegExp(pkgName)}\``, "m");
      if (!row.test(npmSection)) {
        errors.push(`${readmeRel} "## npm packages" does not list ${pkgName}`);
      }
    }
  }

  // Verify release notes list every prepared workspace version and distinguish prepared vs published availability.
  const releaseSection = extractSection(readme, "### npm release dependency order");
  if (!releaseSection) {
    errors.push(`${readmeRel} is missing "### npm release dependency order" section`);
  } else {
    // A numbered item runs up to the next item or the blank line that ends the list.
    const releaseItem = /^\d+\.[ \t]+([\s\S]*?)(?=\n\d+\.[ \t]|\n[ \t]*\n|(?![\s\S]))/gm;
    const releaseVersions = new Map<string, string>();
    const releaseText = releaseSection.replace(/\s+/g, " ");
    for (const [, item] of releaseSection.matchAll(releaseItem)) {
      // Only a package from outside ApiFn may be called published here.
      if (/published(?!\s+`@(?!apifn\/))/i.test(item!)) {
        errors.push(`${readmeRel} release list calls a prepared entry published: ${item!.replace(/\s+/g, " ")}`);
      }
      // The first sentence names the packages the item releases. Later sentences name dependencies.
      const released = item!.split(/\.(?=\s|$)/, 1)[0]!;
      for (const [pkgName, version] of readPackageVersions(released)) {
        if (releaseVersions.has(pkgName)) {
          errors.push(`${readmeRel} release notes have multiple entries for ${pkgName}`);
        }
        releaseVersions.set(pkgName, version);
      }
    }
    for (const [pkgName, manifest] of metadata.manifests.entries()) {
      if (releaseVersions.get(pkgName) !== manifest.version) {
        errors.push(`${readmeRel} release notes do not record prepared ${pkgName} **${manifest.version}**`);
      }
    }
    const adminPeer = metadata.manifests.get("@apifn/admin")?.peerDependencies?.["@superfunctions/admin"];
    if (adminPeer && !releaseText.includes(`\`@superfunctions/admin\` **${adminPeer}**`)) {
      errors.push(`${readmeRel} release notes do not match @apifn/admin peer @superfunctions/admin ${adminPeer}`);
    }
    const coreVersion = metadata.manifests.get("@apifn/core")?.version;
    if (coreVersion && !releaseText.includes(`These packages pin \`@apifn/core\` **${coreVersion}**`)) {
      errors.push(`${readmeRel} release notes do not record the @apifn/core **${coreVersion}** pin group`);
    }
    errors.push(...checkReleaseStatus(releaseText, metadata.manifests).map((error) => `${readmeRel} ${error}`));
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

  // Both Python SDK sections must match pyproject.toml and note the unpublished status.
  const pyVersion = parsePyproject(readUtf8(rootDir, "apifn/python/pyproject.toml")).version;
  for (const docPath of WORKFLOW_DOCS) {
    const pythonSection = extractSection(readUtf8(rootDir, docPath), "## Python SDK");
    if (!pythonSection) {
      errors.push(`${docPath} is missing "## Python SDK" section`);
      continue;
    }
    if (!pyVersion || !pythonSection.includes(`**${pyVersion}**`)) {
      errors.push(`${docPath} "## Python SDK" does not match pyproject.toml version ${String(pyVersion)}`);
    }
    if (!/not yet published/i.test(pythonSection)) {
      errors.push(`${docPath} "## Python SDK" must distinguish prepared source from published PyPI availability`);
    }
  }

  return errors;
}

function writeFixtureFile(rootDir: string, relPath: string, content: string): void {
  const abs = path.join(rootDir, relPath);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

/** Replaces the list of latest published versions, so a case does not depend on what is published today. */
function withPublishedVersions(readme: string, status: string): string {
  return readme.replace(/(latest\s+versions\s+published\s+on\s+npm\s+were\s)[\s\S]*?\.(?=\s)/, (_match, head: string) => head + status);
}

function loadFixtureFiles(): Map<string, string> {
  const files = [
    ...WORKFLOW_DOCS,
    "apifn/cli/README.md",
    "apifn/examples/ci-cd/github-actions.yml",
    "apifn/python/pyproject.toml",
    ...discoverPublishablePackages(REPO_ROOT).map((dir) => `apifn/${dir}/package.json`),
  ];
  const contents = new Map(files.map((rel) => [rel, readUtf8(REPO_ROOT, rel)]));
  const { ref, errors } = checkCanonicalExample(REPO_ROOT, readStoredWorkflowFile);
  if (ref !== STORED_COMMIT) {
    throw new Error(
      `The CI example must pin the commit of the stored workflow copy, ${STORED_COMMIT}. ` +
        `After moving the pin, renew ${path.relative(REPO_ROOT, STORED_WORKFLOW_DIR)}.\n${errors.join("\n")}`,
    );
  }
  for (const [rel, storedPath] of STORED_WORKFLOW_FILES) contents.set(rel, readFileSync(storedPath, "utf8"));
  return contents;
}

/** Reads a workflow file from the stored copy, which only has the files of its own commit. */
function readStoredWorkflowFile(ref: string, relativePath: string): string | null {
  const storedPath = STORED_WORKFLOW_FILES.get(relativePath);
  return ref === STORED_COMMIT && storedPath ? readFileSync(storedPath, "utf8") : null;
}

function git(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? String(result.error) };
}

/** True in a full checkout. False in an exported tree, a shallow clone or a copy that has a single commit. */
function hasGitHistory(): boolean {
  if (!existsSync(path.join(REPO_ROOT, ".git"))) return false;
  const shallow = git("rev-parse", "--is-shallow-repository");
  // A checkout that Git cannot read must fail, not look like a copy without history.
  if (shallow.status !== 0) throw new Error(`Git cannot read this checkout: ${shallow.stderr}`);
  return shallow.stdout.trim() === "false" && git("rev-parse", "--verify", "--quiet", "HEAD^").status === 0;
}

describe("ApiFn canonical URLs, workflow pins, and release notes consistency (N-07 / N-08)", () => {
  let fixtureFiles: Map<string, string>;

  beforeAll(() => {
    fixtureFiles = loadFixtureFiles();
  });

  function createValidFixture(rootDir: string): void {
    for (const [rel, content] of fixtureFiles) {
      writeFixtureFile(rootDir, rel, content);
    }
  }

  it("repository example, metadata, workflow pins, and README release notes are consistent", () => {
    expect(checkDocsConsistency(REPO_ROOT, readStoredWorkflowFile)).toEqual([]);
  });

  it("stored workflow copy is identical to the files at the pinned commit in Git", (ctx) => {
    const pinned = git("rev-parse", ...[...STORED_WORKFLOW_FILES.keys()].map((rel) => `${STORED_COMMIT}^{commit}:${rel}`));
    if (pinned.status !== 0 && !hasGitHistory()) ctx.skip(`this copy of the repository has no history with ${STORED_COMMIT}`);
    expect(pinned.status, pinned.stderr).toBe(0);
    // Equal blob IDs mean equal bytes.
    const stored = git("hash-object", "--no-filters", ...STORED_WORKFLOW_FILES.values());
    expect(stored.stdout, stored.stderr).toBe(pinned.stdout);
  });

  it("rejects a nonexistent workflow revision even when all examples agree", async () => {
    const fixtureRoot = await tempDir("apifn-docs-missing-revision-");
    createValidFixture(fixtureRoot);
    for (const rel of [...WORKFLOW_DOCS, "apifn/examples/ci-cd/github-actions.yml"]) {
      const text = readUtf8(fixtureRoot, rel).replace(/@[0-9a-f]{40}/g, `@${"0".repeat(40)}`);
      writeFixtureFile(fixtureRoot, rel, text);
    }
    expect(checkDocsConsistency(fixtureRoot, readStoredWorkflowFile).join("\n"))
      .toMatch(/names missing workflow .* at @0{40}/);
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
      name: "rejects CI example jobs that pin different workflow revisions",
      mutate: (rootDir) => {
        const rel = "apifn/examples/ci-cd/github-actions.yml";
        const other = `  other:\n    uses: ${CANONICAL_REPO}/.github/workflows/apifn-api-check.yml@${"0".repeat(40)}\n`;
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replace(/^jobs:\n/m, `jobs:\n${other}`));
      },
      expected: /job api-check pins .* but an earlier job pins .*@0{40}/,
    },
    ...WORKFLOW_DOCS.map((rel) => ({
      name: `rejects a cli_version input in ${rel} that links to a moving lockfile`,
      mutate: (rootDir: string) => {
        const text = readUtf8(rootDir, rel).replace(/^(- `cli_version`.*\/blob\/)[0-9a-f]{40}/m, "$1dev");
        writeFixtureFile(rootDir, rel, text);
      },
      expected: /cli_version input does not link to the pinned CLI lockfile/,
    })),
    {
      name: "rejects a link to a moving lockfile that is not an inline Markdown link",
      mutate: (rootDir) => {
        const rel = "apifn/README.md";
        writeFixtureFile(rootDir, rel, `${readUtf8(rootDir, rel)}\n<${CANONICAL_HTTP_URL}/blob/dev/${WORKFLOW_INSTALL_LOCK}>\n`);
      },
      expected: /README\.md links to CLI lockfile \S+\/blob\/dev\//,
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
        writeFixtureFile(rootDir, rel, `${readUtf8(rootDir, rel)}      cli_version: "0.0.0-test"\n`);
      },
      expected: /cli_version=0\.0\.0-test disagrees with workflow default/,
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
      name: "rejects a public reference that uses a moving workflow ref",
      mutate: (rootDir) => {
        const rel = "apifn/docs/content/docs/reference/overview.md";
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replace(/@[0-9a-f]{40}/, "@dev"));
      },
      expected: /overview\.md workflow example must pin a 40-character commit SHA/,
    },
    {
      name: "rejects a missing npm table row even when the release notes name that package",
      mutate: (rootDir) => {
        const rel = "apifn/README.md";
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replace(/^\| \[`@apifn\/admin`\].*\n/m, ""));
      },
      expected: /"## npm packages" does not list @apifn\/admin/,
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
        pkg.version = "0.0.0-test";
        writeFixtureFile(rootDir, rel, `${JSON.stringify(pkg, null, 2)}\n`);
      },
      expected: /@apifn\/core \*\*0\.0\.0-test\*\*/,
    },
    {
      name: "rejects a missing Core release entry even when dependents still mention its version",
      mutate: (rootDir) => {
        const rel = "apifn/README.md";
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replace(/^1\. `@apifn\/core`.*\n/m, ""));
      },
      expected: /release notes do not record prepared @apifn\/core/,
    },
    {
      name: "rejects a wrong Svelte version in the shared renderer entry even when a later paragraph names the correct one",
      mutate: (rootDir) => {
        const rel = "apifn/README.md";
        const text = readUtf8(rootDir, rel).replace(
          /(`@apifn\/react` and\s+`@apifn\/svelte` )\*\*[^*]+\*\*(?=, `@apifn\/snippets`)/,
          "$1**0.0.0-test**",
        );
        writeFixtureFile(rootDir, rel, text);
      },
      expected: /release notes do not record prepared @apifn\/svelte/,
    },
    {
      name: "rejects Python version drift against README",
      mutate: (rootDir) => {
        const rel = "apifn/python/pyproject.toml";
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replace(/(^\[project\][\s\S]*?^version\s*=\s*")[^"]+/m, (_match, head: string) => `${head}0.0.0-test`));
      },
      expected: /pyproject\.toml version 0\.0\.0-test/,
    },
    {
      name: "rejects a public reference that omits the Python publication status",
      mutate: (rootDir) => {
        const rel = "apifn/docs/content/docs/reference/overview.md";
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replace("; not yet published to PyPI", ""));
      },
      expected: /overview\.md "## Python SDK" must distinguish/,
    },
    {
      name: "rejects workflow default diverging from CLI install lockfile",
      mutate: (rootDir) => {
        const installPackage = JSON.parse(readUtf8(rootDir, WORKFLOW_INSTALL_MANIFEST)) as {
          dependencies: Record<string, string>;
        };
        installPackage.dependencies["@apifn/cli"] = "0.0.0-test";
        writeFixtureFile(rootDir, WORKFLOW_INSTALL_MANIFEST, JSON.stringify(installPackage));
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
      name: "rejects a prepared version described as the latest published one",
      mutate: (rootDir) => {
        const rel = "apifn/README.md";
        const { version } = JSON.parse(readUtf8(rootDir, "apifn/sdk/package.json")) as PackageManifest;
        writeFixtureFile(rootDir, rel, withPublishedVersions(readUtf8(rootDir, rel), `\`@apifn/sdk\` **${version}**.`));
      },
      expected: /list prepared @apifn\/sdk .* as the latest published version/,
    },
    {
      name: "rejects a prepared version added to the already published ones",
      mutate: (rootDir) => {
        const rel = "apifn/README.md";
        const { version } = JSON.parse(readUtf8(rootDir, "apifn/sdk/package.json")) as PackageManifest;
        const status = `\`@apifn/sdk\` **0.0.0-test**. \`@apifn/sdk\` **${version}** is already published.`;
        writeFixtureFile(rootDir, rel, withPublishedVersions(readUtf8(rootDir, rel), status));
      },
      expected: /call @apifn\/sdk already published but list another latest version/,
    },
    {
      name: "rejects a package named twice in the published versions",
      mutate: (rootDir) => {
        const rel = "apifn/README.md";
        const status = "`@apifn/sdk`, and `@apifn/sdk` **0.0.0-test**.";
        writeFixtureFile(rootDir, rel, withPublishedVersions(readUtf8(rootDir, rel), status));
      },
      expected: /name @apifn\/sdk twice in the latest published versions/,
    },
    {
      name: "rejects a later sentence of a release list item that calls it published",
      mutate: (rootDir) => {
        const rel = "apifn/README.md";
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replace(/^4\. /m, "   Both are published.\n4. "));
      },
      expected: /release list calls a prepared entry published: `@apifn\/sdk`.* Both are published\./,
    },
    {
      name: "rejects a release list entry described as published",
      mutate: (rootDir) => {
        const rel = "apifn/README.md";
        writeFixtureFile(rootDir, rel, readUtf8(rootDir, rel).replace(/^3\. /m, "3. The published "));
      },
      expected: /release list calls a prepared entry published: The published `@apifn\/sdk`/,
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
