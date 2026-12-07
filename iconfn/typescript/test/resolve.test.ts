import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import lucideManifest from "@iconify-json/lucide/package.json";
import { buildManifest, resolveIcon } from "../src/index.js";

const cwd = process.cwd();
const tempDirs: string[] = [];

function aggregateFixture(changes: Record<string, unknown> = {}): { cwd: string; icons: string } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "iconfn-icon-sets-")));
  tempDirs.push(root);
  const directory = join(root, "node_modules", "@iconify", "json");
  mkdirSync(join(directory, "json"), { recursive: true });
  const icons = join(directory, "json", "fixture.json");
  writeFileSync(join(directory, "package.json"), JSON.stringify({
    name: "@iconify/json", version: "1.0.0", license: "MIT", exports: { "./*": "./*" },
  }));
  writeFileSync(join(directory, "collections.json"), JSON.stringify({
    fixture: { name: "Fixture icons", license: { title: "CC BY", spdx: "CC-BY-4.0" }, author: { name: "Example" } },
  }));
  writeFileSync(icons, JSON.stringify({
    prefix: "fixture",
    width: 16,
    height: 24,
    icons: { base: { body: '<path d="M0 0H16V24Z"/>' } },
    aliases: { flipped: { parent: "base", hFlip: true }, "turned-left": { parent: "flipped", rotate: 1 } },
    ...changes,
  }));
  return { cwd: root, icons };
}

