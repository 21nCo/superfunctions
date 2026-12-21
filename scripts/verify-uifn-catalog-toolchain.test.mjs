import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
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

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "uifn-catalog-toolchain-test-"));
  try {
    const drifted = makePassingLockfile();
    drifted.packages["uifn/catalogs/svelte/node_modules/vite"].version = "7.3.6";
    const tmpLock = path.join(tmpDir, "package-lock.json");
    writeFileSync(tmpLock, `${JSON.stringify(drifted, null, 2)}\n`);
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
