import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { classifySarifUri, SARIF_URI_CHARACTERS } from "../src/panel/sarif/uri.ts";

const { root, cases } = JSON.parse(readFileSync(new URL("./fixtures/rev37-uris.json", import.meta.url), "utf8"));

for (const [name, table] of Object.entries(cases)) {
  test(name, () => {
    assert.ok(table.length);
    // The whole outcome is compared, so an external or refused location can carry neither a path nor text from the log.
    for (const [uri, expected] of table) assert.deepEqual(classifySarifUri(uri, root), expected, JSON.stringify(uri));
  });
}

test("every repository path stays below the root when it is read as a file path", () => {
  const placed = Object.values(cases).flat().map(([uri]) => classifySarifUri(uri, root)).filter(({ status }) => status === "repository");
  assert.ok(placed.length);
  for (const { path } of placed) {
    assert.ok(path && !path.startsWith("/"), path);
    assert.ok(path.split(/[\\/]/).every(segment => segment && segment !== "." && segment !== ".."), path);
  }
});

test("a relative reference does not depend on the root, and an absolute one does", () => {
  for (const other of ["/", "/elsewhere/", "/work/repo/nested"]) {
    assert.deepEqual(classifySarifUri("src/a.ts", other), { status: "repository", path: "src/a.ts" });
    assert.deepEqual(classifySarifUri("../a.ts", other), { status: "rejected", reason: "outside-repository" });
  }
  assert.deepEqual(classifySarifUri("file:///work/repo/a.ts", "/"), { status: "repository", path: "work/repo/a.ts" });
  assert.deepEqual(classifySarifUri("file:///work/repo/a.ts", "/work/repo/"), { status: "repository", path: "a.ts" });
  assert.deepEqual(classifySarifUri("file:///work/repo/a.ts", "/work/repo/nested"), { status: "rejected", reason: "outside-repository" });
  // The root is a file path, not a URI, so a percent sign in it is literal.
  assert.deepEqual(classifySarifUri("file:///w%2520x/a.ts", "/w%20x"), { status: "repository", path: "a.ts" });
});

test("a root that is not a normalized absolute path is a caller error", () => {
  for (const invalid of ["", "work/repo", "/work/../repo", "/work//repo", "/work/./repo", "file:///work/repo"]) {
    assert.throws(() => classifySarifUri("src/a.ts", invalid), TypeError, invalid);
  }
});

test("the length bound applies before anything is parsed", () => {
  const longest = "a".repeat(SARIF_URI_CHARACTERS);
  assert.deepEqual(classifySarifUri(longest, root), { status: "repository", path: longest });
  assert.deepEqual(classifySarifUri(`${longest}%`, root), { status: "rejected", reason: "over-budget" });
});
