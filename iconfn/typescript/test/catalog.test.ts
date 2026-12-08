import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Ajv from "ajv";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "../schema/cli-output.schema.json";
import { runCli } from "../src/command.js";
import * as svgBody from "../src/generate/body.js";
import { aggregateFixtureSet, fixtureSet, linkIconifyTools, setFiles } from "./fixtures/icon-set.js";

const validateOutput = new Ajv({ allErrors: true }).compile(schema);
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readdirSync: vi.fn(fs.readdirSync) };
});

const io = { log: vi.fn(), error: vi.fn() };
const shape = { body: '<circle cx="4" cy="4" r="2"/>' };
let project: string;
let config: string;

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "iconfn-catalog-"));
  config = join(project, "iconfn.config.json");
  writeConfig([]);
  fixtureSet(project, "sample", "MIT", {
    icons: {
      arrow: shape, "arrow-left": shape, "wide-arrow": shape, orbit: shape, planet: shape,
      effect: { body: "<filter/>" },
    },
    aliases: { pointer: { parent: "arrow" }, "bad-alias": { parent: "arrow", height: 0 }, "effect-alias": { parent: "effect" } },
  });
  const infoPath = join(setFiles(project, "sample"), "info.json");
  const info = JSON.parse(readFileSync(infoPath, "utf8"));
  writeFileSync(infoPath, JSON.stringify({ ...info, tags: ["Uses Stroke"], category: "UI 24px" }));
  writeFileSync(join(setFiles(project, "sample"), "metadata.json"), JSON.stringify({
    categories: { "Arrow shapes": ["orbit"] },
    tags: { space: ["planet"] },
  }));
  fixtureSet(project, "locked", "GPL-3.0-only", { icons: { "arrow-right": shape } });
});

afterEach(() => {
  vi.mocked(readdirSync).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  rmSync(project, { recursive: true, force: true });
});

function writeConfig(icons: Array<string | { icon: string; name: string }>): void {
  writeFileSync(config, JSON.stringify({
    targets: [{ framework: "svg", outDir: "generated" }],
    icons,
    $schema: "./schema.json",
  }));
}

function run(command: string, ...flags: string[]): Promise<number> {
  return runCli([command, "--config", config, ...flags], io);
}

function output() {
  const body = JSON.parse(io.log.mock.lastCall?.[0]);
  expect(validateOutput(body), JSON.stringify(validateOutput.errors)).toBe(true);
  return body;
}

