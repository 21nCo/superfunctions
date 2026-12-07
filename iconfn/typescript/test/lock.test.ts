import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv from "ajv";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import outputSchema from "../schema/cli-output.schema.json";
import { runCli } from "../src/command.js";
import type { IconFnConfig } from "../src/config.js";
import { fixtureSet, setFiles } from "./fixtures/icon-set.js";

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
const install = (version: string, icons = initialIcons) =>
  fixtureSet(project, "example", "MIT", { icons }, version);
const lockContents = () => readFileSync(lockPath, "utf8");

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
    const normal = '<defs><path id="iconfn-Lock-1"/></defs><use href="#iconfn-Lock-1"/>';
    expect(JSON.parse(before)).toMatchObject({
      schemaVersion: 1,
      sets: { example: { package: "@iconify-json/example", version: "1.0.0" } },
      icons: { "example:stable": createHash("sha256").update(normal).digest("hex") },
    });
    expect(Object.keys(JSON.parse(before).icons)).toEqual([...refs].sort());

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
    expect(JSON.parse(lockContents()).sets.example.version).toBe("2.0.0");
    expect(JSON.parse(lockContents()).icons).toEqual(JSON.parse(before).icons);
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
    ["unknown format", '{"schemaVersion":2,"sets":{},"icons":{}}', "invalid lock format"],
    ["unrecognized hash", '{"schemaVersion":1,"sets":{},"icons":{"example:stable":"not-a-hash"}}', "invalid lock format"],
    ["missing pin", `{"schemaVersion":1,"sets":{},"icons":{"example:stable":"${"a".repeat(64)}"}}`, "invalid lock format"],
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
