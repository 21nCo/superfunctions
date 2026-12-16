import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import Ajv from "ajv";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import outputSchema from "../schema/cli-output.schema.json";
import { runCli } from "../src/command.js";
import type { IconFnConfig } from "../src/config.js";
import { aggregateFixtureSet, fixtureSet, setFiles } from "./fixtures/icon-set.js";

let project: string;
let configPath: string;
let lockPath: string;
const io = { log: vi.fn(), error: vi.fn() };
const stable = '<defs><path id="shape"/></defs><use href="#shape"/>';
const refs = ["example:stable", "example:retired", "example:edited"];
const initialIcons = {
  stable: { body: stable },
  retired: { body: '<circle cx="2"/>' },
  edited: { body: '<path d="M0 0L1 1"/>' },
};

const run = (command: string, ...flags: string[]) => runCli([command, "--config", configPath, ...flags], io);
const configure = (icons: IconFnConfig["icons"] = refs, outDir = "generated") =>
  writeFileSync(configPath, JSON.stringify({ icons, targets: [{ framework: "svg", outDir }] }));
const install = (version: string, icons: Record<string, { body: string; width?: number }> = initialIcons) =>
  fixtureSet(project, "example", "MIT", { icons }, version);
const lockContents = () => readFileSync(lockPath, "utf8");
const snapshot = (contents = lockContents()) => JSON.parse(contents).configs[basename(configPath)];

beforeEach(() => {
  project = realpathSync.native(mkdtempSync(join(tmpdir(), "iconfn-lock-")));
  configPath = join(project, "config.json");
  lockPath = join(project, "iconfn.lock.json");
  install("1.0.0");
  configure();
});

afterEach(() => {
  vi.clearAllMocks();
  rmSync(project, { recursive: true, force: true });
});

