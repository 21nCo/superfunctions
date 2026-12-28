#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { parsePnpmLock, pnpmPackageGraph } from "./workspace-lock.mjs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { compareSemver } from "./verify-uifn-version-bump.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CATALOGS_PREFIX = "uifn/catalogs/";
const ROOT_DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const TRANSITIVE_DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];

/**
 * Explicit exclusions from the UIfn catalog toolchain floor check.
 *
 * Every guarded package reachable from an in-scope catalog workspace is checked
 * regardless of whether npm nests or hoists intermediate dependencies; any
 * exception must be listed here with its justification.
 */
export const CATALOG_TOOLCHAIN_EXCLUSIONS = Object.freeze({
  workspaces: Object.freeze({
    "uifn/catalogs/solid": Object.freeze({
      reason:
        "Out of UIF-196 scope: @solidjs/start and vinxi@0.4.3 depend on root vite@5.x (a separate major line).",
    }),
  }),
  edges: Object.freeze([
    Object.freeze({
      fromPackage: "vitefu",
      field: "peerDependencies",
      optionalOnly: true,
      dependency: "vite",
      reason:
        "vitefu declares vite only as an optional TypeScript-type peerDependency (import type in src/index.d.ts) and never imports or executes vite at runtime; npm hoists vitefu to root node_modules/vitefu.",
    }),
  ]),
});

/**
 * Minimum advisory-free versions (within each package's current major line) for
 * UIfn catalog toolchain packages in the lockfile (UIF-196 / audit UIFN-07).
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
  if (packages[from]?.targets) {
    const target = packages[from].targets[packageName];
    return target && Object.hasOwn(packages, target) ? target : undefined;
  }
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

function packageNameOfLockEntry(lockKey, entry) {
  if (typeof entry?.name === "string" && entry.name.length > 0) {
    return entry.name;
  }
  return packageNameFromLockKey(lockKey);
}

function isOptionalEdge(entry, field, depName) {
  if (field === "optionalDependencies") return true;
  if (field === "peerDependencies") {
    return Boolean(entry?.peerDependenciesMeta?.[depName]?.optional);
  }
  return false;
}

function findEdgeExclusion({ fromKey, fromEntry, field, depName, optional, guardedName, exclusions }) {
  const rules = exclusions?.edges;
  if (!Array.isArray(rules) || rules.length === 0) return null;
  const fromPackage = packageNameOfLockEntry(fromKey, fromEntry);
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") continue;
    if (rule.fromPackage && rule.fromPackage !== fromPackage) continue;
    if (rule.fromLockKey && rule.fromLockKey !== fromKey) continue;
    if (rule.field && rule.field !== field) continue;
    if (rule.optionalOnly && !optional) continue;
    if (rule.dependency && rule.dependency !== guardedName && rule.dependency !== depName) continue;
    return rule;
  }
  return null;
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
 * reachable from in-scope `uifn/catalogs/` workspaces (whether nested or
 * hoisted by npm) in a parsed `package-lock.json` document.
 */
