import { fromCommander, renderCompletion, resolveAppPaths } from "@clifn/core";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { CreateError } from "../src/errors.js";
import { DEVICE_NAME_SUFFIX, MAX_NAME_LENGTH, parsePackageName } from "../src/name.js";

function reasonFor(name: string): string {
  try {
    parsePackageName(name);
  } catch (error) {
    expect(error).toBeInstanceOf(CreateError);
    expect((error as CreateError).code).toBe("CLIFN_CREATE_INVALID_NAME");
    return String((error as CreateError).details?.reason);
  }
  throw new Error(`${JSON.stringify(name)} was accepted`);
}

describe("parsePackageName", () => {
  // Each name npm's validator accepts for a new package, with the command the starter derives from it.
  const accepted: [string, string][] = [
    ["my-cli", "my-cli"],
    ["a", "a"],
    ["tool_2", "tool_2"],
    ["@acme/my-cli", "my-cli"],
    ["@my.org~x/deploy", "deploy"],
    // The scope may hold the characters npm no longer allows after it.
    ["@a!b*c'(d)/deploy", "deploy"],
    // npm checks reserved and core module names, and a leading . or _, against the whole name.
    ["@acme/http", "http"],
    ["@acme/node_modules", "node_modules"],
    ["@acme/_cli", "cli"],
    ["@.acme/cli", "cli"],
    // A leading - is refused on the whole name only, so it may follow a scope.
    ["@acme/-cli", "cli"],
    ["@-acme/cli", "cli"],
    // The command name maps . to -, drops leading characters up to a letter or digit and keeps 64 characters.
    ["my.cli", "my-cli"],
    ["@acme/my.tool", "my-tool"],
    ["foo.js", "foo-js"],
    ["@acme/--_.1.0", "1-0"],
    ["c".repeat(65), "c".repeat(64)],
    // With no letter or digit after the scope the command comes from the scope, and failing that it is cli.
    ["@acme/-", "acme"],
    ["@acme/--", "acme"],
    ["@acme/_", "acme"],
    ["@acme/_-_", "acme"],
    ["@my.org/-", "my-org"],
    ["@_/_", "cli"],
    ["@-/-", "cli"],
    // A command that Windows reserves for a device gets -cli, wherever it came from; names that only start with one keep theirs.
    ["con", "con-cli"],
    ["@acme/aux", "aux-cli"],
    ["@com1/_", "com1-cli"],
    ["@acme/_nul", "nul-cli"],
    ["con.js", "con-js"],
    ["console-tool", "console-tool"],
  ];

  it.each(accepted)("accepts %s verbatim with the command %s", (name, bin) => {
    expect(parsePackageName(name)).toEqual({ name, bin });
  });

  it.each(accepted)("derives from %s a command that shell completion renders", (name, bin) => {
    expect(renderCompletion(fromCommander(new Command(bin)), "bash").script).toContain(bin);
    expect(parsePackageName(name).bin).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
  });

  it.each(accepted)("derives from %s a command that is an app name on Windows too", (name) => {
    const { bin } = parsePackageName(name);
    expect(() => resolveAppPaths(bin, { platform: "win32", env: {}, homedir: "C:\\Users\\test" })).not.toThrow();
  });

  const deviceStems = ["con", "prn", "aux", "nul", ..."0123456789".split("").flatMap((d) => [`com${d}`, `lpt${d}`])];

  it.each(deviceStems)("turns the Windows device name %s into a command core accepts on Windows", (stem) => {
    const windows = { platform: "win32" as const, env: {}, homedir: "C:\\Users\\test" };
    // Core refuses the device name itself as an app name on Windows ...
    expect(() => resolveAppPaths(stem, windows)).toThrow(expect.objectContaining({ code: "CLIFN_INVALID_APP_NAME" }));
    for (const name of [stem, `@acme/${stem}`, `@${stem}/_`]) {
      // ... so the package keeps its name and the command, also the config and cache directory name, gets a suffix.
      expect(parsePackageName(name)).toEqual({ name, bin: `${stem}${DEVICE_NAME_SUFFIX}` });
      expect(() => resolveAppPaths(`${stem}${DEVICE_NAME_SUFFIX}`, windows)).not.toThrow();
    }
  });

  it("accepts a name of exactly 214 characters", () => {
    const name = `@${"s".repeat(150)}/${"n".repeat(MAX_NAME_LENGTH - 152)}`;
    expect(name).toHaveLength(MAX_NAME_LENGTH);
    expect(parsePackageName(name).bin).toHaveLength(MAX_NAME_LENGTH - 152);
  });

  // One vector per npm rule; nothing else is refused.
  it.each([
    ["empty", "", /empty/],
    ["longer than 214 characters", `@${"s".repeat(150)}/${"n".repeat(MAX_NAME_LENGTH - 151)}`, /longer than 214/],
    ["uppercase", "My-CLI", /uppercase/],
    ["a leading dot", ".cli", /starts with \., - or _/],
    ["a leading hyphen", "-cli", /starts with \., - or _/],
    ["a hyphen alone", "-", /starts with \., - or _/],
    ["a leading underscore", "_cli", /starts with \., - or _/],
    ["a scoped name starting with a dot", "@acme/.cli", /after the scope starts with \./],
    ["a scope without a name", "@acme", /@scope\/name/],
    ["an empty scope", "@/cli", /@scope\/name/],
    ["a scope with a space", "@ac me/cli", /scope may hold only/],
    ["a space", "my cli", /may hold only/],
    ["a character npm no longer allows in new names", "my!cli", /may hold only/],
    ["a tilde in the name, which npm no longer allows", "my~cli", /may hold only/],
    ["a tilde after a scope", "@acme/my~cli", /may hold only/],
    ["a path separator", "my/cli", /may hold only/],
    ["a non-ASCII letter", "café", /may hold only/],
    ["a reserved name", "node_modules", /reserved/],
    ["the other reserved name", "favicon.ico", /reserved/],
    ["a core module name", "http", /core module/],
  ])("rejects %s", (_rule, name, reason) => {
    expect(reasonFor(name)).toMatch(reason);
  });
});
