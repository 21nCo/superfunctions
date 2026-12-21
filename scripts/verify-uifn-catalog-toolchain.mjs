#!/usr/bin/env node

import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { compareSemver } from "./verify-uifn-version-bump.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CATALOGS_PREFIX = "uifn/catalogs/";
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"];

/**
 * Minimum advisory-free versions (within each package's current major line) for
 * UIfn catalog toolchain packages in package-lock.json (UIF-196 / audit UIFN-07).
 *
 * Advisories with no fix in the current major line are explicitly recorded as
 * deferred to UIF-190 and are not claimed cleared here.
 */
export const CATALOG_TOOLCHAIN_FLOORS = Object.freeze({
  next: Object.freeze({
    workspace: "uifn/catalogs/react",
    floor: "16.4.5",
    major: 16,
    advisoriesCleared: Object.freeze([
      "GHSA-6gpp-xcg3-4w24",
      "GHSA-m99w-x7hq-7vfj",
      "GHSA-89xv-2m56-2m9x",
      "GHSA-68g3-v927-f742",
      "GHSA-4633-3j49-mh5q",
      "GHSA-4c39-4ccg-62r3",
      "GHSA-p9j2-gv94-2wf4",
      "GHSA-q8wf-6r8g-63ch",
      "GHSA-955p-x3mx-jcvp",
      "GHSA-p293-qw3h-jr36",
      "GHSA-2xp9-vwfh-vxw4",
      "GHSA-vcvr-r3jv-pc5j",
      "GHSA-4jqv-mc3x-m676",
      "GHSA-39w2-rjm5-chcv",
      "GHSA-f87g-xv8r-7p7x",
      "GHSA-mcj8-r9mp-w47p",
      "GHSA-cjq9-62q9-8jv4",
      "GHSA-2464-fhr4-w9xw",
      "GHSA-p3m5-59mp-jv5r",
      "GHSA-673q-mjm6-r5xr",
      "GHSA-vc7v-qv4w-wrv8",
      "GHSA-7qx7-33qx-rqx2",
      "GHSA-f3mh-rxg3-f5g2",
      "GHSA-pc58-hwjq-p385",
      "GHSA-rhh4-g77r-r9qj",
    ]),
    deferredAdvisories: Object.freeze([]),
    deferredTo: null,
  }),
  "@sveltejs/kit": Object.freeze({
    workspace: "uifn/catalogs/svelte",
    floor: "2.70.4",
    major: 2,
    advisoriesCleared: Object.freeze([
      "GHSA-29g2-3rmr-qm68",
      "GHSA-mw6w-2fmv-pvw3",
      "GHSA-rqp5-r3wg-vg35",
    ]),
    // Fixed only in @sveltejs/kit 3.x (and cookie >=0.7.0 in 3.x); deferred to UIF-190.
    deferredAdvisories: Object.freeze([
      "GHSA-pfhg-q3qv-9q6r",
      "GHSA-27mw-82g8-phjj",
      "GHSA-3r8g-jcqq-3p5j",
      "GHSA-6cf5-gc4q-fm3x",
      "GHSA-pxg6-pf52-xh8x",
    ]),
    deferredTo: "UIF-190",
  }),
  "@sveltejs/adapter-static": Object.freeze({
    workspace: "uifn/catalogs/svelte",
    floor: "3.0.11",
    major: 3,
    advisoriesCleared: Object.freeze(["GHSA-jf9x-2fg2-hx4w"]),
    deferredAdvisories: Object.freeze([]),
    deferredTo: null,
  }),
  vite: Object.freeze({
    workspace: "uifn/catalogs/svelte",
    floor: "7.3.8",
    major: 7,
    advisoriesCleared: Object.freeze([
      "GHSA-698v-4r3x-3vcv",
      "GHSA-r825-w8mm-5pxw",
      "GHSA-587h-7wmj-h5pm",
      "GHSA-9jrq-w75r-8gcw",
      "GHSA-rq7h-c2jc-7f22",
      "GHSA-p4f5-76q4-ffq7",
    ]),
    deferredAdvisories: Object.freeze([]),
    deferredTo: null,
  }),
});

