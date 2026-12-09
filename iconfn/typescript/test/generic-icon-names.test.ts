import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { addIcons } from "../src/add.js";
import { checkIcons } from "../src/check.js";
import { loadConfig, type IconFnConfig } from "../src/config.js";
import { diffIcons } from "../src/diff.js";
import { generate } from "../src/generate/core.js";
import { fixtureSet } from "./fixtures/icon-set.js";

const iconSets = {
  selected: "phosphor",
  default: "lucide",
  mappings: {
    phosphor: {
      Bookmark: { default: "outline", variants: { outline: "ph:bookmark", solid: "ph:bookmark-fill" } },
      Star: "ph:star",
    },
    lucide: {
      Bookmark: "lucide:bookmark",
      Help: "lucide:help",
      Star: "lucide:star",
    },
    solar: {
      Bookmark: "solar:bookmark-outline",
      Star: "solar:star-bold",
    },
  },
  overrides: { Star: "solar:special-star" },
};

const config: IconFnConfig = {
  icons: [{ name: "Bookmark" }, { name: "Help" }, { name: "Star" }, "lucide:house"],
  iconSets,
  targets: [{ framework: "react", outDir: "icons", importPath: "$lib/icons" }],
  check: { include: ["App.tsx"] },
};

let project: string;
let configPath: string;

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "iconfn-generic-names-"));
  configPath = join(project, "iconfn.config.json");
  fixtureSet(project, "ph", "MIT", { icons: {
    bookmark: { body: "<circle/>" },
    "bookmark-fill": { body: "<ellipse/>" },
    star: { body: "<path/>" },
  } }, "1.2.3");
  fixtureSet(project, "lucide", "ISC", { icons: {
    bookmark: { body: "<rect/>" },
    help: { body: "<polygon/>" },
    house: { body: "<polyline/>" },
    plus: { body: "<line/>" },
    star: { body: "<path/>" },
  } }, "2.3.4");
  fixtureSet(project, "solar", "MIT", { icons: {
    "bookmark-outline": { body: "<path/>" },
    "special-star": { body: "<circle/>" },
    "star-bold": { body: "<ellipse/>" },
  } }, "3.4.5");
  writeFileSync(join(project, "App.tsx"), 'import { Bookmark, Help, Star, LucideHouse } from "$lib/icons";');
});

afterEach(() => rmSync(project, { recursive: true, force: true }));

function writeConfig(value: IconFnConfig) {
  writeFileSync(configPath, JSON.stringify(value));
}

function read(file: string) {
  return readFileSync(join(project, file), "utf8");
}

it("switches pinned artwork while keeping generated names and explicit overrides", async () => {
  const fixtures = [
    { selected: "phosphor", body: "<circle/>", refs: ["ph:bookmark", "ph:bookmark-fill"], sets: ["lucide", "ph", "solar"] },
    { selected: "lucide", body: "<rect/>", refs: ["lucide:bookmark"], sets: ["lucide", "solar"] },
    { selected: "solar", body: "<path/>", refs: ["solar:bookmark-outline"], sets: ["lucide", "solar"] },
  ];
  let indexContents: string | undefined;
  for (const { selected, body, refs, sets } of fixtures) {
    writeConfig({ ...config, iconSets: { ...iconSets, selected } });
    if (indexContents) {
      const diff = await diffIcons(configPath, () => {});
      expect(diff.added).toEqual(refs);
      await expect(generate(configPath, { check: true })).resolves.toContain(join(project, "icons/Bookmark.tsx"));
    }
    await generate(configPath);
    await expect(generate(configPath, { check: true })).resolves.toEqual([]);
    const currentIndex = read("icons/index.ts");
    indexContents ??= currentIndex;
    expect(currentIndex).toBe(indexContents);
    expect(currentIndex).toContain('export { Bookmark } from "./Bookmark.js";');
    expect(read("icons/Bookmark.tsx")).toContain(body);
    if (selected === "phosphor") expect(read("icons/Bookmark.tsx")).toContain('variant?: "outline" | "solid"');
    expect(read("icons/Help.tsx")).toContain("<polygon/>");
    expect(read("icons/Star.tsx")).toContain("<circle/>");
    expect(checkIcons(configPath)).toEqual({ missing: [], unknown: [], unused: [] });
    const expected = [...refs, "lucide:help", "lucide:house", "solar:special-star"].sort();
    const licenses = JSON.parse(read("icons/iconfn-licenses.json")).icons;
    const lock = JSON.parse(read("iconfn.lock.json")).configs["iconfn.config.json"];
    expect(licenses.map((entry: { icon: string }) => entry.icon)).toEqual(expected);
    expect(Object.keys(lock.icons)).toEqual(expected);
    expect(Object.keys(lock.sets)).toEqual(sets);
  }
});

it("preserves mappings when adding an exact icon and deduplicates the selected artwork", async () => {
  writeConfig(config);
  await expect(addIcons(configPath, ["ph:bookmark-fill", "lucide:plus"], { report() {} })).resolves.toEqual(["lucide:plus"]);
  const saved = loadConfig(configPath).config;
  expect(saved.iconSets).toEqual(iconSets);
  expect(saved.icons).toEqual(expect.arrayContaining([...config.icons, "lucide:plus"]));
});

it.each([
  [{ ...config, icons: [{ name: "Missing" }] }, /\$\/icons\/0\/name: no icon mapping for "Missing"/],
  [{ ...config, iconSets: { ...iconSets, selected: "unknown" } }, /\$\/iconSets\/selected: "unknown" must be defined/],
  [{ ...config, iconSets: { ...iconSets, default: "unknown" } }, /\$\/iconSets\/default: "unknown" must be defined/],
  [{ ...config, iconSets: { ...iconSets, overrides: {
    Star: { default: "bold", variants: { outline: "ph:star" } },
  } } }, /\$\/iconSets\/overrides\/Star\/default: "bold" must be defined/],
] satisfies Array<[IconFnConfig, RegExp]>)("diagnoses invalid mapping configuration %#", (value, error) => {
  writeConfig(value);
  expect(() => loadConfig(configPath)).toThrow(error);
});
