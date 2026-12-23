import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { exportEntries, matchExport, literalTargets } from "./package-exports.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const readJson = file => JSON.parse(readFileSync(file, "utf8"));
const releases = readJson(path.join(root, "release-packages.json"));
// A package name limits the comparison to that package. With its packed tarball (a release), that is the candidate, and
// nothing is built or packed here.
const [shardText = "0", countText = "1", only, tarball] = process.argv.slice(2);
const shard = Number(shardText);
const count = Number(countText);
if (!Number.isInteger(shard) || !Number.isInteger(count) || shard < 0 || shard >= count) {
  throw new Error("Expected zero-based shard index and positive shard count");
}
const candidates = tarball ? [{ name: only }]
  : releases.filter((entry, index) => index % count === shard && (!only || entry.name === only));
if (!candidates.length) throw new Error("No packages selected");

const totals = { pass: 0, flag: 0, warn: 0 };
const coverage = [
  "Node 22 synchronous loading",
  "runtime condition selection, including default conditions",
  "global TypeScript declaration clashes and type compatibility",
  "dynamic CommonJS exports and exported symbols",
];
for (const topic of coverage) console.log(`WARN unsupported, not checked: ${topic}`);

const registry = "https://registry.npmjs.org";
const run = (command, args, { cwd = root, env, timeout = 45_000 } = {}) => execFileSync(command, args, {
  cwd, env, timeout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024,
});

const packedManifest = file => JSON.parse(run("tar", ["-xOzf", file, "package/package.json"]));

function packedArtifact(source, destination) {
  // A repository or user npmrc can redirect scoped packages despite --registry.
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.toLowerCase().startsWith("npm_config_")));
  const [pack] = JSON.parse(run("npm", [
    "pack", "--json", "--ignore-scripts", "--registry", registry, "--fetch-retries=1",
    "--userconfig", path.join(destination, "user.npmrc"),
    "--globalconfig", path.join(destination, "global.npmrc"),
    "--pack-destination", destination, source,
  ], { cwd: destination, env }));
  const manifest = packedManifest(path.join(destination, pack.filename));
  const legacyRoot = manifest.main ? `./${manifest.main.replace(/^\.\//, "")}` : "./index.js";
  return {
    version: manifest.version,
    legacy: manifest.exports == null,
    entries: exportEntries(manifest.exports ?? legacyRoot),
    files: new Set(pack.files.map(file => file.path)),
  };
}

function simplePath(target) {
  return /^\.\/[\w@./-]+$/.test(target) &&
    target.slice(2).split("/").every(segment => !["", ".", "..", "node_modules"].includes(segment));
}

function entryState(artifact, subpath) {
  if (artifact.legacy && subpath !== ".") {
    return simplePath(subpath) && artifact.files.has(subpath.slice(2)) ? "present" : "unsupported";
  }
  const match = matchExport(artifact.entries, subpath);
  let unsupported = false;
  for (const literal of literalTargets(match?.target)) {
    const target = match.capture === undefined ? literal : literal.replaceAll("*", () => match.capture);
    if (!simplePath(target)) {
      unsupported = true;
    } else if (artifact.files.has(target.slice(2))) {
      return "present";
    }
  }
  // Legacy Node resolution can add extensions or resolve directories.
  return unsupported || artifact.legacy ? "unsupported" : "absent";
}

function compare(before, after) {
  const flags = [];
  const warnings = [];
  let checked = 0;
  for (const subpath of Object.keys(before.entries)) {
    if (subpath.includes("*")) {
      warnings.push(`${subpath} wildcard surface unsupported, not checked`);
      continue;
    }
    if (before.entries[subpath] === null) continue;
    if (entryState(before, subpath) !== "present") {
      warnings.push(`${subpath} has no verifiable published packed-file target`);
      continue;
    }
    const state = entryState(after, subpath);
    if (state === "unsupported") {
      warnings.push(`${subpath} candidate entry resolution unsupported, not checked`);
      continue;
    }
    checked++;
    if (state === "absent") flags.push(`${subpath} has no candidate packed-file target`);
  }
  if (!checked && !warnings.length) warnings.push("no comparable module entry points");
  return { flags, warnings, checked };
}

function versionParts(version) {
  const parts = /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.+)?$/.exec(version);
  if (!parts) throw new Error(`Unsupported version ${version}`);
  return [...parts.slice(1, 4).map(Number), parts[4]];
}

function inspect(entry) {
  const packagePath = tarball ? path.resolve(tarball) : path.join(root, entry.path);
  const manifest = tarball ? packedManifest(packagePath) : readJson(path.join(packagePath, "package.json"));
  const scratch = mkdtempSync(path.join(tmpdir(), "architecture-api-"));
  try {
    let release;
    try {
      release = packedArtifact(`${entry.name}@latest`, scratch);
    } catch (error) {
      const code = /(?:npm error code|npm ERR! code) (\w+)/.exec(error.stderr ?? "")?.[1];
      const message = code === "E404" || code === "ETARGET"
        ? "no latest npm release"
        : `comparison incomplete: registry lookup or pack inspection failed (${code ?? error.code ?? error.signal ?? "unknown error"})`;
      return { status: "warn", messages: [message] };
    }
    const [oldMajor, oldMinor, oldPatch, oldPre] = versionParts(release.version);
    const [major, minor, patch, pre] = versionParts(manifest.version);
    const order = major - oldMajor || minor - oldMinor || patch - oldPatch;
    if (order < 0 || (order === 0 && pre && !oldPre)) {
      return { status: "warn", messages: [`checkout ${manifest.version} is behind npm latest ${release.version}`] };
    }
    if (order === 0 && oldPre && pre && oldPre !== pre) {
      return { status: "warn", messages: ["different prerelease versions at the same version tuple"] };
    }
    if (!tarball && manifest.scripts?.build) {
      run(process.execPath, [path.join(root, "node_modules", "turbo", "bin", "turbo"),
        "run", "build", `--filter=${entry.name}...`, "--concurrency=1"], { timeout: 90_000 });
    }
    const { flags, warnings, checked } = compare(release, packedArtifact(packagePath, scratch));
    const bumped = major > oldMajor || (oldMajor === 0 && minor > oldMinor);
    const status = flags.length && !bumped ? "flag" : warnings.length ? "warn" : "pass";
    return {
      status,
      messages: [`${release.version} → ${manifest.version} (${checked} exact entry points compared)`,
        ...flags.map(flag => bumped ? `covered by version bump: ${flag}` : flag),
        ...warnings],
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

for (const candidate of candidates) {
  let result;
  try {
    result = inspect(candidate);
  } catch (error) {
    const detail = String(error.stderr || error.message).trim().split("\n").slice(-3).join(" ");
    result = { status: "warn", messages: [`comparison incomplete: ${detail}`] };
  }
  totals[result.status]++;
  console.log(`${result.status.toUpperCase()} ${candidate.name}: ${result.messages.join("; ")}`);
}
const hasWarnings = totals.warn > 0 || coverage.length > 0;
const status = totals.flag ? "flag" : hasWarnings ? "warn" : "pass";
console.log(`ARCHITECTURE_REPORT public-api ${status} (shard ${shard + 1}/${count}, ${totals.pass} pass, ${totals.flag} flag, ${totals.warn} warn; ${coverage.length} coverage warnings)`);
