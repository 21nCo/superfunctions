import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CATALOG_TOOLCHAIN_EXCLUSIONS,
  CATALOG_TOOLCHAIN_FLOORS,
  resolveLockEntry,
  verifyCatalogToolchainLockfile,
} from "./verify-uifn-catalog-toolchain.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = path.join(repoRoot, "scripts", "verify-uifn-catalog-toolchain.mjs");

function makePassingLockfile() {
  return {
    packages: {
      "uifn/catalogs/react": {
        dependencies: { next: "16.4.5" },
      },
      "uifn/catalogs/react/node_modules/next": {
        version: "16.4.5",
      },
      "uifn/catalogs/svelte": {
        dependencies: { "@sveltejs/kit": "2.70.4" },
        devDependencies: {
          "@sveltejs/adapter-static": "3.0.11",
          vite: "^7.3.8",
        },
      },
      "uifn/catalogs/svelte/node_modules/@sveltejs/kit": {
        version: "2.70.4",
      },
      "uifn/catalogs/svelte/node_modules/@sveltejs/adapter-static": {
        version: "3.0.11",
      },
      "uifn/catalogs/svelte/node_modules/vite": {
        version: "7.3.8",
      },
    },
  };
}

test("passes when all catalog toolchain packages meet or exceed recorded floors", () => {
  const result = verifyCatalogToolchainLockfile(makePassingLockfile());
  assert.equal(result.ok, true);
  assert.equal(result.violations.length, 0);
  assert.equal(result.resolutions.length, 4);
});

test("records cleared advisory IDs for every guarded package floor", () => {
  for (const [pkg, policy] of Object.entries(CATALOG_TOOLCHAIN_FLOORS)) {
    assert.ok(policy.floor.length > 0, `${pkg} must declare a floor`);
    assert.ok(policy.advisoriesCleared.length > 0, `${pkg} must list cleared advisory IDs`);
    for (const id of policy.advisoriesCleared) {
      assert.match(id, /^GHSA-/, `${pkg} advisory ${id} must be a GHSA ID`);
    }
  }
});

test("fails when hoisted root resolutions drop below the catalog floors", () => {
  const lockfile = {
    packages: {
      "node_modules/@sveltejs/kit": { version: "2.69.3" },
      "node_modules/@sveltejs/adapter-static": { version: "3.0.10" },
      "uifn/catalogs/react": { dependencies: { next: "16.2.10" } },
      "uifn/catalogs/react/node_modules/next": { version: "16.2.10" },
      "uifn/catalogs/svelte": {
        dependencies: { "@sveltejs/kit": "2.69.3" },
        devDependencies: {
          "@sveltejs/adapter-static": "3.0.10",
          vite: "^7.3.1",
        },
      },
      "uifn/catalogs/svelte/node_modules/vite": { version: "7.3.6" },
    },
  };
  const result = verifyCatalogToolchainLockfile(lockfile);
  assert.equal(result.ok, false);
  const violatingPackages = [...new Set(result.violations.map((v) => v.package))].sort();
  assert.deepEqual(violatingPackages, ["@sveltejs/adapter-static", "@sveltejs/kit", "next", "vite"]);
});

test("fails when a nested transitive copy under uifn/catalogs/ is below floor", () => {
  const lockfile = makePassingLockfile();
  lockfile.packages["uifn/catalogs/svelte/node_modules/some-plugin/node_modules/vite"] = {
    version: "7.3.6",
  };
  const result = verifyCatalogToolchainLockfile(lockfile);
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].package, "vite");
  assert.equal(result.violations[0].target, "uifn/catalogs/svelte/node_modules/some-plugin/node_modules/vite");
});

test("fails when a prerelease version precedes the stable floor", () => {
  const lockfile = makePassingLockfile();
  lockfile.packages["uifn/catalogs/react/node_modules/next"].version = "16.4.5-canary.0";
  const result = verifyCatalogToolchainLockfile(lockfile);
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].package, "next");
});

