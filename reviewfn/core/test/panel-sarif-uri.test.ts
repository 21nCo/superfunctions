import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { classifySarifUri, type SarifUriPlacement } from "../src/panel/sarif/uri.js";

// The table that rev37-uri-local.contract.test.mjs reads offline, so the package's own suite covers it in CI too.
const { root, cases } = JSON.parse(readFileSync(new URL("./fixtures/rev37-uris.json", import.meta.url), "utf8")) as {
  root: string;
  cases: Record<string, [uri: string, expected: SarifUriPlacement][]>;
};

describe.each(Object.entries(cases))("SARIF %s", (_name, table) => {
  it.each(table)("classifies %j", (uri, expected) => {
    expect(classifySarifUri(uri, root)).toStrictEqual(expected);
  });
});