describe("search and list", () => {
  it("ranks exact names, prefixes and substrings before category matches", async () => {
    expect(await run("search", "ArRoW", "--json")).toBe(0);
    expect(output().results).toEqual([
      { icon: "sample:arrow", set: "Example sample", licenseCategory: "permissive" },
      { icon: "sample:arrow-left", set: "Example sample", licenseCategory: "permissive" },
      { icon: "locked:arrow-right", set: "Example locked", licenseCategory: "restricted" },
      { icon: "sample:wide-arrow", set: "Example sample", licenseCategory: "permissive" },
      { icon: "sample:orbit", set: "Example sample", licenseCategory: "permissive" },
    ]);
  });

  it.each([
    ["arrow", "1", "sample:arrow"],
    ["pointer", "2", "sample:pointer"],
    ["space", "1", "sample:planet"],
    ["Uses Stroke", "1", "sample:arrow"],
    ["UI 24px", "1", "sample:arrow"],
  ])("searches %s with a set filter and a limit of %s", async (query, limit, icon) => {
    expect(await run("search", query, "--set", "sample", "--limit", limit, "--json")).toBe(0);
    expect(output().results.map((entry: { icon: string }) => entry.icon)).toEqual([icon]);
  });

  it("defaults to twenty results", async () => {
    const icons = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`mark-${i + 1}`, shape]));
    fixtureSet(project, "bulk", "ISC", { icons });
    expect(await run("search", "mark", "--set", "bulk", "--json")).toBe(0);
    expect(output().results).toHaveLength(20);
  });

  it("validates a broad search in rank order until it fills the limit", async () => {
    const icons = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`mark-${i + 1}`, shape]));
    icons["aaa-broken"] = { body: "<filter/>" };
    fixtureSet(project, "bulk", "ISC", { icons, categories: { "Fixture shapes": Object.keys(icons) } });
    const validate = vi.spyOn(svgBody, "prepareIconBody");
    expect(await run("search", "Fixture shapes", "--set", "bulk", "--limit", "1", "--json")).toBe(0);
    expect(output().results.map((entry: { icon: string }) => entry.icon)).toEqual(["bulk:mark-1"]);
    expect(validate.mock.calls.map(([, ref]) => ref)).toEqual(["bulk:aaa-broken", "bulk:mark-1"]);
  });

  it("keeps full-reference ordering when tied set prefixes share a stem", async () => {
    for (const prefix of ["set", "set-addon"]) fixtureSet(project, prefix, "ISC", { icons: { mark: shape } });
    const validate = vi.spyOn(svgBody, "prepareIconBody");
    expect(await run("search", "mark", "--limit", "1", "--json")).toBe(0);
    expect(output().results.map((entry: { icon: string }) => entry.icon)).toEqual(["set-addon:mark"]);
    expect(validate.mock.calls.map(([, ref]) => ref)).toEqual(["set-addon:mark"]);
  });

  it("scans the catalog only once more when many ranked matches have unsupported bodies", async () => {
    const icons = Object.fromEntries(Array.from({ length: 128 }, (_, i) => [`mark-${i + 1}`, { body: "<filter/>" }]));
    fixtureSet(project, "bulk", "ISC", { icons: { ...icons, "mark-final": shape } });
    expect(await run("search", "mark", "--limit", "1", "--json")).toBe(0);
    expect(output().results.map((entry: { icon: string }) => entry.icon)).toEqual(["bulk:mark-final"]);
    const scope = join(realpathSync.native(project), "node_modules", "@iconify-json");
    expect(vi.mocked(readdirSync).mock.calls.filter(([path]) => path === scope)).toHaveLength(2);
  });

  it("ranks a narrow result through a long alias chain", async () => {
    const aliases = Object.fromEntries(Array.from({ length: 512 }, (_, i) => {
      const name = `alias-${String(i).padStart(3, "0")}`;
      return [name, { parent: i === 511 ? "base" : `alias-${String(i + 1).padStart(3, "0")}` }];
    }));
    fixtureSet(project, "chain", "MIT", { icons: { base: shape }, aliases });
    expect(await run("search", "alias", "--set", "chain", "--limit", "1", "--json")).toBe(0);
    expect(output().results.map((entry: { icon: string }) => entry.icon)).toEqual(["chain:alias-000"]);
  });

  it("lists dedicated and aggregate sets, resolving dedicated packages first", async () => {
    aggregateFixtureSet(project, "bundle", { icons: { moon: shape }, categories: { Space: ["moon"] } });
    const aggregate = join(project, "node_modules", "@iconify", "json");
    const collectionsPath = join(aggregate, "collections.json");
    const collections = JSON.parse(readFileSync(collectionsPath, "utf8"));
    collections.sample = collections.bundle;
    collections.redirected = collections.bundle;
    writeFileSync(collectionsPath, JSON.stringify(collections));
    const manifestPath = join(aggregate, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.exports["./json/redirected.json"] = "./sets/redirected.json";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    mkdirSync(join(aggregate, "sets"));
    writeFileSync(join(aggregate, "sets", "redirected.json"), JSON.stringify({ prefix: "redirected", icons: { ring: shape } }));
    writeFileSync(join(aggregate, "json", "sample.json"), JSON.stringify({ prefix: "sample", icons: { alternate: shape } }));
    writeFileSync(join(aggregate, "json", "unindexed.json"), JSON.stringify({ prefix: "unindexed", icons: { sun: shape } }));
    mkdirSync(setFiles(project, "incomplete"));
    writeConfig([{ icon: "sample:arrow", name: "Direction" }, "bundle:moon"]);
    expect(await run("list", "--json")).toBe(0);
    expect(output()).toEqual({
      sets: [
        { prefix: "bundle", name: "Fixture icons", package: "@iconify/json", version: "1.0.0", iconCount: 1,
          license: { title: "CC BY", spdx: "CC-BY-4.0", url: null } },
        expect.objectContaining({ prefix: "locked", iconCount: 1, license: expect.objectContaining({ spdx: "GPL-3.0-only" }) }),
        expect.objectContaining({ prefix: "redirected", package: "@iconify/json", iconCount: 1 }),
        expect.objectContaining({ prefix: "sample", package: "@iconify-json/sample", iconCount: 6,
          license: expect.objectContaining({ spdx: "MIT" }) }),
        expect.objectContaining({ prefix: "unindexed", package: "@iconify/json", iconCount: 1, license: null }),
      ],
      configuredIcons: [
        { icon: "sample:arrow", componentName: "Direction" },
        { icon: "bundle:moon", componentName: "BundleMoon" },
      ],
    });
    expect(await run("search", "space", "--set", "bundle", "--json")).toBe(0);
    expect(output().results).toEqual([{ icon: "bundle:moon", set: "Fixture icons", licenseCategory: "attribution" }]);
  });

  it("keeps dedicated sets discoverable when the aggregate index is broken", async () => {
    aggregateFixtureSet(project, "bundle", { icons: { moon: shape } });
    writeFileSync(join(project, "node_modules", "@iconify", "json", "collections.json"), "{");
    expect(await run("list", "--json")).toBe(0);
    expect(output().sets.map((set: { prefix: string }) => set.prefix)).toEqual(["locked", "sample"]);
    expect(await run("search", "arrow", "--limit", "1", "--json")).toBe(0);
    expect(output().results[0].icon).toBe("sample:arrow");
    expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/Skipping @iconify\/json: Cannot read Iconify JSON.*collections\.json/));
    expect(await run("search", "moon", "--set", "bundle", "--json")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringMatching(/Cannot read Iconify JSON.*collections\.json/));
  });

  it("reports an incomplete dedicated package and skips unrelated directories quietly", async () => {
    const incomplete = setFiles(project, "incomplete");
    mkdirSync(incomplete);
    writeFileSync(join(incomplete, "package.json"), JSON.stringify({ name: "@iconify-json/incomplete", version: "1.0.0" }));
    const unrelated = setFiles(project, "unrelated");
    mkdirSync(unrelated);
    writeFileSync(join(unrelated, "icons.json"), "{}");
    expect(await run("list", "--json")).toBe(0);
    expect(output().sets.map((set: { prefix: string }) => set.prefix)).toEqual(["locked", "sample"]);
    expect(io.error.mock.calls).toEqual([[expect.stringMatching(/Skipping Iconify set "incomplete".*icons\.json/)]]);
    expect(await run("search", "mark", "--set", "incomplete", "--json")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining('Icon set "incomplete" was not found'));
  });

  it("continues discovery through readable ancestors of a protected scope", async () => {
    const child = join(project, "child");
    mkdirSync(child);
    config = join(child, "iconfn.config.json");
    writeConfig([]);
    const denied = join(realpathSync.native(child), "node_modules", "@iconify-json");
    const { readdirSync: realRead } = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(readdirSync).mockImplementation((path, options) => {
      if (resolve(String(path)) === resolve(denied)) {
        throw Object.assign(new Error("test permission denied"), { code: "EACCES" });
      }
      return realRead(path, options);
    });
    expect(await run("list", "--json")).toBe(0);
    expect(output().sets.map((set: { prefix: string }) => set.prefix)).toEqual(["locked", "sample"]);
    expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/Skipping Iconify directory.*test permission denied/));
  });

  it("skips an invalid aggregate entry and preserves the other installed sets", async () => {
    aggregateFixtureSet(project, "bundle", { icons: { moon: shape } });
    const aggregate = join(project, "node_modules", "@iconify", "json");
    const collectionsPath = join(aggregate, "collections.json");
    const collections = JSON.parse(readFileSync(collectionsPath, "utf8"));
    writeFileSync(collectionsPath, JSON.stringify({ ...collections, damaged: null }));
    writeFileSync(join(aggregate, "json", "damaged.json"), JSON.stringify({ prefix: "damaged", icons: { moon: shape } }));
    expect(await run("list", "--json")).toBe(0);
    expect(output().sets.map((set: { prefix: string }) => set.prefix)).toEqual(["bundle", "locked", "sample"]);
    expect(await run("search", "moon", "--json")).toBe(0);
    expect(output().results.map((entry: { icon: string }) => entry.icon)).toEqual(["bundle:moon"]);
    expect(io.error).toHaveBeenCalledWith(expect.stringMatching(/Skipping Iconify set "damaged": Invalid Iconify set metadata/));
    expect(await run("search", "moon", "--set", "damaged", "--json")).toBe(2);
  });

  it("requires a nonblank search query", async () => {
    expect(await run("search", "  ", "--json")).toBe(2);
    expect(io.error).toHaveBeenCalledWith("Provide one search query.");
    expect(io.log).not.toHaveBeenCalled();
  });

  it.each(["bad-alias", "effect-alias"])("omits %s when its resolved geometry is unsupported", async (ref) => {
    expect(await run("search", ref, "--set", "sample", "--json")).toBe(0);
    expect(output().results).toEqual([]);
  });

  it("keeps add, search and list offline", async () => {
    const network = () => { throw new Error("Network access in IconFn"); };
    vi.stubGlobal("fetch", network);
    for (const transport of [http, https]) {
      vi.spyOn(transport, "request").mockImplementation(network);
      vi.spyOn(transport, "get").mockImplementation(network);
    }
    expect(await run("search", "arrow", "--json")).toBe(0);
    expect(await run("list", "--json")).toBe(0);
    expect(await run("add", "sample:arrow")).toBe(0);
  });

  it.each(["0", "-1", "1.5", "1e2", "99999999999999999"])("rejects invalid --limit %s", async (limit) => {
    expect(await run("search", "arrow", `--limit=${limit}`)).toBe(2);
    expect(io.error).toHaveBeenCalledWith("--limit must be a positive integer.");
  });
});