function dedicatedFixture(root: string, manifest: Record<string, unknown>): string {
  const directory = join(root, "node_modules", "@iconify-json", "fixture");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify(manifest));
  return directory;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("resolveIcon", () => {
  it("reads a dedicated set and resolves an alias to its body and dimensions", () => {
    const house = resolveIcon("lucide:house", { cwd });
    expect(house).toMatchObject({ prefix: "lucide", name: "house", width: 24, height: 24 });
    expect(house.body).toContain("<path");
    expect(house.set).toMatchObject({
      name: "Lucide", package: "@iconify-json/lucide", version: lucideManifest.version, license: { spdx: "ISC" },
    });
    const alias = resolveIcon("lucide:home", { cwd });
    expect(alias).toEqual({ ...house, name: "home" });
    expect(resolveIcon("mdi:account", { cwd }).set.license?.spdx).toBe("Apache-2.0");
  });

  it("uses aggregate set metadata and applies chained alias transforms", () => {
    const fixture = aggregateFixture();
    const base = resolveIcon("fixture:base", fixture);
    const alias = resolveIcon("fixture:turned-left", fixture);
    expect(alias).toMatchObject({ width: 24, height: 16, set: {
      name: "Fixture icons", version: "1.0.0", license: { spdx: "CC-BY-4.0" }, author: { name: "Example" },
    } });
    expect(buildManifest([base])).toMatchObject([{ package: "@iconify/json", spdx: "CC-BY-4.0" }]);
    expect(alias.body).toContain('transform="');
    expect(alias.body).toContain(base.body);
    expect(alias.body).not.toBe(base.body);
  });

  it("resolves a hoisted set from a symlinked config directory", () => {
    const fixture = aggregateFixture();
    const nested = join(fixture.cwd, "workspace", "app");
    mkdirSync(nested, { recursive: true });
    const linkRoot = mkdtempSync(join(tmpdir(), "iconfn-project-link-"));
    tempDirs.push(linkRoot);
    const link = join(linkRoot, "app");
    symlinkSync(nested, link, "junction");
    expect(resolveIcon("fixture:base", { cwd: link }).width).toBe(16);
  });

  it("keeps all SVG content when transforming an alias with several defs blocks", () => {
    const body = '<defs><linearGradient id="first"/></defs><path fill="url(#first)"/>'
      + '<defs><linearGradient id="second"/></defs><path fill="url(#second)"/>';
    const fixture = aggregateFixture({ icons: { base: { body } } });
    const icon = resolveIcon("fixture:turned-left", fixture);
    expect(icon).toMatchObject({ width: 24, height: 16 });
    expect(icon.body).toContain("rotate(90");
    expect(icon.body).toContain(body);
  });

  it.each([
    ["./info.json", undefined],
    ["./icons.json", "./missing.json"],
  ])("distinguishes unexported data from a broken export (%s)", (subpath, target) => {
    const fixture = aggregateFixture();
    dedicatedFixture(fixture.cwd, {
      exports: { "./package.json": "./package.json", [subpath]: target },
    });
    const lookup = () => resolveIcon("fixture:base", fixture);
    if (target) {
      expect(lookup).toThrow(/Cannot find module .*missing\.json/);
    } else {
      expect(lookup().set.name).toBe("Fixture icons");
    }
  });

  it("keeps package metadata and icons from the same installation", () => {
    const { cwd } = aggregateFixture();
    const ancestor = dedicatedFixture(cwd, { name: "@example/fixture-fork", version: "1.0.0" });
    writeFileSync(join(ancestor, "icons.json"), JSON.stringify({
      prefix: "fixture", icons: { base: { body: "<circle/>" } },
    }));
    writeFileSync(join(ancestor, "info.json"), JSON.stringify({ name: "Dedicated icons" }));
    const local = join(cwd, "app");
    dedicatedFixture(local, { version: "2.0.0" });
    expect(resolveIcon("fixture:base", { cwd })).toMatchObject({
      body: "<circle/>", set: { name: "Dedicated icons", package: "@example/fixture-fork", version: "1.0.0" },
    });
    expect(resolveIcon("fixture:base", { cwd: local }).set).toMatchObject({ name: "Fixture icons", version: "1.0.0" });
  });

  it("caches each resolved set and keeps returned metadata independent", () => {
    const fixture = aggregateFixture();
    const icon = resolveIcon("fixture:base", fixture);
    if (icon.set.license) icon.set.license.spdx = "MIT";
    writeFileSync(fixture.icons, "{}");
    expect(resolveIcon("fixture:base", fixture)).toMatchObject({ body: icon.body, set: { license: { spdx: "CC-BY-4.0" } } });
  });

  it.each([
    [{ aliases: 42 }, /Invalid Iconify data/],
    [{ aliases: { turned: { parent: "base", rotate: 1.5 } } }, /Invalid Iconify data/],
    [{ rotate: 1.5 }, /Invalid Iconify data/],
    [{ width: -1 }, /Invalid SVG dimensions/],
  ])("rejects malformed set data %j", (changes, expected) => {
    const fixture = aggregateFixture(changes);
    expect(() => resolveIcon("fixture:base", fixture)).toThrow(expected);
  });

  it("reports an unresolvable alias and leaves it out of suggestions", () => {
    const fixture = aggregateFixture({ aliases: { broken: { parent: "broken" } } });
    expect(() => resolveIcon("fixture:broken", fixture)).toThrow(`Invalid alias "fixture:broken" at ${fixture.icons}`);
    expect(() => resolveIcon("fixture:broke", fixture)).toThrow('Unknown icon "fixture:broke". Closest names: base.');
  });

  it("follows a long alias chain without overflowing the stack", () => {
    const aliases = Object.fromEntries(Array.from({ length: 12_000 }, (_, index) => [
      `alias-${index}`, { parent: index === 0 ? "base" : `alias-${index - 1}` },
    ]));
    const fixture = aggregateFixture({ aliases });
    const base = resolveIcon("fixture:base", fixture);
    expect(resolveIcon("fixture:alias-11999", fixture)).toEqual({ ...base, name: "alias-11999" });
  });

  it("composes valid quarter turns without losing precision", () => {
    const fixture = aggregateFixture({
      icons: { base: { body: "<path/>", rotate: Number.MAX_SAFE_INTEGER } },
      aliases: { turned: { parent: "base", rotate: 2 } },
    });
    const icon = resolveIcon("fixture:turned", fixture);
    expect(icon).toMatchObject({ width: 24, height: 16 });
    expect(icon.body).toContain("rotate(90");
  });

  it("reports the metadata file when a provided author or license has the wrong shape", () => {
    const fixture = aggregateFixture();
    const info = join(fixture.cwd, "node_modules", "@iconify", "json", "collections.json");
    writeFileSync(info, JSON.stringify({ fixture: { name: "Fixture", license: "ISC" } }));
    expect(() => resolveIcon("fixture:base", fixture)).toThrow(info);
  });

  it("explains which packages to install for a missing prefix", () => {
    for (const project of [{ cwd }, aggregateFixture()]) {
      expect(() => resolveIcon("uninstalled:house", project)).toThrow(/@iconify-json\/uninstalled or @iconify\/json/);
    }
  });

  it("looks for icon data before loading the set metadata", () => {
    const fixture = aggregateFixture();
    const manifest = join(fixture.cwd, "node_modules", "@iconify", "json", "package.json");
    writeFileSync(manifest, JSON.stringify({
      exports: { "./*": "./*", "./collections.json": "./missing-metadata.json" },
    }));
    expect(() => resolveIcon("uninstalled:house", fixture)).toThrow('Icon set "uninstalled" was not found');
    expect(() => resolveIcon("fixture:base", fixture)).toThrow(/Cannot find module .*missing-metadata\.json/);
  });

  it("names up to five nearby matches for an unknown icon", () => {
    const { cwd } = aggregateFixture();
    expect(() => resolveIcon("fixture:baze", { cwd })).toThrow(/Unknown icon .*Closest names: base, [^.]+\./);
    expect(() => resolveIcon("lucide:hous", { cwd: process.cwd() })).toThrow(/Closest names: house,/);
  });

  it.each(["Lucide:house", "lucide:HOUSE", "lucide:snake_case", "-lucide:house", "lucide:-house", "lucide:", ":house", "lucide:..", "../icons:house", "lucide:house:room"])(
    "rejects the malformed reference %j before package lookup",
    (ref) => expect(() => resolveIcon(ref, { cwd })).toThrow(/Invalid icon reference/),
  );

  it("does not call fetch or the Node HTTP request methods", () => {
    const unplanned = vi.fn(() => { throw new Error("Unexpected network call"); });
    vi.stubGlobal("fetch", unplanned);
    vi.spyOn(http, "request").mockImplementation(unplanned);
    vi.spyOn(https, "request").mockImplementation(unplanned);
    expect(resolveIcon("lucide:house", { cwd }).body).toContain("<path");
    expect(unplanned).not.toHaveBeenCalled();
  });
});