describe("IconFn lock", () => {
  it("records exact versions and the normalized body, independent of config order and component name", async () => {
    expect(await run("generate")).toBe(0);
    const before = lockContents();
    const normal = '<defs><path id="\u00001"/></defs><use href="#\u00001"/>';
    expect(JSON.parse(before).schemaVersion).toBe(1);
    expect(snapshot(before)).toMatchObject({
      sets: { example: { package: "@iconify-json/example", version: "1.0.0" } },
      icons: { "example:stable": { bodySha256: createHash("sha256").update(normal).digest("hex"), width: 16, height: 24 } },
    });
    expect(Object.keys(snapshot(before).icons)).toEqual([...refs].sort());

    configure([refs[2], { icon: refs[0], name: "Renamed" }, refs[1]]);
    utimesSync(lockPath, 1, 1);
    expect(await run("generate")).toBe(0);
    expect(await run("generate", "--check")).toBe(0);
    expect(lockContents()).toBe(before);
    expect(statSync(lockPath).mtimeMs).toBe(1000);
  });

  it("requires explicit approval of an upgrade even if the artwork is unchanged", async () => {
    expect(await run("generate")).toBe(0);
    const before = lockContents();
    const beforeSvg = readFileSync(join(project, "generated", "ExampleStable.svg"), "utf8");
    install("2.0.0", { ...initialIcons, stable: { body: stable.replaceAll("shape", "new-id") } });
    for (const flags of [[], ["--check"]]) {
      expect(await run("generate", ...flags)).toBe(2);
      expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining("example: @iconify-json/example@1.0.0 → @iconify-json/example@2.0.0"));
      expect(lockContents()).toBe(before);
      expect(readFileSync(join(project, "generated", "ExampleStable.svg"), "utf8")).toBe(beforeSvg);
    }
    expect(await run("diff")).toBe(0);
    expect(io.log).toHaveBeenLastCalledWith("No icon changes.");
    expect(await run("generate", "--update-lock", "--check")).toBe(2);
    expect(lockContents()).toBe(before);
    expect(await run("generate", "--update-lock")).toBe(0);
    expect(snapshot().sets.example.version).toBe("2.0.0");
    expect(snapshot().icons).toEqual(snapshot(before).icons);
    expect(await run("generate", "--check")).toBe(0);
  });

  it("reports added, removed and changed artwork in two set versions without writing files", async () => {
    expect(await run("generate")).toBe(0);
    const before = lockContents();
    configure([...refs, "example:new"]);
    fixtureSet(project, "example", "MIT", {
      icons: {
        stable: initialIcons.stable,
        edited: { body: '<path d="M0 0L4 4"/>' },
        new: { body: "<rect/>" },
      },
    }, "2.0.0");
    const result = { added: ["example:new"], removed: ["example:retired"], changed: ["example:edited"] };
    expect(await run("diff", "--json")).toBe(0);
    const output = JSON.parse(io.log.mock.lastCall![0]);
    expect(output).toEqual(result);
    expect(new Ajv().validate(outputSchema, output)).toBe(true);
    expect(await run("diff")).toBe(0);
    expect(io.log.mock.calls.slice(-3).map(([line]) => line)).toEqual(
      Object.entries(result).map(([label, [ref]]) => `${label}\t${ref}`),
    );
    expect(lockContents()).toBe(before);
    expect(existsSync(join(project, "generated", "ExampleNew.svg"))).toBe(false);
    expect(existsSync(join(project, "generated", "ExampleRetired.svg"))).toBe(true);
    expect(await run("generate")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining("example: @iconify-json/example@1.0.0"));
    configure([refs[0], refs[2], "example:new"]);
    expect(await run("generate", "--update-lock")).toBe(0);
    expect(await run("diff", "--json")).toBe(0);
    expect(JSON.parse(io.log.mock.lastCall![0])).toEqual({ added: [], removed: [], changed: [] });
  });

  it.each([
    ["invalid JSON", "{", "JSON"],
    ["unknown format", '{"schemaVersion":2,"configs":{}}', "invalid lock format"],
    ["unrecognized hash", '{"schemaVersion":1,"configs":{"config.json":{"sets":{},"icons":{"example:stable":{"bodySha256":"not-a-hash","width":16,"height":24}}}}}', "$/configs/config.json/icons/example:stable/bodySha256"],
    ["missing pin", `{"schemaVersion":1,"configs":{"config.json":{"sets":{},"icons":{"example:stable":{"bodySha256":"${"a".repeat(64)}","width":16,"height":24}}}}}`, '"config.json" has no set pin for "example:stable"'],
  ])("rejects %s in an existing lock", async (_reason, contents, error) => {
    writeFileSync(lockPath, contents);
    for (const [command, ...flags] of [["generate"], ["generate", "--update-lock"], ["diff", "--json"]]) {
      expect(await run(command, ...flags)).toBe(2);
      expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining("iconfn.lock.json"));
      expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining(error));
    }
    expect(lockContents()).toBe(contents);
    expect(existsSync(join(project, "generated"))).toBe(false);
  });

  it("reports a viewBox-only change and distinguishes rewritten and missing SVG references", async () => {
    expect(await run("generate")).toBe(0);
    const before = snapshot().icons;
    install("2.0.0", {
      stable: { body: stable.replace('href="#shape"', 'href="#iconfn-Lock-1"') },
      retired: initialIcons.retired,
      edited: { ...initialIcons.edited, width: 48 },
    });
    expect(await run("diff", "--json")).toBe(0);
    expect(JSON.parse(io.log.mock.lastCall![0]).changed).toEqual(["example:edited", "example:stable"]);
    expect(await run("generate", "--update-lock")).toBe(0);
    const after = snapshot().icons;
    expect(after["example:edited"]).toEqual({ ...before["example:edited"], width: 48 });
    expect(after["example:stable"].bodySha256).not.toBe(before["example:stable"].bodySha256);
  });

  it("keeps sibling configs' lock entries independent", async () => {
    const first = configPath;
    expect(await run("generate")).toBe(0);
    const before = snapshot();
    const second = join(project, "second.json");
    configPath = second;
    fixtureSet(project, "second", "MIT", { icons: { mark: { body: "<circle/>" } } });
    configure(["second:mark"], "out-second");
    expect(await run("diff")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining("snapshot for second.json"));
    expect(await run("generate")).toBe(0);
    expect(snapshot().sets).toEqual({ second: { package: "@iconify-json/second", version: "1.0.0" } });
    configPath = first;
    expect(snapshot()).toEqual(before);
    install("2.0.0");
    expect(await run("generate")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining("example: @iconify-json/example@1.0.0"));
    expect(await run("generate", "--update-lock")).toBe(0);
    configPath = second;
    expect(await run("generate", "--check")).toBe(0);
  });

  it.each(["icons.json", "info.json", "package.json"])("reports missing %s in an otherwise installed set", async (name) => {
    expect(await run("generate")).toBe(0);
    rmSync(join(setFiles(project, "example"), name));
    expect(await run("diff", "--json")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining("Incomplete Iconify installation"));
    expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining(name));
    expect(io.log).not.toHaveBeenCalled();
  });

  it("preserves the cause of a broken export and still uses a healthy aggregate fallback", async () => {
    const manifest = join(setFiles(project, "example"), "package.json");
    writeFileSync(manifest, JSON.stringify({
      name: "@iconify-json/example", version: "1.0.0",
      exports: { "./icons.json": "./missing-icons.json", "./info.json": "./info.json" },
    }));
    expect(await run("generate")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringMatching(/Incomplete Iconify installation.*Cannot find module.*missing-icons\.json/));
    aggregateFixtureSet(project, "example", { icons: initialIcons });
    expect(await run("generate")).toBe(0);
    expect(snapshot().sets.example).toEqual({ package: "@iconify/json", version: "1.0.0" });
    expect(await run("diff")).toBe(0);
    expect(io.log).toHaveBeenLastCalledWith("No icon changes.");
  });

  it("reports a missing aggregate set file when the installed index still lists it", async () => {
    rmSync(setFiles(project, "example"), { recursive: true });
    const data = aggregateFixtureSet(project, "example", { icons: initialIcons });
    expect(await run("generate")).toBe(0);
    rmSync(data);
    expect(await run("diff", "--json")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining("Incomplete Iconify installation"));
    expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining(data));
  });

  it("uses the pin to diagnose missing aggregate data without treating a healthy index as incomplete", async () => {
    rmSync(setFiles(project, "example"), { recursive: true });
    const data = aggregateFixtureSet(project, "example", { icons: initialIcons });
    expect(await run("generate")).toBe(0);
    const index = join(project, "node_modules", "@iconify", "json", "collections.json");
    rmSync(data);
    rmSync(index);
    expect(await run("diff", "--json")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringMatching(/Incomplete Iconify installation.*collections\.json.*example\.json/));
    expect(io.log).not.toHaveBeenCalled();
    writeFileSync(index, "{}");
    expect(await run("diff", "--json")).toBe(0);
    expect(JSON.parse(io.log.mock.lastCall![0]).removed).toEqual([...refs].sort());
  });

  it("distinguishes an aggregate with a missing manifest from an absent set", async () => {
    rmSync(setFiles(project, "example"), { recursive: true });
    const data = aggregateFixtureSet(project, "example", { icons: initialIcons });
    const manifest = join(project, "node_modules", "@iconify", "json", "package.json");
    expect(await run("generate")).toBe(0);
    rmSync(manifest);
    expect(await run("diff", "--json")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining("Incomplete Iconify installation"));
    expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining(manifest));
    rmSync(data);
    expect(await run("diff", "--json")).toBe(0);
    expect(JSON.parse(io.log.mock.lastCall![0]).removed).toEqual([...refs].sort());
    expect(await run("generate")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining("Install the missing sets or remove their references"));
  });

  it("distinguishes a removed set from malformed data", async () => {
    expect(await run("generate")).toBe(0);
    const set = setFiles(project, "example");
    writeFileSync(join(set, "icons.json"), "{}");
    expect(await run("diff", "--json")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining("Invalid Iconify data"));
    rmSync(set, { recursive: true });
    expect(await run("diff", "--json")).toBe(0);
    expect(JSON.parse(io.log.mock.lastCall![0]).removed).toEqual([...refs].sort());
  });

  it("reports a missing lock in check mode without writing a replacement", async () => {
    expect(await run("generate")).toBe(0);
    rmSync(lockPath);
    expect(await run("generate", "--check")).toBe(1);
    expect(io.error).toHaveBeenLastCalledWith(`IconFn output is stale:\n${lockPath}`);
    expect(existsSync(lockPath)).toBe(false);
    expect(await run("diff")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining("Missing iconfn.lock.json"));
  });

  it("rejects an output directory that overlaps the lock before generating", async () => {
    configure(refs, "ICONFN.LOCK.JSON/nested");
    expect(await run("generate")).toBe(2);
    expect(io.error).toHaveBeenLastCalledWith(expect.stringContaining("overlaps an output directory"));
    expect(existsSync(lockPath)).toBe(false);
  });
});