/**
 * Resolves `packageName` from lockfile location `from` the way Node walks
 * `node_modules` directories.
 */
export function resolveLockEntry(packages, from, packageName) {
  let base = from;
  for (;;) {
    const candidate = base ? `${base}/node_modules/${packageName}` : `node_modules/${packageName}`;
    if (Object.hasOwn(packages, candidate)) {
      const entry = packages[candidate];
      if (entry?.link && typeof entry.resolved === "string" && Object.hasOwn(packages, entry.resolved)) {
        return entry.resolved;
      }
      return candidate;
    }
    if (!base) return undefined;
    const nested = base.lastIndexOf("/node_modules/");
    if (nested >= 0) base = base.slice(0, nested);
    else if (base.startsWith("node_modules/")) base = "";
    else base = base.includes("/") ? base.slice(0, base.lastIndexOf("/")) : "";
  }
}

function packageNameFromLockKey(lockKey) {
  const marker = "node_modules/";
  const index = lockKey.lastIndexOf(marker);
  if (index < 0) return null;
  const tail = lockKey.slice(index + marker.length);
  if (!tail) return null;
  const parts = tail.split("/");
  if (parts[0].startsWith("@")) {
    return parts.length === 2 ? `${parts[0]}/${parts[1]}` : null;
  }
  return parts.length === 1 ? parts[0] : null;
}

