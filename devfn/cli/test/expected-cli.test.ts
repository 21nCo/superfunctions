import { describe, expect, it } from "vitest";
import { expectedCliMismatch } from "../src/expected-cli.js";

const pkg = { name: "@devfn/cli", version: "0.2.0" };

describe("expectedCliMismatch", () => {
  it("passes and clears a matching expectation", () => {
    const env: NodeJS.ProcessEnv = { BARE_EXPECTED_CLI: "@devfn/cli@0.2.0" };
    expect(expectedCliMismatch(pkg, env)).toBeUndefined();
    expect(env.BARE_EXPECTED_CLI).toBeUndefined();
  });

  it("refuses another version of this CLI", () => {
    expect(expectedCliMismatch(pkg, { BARE_EXPECTED_CLI: "@devfn/cli@0.2.1" })).toBe(
      "expected @devfn/cli 0.2.1, found 0.2.0; run npx @devfn/cli@0.2.1"
    );
  });

  it("ignores an expectation for another package, and no expectation", () => {
    const env: NodeJS.ProcessEnv = { BARE_EXPECTED_CLI: "@clifn/core@0.11.0" };
    expect(expectedCliMismatch(pkg, env)).toBeUndefined();
    expect(env.BARE_EXPECTED_CLI).toBe("@clifn/core@0.11.0");
    expect(expectedCliMismatch(pkg, {})).toBeUndefined();
  });
});
