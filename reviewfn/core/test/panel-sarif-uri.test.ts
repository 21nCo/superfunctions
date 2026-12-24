import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { classifySarifUri, SARIF_URI_CHARACTERS, type SarifUriPlacement } from "../src/panel/sarif/uri.js";

// The table that rev37-uri-local.contract.test.mjs reads offline, so the package's own suite covers it in CI too.
const { root, cases, otherRoots, invalidRoots } = JSON.parse(readFileSync(new URL("./fixtures/rev37-uris.json", import.meta.url), "utf8")) as {
  root: string;
  cases: Record<string, [uri: string, expected: SarifUriPlacement][]>;
  otherRoots: [root: string, uri: string, expected: SarifUriPlacement][];
  invalidRoots: string[];
};

describe.each(Object.entries(cases))("SARIF %s", (_name, table) => {
  it.each(table)("classifies %j", (uri, expected) => {
    expect(classifySarifUri(uri, root)).toStrictEqual(expected);
  });
});

describe("SARIF workspace root", () => {
  it.each(otherRoots)("from %j classifies %j", (other, uri, expected) => {
    expect(classifySarifUri(uri, other)).toStrictEqual(expected);
  });

  it.each(invalidRoots)("refuses %j", invalid => {
    expect(() => classifySarifUri("src/a.ts", invalid)).toThrow(TypeError);
  });
});

it("keeps every SARIF repository path below the root", () => {
  const paths = Object.values(cases).flat().map(([uri]) => classifySarifUri(uri, root)).flatMap(placed => placed.status === "repository" ? [placed.path] : []);
  expect(paths).not.toHaveLength(0);
  expect(paths.filter(path => path.split(/[\\/]/).some(segment => ["", ".", ".."].includes(segment)))).toEqual([]);
});

it("bounds the length of a SARIF URI before it is parsed", () => {
  const longest = "a".repeat(SARIF_URI_CHARACTERS);
  expect(classifySarifUri(longest, root)).toStrictEqual({ status: "repository", path: longest });
  expect(classifySarifUri(`${longest}%`, root)).toStrictEqual({ status: "rejected", reason: "over-budget" });
});