export function verifyCatalogToolchainLockfile(
  lockfile,
  floors = CATALOG_TOOLCHAIN_FLOORS,
  exclusions = CATALOG_TOOLCHAIN_EXCLUSIONS,
) {
  if (!lockfile || typeof lockfile !== "object" || !lockfile.packages || typeof lockfile.packages !== "object") {
    return {
      ok: false,
      resolutions: [],
      excluded: [],
      violations: [
        {
          package: null,
          catalog: null,
          source: null,
          field: null,
          target: null,
          version: null,
          floor: null,
          reason: "lockfile is missing a top-level packages object",
        },
      ],
    };
  }

  const packages = lockfile.packages;
  const resolutions = [];
  const excluded = [];
  const violations = [];
  const seen = new Set();
  const seenExcluded = new Set();
  const checkedTargets = new Set();

  const recordExclusion = (record) => {
    const key = [
      record.kind,
      record.catalog ?? "",
      record.workspace ?? "",
      record.package ?? "",
      record.source ?? "",
      record.field ?? "",
      record.target ?? "",
    ].join("\0");
    if (seenExcluded.has(key)) return;
    seenExcluded.add(key);
    excluded.push(record);
  };

  const recordCheck = ({ packageName, catalog = null, source, field = null, target, policy }) => {
    const dedupeKey = `${packageName}\0${catalog ?? ""}\0${source}\0${field ?? ""}\0${target ?? ""}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);

    if (!target || !Object.hasOwn(packages, target)) {
      violations.push({
        package: packageName,
        catalog,
        source,
        field,
        target: target ?? null,
        version: null,
        floor: policy.floor,
        advisoriesCleared: policy.advisoriesCleared,
        reason: `could not resolve ${packageName} from ${source} in the lockfile`,
      });
      return;
    }

    checkedTargets.add(`${packageName}\0${target}`);
    const version = packages[target]?.version ?? null;
    resolutions.push({
      package: packageName,
      catalog,
      source,
      field,
      target,
      version,
      floor: policy.floor,
    });

    const check = isVersionBelowFloor(version, policy.floor);
    if (!check.ok) {
      violations.push({
        package: packageName,
        catalog,
        source,
        field,
        target,
        version,
        floor: policy.floor,
        advisoriesCleared: policy.advisoriesCleared,
        reason: check.reason,
      });
    }
  };

  const requiredWorkspaces = new Set();
  const inScopeWorkspaces = new Set();
  const excludedWorkspaces = new Set();

  // 1. Check required workspace declarations from the floor table.
  for (const [packageName, policy] of Object.entries(floors)) {
    requiredWorkspaces.add(policy.workspace);
    const workspaceEntry = packages[policy.workspace];
    if (!workspaceEntry || typeof workspaceEntry !== "object") {
      violations.push({
        package: packageName,
        catalog: policy.workspace,
        source: policy.workspace,
        field: null,
        target: null,
        version: null,
        floor: policy.floor,
        advisoriesCleared: policy.advisoriesCleared,
        reason: `workspace ${policy.workspace} is missing from the lockfile`,
      });
      continue;
    }
    inScopeWorkspaces.add(policy.workspace);
    const target = resolveLockEntry(packages, policy.workspace, packageName);
    recordCheck({
      packageName,
      catalog: policy.workspace,
      source: policy.workspace,
      field: null,
      target,
      policy,
    });
  }

  // 2. Discover all remaining catalog workspaces under uifn/catalogs/.
  const workspaceExclusionMap = exclusions?.workspaces ?? {};
  for (const [lockKey, entry] of Object.entries(packages)) {
    if (!lockKey.startsWith(CATALOGS_PREFIX) || lockKey.includes("node_modules/")) continue;
    if (!entry || typeof entry !== "object") continue;
    if (!requiredWorkspaces.has(lockKey) && Object.hasOwn(workspaceExclusionMap, lockKey)) {
      excludedWorkspaces.add(lockKey);
      recordExclusion({
        kind: "workspace",
        workspace: lockKey,
        reason: workspaceExclusionMap[lockKey]?.reason ?? "explicitly excluded",
      });
      continue;
    }
    inScopeWorkspaces.add(lockKey);
  }

  // 3. Walk the full dependency graph reachable from every in-scope catalog
  //    workspace (including hoisted root node_modules/ entries and linked workspaces).
  for (const catalogWorkspace of [...inScopeWorkspaces].sort()) {
    const visited = new Set([catalogWorkspace]);
    const queue = [catalogWorkspace];

    while (queue.length > 0) {
      const fromKey = queue.shift();
      const fromEntry = packages[fromKey];
      if (!fromEntry || typeof fromEntry !== "object") continue;

      const fields = fromKey === catalogWorkspace ? ROOT_DEPENDENCY_FIELDS : TRANSITIVE_DEPENDENCY_FIELDS;
      for (const field of fields) {
        const deps = fromEntry[field];
        if (!deps || typeof deps !== "object") continue;

        for (const depName of Object.keys(deps)) {
          const optional = isOptionalEdge(fromEntry, field, depName);
          const target = resolveLockEntry(packages, fromKey, depName);
          const targetEntry = target ? packages[target] : null;
          const resolvedName =
            targetEntry && typeof targetEntry.name === "string" && targetEntry.name.length > 0
              ? targetEntry.name
              : depName;
          const guardedName = Object.hasOwn(floors, depName)
            ? depName
            : Object.hasOwn(floors, resolvedName)
              ? resolvedName
              : null;

          if (guardedName) {
            const exclusion = findEdgeExclusion({
              fromKey,
              fromEntry,
              field,
              depName,
              optional,
              guardedName,
              exclusions,
            });
            if (exclusion) {
              recordExclusion({
                kind: "edge",
                catalog: catalogWorkspace,
                package: guardedName,
                source: fromKey,
                field,
                target: target ?? null,
                version: targetEntry?.version ?? null,
                reason: exclusion.reason ?? "explicitly excluded",
              });
              continue;
            }
            if (!optional || target) {
              // Avoid duplicating the direct required-workspace check already recorded in step 1.
              const alreadyRecordedDirect =
                fromKey === catalogWorkspace &&
                seen.has(`${guardedName}\0${catalogWorkspace}\0${catalogWorkspace}\0\0${target ?? ""}`);
              if (!alreadyRecordedDirect) {
                recordCheck({
                  packageName: guardedName,
                  catalog: catalogWorkspace,
                  source: fromKey,
                  field,
                  target,
                  policy: floors[guardedName],
                });
              }
            }
          }

          if (target && !visited.has(target)) {
            visited.add(target);
            queue.push(target);
          }
        }
      }
    }
  }

  // 4. Defense-in-depth: check any additional nested lockfile resolutions under
  //    in-scope uifn/catalogs/**/node_modules/<pkg> not already reached above.
  const isUnderExcludedWorkspace = (lockKey) => {
    for (const ws of excludedWorkspaces) {
      if (lockKey === ws || lockKey.startsWith(`${ws}/`)) return true;
    }
    return false;
  };

  for (const [lockKey, entry] of Object.entries(packages)) {
    if (!lockKey.startsWith(CATALOGS_PREFIX) || !lockKey.includes("node_modules/")) continue;
    if (isUnderExcludedWorkspace(lockKey)) continue;
    const packageName = packageNameOfLockEntry(lockKey, entry);
    if (!packageName || !Object.hasOwn(floors, packageName)) continue;
    const target =
      entry?.link && typeof entry.resolved === "string" && Object.hasOwn(packages, entry.resolved)
        ? entry.resolved
        : lockKey;
    if (checkedTargets.has(`${packageName}\0${target}`)) continue;
    recordCheck({
      packageName,
      catalog: null,
      source: lockKey,
      field: null,
      target,
      policy: floors[packageName],
    });
  }

  resolutions.sort((a, b) =>
    a.package.localeCompare(b.package) ||
    (a.catalog ?? "").localeCompare(b.catalog ?? "") ||
    a.source.localeCompare(b.source) ||
    (a.field ?? "").localeCompare(b.field ?? "") ||
    a.target.localeCompare(b.target),
  );

  excluded.sort((a, b) =>
    a.kind.localeCompare(b.kind) ||
    (a.workspace ?? "").localeCompare(b.workspace ?? "") ||
    (a.catalog ?? "").localeCompare(b.catalog ?? "") ||
    (a.package ?? "").localeCompare(b.package ?? "") ||
    (a.source ?? "").localeCompare(b.source ?? ""),
  );

  return {
    ok: violations.length === 0,
    resolutions,
    excluded,
    violations,
  };
}

function parseCliLockfile(argv) {
  let lockfilePath = path.join(repoRoot, "pnpm-lock.yaml");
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
    const source = readFileSync(lockfilePath, "utf8");
    const lockfile = lockfilePath.endsWith(".yaml") ? pnpmPackageGraph(parsePnpmLock(source)) : JSON.parse(source);
    const result = verifyCatalogToolchainLockfile(lockfile);
    const summary = {
      ok: result.ok,
      command: "verify-uifn-catalog-toolchain",
      lockfile: path.relative(repoRoot, lockfilePath) || lockfilePath,
      floors: CATALOG_TOOLCHAIN_FLOORS,
      exclusions: CATALOG_TOOLCHAIN_EXCLUSIONS,
      resolutions: result.resolutions,
      excluded: result.excluded,
      violations: result.violations,
    };
    if (!result.ok) {
      console.error("UIfn catalog toolchain lockfile check failed:");
      for (const violation of result.violations) {
        const origin =
          violation.catalog && violation.source && violation.catalog !== violation.source
            ? `${violation.catalog} via ${violation.source}`
            : violation.source ?? "<lockfile>";
        const fieldSuffix = violation.field ? ` [${violation.field}]` : "";
        const where = violation.target ? `${origin}${fieldSuffix} -> ${violation.target}` : `${origin}${fieldSuffix}`;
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