describe("add", () => {
  it("adds and sorts references without changing other keys or generating files", async () => {
    writeConfig(["sample:wide-arrow", "sample:arrow-left"]);
    expect(await run("add", "sample:orbit", "sample:arrow", "sample:arrow-left", "sample:orbit")).toBe(0);
    const saved = JSON.parse(readFileSync(config, "utf8"));
    expect(Object.keys(saved)).toEqual(["targets", "icons", "$schema"]);
    expect(saved).toEqual({
      targets: [{ framework: "svg", outDir: "generated" }],
      icons: ["sample:arrow", "sample:arrow-left", "sample:orbit", "sample:wide-arrow"],
      $schema: "./schema.json",
    });
    expect(io.error.mock.calls).toEqual([["Already configured: sample:arrow-left"], ["Already configured: sample:orbit"]]);
    expect(existsSync(join(project, "generated"))).toBe(false);
  });

  it("does not resolve an already configured reference when adding other icons", async () => {
    writeConfig(["uninstalled:old"]);
    expect(await run("add", "uninstalled:old", "sample:arrow")).toBe(0);
    expect(io.error).toHaveBeenCalledWith("Already configured: uninstalled:old");
    expect(JSON.parse(readFileSync(config, "utf8")).icons).toEqual(["sample:arrow", "uninstalled:old"]);
  });

  it.each([
    ["react", "Index", /React target reserves.*Index/],
    ["svg", "Con", /Generated filename Con\.svg is not portable/],
    ["svelte", "A".repeat(250), /Generated filename .* is not portable/],
  ])("rejects an invalid component filename for %s before saving", async (framework, name, diagnostic) => {
    const original = JSON.stringify({ icons: [], targets: [{ framework, outDir: "generated" }] });
    writeFileSync(config, original);
    expect(await run("add", "sample:arrow", "--name", name)).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringMatching(diagnostic));
    expect(readFileSync(config, "utf8")).toBe(original);
  });

  it("updates a linked config in place and preserves its file permissions", async () => {
    const canonical = join(project, "linked-config.json");
    renameSync(config, canonical);
    symlinkSync(canonical, config, "file");
    chmodSync(canonical, 0o664);
    expect(await run("add", "sample:arrow")).toBe(0);
    expect(lstatSync(config).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(canonical, "utf8")).icons).toEqual(["sample:arrow"]);
    if (process.platform !== "win32") expect(statSync(canonical).mode & 0o777).toBe(0o664);
  });

  it("can name one component and generate on request", async () => {
    expect(await run("add", "sample:pointer", "--name", "Pointer", "--generate")).toBe(0);
    expect(JSON.parse(readFileSync(config, "utf8")).icons).toEqual([{ icon: "sample:pointer", name: "Pointer" }]);
    expect(existsSync(join(project, "generated", "Pointer.svg"))).toBe(true);
  });

  it("adds icons from configured local sets using their declared license", async () => {
    const icons = join(project, "icons");
    mkdirSync(icons);
    writeFileSync(join(icons, "mark.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="4" cy="4" r="2"/></svg>');
    linkIconifyTools(project);
    const original = JSON.parse(readFileSync(config, "utf8"));
    const custom = { brand: { dir: "icons", license: "LicenseRef-test", author: "Example Brand" } };
    writeFileSync(config, JSON.stringify({ ...original, custom }));
    expect(await run("add", "brand:mark")).toBe(0);
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ ...original, custom, icons: ["brand:mark"] });
  });

  it.each([
    ["sample:arow", /Unknown icon .*Closest names: arrow/],
    ["locked:arrow-right", /GPL-3.0-only.*is not allowed/],
    ["sample:effect-alias", /Unsafe SVG body for sample:effect-alias.*unsupported element filter/],
  ])("refuses %s without saving any of the batch", async (icon, diagnostic) => {
    const original = readFileSync(config);
    expect(await run("add", "sample:arrow", icon)).toBe(2);
    expect(io.error).toHaveBeenCalledWith(expect.stringMatching(diagnostic));
    expect(readFileSync(config)).toEqual(original);
  });

  it("detects a change after reading and leaves the concurrent edit in place", async () => {
    writeConfig(["sample:arrow"]);
    const edited = readFileSync(config, "utf8").replace("./schema.json", "./updated.json");
    io.error.mockImplementationOnce(() => writeFileSync(config, edited));
    expect(await run("add", "sample:arrow", "sample:wide-arrow")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringMatching(/config .* changed on disk/));
    expect(readFileSync(config, "utf8")).toBe(edited);
    expect(readdirSync(project).filter((name) => name.startsWith(".iconfn-"))).toEqual([]);
  });
});