test("fails closed when a catalog workspace or package resolution is missing", () => {
  const lockfile = makePassingLockfile();
  delete lockfile.packages["uifn/catalogs/svelte/node_modules/@sveltejs/adapter-static"];
  const result = verifyCatalogToolchainLockfile(lockfile);
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].package, "@sveltejs/adapter-static");
  assert.match(result.violations[0].reason, /could not resolve/);
});

test("resolves hoisted entries along Node module lookup order", () => {
  const packages = {
    "node_modules/@sveltejs/kit": { version: "2.70.4" },
    "uifn/catalogs/svelte": {},
  };
  assert.equal(
    resolveLockEntry(packages, "uifn/catalogs/svelte", "@sveltejs/kit"),
    "node_modules/@sveltejs/kit",
  );
});

test("CLI passes on the repository lockfile and fails on a drifted lockfile", () => {
  const passRun = spawnSync(process.execPath, [scriptPath], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(passRun.status, 0, passRun.stderr);
  const parsed = JSON.parse(passRun.stdout);
  assert.equal(parsed.ok, true);

  const viteResolution = parsed.resolutions.find(
    (entry) =>
      entry.package === "vite" &&
      entry.catalog === "uifn/catalogs/svelte" &&
      entry.source === "uifn/catalogs/svelte",
  );
  assert.ok(viteResolution?.target, "expected verifier to report Svelte catalog vite resolution");

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "uifn-catalog-toolchain-test-"));
  try {
    const drifted = JSON.parse(readFileSync(path.join(repoRoot, "package-lock.json"), "utf8"));
    assert.ok(
      Object.hasOwn(drifted.packages, viteResolution.target),
      `expected ${viteResolution.target} in package-lock.json`,
    );
    drifted.packages[viteResolution.target].version = "7.3.6";
    const tmpLock = path.join(tmpDir, "package-lock.json");
    writeFileSync(tmpLock, `${JSON.stringify(drifted)}\n`);
    const failRun = spawnSync(process.execPath, [scriptPath, "--lockfile", tmpLock], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    assert.equal(failRun.status, 1);
    assert.match(failRun.stderr, /vite/);
    assert.match(failRun.stderr, /7\.3\.6/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("fails when a hoisted transitive dependency or peer resolves below floor", () => {
  const lockfile = makePassingLockfile();
  lockfile.packages["uifn/catalogs/svelte"].devDependencies["@sveltejs/vite-plugin-svelte"] = "^6.2.4";
  lockfile.packages["node_modules/@sveltejs/vite-plugin-svelte"] = {
    version: "6.2.4",
    peerDependencies: { vite: "^6.3.0 || ^7.0.0" },
  };
  lockfile.packages["node_modules/vite"] = { version: "5.4.21" };

  const result = verifyCatalogToolchainLockfile(lockfile);
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].package, "vite");
  assert.equal(result.violations[0].catalog, "uifn/catalogs/svelte");
  assert.equal(result.violations[0].source, "node_modules/@sveltejs/vite-plugin-svelte");
  assert.equal(result.violations[0].field, "peerDependencies");
  assert.equal(result.violations[0].target, "node_modules/vite");
});

test("fails when a hoisted non-excluded optional peer resolves below floor", () => {
  const lockfile = makePassingLockfile();
  lockfile.packages["uifn/catalogs/svelte"].devDependencies["some-hoisted-plugin"] = "^1.0.0";
  lockfile.packages["node_modules/some-hoisted-plugin"] = {
    version: "1.0.0",
    peerDependencies: { vite: "*" },
    peerDependenciesMeta: { vite: { optional: true } },
  };
  lockfile.packages["node_modules/vite"] = { version: "5.4.21" };

  const result = verifyCatalogToolchainLockfile(lockfile);
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].package, "vite");
  assert.equal(result.violations[0].source, "node_modules/some-hoisted-plugin");
  assert.equal(result.violations[0].target, "node_modules/vite");
});