function isVersionBelowFloor(version, floor) {
  if (typeof version !== "string" || version.length === 0) {
    return { ok: false, reason: `missing or non-string version (${JSON.stringify(version)})` };
  }
  try {
    const cmp = compareSemver(version, floor);
    if (cmp < 0) {
      return { ok: false, reason: `resolved ${version} is below advisory-free floor ${floor}` };
    }
    return { ok: true, reason: null };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Verifies every resolution of the guarded UIfn catalog toolchain packages
 * under `uifn/catalogs/` in a parsed `package-lock.json` document.
 */
export function verifyCatalogToolchainLockfile(lockfile, floors = CATALOG_TOOLCHAIN_FLOORS) {
  if (!lockfile || typeof lockfile !== "object" || !lockfile.packages || typeof lockfile.packages !== "object") {
    return {
      ok: false,
      resolutions: [],
      violations: [
        {
          package: null,
          source: null,
          target: null,
          version: null,
          floor: null,
          reason: "package-lock.json is missing a top-level packages object",
        },
      ],
    };
  }

  const packages = lockfile.packages;
  const resolutions = [];
  const violations = [];
  const seen = new Set();
  const checkedTargets = new Set();

  const recordCheck = ({ packageName, source, target, policy }) => {
    const dedupeKey = `${packageName}\0${source}\0${target ?? ""}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);

    if (!target || !Object.hasOwn(packages, target)) {
      violations.push({
        package: packageName,
        source,
        target: target ?? null,
        version: null,
        floor: policy.floor,
        advisoriesCleared: policy.advisoriesCleared,
        reason: `could not resolve ${packageName} from ${source} in package-lock.json`,
      });
      return;
    }

    checkedTargets.add(`${packageName}\0${target}`);
    const version = packages[target]?.version ?? null;
    resolutions.push({
      package: packageName,
      source,
      target,
      version,
      floor: policy.floor,
    });

    const check = isVersionBelowFloor(version, policy.floor);
    if (!check.ok) {
      violations.push({
        package: packageName,
        source,
        target,
        version,
        floor: policy.floor,
        advisoriesCleared: policy.advisoriesCleared,
        reason: check.reason,
      });
    }
  };

  // 1. Check required workspace declarations from the floor table.
  for (const [packageName, policy] of Object.entries(floors)) {
    const workspaceEntry = packages[policy.workspace];
    if (!workspaceEntry || typeof workspaceEntry !== "object") {
      violations.push({
        package: packageName,
        source: policy.workspace,
        target: null,
        version: null,
        floor: policy.floor,
        advisoriesCleared: policy.advisoriesCleared,
        reason: `workspace ${policy.workspace} is missing from package-lock.json`,
      });
      continue;
    }
    const target = resolveLockEntry(packages, policy.workspace, packageName);
    recordCheck({ packageName, source: policy.workspace, target, policy });
  }

  // 2. Check every workspace under uifn/catalogs/ that directly declares any guarded package.
  for (const [lockKey, entry] of Object.entries(packages)) {
    if (!lockKey.startsWith(CATALOGS_PREFIX) || lockKey.includes("node_modules/")) continue;
    if (!entry || typeof entry !== "object") continue;
    for (const field of DEPENDENCY_FIELDS) {
      const deps = entry[field];
      if (!deps || typeof deps !== "object") continue;
      for (const packageName of Object.keys(deps)) {
        if (!Object.hasOwn(floors, packageName)) continue;
        const target = resolveLockEntry(packages, lockKey, packageName);
        recordCheck({ packageName, source: lockKey, target, policy: floors[packageName] });
      }
    }
  }

  // 3. Check any additional nested lockfile resolutions under uifn/catalogs/**/node_modules/<pkg>.
  for (const [lockKey, entry] of Object.entries(packages)) {
    if (!lockKey.startsWith(CATALOGS_PREFIX) || !lockKey.includes("node_modules/")) continue;
    const packageName = packageNameFromLockKey(lockKey);
    if (!packageName || !Object.hasOwn(floors, packageName)) continue;
    const target =
      entry?.link && typeof entry.resolved === "string" && Object.hasOwn(packages, entry.resolved)
        ? entry.resolved
        : lockKey;
    if (checkedTargets.has(`${packageName}\0${target}`)) continue;
    recordCheck({ packageName, source: lockKey, target, policy: floors[packageName] });
  }

  resolutions.sort((a, b) =>
    a.package.localeCompare(b.package) ||
    a.source.localeCompare(b.source) ||
    a.target.localeCompare(b.target),
  );

  return {
    ok: violations.length === 0,
    resolutions,
    violations,
  };
}

function parseCliLockfile(argv) {
  let lockfilePath = path.join(repoRoot, "package-lock.json");
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--lockfile") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--lockfile requires a path argument");
      }
      lockfilePath = path.resolve(process.cwd(), next);
      i += 1;
    } else if (arg.startsWith("--lockfile=")) {
      const value = arg.slice("--lockfile=".length);
      if (!value) {
        throw new Error("--lockfile= requires a non-empty path");
      }
      lockfilePath = path.resolve(process.cwd(), value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return lockfilePath;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const lockfilePath = parseCliLockfile(process.argv.slice(2));
    const lockfile = JSON.parse(readFileSync(lockfilePath, "utf8"));
    const result = verifyCatalogToolchainLockfile(lockfile);
    const summary = {
      ok: result.ok,
      command: "verify-uifn-catalog-toolchain",
      lockfile: path.relative(repoRoot, lockfilePath) || lockfilePath,
      floors: CATALOG_TOOLCHAIN_FLOORS,
      resolutions: result.resolutions,
      violations: result.violations,
    };
    if (!result.ok) {
      console.error("UIfn catalog toolchain lockfile check failed:");
      for (const violation of result.violations) {
        const where = violation.target ? `${violation.source} -> ${violation.target}` : violation.source ?? "<lockfile>";
        const label = violation.package ?? "<lockfile>";
        console.error(`  - ${label} (${where}): ${violation.reason}`);
      }
      console.error(JSON.stringify(summary, null, 2));
      process.exit(1);
    }
    console.log(JSON.stringify(summary, null, 2));
  } catch (error) {
    console.error(`verify-uifn-catalog-toolchain error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
