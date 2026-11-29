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
  it.each([
    ["my-cli", "my-cli"],
    ["a", "a"],
    ["tool_2", "tool_2"],
    ["@acme/my-cli", "my-cli"],
    ["@my.org~x/deploy", "deploy"],
    // npm checks reserved and core module names against the whole name, so they are fine under a scope.
    ["@acme/http", "http"],
    ["@acme/node_modules", "node_modules"],
  ])("accepts %s with the command %s", (name, bin) => {
    expect(parsePackageName(name)).toEqual({ name, bin });
  });

  it("accepts a name of exactly 214 characters", () => {
    const name = `@${"s".repeat(150)}/${"n".repeat(MAX_NAME_LENGTH - 152)}`;
    expect(name).toHaveLength(MAX_NAME_LENGTH);
    expect(parsePackageName(name).bin).toHaveLength(MAX_NAME_LENGTH - 152);
  });

  // One vector per npm rule, plus the command-name rule.
  it.each([
    ["empty", "", /empty/],
    ["longer than 214 characters", `@${"s".repeat(150)}/${"n".repeat(MAX_NAME_LENGTH - 151)}`, /longer than 214/],
    ["uppercase", "My-CLI", /uppercase/],
    ["a leading dot", ".cli", /starts with \. or _/],
    ["a leading underscore", "_cli", /starts with \. or _/],
    ["a scope with a leading dot", "@.acme/cli", /scope or name starts with/],
    ["a scoped name with a leading underscore", "@acme/_cli", /scope or name starts with/],
    ["a scope without a name", "@acme", /@scope\/name/],
    ["an empty scope", "@/cli", /@scope\/name/],
    ["a space", "my cli", /may hold only/],
    ["a character npm no longer allows in new names", "my!cli", /may hold only/],
    ["a tilde in the name, which npm no longer allows", "my~cli", /may hold only/],
    ["a path separator", "my/cli", /may hold only/],
    ["a non-ASCII letter", "café", /may hold only/],
    ["a reserved name", "node_modules", /reserved/],
    ["a core module name", "http", /core module/],
    // npm allows these; the starter's completion and config directory cannot use them.
    ["a command name with a dot", "my.cli", /command name/],
    ["a command name starting with a dash", "-cli", /command name/],
    ["a command name longer than 64 characters", "c".repeat(65), /command name/],
  ])("rejects %s", (_rule, name, reason) => {
    expect(reasonFor(name)).toMatch(reason);
  });

  it("refuses a dot because core's shell completion refuses it in a program name", () => {
    expect(() => renderCompletion(fromCommander(new Command("my.cli")), "bash")).toThrow(
      expect.objectContaining({ code: "CLIFN_COMPLETION_INVALID_SPEC" }),
    );
    expect(renderCompletion(fromCommander(new Command("my_cli-2")), "bash").script).toContain("my_cli-2");
  });
});