test("excludes only vitefu optional peerDependencies on vite and rejects non-optional or runtime vite edges from vitefu", () => {
  const excludedLockfile = makePassingLockfile();
  excludedLockfile.packages["uifn/catalogs/svelte"].devDependencies["@sveltejs/vite-plugin-svelte"] = "^6.2.4";
  excludedLockfile.packages["uifn/catalogs/svelte/node_modules/@sveltejs/vite-plugin-svelte"] = {
    version: "6.2.4",
    dependencies: { vitefu: "^1.1.1" },
    peerDependencies: { vite: "^7.0.0" },
  };
  excludedLockfile.packages["node_modules/vitefu"] = {
    version: "1.1.3",
    peerDependencies: { vite: "^5.0.0 || ^7.0.0" },
    peerDependenciesMeta: { vite: { optional: true } },
  };
  excludedLockfile.packages["node_modules/vite"] = { version: "5.4.21" };

  const excludedResult = verifyCatalogToolchainLockfile(excludedLockfile);
  assert.equal(excludedResult.ok, true);
  assert.equal(excludedResult.violations.length, 0);
  assert.ok(
    excludedResult.excluded.some(
      (entry) =>
        entry.kind === "edge" &&
        entry.source === "node_modules/vitefu" &&
        entry.package === "vite" &&
        entry.target === "node_modules/vite",
    ),
  );

  // Nested vitefu optional peerDependencies on vite must also be excluded by package name.
  const nestedVitefuLockfile = structuredClone(excludedLockfile);
  nestedVitefuLockfile.packages["uifn/catalogs/svelte/node_modules/vitefu"] =
    nestedVitefuLockfile.packages["node_modules/vitefu"];
  delete nestedVitefuLockfile.packages["node_modules/vitefu"];
  const nestedVitefuResult = verifyCatalogToolchainLockfile(nestedVitefuLockfile);
  assert.equal(nestedVitefuResult.ok, true);
  assert.equal(nestedVitefuResult.violations.length, 0);
  assert.ok(
    nestedVitefuResult.excluded.some(
      (entry) =>
        entry.kind === "edge" &&
        entry.source === "uifn/catalogs/svelte/node_modules/vitefu" &&
        entry.field === "peerDependencies" &&
        entry.package === "vite",
    ),
  );

  // Removing optional: true must fail.
  const requiredPeerLockfile = structuredClone(excludedLockfile);
  delete requiredPeerLockfile.packages["node_modules/vitefu"].peerDependenciesMeta;
  const requiredPeerResult = verifyCatalogToolchainLockfile(requiredPeerLockfile);
  assert.equal(requiredPeerResult.ok, false);
  assert.equal(requiredPeerResult.violations.length, 1);
  assert.equal(requiredPeerResult.violations[0].source, "node_modules/vitefu");

  // Moving vite to runtime dependencies on vitefu must fail.
  const runtimeDepLockfile = structuredClone(excludedLockfile);
  delete runtimeDepLockfile.packages["node_modules/vitefu"].peerDependencies;
  delete runtimeDepLockfile.packages["node_modules/vitefu"].peerDependenciesMeta;
  runtimeDepLockfile.packages["node_modules/vitefu"].dependencies = { vite: "^5.0.0" };
  const runtimeDepResult = verifyCatalogToolchainLockfile(runtimeDepLockfile);
  assert.equal(runtimeDepResult.ok, false);
  assert.equal(runtimeDepResult.violations.length, 1);
  assert.equal(runtimeDepResult.violations[0].field, "dependencies");
});

