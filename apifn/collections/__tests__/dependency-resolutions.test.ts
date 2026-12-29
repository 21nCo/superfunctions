import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Each chain starts at the ApiFn package that declares its first dependency and is followed the way Node resolves it,
// so a copy elsewhere in the repository cannot hide an outdated one. `patched` is the lowest accepted release: the
// audited fix for that chain. A newer release of the same major line passes.
const chains = [
  {
    from: "core",
    chain: ["@apidevtools/swagger-parser", "@apidevtools/json-schema-ref-parser", "js-yaml"],
    patched: "4.3.2",
  },
  {
    from: "collections",
    chain: ["glob", "minimatch", "brace-expansion"],
    patched: "5.1.0",
  },
];

/** The version of the last package in `chain`, each package resolved from the one before it. */
function resolvedVersion(from: string, chain: string[]): string {
  let file = fileURLToPath(new URL(`../../${from}/package.json`, import.meta.url));
  for (const name of chain.slice(0, -1)) file = createRequire(file).resolve(name);
  return createRequire(file)(`${chain.at(-1)}/package.json`).version;
}

describe("audited dependency resolutions", () => {
  it.each(chains)("$from: $chain.2 is at or above $patched", ({ from, chain, patched }) => {
    const version = resolvedVersion(from, chain);
    const [major] = patched.split(".");
    expect(version).toMatch(new RegExp(`^${major}\\.\\d+\\.\\d+$`));
    expect(version.localeCompare(patched, "en", { numeric: true }), `${version} is below ${patched}`).toBeGreaterThanOrEqual(0);
  });
});
