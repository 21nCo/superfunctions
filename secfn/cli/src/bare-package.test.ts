import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { resolveLockEntry } from "../../../scripts/resolve-lock-entry.mjs";
import { pnpmPackageGraph, readPnpmLock } from "../../../scripts/workspace-lock.mjs";

type Dependencies = Record<string, string>;
interface Manifest {
  name: string;
  version: string;
  type?: string;
  main?: string;
  bin?: Record<string, string>;
  exports?: unknown;
  frontDoor?: { cli: string };
  frontDoorCli?: { checksExpectedVersion: boolean };
  dependencies?: Dependencies;
  devDependencies?: Dependencies;
  optionalDependencies?: Dependencies;
  peerDependencies?: Dependencies;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

const root = resolve(__dirname, "../../..");
const read = (file: string) => readFileSync(resolve(root, file), "utf8");
const manifest = (dir: string) => JSON.parse(read(`${dir}/package.json`)) as Manifest;

/** What npm installs for `pkg`: its dependencies, and its peers unless they are optional. */
function installedBy(pkg: Partial<Manifest>, snapshot = false): string[] {
  const peers = Object.keys(pkg.peerDependencies ?? {}).filter((name) => !pkg.peerDependenciesMeta?.[name]?.optional);
  // pnpm can put an optional peer resolved in the workspace in a snapshot's optional dependencies.
  const optional = Object.keys(pkg.optionalDependencies ?? {}).filter(
    (name) => !snapshot || !pkg.peerDependenciesMeta?.[name]?.optional,
  );
  return [...Object.keys(pkg.dependencies ?? {}), ...optional, ...peers];
}

/** Every package a default install of the workspace package at `dir` brings, read from the lockfile. */
function installGraph(dir: string, lock: ReturnType<typeof readPnpmLock>, packages: ReturnType<typeof pnpmPackageGraph>["packages"]): Set<string> {
  const names = new Set<string>();
  const seen = new Set<string>();
  const visit = (location: string): void => {
    if (seen.has(location)) return;
    seen.add(location);
    const workspace = Object.hasOwn(lock.importers, location);
    const pkg: Partial<Manifest> = workspace ? manifest(location) : packages[location];
    for (const name of installedBy(pkg, !workspace)) {
      names.add(name);
      // The lockfile may omit an optional dependency or an uninstalled peer.
      const found = resolveLockEntry(packages, location, name);
      if (found) visit(found);
    }
  };
  visit(dir);
  return names;
}

describe("the bare secfn package", () => {
  it("maps the secfn command to the CLI at the same version", () => {
    const bare = manifest("secfn/bare");
    const cli = manifest("secfn/cli");
    expect(bare.name).toBe("secfn");
    expect(bare.bin).toEqual({ secfn: "./bin/cli.mjs" });
    expect(bare.frontDoor).toEqual({ cli: "@secfn/cli" });
    expect(bare.devDependencies).toEqual({ "@secfn/cli": bare.version });
    expect(cli.version).toBe(bare.version);
    expect(cli.bin).toHaveProperty("secfn");
    expect(cli.frontDoorCli).toEqual({ checksExpectedVersion: true });
  });

  it("exports the core at the same version", () => {
    const bare = manifest("secfn/bare");
    expect(bare.type).toBe("module");
    expect(bare.main).toBeUndefined();
    expect(bare.exports).toEqual({ ".": { types: "./index.d.ts", import: "./index.js", default: "./index.js" } });
    for (const file of ["index.js", "index.d.ts"]) {
      expect(read(`secfn/bare/${file}`)).toBe("export * from '@secfn/core';\n");
    }
    expect(manifest("secfn/core").version).toBe(bare.version);
  });

  it("installs only the core by default, and no CLI-only package", () => {
    const bare = manifest("secfn/bare");
    expect(installedBy(bare)).toEqual(["@secfn/core"]);
    expect(bare.dependencies).toEqual({ "@secfn/core": bare.version });

    const lock = readPnpmLock(root);
    const { packages } = pnpmPackageGraph(lock);
    const core = installGraph("secfn/core", lock, packages);
    expect(core.has("vitest")).toBe(false);
    const cliOnly = [...installGraph("secfn/cli", lock, packages), "@secfn/cli"].filter((name) => name !== "@secfn/core" && !core.has(name));
    expect(cliOnly).toContain("@secfn/runtime");
    const installed = installGraph("secfn/bare", lock, packages);
    expect(installed).toContain("fast-glob");
    expect(cliOnly.filter((name) => installed.has(name))).toEqual([]);
  });
});