test("excludes only explicitly excluded catalog workspaces and enforces floors on any other catalog workspace", () => {
  const lockfile = makePassingLockfile();
  lockfile.packages["uifn/catalogs/solid"] = {
    dependencies: { vinxi: "0.4.3" },
  };
  lockfile.packages["node_modules/vinxi"] = {
    version: "0.4.3",
    dependencies: { vite: "^5.0.0" },
  };
  lockfile.packages["node_modules/vite"] = { version: "5.4.21" };

  const withSolidOnly = verifyCatalogToolchainLockfile(lockfile);
  assert.equal(withSolidOnly.ok, true);
  assert.ok(
    withSolidOnly.excluded.some(
      (entry) => entry.kind === "workspace" && entry.workspace === "uifn/catalogs/solid",
    ),
  );

  lockfile.packages["uifn/catalogs/vue"] = {
    dependencies: { vinxi: "0.4.3" },
  };
  const withNonExcludedCatalog = verifyCatalogToolchainLockfile(lockfile);
  assert.equal(withNonExcludedCatalog.ok, false);
  assert.equal(withNonExcludedCatalog.violations.length, 1);
  assert.equal(withNonExcludedCatalog.violations[0].catalog, "uifn/catalogs/vue");
  assert.equal(withNonExcludedCatalog.violations[0].package, "vite");
  assert.equal(withNonExcludedCatalog.violations[0].target, "node_modules/vite");
});

test("fails closed on unresolved required transitive edges and ignores absent optional peers", () => {
  const lockfile = makePassingLockfile();
  lockfile.packages["uifn/catalogs/react"].dependencies["helper-pkg"] = "^1.0.0";
  lockfile.packages["node_modules/helper-pkg"] = {
    version: "1.0.0",
    peerDependencies: { "@sveltejs/kit": "^2.0.0" },
    peerDependenciesMeta: { "@sveltejs/kit": { optional: true } },
  };

  const optionalAbsent = verifyCatalogToolchainLockfile(lockfile);
  assert.equal(optionalAbsent.ok, true);

  delete lockfile.packages["node_modules/helper-pkg"].peerDependenciesMeta;
  const requiredAbsent = verifyCatalogToolchainLockfile(lockfile);
  assert.equal(requiredAbsent.ok, false);
  assert.equal(requiredAbsent.violations.length, 1);
  assert.equal(requiredAbsent.violations[0].package, "@sveltejs/kit");
  assert.match(requiredAbsent.violations[0].reason, /could not resolve/);
});

test("checks aliased guarded packages resolved through transitive dependencies", () => {
  const lockfile = makePassingLockfile();
  lockfile.packages["uifn/catalogs/react"].dependencies["next-legacy"] = "npm:next@15.5.9";
  lockfile.packages["node_modules/next-legacy"] = {
    name: "next",
    version: "15.5.9",
  };

  const result = verifyCatalogToolchainLockfile(lockfile);
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].package, "next");
  assert.equal(result.violations[0].target, "node_modules/next-legacy");
});

test("declares explicit non-empty justifications for every policy exclusion and reports them on the repo lockfile", () => {
  assert.ok(Object.keys(CATALOG_TOOLCHAIN_EXCLUSIONS.workspaces).length > 0);
  for (const [workspace, policy] of Object.entries(CATALOG_TOOLCHAIN_EXCLUSIONS.workspaces)) {
    assert.ok(policy.reason.length > 0, `${workspace} exclusion must have a reason`);
  }
  assert.ok(CATALOG_TOOLCHAIN_EXCLUSIONS.edges.length > 0);
  for (const rule of CATALOG_TOOLCHAIN_EXCLUSIONS.edges) {
    assert.ok(rule.reason.length > 0, "edge exclusion must have a reason");
  }

  const run = spawnSync(process.execPath, [scriptPath], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.ok, true);
  assert.ok(
    parsed.excluded.some((entry) => entry.kind === "workspace" && entry.workspace === "uifn/catalogs/solid"),
  );
  assert.ok(
    parsed.excluded.some(
      (entry) =>
        entry.kind === "edge" &&
        entry.field === "peerDependencies" &&
        entry.package === "vite" &&
        typeof entry.source === "string" &&
        /(?:^|\/)node_modules\/vitefu$/.test(entry.source),
    ),
  );
});
