import { fromCommander, renderCompletion } from "@clifn/core";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { CreateError } from "../src/errors.js";
import { MAX_NAME_LENGTH, parsePackageName } from "../src/name.js";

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
    // The command name maps . to -, drops leading characters up to a letter or digit and keeps 64 characters.
    ["my.cli", "my-cli"],
    ["@acme/my.tool", "my-tool"],
    ["foo.js", "foo-js"],
    ["-cli", "cli"],
    ["--_.1.0", "1-0"],
    ["c".repeat(65), "c".repeat(64)],
    // With no letter or digit after the scope the command comes from the scope, and failing that it is cli.
    ["-", "cli"],
    ["--", "cli"],
    ["@acme/_", "acme"],
    ["@acme/_-_", "acme"],
    ["@my.org/-", "my-org"],
    ["@_/_", "cli"],
  ];

  it.each(accepted)("accepts %s verbatim with the command %s", (name, bin) => {
    expect(parsePackageName(name)).toEqual({ name, bin });
  });

  it.each(accepted)("derives from %s a command that shell completion renders", (name, bin) => {
    expect(renderCompletion(fromCommander(new Command(bin)), "bash").script).toContain(bin);
    expect(parsePackageName(name).bin).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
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
    ["a leading dot", ".cli", /starts with \. or _/],
    ["a leading underscore", "_cli", /starts with \. or _/],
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
