import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/index.js";

const valid = {
  icons: ["lucide:house", { icon: "mdi:account", name: "AccountIcon" }],
  targets: [{ framework: "svg", outDir: "output/icons" }],
  allowLicenses: ["CC-BY-SA-4.0"],
  custom: { brand: { dir: "brand", license: "LicenseRef-brand", author: "Example" } },
};

let root: string;
let project: string;
let configPath: string;

function write(config: unknown): void {
  writeFileSync(configPath, JSON.stringify(config));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "iconfn-config-"));
  project = join(root, "project");
  mkdirSync(project);
  configPath = join(project, "iconfn.config.json");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("loadConfig", () => {
  it("loads valid JSON and accepts an output directory that does not exist yet", () => {
    write(valid);
    expect(loadConfig(configPath)).toEqual({ config: valid, configDir: realpathSync.native(project) });
  });

  it.each([
    [null, "$"],
    [{ targets: valid.targets }, "$/icons"],
    [{ ...valid, icons: ["Lucide:house"] }, "$/icons/0"],
    [{ ...valid, icons: [{ icon: "lucide:house" }] }, "$/icons/0/name"],
    [{ ...valid, icons: [{ icon: "lucide:house", name: "Nested/Icon" }] }, "$/icons/0/name"],
    [{ ...valid, targets: [{ framework: "vue", outDir: "icons" }] }, "$/targets/0/framework"],
    [{ ...valid, targets: [{ framework: "svg", outDir: "" }] }, "$/targets/0/outDir"],
    [{ ...valid, custom: { brand: { dir: "brand" } } }, "$/custom/brand/license"],
    [{ ...valid, allowLicenses: [10] }, "$/allowLicenses/0"],
    [{ ...valid, extra: true }, "$/extra"],
  ])("includes the JSON path for invalid config %j", (config, path) => {
    write(config);
    expect(() => loadConfig(configPath)).toThrow(path);
  });

  it("reports the config path when the JSON is malformed", () => {
    writeFileSync(configPath, "{");
    expect(() => loadConfig(configPath)).toThrow(`${configPath} $`);
  });

  it("rejects two icons that would share a component name", () => {
    write({ ...valid, icons: ["lucide:house", { icon: "mdi:account", name: "LucideHouse" }] });
    expect(() => loadConfig(configPath)).toThrow('$/icons/1: duplicate component name "LucideHouse"');
    write({ ...valid, icons: ["mdi:a-b-c", "mdi:abc"] });
    expect(() => loadConfig(configPath)).toThrow('$/icons/1: duplicate component name "MdiAbc"');
  });

  it("accepts a PascalCase override for a numeric prefix", () => {
    write({ ...valid, icons: ["3d:house"] });
    expect(() => loadConfig(configPath)).toThrow("$/icons/0: use a PascalCase name override");
    write({ ...valid, icons: [{ icon: "3d:house", name: "House3d" }] });
    expect(loadConfig(configPath).config.icons).toEqual([{ icon: "3d:house", name: "House3d" }]);
  });

  it("accepts absolute output paths within the project", () => {
    const outDir = join(project, "absolute");
    write({ ...valid, targets: [{ framework: "svg", outDir }] });
    expect(loadConfig(configPath).config.targets[0].outDir).toBe(outDir);
  });

  it.each(["D:icons", "\\icons"])("rejects the drive-ambiguous Windows path %j", (outDir) => {
    write({ ...valid, targets: [{ framework: "svg", outDir }] });
    const load = () => loadConfig(configPath);
    if (process.platform === "win32") {
      expect(load).toThrow("$/targets/0/outDir: use a project-relative or fully qualified output path");
    } else {
      expect(load().config.targets[0].outDir).toBe(outDir);
    }
  });

  it("refuses paths that leave the project lexically or through a symlink", () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(project, "linked"), "junction");
    for (const outDir of [
      "../outside", outside, "linked/icons", "linked/../icons", "missing/../linked/icons", "missing/../linked/../icons",
      "linked/new/../../project/icons",
    ]) {
      write({ ...valid, targets: [{ framework: "svg", outDir }] });
      expect(() => loadConfig(configPath)).toThrow("$/targets/0/outDir");
    }
  });

  it("checks the canonical directory even when sibling paths differ only in case", () => {
    const sibling = join(root, "Project");
    mkdirSync(sibling, { recursive: true });
    const outDir = "../Project/icons";
    write({ ...valid, targets: [{ framework: "svg", outDir }] });
    if (realpathSync.native(project) === realpathSync.native(sibling)) {
      expect(loadConfig(configPath).config.targets[0].outDir).toBe(outDir);
    } else {
      expect(() => loadConfig(configPath)).toThrow("$/targets/0/outDir");
    }
  });

  it("uses the same resolved config for reading and resolving paths", () => {
    const outside = join(root, "outside");
    const nested = join(outside, "nested");
    mkdirSync(nested, { recursive: true });
    symlinkSync(nested, join(project, "linked"), "junction");
    const outDir = join(outside, "output");
    write(valid);
    writeFileSync(join(outside, "iconfn.config.json"), JSON.stringify({ ...valid, targets: [{ framework: "svg", outDir }] }));
    const configViaLink = [join(project, "linked"), "..", "iconfn.config.json"].join(sep);
    const resolved = realpathSync.native(configViaLink);
    expect(loadConfig(configViaLink)).toEqual({
      config: JSON.parse(readFileSync(resolved, "utf8")), configDir: dirname(resolved),
    });
  });

  it("returns the validated base when a config file is symlinked from another directory", () => {
    const shared = join(root, "shared");
    mkdirSync(shared);
    const sharedConfig = join(shared, "iconfn.config.json");
    writeFileSync(sharedConfig, JSON.stringify(valid));
    symlinkSync(sharedConfig, configPath, "file");
    symlinkSync(root, join(project, "output"), "junction");
    expect(loadConfig(configPath)).toEqual({ config: valid, configDir: realpathSync.native(shared) });
  });
});
